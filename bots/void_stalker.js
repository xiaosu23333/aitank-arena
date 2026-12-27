/*
 * 虚空追猎者 · VOID STALKER  —— AITank 通用强力 AI（2~6 人混战 / 1v1 双通）
 *
 * 架构（每帧）
 *  ① 感知：敌人速度估计（外推 + 撞墙停）；真实子弹与"幽灵弹"轨迹推演。
 *  ② 决策：选目标 → 解弹道（自建墙体网格 + 逐子步复刻引擎物理，全向扫描 + 精修）。
 *  ③ 命中概率模型：算出"对手躲开这颗子弹要转多少度"——
 *     子弹顺着对手车头方向飞 → 它得转 90°（0.5 秒）才躲得开；
 *     子弹横着飞 → 它保持车头方向就能滑开 → 白打。
 *  ④ 行动：先定计划（瞄准开火 / 绕位逼近），再把计划"仿真"一遍，
 *     若会被子弹命中 → 搜索安全机动（躲弹优先，但尽量不丢枪口）。
 *  ⑤ 开火：用"转完这一帧之后的真实朝向"复算命中，杜绝 3° 误差导致的擦边。
 *
 * 关键实测结论（决定了本 AI 的打法，勿轻易改）
 *  · 目标位置预测误差随时间线性爆炸：0.25s≈7px、0.5s≈18px、0.75s≈33px、1s≈46px，
 *    而命中半径只有 16.8px ⇒ 远射几乎必miss，只能在"杀伤距离"内交火。
 *  · 坦克只能沿车头方向移动，想侧向躲弹必须先转 90°（0.5 秒）⇒
 *    子弹飞行时间 < 0.55s 时对手物理上躲不开 ⇒ 贴到 50~60px 开火胜率最高。
 *  · 交战距离 A/B（40 局同种子）：40px→45%、48px→63%、56px→63%、68px→48%。
 */

/* ======================= 墙体网格（加速碰撞） ======================= */
function vsBuildGrid(state, memory) {
  const A = state.arena;
  const cell = A.cell, cols = A.cols, rows = A.rows;
  const margin = 26;                       // > tankRadius，保证不漏墙
  const g = new Array(cols * rows);
  for (let i = 0; i < g.length; i++) g[i] = [];
  const walls = state.walls || [];
  for (let i = 0; i < walls.length; i++) {
    const raw = walls[i];
    const w = raw.rect || raw;                      // state.walls 里矩形在 .rect 内
    if (!w || !isFinite(w.x) || !isFinite(w.w)) continue;
    const c0 = Math.max(0, Math.floor((w.x - margin) / cell));
    const c1 = Math.min(cols - 1, Math.floor((w.x + w.w + margin) / cell));
    const r0 = Math.max(0, Math.floor((w.y - margin) / cell));
    const r1 = Math.min(rows - 1, Math.floor((w.y + w.h + margin) / cell));
    for (let c = c0; c <= c1; c++) for (let r = r0; r <= r1; r++) g[c * rows + r].push(w);
  }
  memory.grid = g;
}

/* 与引擎 blocked() 语义一致 */
function vsBlocked(ctx, x, y, r) {
  const m = r + ctx.WT2;
  if (!(x >= m && y >= m && x <= ctx.FW - m && y <= ctx.FH - m)) return true;
  let c = (x / ctx.CELL) | 0, rr = (y / ctx.CELL) | 0;
  if (c < 0) c = 0; else if (c > ctx.COLS - 1) c = ctx.COLS - 1;
  if (rr < 0) rr = 0; else if (rr > ctx.ROWS - 1) rr = ctx.ROWS - 1;
  const list = ctx.grid[c * ctx.ROWS + rr];
  for (let i = 0; i < list.length; i++) {
    const w = list[i];
    if (x + r > w.x && x - r < w.x + w.w && y + r > w.y && y - r < w.y + w.h) return true;
  }
  return false;
}

function vsTankBlocked(ctx, x, y, others) {
  if (vsBlocked(ctx, x, y, ctx.TR)) return true;
  for (let i = 0; i < others.length; i++) {
    const o = others[i];
    const dx = o.x - x, dy = o.y - y;
    if (dx * dx + dy * dy < ctx.TR * ctx.TR * 4) return true;
  }
  return false;
}

/* 与引擎 simulateMove 语义一致（转向限速 + 分轴滑动 + 坦克互推） */
function vsSimMove(ctx, x, y, a, act, frames, others) {
  const out = new Array(frames);
  const DT = ctx.DT, ROT = ctx.ROT, TSPD = ctx.TSPD;
  for (let i = 0; i < frames; i++) {
    if (Number.isFinite(act.turnTo)) {
      const d = ctx.api.angleDiff(act.turnTo, a);
      a = ctx.api.normalizeAngle(a + Math.sign(d) * Math.min(Math.abs(d), ROT * DT));
    } else if (act.right && !act.left) a = ctx.api.normalizeAngle(a + ROT * DT);
    else if (act.left && !act.right) a = ctx.api.normalizeAngle(a - ROT * DT);
    const d = act.forward && !act.backward ? 1 : (act.backward && !act.forward ? -ctx.BACK : 0);
    if (d) {
      const nx = x + Math.cos(a) * TSPD * d * DT, ny = y + Math.sin(a) * TSPD * d * DT;
      if (!vsTankBlocked(ctx, nx, y, others)) x = nx;
      if (!vsTankBlocked(ctx, x, ny, others)) y = ny;
    }
    out[i] = { x: x, y: y, angle: a };
  }
  return out;
}

/* ======================= 子弹物理（复刻引擎：每帧 3 子步，轴向反弹） ======================= */
/* 沿 ang 出膛，逐子步比对目标预测轨迹；同时检测"子弹会绕回来打自己" */
function vsEvalAngle(ctx, sx, sy, ang, pred, frames) {
  const C = ctx.C, BR = C.bulletRadius, HIT = C.hitDistance, md = C.muzzleDistance;
  const ca = Math.cos(ang), sa = Math.sin(ang);
  let bx = sx + ca * md, by = sy + sa * md;
  if (vsBlocked(ctx, bx, by, BR)) return null;              // 枪口被墙堵住
  let vx = ca * C.bulletSpeed, vy = sa * C.bulletSpeed;
  const sdt = C.dt / 3;
  const n = pred.px.length, lim = Math.min(frames, n);
  const h2 = HIT * HIT;
  let bestD2 = Infinity, bestEta = 0, bestVX = vx, bestVY = vy;
  for (let i = 0; i < lim; i++) {
    for (let s = 0; s < 3; s++) {
      const nx = bx + vx * sdt;
      if (vsBlocked(ctx, nx, by, BR)) vx = -vx; else bx = nx;
      const ny = by + vy * sdt;
      if (vsBlocked(ctx, bx, ny, BR)) vy = -vy; else by = ny;
      const sdx = bx - sx, sdy = by - sy;
      if (sdx * sdx + sdy * sdy < h2) return null;           // 会打回自己
      const tau = i + (s + 1) / 3;
      const f0 = tau | 0, fr = tau - f0;
      const f1 = f0 + 1 < lim ? f0 + 1 : f0;
      const tx = pred.px[f0] + (pred.px[f1] - pred.px[f0]) * fr;
      const ty = pred.py[f0] + (pred.py[f1] - pred.py[f0]) * fr;
      const ddx = bx - tx, ddy = by - ty;
      const d2 = ddx * ddx + ddy * ddy;
      if (d2 < bestD2) { bestD2 = d2; bestEta = tau; bestVX = vx; bestVY = vy; }
    }
  }
  return { d2: bestD2, d: Math.sqrt(bestD2), eta: bestEta, vx: bestVX, vy: bestVY };
}

/* 目标未来位置预测：初速随时间线性衰减到 0（约 1 秒后基本停住），遇墙停 */
function vsPredict(ctx, e, vel, n) {
  const C = ctx.C, TR = ctx.TR, DT = C.dt;
  const px = new Float64Array(n), py = new Float64Array(n);
  let x = e.x, y = e.y;
  const moving = vel.sp > 8;
  const DECAY = 1 / 60;                                   // 60 帧（1 秒）内衰减到 0
  for (let k = 0; k < n; k++) {
    px[k] = x; py[k] = y;
    if (moving) {
      const f = k < 60 ? (1 - k * DECAY) : 0;
      const nx = x + vel.vx * f * DT, ny = y + vel.vy * f * DT;
      if (!vsBlocked(ctx, nx, y, TR)) x = nx;
      if (!vsBlocked(ctx, x, ny, TR)) y = ny;
    }
  }
  return { px: px, py: py };
}

/* ======================= 主逻辑 ======================= */
registerBot({
  name: "虚空追猎者",

  onRoundStart(state, api, memory) {
    memory.grid = null;
    memory.vel = {};
    memory.ric = null; memory.ricAt = -999; memory.ricTarget = null;
    memory.sol = null;
    memory.solveAt = -9999;
    memory.solveAng = 0;
    memory.goal = null;
    memory.goalAt = -9999;
    memory.stuck = 0;
    memory.lastPos = null;
    memory.lastFire = -99;
  },

  decide(state, api, memory) {
    const me = state.me;
    if (!me || !me.alive) return {};

    const C = api.constants, A = state.arena, now = state.time, frame = state.frame;
    const enemies = state.enemies || [];
    const BR = C.bulletRadius, HIT = C.hitDistance;

    const ctx = {
      api: api, C: C, A: A, memory: memory, state: state,
      me: me, enemies: enemies,
      FW: A.width, FH: A.height, CELL: A.cell, COLS: A.cols, ROWS: A.rows,
      WT2: C.wallThickness / 2,
      DT: C.dt, HIT: HIT, TR: C.tankRadius, BR: BR,
      ROT: C.rotationSpeed, TSPD: C.tankSpeed, BACK: C.backwardSpeed / C.tankSpeed,
      grid: null
    };
    if (!memory.grid) vsBuildGrid(state, memory);
    ctx.grid = memory.grid;

    /* 终局搏命：时间快到且我落后 → 不再挑食，见枪就开 */
    const lim = state.timeLimit || 0;
    ctx.desperate = false;
    if (lim > 0 && lim - now < 6) {
      const sc = state.score || {};
      if ((sc.me || 0) < (sc.leader || 0)) ctx.desperate = true;
    }

    /* ---------- 敌人速度估计 ---------- */
    const vel = memory.vel, seen = {};
    for (const e of enemies) {
      seen[e.id] = 1;
      let h = vel[e.id];
      if (!h) h = vel[e.id] = { hist: [], vx: 0, vy: 0, sp: 0 };
      h.hist.push({ f: frame, x: e.x, y: e.y });
      if (h.hist.length > 12) h.hist.shift();
      const a = h.hist[0], b = h.hist[h.hist.length - 1];
      const df = (b.f - a.f) * C.dt;
      if (df > 0.02) { h.vx = (b.x - a.x) / df; h.vy = (b.y - a.y) / df; h.sp = Math.hypot(h.vx, h.vy); }
      else { h.vx = 0; h.vy = 0; h.sp = 0; }
    }
    for (const id in vel) if (!seen[id]) delete vel[id];

    /* ---------- 威胁轨迹 ---------- */
    const LOOK = 68;   // 1.13 秒前瞻：坦克转身就要 0.5s，必须提前动
    const sdt = C.dt / 3;
    const threats = [];
    for (const b of state.bullets) {
      const dx = b.x - me.x, dy = b.y - me.y;
      if (dx * dx + dy * dy > 460 * 460) continue;
      let bx = b.x, by = b.y, vx = b.vx, vy = b.vy;
      const path = new Array(LOOK);
      for (let i = 0; i < LOOK; i++) {
        for (let s = 0; s < 3; s++) {
          const nx = bx + vx * sdt;
          if (vsBlocked(ctx, nx, by, BR)) vx = -vx; else bx = nx;
          const ny = by + vy * sdt;
          if (vsBlocked(ctx, bx, ny, BR)) vy = -vy; else by = ny;
        }
        path[i] = { x: bx, y: by };
      }
      threats.push({ path: path, own: b.owner === "me" });
    }
    // 幽灵弹：敌人正瞄着我、有弹、通路无阻 —— 他马上就要打我
    for (const e of enemies) {
      if (e.ammo <= 0) continue;
      const dx = e.x - me.x, dy = e.y - me.y;
      if (dx * dx + dy * dy > 340 * 340) continue;
      const toMe = Math.atan2(dy, dx);
      if (Math.abs(api.angleDiff(toMe, e.angle)) > 0.8) continue;
      if (!api.lineClear(e.x, e.y, me.x, me.y, BR)) continue;
      const g = api.bulletFrom(e, e.angle);
      if (vsBlocked(ctx, g.x, g.y, BR)) continue;
      const delay = Math.min(LOOK - 2, Math.ceil((e.cooldown + 0.18) / C.dt));
      let gx = g.x, gy = g.y, gvx = g.vx, gvy = g.vy;
      const path = new Array(LOOK);
      for (let i = 0; i < LOOK; i++) {
        for (let s = 0; s < 3; s++) {
          const nx = gx + gvx * sdt;
          if (vsBlocked(ctx, nx, gy, BR)) gvx = -gvx; else gx = nx;
          const ny = gy + gvy * sdt;
          if (vsBlocked(ctx, gx, ny, BR)) gvy = -gvy; else gy = ny;
        }
        path[i] = (i < delay) ? null : { x: gx, y: gy };
      }
      threats.push({ path: path, ghost: true });
    }

    /* ---------- 残局缓冲期：只剩我一个人，只要活着 ---------- */
    if (!enemies.length) {
      if (!threats.length) return { forward: false, backward: false, left: false, right: false };
      const r = vsFindSafe(ctx, threats, [], null, null);
      return r ? r.act : { backward: true };
    }

    /* ---------- 选目标 ---------- */
    const target = vsPickTarget(ctx, enemies);
    ctx.target = target;
    const tvel = vel[target.id] || { vx: 0, vy: 0, sp: 0 };

    /* ---------- 求弹道解 ---------- */
    const sol = vsGetSolution(ctx, target, tvel, memory);
    let plan = null, fireInfo = null;

    if (sol && sol.d < HIT - 0.6) {
      /* 用"转完这一帧之后的真实朝向"复算，避免 3° 转向误差导致擦边 */
      const err = api.angleDiff(sol.angle, me.angle);
      const post = api.normalizeAngle(me.angle + Math.sign(err) * Math.min(Math.abs(err), C.rotationSpeed * C.dt));
      const chk = vsEvalAngle(ctx, me.x, me.y, post, sol.pred, 170);

      let fire = false, aim = sol.angle, etaSec = sol.eta * C.dt;
      if (chk && chk.d < HIT - 0.6) {
        const esc = vsEscapeTime(ctx, target, chk);
        const ratio = esc.need / Math.max(etaSec - 0.05, 0.08);
        let pEsc = 0.22 + 0.68 * (ratio - 0.55) / 0.9;
        if (esc.cornered) pEsc = Math.max(pEsc, 0.9);
        if (tvel.sp < 22) pEsc = Math.max(pEsc, 0.9);       // 目标几乎不动 ⇒ 根本躲不开
        pEsc = Math.max(0.12, Math.min(1, pEsc));
        etaSec = chk.eta * C.dt;
        // 命中几何：飞行越久，预测误差越大（实测 0.25s≈7px / 0.5s≈18px / 1s≈46px）
        const pGeo = Math.max(0.05, Math.min(1, 1.32 - etaSec * 0.72));
        const good = pEsc * pGeo > 0.3 || etaSec < 0.3 || ctx.desperate;
        if (me.canFire && me.ammo >= 1 && good) fire = true;
        sol.p = pEsc * pGeo;
      }
      plan = { turnTo: aim, forward: false, backward: false };
      if (fire) plan.fire = true;
      fireInfo = fire ? { pred: sol.pred, target: target } : null;

      // 这一枪不划算 / 距离还远 → 压上去，进入"杀伤距离"（实测 50~60px 命中率最高）
      const dToT = api.distance(me, target);
      if ((!fire && etaSec > 0.55) || dToT > 105) {
        plan = vsApproach(ctx, target, enemies, memory);
      }
    } else {
      plan = vsApproach(ctx, target, enemies, memory);
    }

    /* ---------- 安全过滤：计划会不会被打中 ---------- */
    if (threats.length) {
      const res = vsFindSafe(ctx, threats, enemies, plan, null);
      if (res) {
        const act = res.act;
        // 躲弹时如果枪口还在目标方向，且这一枪依然成立 → 顺手开火
        if (fireInfo && res.keepAim && me.canFire) {
          const post = vsPostAngle(ctx, act, me.angle);
          const chk = vsEvalAngle(ctx, me.x, me.y, post, fireInfo.pred, 170);
          if (chk && chk.d < HIT - 0.6) act.fire = true;
        }
        return act;
      }
    }
    return plan;
  }
});

/* ======================= 目标选择 ======================= */
function vsPickTarget(ctx, enemies) {
  const me = ctx.me, api = ctx.api, C = ctx.C;
  let best = null, bestScore = -1e9;
  for (const e of enemies) {
    const d = api.distance(me, e);
    let s = 40;
    const toMe = api.angleTo(e, me);
    const facing = Math.abs(api.angleDiff(toMe, e.angle));
    if (facing < 0.7) s += 55 * (1 - facing / 0.7);          // 正对着我的威胁优先
    s += (250 - Math.min(d, 250)) * 0.22;
    if (d < 55) s -= 18;
    s += (C.magazine - e.ammo) * 5;                          // 弹少的是软柿子
    if (api.lineClear(me.x, me.y, e.x, e.y, C.bulletRadius)) s += 30;
    for (let i = 0; i < enemies.length; i++) {
      const o = enemies[i];
      if (o === e) continue;
      if (Math.abs(api.angleDiff(api.angleTo(o, e), o.angle)) < 0.55) { s += 16; break; }
    }
    if (s > bestScore) { bestScore = s; best = e; }
  }
  return best;
}

/* ======================= 弹道求解 =======================
   · 直接拦截角：每帧都重新算（最新鲜、最准）——在预测轨迹上找"子弹刚好追上"的时间点
   · 反弹解：只在直连打不通时才做全向扫描，并缓存复用
   ========================================================= */
function vsGetSolution(ctx, target, tvel, memory) {
  const api = ctx.api, C = ctx.C, me = ctx.me;
  const PRED_N = 170;
  const pred = vsPredict(ctx, target, tvel, PRED_N);
  let best = null;

  /* --- 直接拦截 --- */
  const direct = vsInterceptAngle(ctx, pred);
  if (direct !== null) {
    const r = vsEvalAngle(ctx, me.x, me.y, direct, pred, 175);
    if (r) best = { a: direct, r: r };
  }

  /* --- 反弹解：没有直连解时才扫描，扫描结果缓存 14 帧 --- */
  const needRic = !best || best.r.d > C.hitDistance + 2;
  if (needRic && (memory.ricTarget !== target.id || ctx.state.frame - memory.ricAt > 14)) {
    const scan = vsScanSolve(ctx, pred);
    memory.ricAt = ctx.state.frame;
    memory.ricTarget = target.id;
    memory.ric = scan ? { a: scan.a, r: scan.r } : null;
  }
  if (memory.ric) {
    const chk = vsEvalAngle(ctx, me.x, me.y, memory.ric.a, pred, 175);
    if (chk && (!best || chk.d < best.r.d - 0.5)) best = { a: memory.ric.a, r: chk };
  }

  if (!best) return null;
  memory.sol = {
    targetId: target.id, angle: best.a, d: best.r.d, eta: best.r.eta,
    vx: best.r.vx, vy: best.r.vy, pred: pred
  };
  return memory.sol;
}

/* 全向扫描 + 精修：找反弹/绕射解 */
function vsScanSolve(ctx, pred) {
  const api = ctx.api, me = ctx.me;
  const cands = [];
  const step = 7 * Math.PI / 180;
  const n = Math.round(2 * Math.PI / step);
  const base = ctx.memory.solveAng || 0;
  for (let i = 0; i < n; i++) {
    const a = api.normalizeAngle(base + i * step);
    const r = vsEvalAngle(ctx, me.x, me.y, a, pred, 100);
    if (r) cands.push({ a: a, r: r });
  }
  if (!cands.length) return null;
  cands.sort((p, q) => p.r.d - q.r.d);
  const fine = [];
  const take = Math.min(3, cands.length);
  for (let i = 0; i < take; i++) {
    const c0 = cands[i];
    let bestA = c0.a, bestR = c0.r;
    for (let k = -4; k <= 4; k++) {
      if (!k) continue;
      const a = api.normalizeAngle(c0.a + k * 0.9 * Math.PI / 180);
      const r = vsEvalAngle(ctx, me.x, me.y, a, pred, 160);
      if (r && r.d < bestR.d) { bestA = a; bestR = r; }
    }
    fine.push({ a: bestA, r: bestR });
  }
  fine.sort((p, q) => p.r.d - q.r.d);
  return fine[0];
}

/* 拦截角：在预测轨迹上找"子弹刚好追上目标"的时刻（考虑撞墙停） */
function vsInterceptAngle(ctx, pred) {
  const C = ctx.C, me = ctx.me;
  const sp = C.bulletSpeed;
  let prevF = 0;
  let d0x = pred.px[0] - me.x, d0y = pred.py[0] - me.y;
  let prevD = Math.sqrt(d0x * d0x + d0y * d0y);
  for (let k = 1; k < pred.px.length; k++) {
    const ddx = pred.px[k] - me.x, ddy = pred.py[k] - me.y;
    const d = Math.sqrt(ddx * ddx + ddy * ddy);
    const reach = sp * k * C.dt;
    if (d <= reach) {
      // 在 [k-1, k] 之间线性插值求交点
      const f0 = prevD - sp * prevF * C.dt, f1 = d - reach;
      let a = 0.5;
      if (Math.abs(f1 - f0) > 1e-6) a = Math.max(0, Math.min(1, f0 / (f0 - f1)));
      const tx = pred.px[k - 1] + (pred.px[k] - pred.px[k - 1]) * a;
      const ty = pred.py[k - 1] + (pred.py[k] - pred.py[k - 1]) * a;
      const ax = tx - me.x, ay = ty - me.y;
      if (ax === 0 && ay === 0) return null;
      return Math.atan2(ay, ax);
    }
    prevF = k; prevD = d;
  }
  return null;
}

/* 对手躲开这颗子弹需要多久（转角 + 横移），以及是否被墙角卡死 */
function vsEscapeTime(ctx, target, sol) {
  const imp = Math.atan2(sol.vy, sol.vx);
  const p1 = imp + Math.PI / 2, p2 = imp - Math.PI / 2;
  const free1 = !vsBlocked(ctx, target.x + Math.cos(p1) * 40, target.y + Math.sin(p1) * 40, ctx.TR);
  const free2 = !vsBlocked(ctx, target.x + Math.cos(p2) * 40, target.y + Math.sin(p2) * 40, ctx.TR);
  let turn = Infinity;
  if (free1) turn = Math.min(turn, Math.abs(ctx.api.angleDiff(p1, target.angle)));
  if (free2) turn = Math.min(turn, Math.abs(ctx.api.angleDiff(p2, target.angle)));
  if (!isFinite(turn)) turn = Math.PI;
  return { need: 0.18 + turn / ctx.ROT, cornered: (!free1 && !free2) };
}

/* ======================= 安全机动搜索 ======================= */
/* 若原计划会被命中 → 找一个安全动作（尽量保留枪口朝向与射界） */
function vsFindSafe(ctx, threats, others, plan, fireInfo) {
  const api = ctx.api, me = ctx.me;
  const LOOK = 68;
  const planTraj = plan ? vsSimMove(ctx, me.x, me.y, me.angle, plan, LOOK, others) : null;
  if (planTraj && !vsTrajHit(ctx, planTraj, threats)) return null;   // 计划安全

  const cands = [];
  const base = me.angle;
  const aimAng = (plan && Number.isFinite(plan.turnTo)) ? plan.turnTo : null;
  for (let i = 0; i < 16; i++) {
    const a = api.normalizeAngle(base + i * Math.PI / 8);
    cands.push({ turnTo: a, forward: true });
    cands.push({ turnTo: api.normalizeAngle(a + Math.PI), backward: true });
  }
  if (aimAng !== null) {
    for (const mv of [{ forward: true }, { backward: true }, {}]) {
      cands.push({ turnTo: aimAng, forward: !!mv.forward, backward: !!mv.backward });
    }
  }
  cands.push({ forward: true });
  cands.push({ backward: true });
  cands.push({ left: true });
  cands.push({ right: true });

  const tgt = ctx.target;
  let best = null, bestScore = -1e9;
  for (const c of cands) {
    const traj = vsSimMove(ctx, me.x, me.y, me.angle, c, LOOK, others);
    let clear = 1e9, hitAt = -1;
    for (let i = 0; i < LOOK; i++) {
      const p = traj[i];
      for (let k = 0; k < threats.length; k++) {
        const q = threats[k].path[i];
        if (!q) continue;
        const dx = p.x - q.x, dy = p.y - q.y;
        const d = Math.sqrt(dx * dx + dy * dy);
        if (d < clear) clear = d;
        if (d < ctx.HIT + 2 && hitAt < 0) hitAt = i;
      }
    }
    let sc = Math.min(clear, 60);
    if (hitAt >= 0) sc = -500 + hitAt * 4;                    // 会被打中：重罚
    const end = traj[LOOK - 1];
    if (aimAng !== null) {
      sc -= Math.abs(api.angleDiff(aimAng, end.angle)) * 2.2;  // 别把枪口丢了
      if (tgt && api.lineClear(end.x, end.y, tgt.x, tgt.y, ctx.BR)) sc += 7;  // 保住射界
    }
    if (Math.hypot(end.x - me.x, end.y - me.y) < 5) sc -= 5;
    if (!best || sc > best.sc) best = { act: c, sc: sc, traj: traj };
  }
  if (!best) return { act: { backward: true }, keepAim: false };

  // 若选中的机动仍然把枪口对着目标，且这一枪依然成立 → 顺手一起开火
  let keepAim = false;
  if (aimAng !== null && Number.isFinite(best.act.turnTo)) {
    keepAim = Math.abs(api.angleDiff(aimAng, best.act.turnTo)) < 1e-6;
  }
  return { act: best.act, keepAim: keepAim };
}

/* 某个动作执行一帧后的朝向 */
function vsPostAngle(ctx, act, angle) {
  const api = ctx.api;
  if (Number.isFinite(act.turnTo)) {
    const d = api.angleDiff(act.turnTo, angle);
    return api.normalizeAngle(angle + Math.sign(d) * Math.min(Math.abs(d), ctx.ROT * ctx.DT));
  }
  if (act.right && !act.left) return api.normalizeAngle(angle + ctx.ROT * ctx.DT);
  if (act.left && !act.right) return api.normalizeAngle(angle - ctx.ROT * ctx.DT);
  return angle;
}

function vsTrajHit(ctx, traj, threats) {
  for (let i = 0; i < traj.length; i++) {
    const p = traj[i];
    for (let k = 0; k < threats.length; k++) {
      const q = threats[k].path[i];
      if (!q) continue;
      const dx = p.x - q.x, dy = p.y - q.y;
      if (dx * dx + dy * dy < (ctx.HIT + 1.5) * (ctx.HIT + 1.5)) return true;
    }
  }
  return false;
}

/* ======================= 绕位逼近 ======================= */
function vsApproach(ctx, target, others, memory) {
  const api = ctx.api, C = ctx.C, A = ctx.A, me = ctx.me, now = ctx.state.time;

  if (!memory.lastPos) memory.lastPos = { x: me.x, y: me.y, f: ctx.state.frame };
  const lp = memory.lastPos;
  if (ctx.state.frame - lp.f >= 18) {
    if (Math.hypot(me.x - lp.x, me.y - lp.y) < 4) memory.stuck = (memory.stuck || 0) + 1;
    else memory.stuck = 0;
    memory.lastPos = { x: me.x, y: me.y, f: ctx.state.frame };
  }
  if (memory.stuck >= 2) {
    memory.stuck = 0;
    return { turnTo: api.normalizeAngle(me.angle + (Math.random() < 0.5 ? 1 : -1) * 1.3), backward: true };
  }

  if (!memory.goal || now - memory.goalAt > 0.5 ||
      Math.hypot(memory.goal.tx - target.x, memory.goal.ty - target.y) > 70) {
    memory.goal = vsPickGoal(ctx, target);
    memory.goalAt = now;
  }
  const goal = memory.goal;
  if (!goal) return {};

  // 有射界就直接压上去（近身才有命中率）
  if (api.lineClear(me.x, me.y, target.x, target.y, C.bulletRadius)) {
    const dT = api.distance(me, target);
    if (dT > 52) {
      const want = api.angleTo(me, target);
      const off = Math.abs(api.angleDiff(want, me.angle));
      return { turnTo: want, forward: off < 0.5, backward: false };
    }
  }

  const path = api.findPath(me.x, me.y, goal.x, goal.y);
  let wp = { x: goal.x, y: goal.y };
  if (path && path.length) {
    const here = api.cellOf(me.x, me.y);
    wp = { x: (here.c + .5) * C.cell, y: (here.r + .5) * C.cell };
    for (let i = Math.min(3, path.length - 1); i >= 0; i--) {
      if (api.lineClear(me.x, me.y, path[i].x, path[i].y, C.tankRadius + 1.5)) { wp = path[i]; break; }
    }
  }
  const want = api.angleTo(me, wp);
  const off = Math.abs(api.angleDiff(want, me.angle));
  return { turnTo: want, forward: off < 0.45 && api.distance(me, wp) > 4, backward: false };
}

/* 选站位点：从"目标所在格"做 BFS，找有射界（lineClear）的格子
   —— 保证走过去就能开火；再按"站到目标背面 + 距离适中"排序 */
function vsPickGoal(ctx, target) {
  const api = ctx.api, C = ctx.C, A = ctx.A;
  const cols = A.cols, rows = A.rows;
  const maze = ctx.state.maze;
  const vw = maze ? maze.vWalls : null, hw = maze ? maze.hWalls : null;
  const tc = api.cellOf(target.x, target.y);
  const cands = [];

  if (vw && hw) {
    const seen = new Uint8Array(cols * rows);
    const qc = [tc.c], qr = [tc.r], qd = [0];
    seen[tc.c * rows + tc.r] = 1;
    let qi = 0, visited = 0;
    while (qi < qc.length && visited < 90) {
      const c = qc[qi], r = qr[qi], d = qd[qi]; qi++; visited++;
      const cx = (c + .5) * C.cell, cy = (r + .5) * C.cell;
      const dToT = Math.hypot(cx - target.x, cy - target.y);
      if (dToT > 30 && dToT < 260 && api.lineClear(cx, cy, target.x, target.y, C.bulletRadius)) {
        const ang = api.angleTo(target, { x: cx, y: cy });
        const behind = Math.abs(api.angleDiff(ang, target.angle));
        let s = behind * 16 - Math.abs(dToT - 68) * 0.32 - d * 2.5;
        cands.push({ x: cx, y: cy, tx: target.x, ty: target.y, s: s });
      }
      const nb = [];
      if (c > 0 && !vw[c][r]) nb.push(c - 1, r);
      if (c < cols - 1 && !vw[c + 1][r]) nb.push(c + 1, r);
      if (r > 0 && !hw[c][r]) nb.push(c, r - 1);
      if (r < rows - 1 && !hw[c][r + 1]) nb.push(c, r + 1);
      for (let k = 0; k < nb.length; k += 2) {
        const nc = nb[k], nr = nb[k + 1], id = nc * rows + nr;
        if (seen[id]) continue;
        seen[id] = 1; qc.push(nc); qr.push(nr); qd.push(d + 1);
      }
    }
  }

  if (!cands.length) {
    // 没有射界格，退而求其次：目标周围的格子
    const offs = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
    let best = null, bestScore = -1e9;
    for (const o of offs) {
      const c = tc.c + o[0], r = tc.r + o[1];
      if (c < 0 || r < 0 || c >= cols || r >= rows) continue;
      const cx = (c + .5) * C.cell, cy = (r + .5) * C.cell;
      if (vsBlocked(ctx, cx, cy, C.tankRadius + 2)) continue;
      const dToT = Math.hypot(cx - target.x, cy - target.y);
      if (dToT < 40) continue;
      const ang = api.angleTo(target, { x: cx, y: cy });
      const behind = Math.abs(api.angleDiff(ang, target.angle));
      const s = behind * 20 - Math.abs(dToT - 95) * 0.3;
      if (s > bestScore) { bestScore = s; best = { x: cx, y: cy, tx: target.x, ty: target.y, s: s }; }
    }
    if (best) return best;
    return { x: (tc.c + .5) * C.cell, y: (tc.r + .5) * C.cell, tx: target.x, ty: target.y, s: 0 };
  }

  cands.sort((p, q) => q.s - p.s);
  return cands[0];
}
