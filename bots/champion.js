/*
 * 「铁幕终结者」—— 兼容 2~6 人混战 / 1v1 的全能型坦克 AI
 *
 * 核心思路（每帧）：
 *   1. 感知   ：跟踪每个敌人的速度；把场上所有在途子弹按真实反弹物理推演；
 *               再把"枪口正对着我、随时会开火"的敌人推演成幽灵弹（提前预警）。
 *   2. 瞄准   ：对每个敌人做「预判 + 反弹」弹道求解（逐帧复刻引擎的弹道物理，亚帧级命中判定），
 *               带迟滞缓存，只有当前解失效才重新全角度扫描；多目标取命中时间最短者。
 *   3. 决策   ：有解 → 原地转向瞄准；无解 → 沿迷宫最短路逼近最近敌人（含卡墙脱困）。
 *   4. 保命   ：对"计划动作"做 1.1 秒前瞻仿真，若会被子弹/幽灵弹击中，
 *               就在 16 种候选动作（含两段式组合机动）里选出最安全且仍能保持瞄准的一个。
 *   5. 开火   ：对"最终动作执行后的新位置 + 新朝向"做命中校验（含防自杀），
 *               任何动作中只要刚好对准就开火；弹匣管理，避免无意义倾泻弹药。
 *   6. 残局   ：无敌人时只专注躲流弹，稳拿 1.5 秒缓冲分。
 */
registerBot({
  name: "铁幕终结者",

  onRoundStart(state, api, memory) {
    memory.vel = {};      // 敌人位置历史 -> 速度估计
    memory.sols = {};     // 每个敌人当前的射击解
    memory.lastSolve = {};
    memory.stuck = null;
    memory.unstuckUntil = 0;
  },

  decide(state, api, memory) {
    const me = state.me, C = api.constants;
    if (!me.alive) return {};

    const DT = C.dt, HIT = C.hitDistance, TR = C.tankRadius, BR = C.bulletRadius;
    const LOOK = 66;                  // 躲避前瞻帧数 (1.1s)
    const SOLVE_FRAMES = 240;         // 射击求解最长推演帧数 (4s)
    const frame = state.frame, now = state.time;
    const enemies = state.enemies || [];
    const D2R = Math.PI / 180;

    if (!memory.vel) { memory.vel = {}; memory.sols = {}; memory.lastSolve = {}; memory.unstuckUntil = 0; }

    /* ======================= 工具函数 ======================= */
    const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    const adiff = api.angleDiff;

    // 逐帧复刻引擎子弹物理，返回 {k} 命中 / {self:true} 自伤 / null
    const SUB = Math.max(3, Math.ceil(C.bulletSpeed * DT / 3));
    function simShot(from, ang, pred, thr, maxF, selfR) {
      const ca = Math.cos(ang), sa = Math.sin(ang), md = C.muzzleDistance;
      let x = from.x + ca * md, y = from.y + sa * md;
      if (api.blocked(x, y, BR)) return null;
      let vx = ca * C.bulletSpeed, vy = sa * C.bulletSpeed;
      const sdt = DT / SUB, thr2 = thr * thr, sr2 = selfR * selfR;
      const n = Math.min(maxF, pred.x.length);
      for (let k = 0; k < n; k++) {
        const px = pred.x[k], py = pred.y[k];
        for (let s = 0; s < SUB; s++) {
          const nx = x + vx * sdt;
          if (api.blocked(nx, y, BR)) vx = -vx; else x = nx;
          const ny = y + vy * sdt;
          if (api.blocked(x, ny, BR)) vy = -vy; else y = ny;
          const dx = x - px, dy = y - py;
          if (dx * dx + dy * dy < thr2) return { k };
          const ex = x - from.x, ey = y - from.y;
          if (ex * ex + ey * ey < sr2) return { self: true, k };
        }
      }
      return null;
    }

    // 敌人未来位置预测：近期按当前速度匀速（遇墙停），之后假设停下
    const LEAD_FRAMES = 40;
    function makePred(e, n) {
      const v = memory.vel[e.id] || { vx: 0, vy: 0, s: 0 };
      const px = new Array(n), py = new Array(n);
      let x = e.x, y = e.y;
      const moving = v.s > 14;
      for (let k = 0; k < n; k++) {
        if (moving && k < LEAD_FRAMES) {
          const nx = x + v.vx * DT, ny = y + v.vy * DT;
          if (!api.blocked(nx, y, TR)) x = nx;
          if (!api.blocked(x, ny, TR)) y = ny;
        }
        px[k] = x; py[k] = y;
      }
      return { x: px, y: py };
    }

    // 全角度求解：分层加深（先近后远），粗扫 + 精修，返回窗口中心角
    function solve(from, pred) {
      const tiers = [{ n: 100, step: 4 }, { n: SOLVE_FRAMES, step: 5 }];
      for (const t of tiers) {
        const cands = [];
        const cnt = Math.round(360 / t.step), off = ((frame * 7) % 10) * .1 * t.step * D2R;
        for (let i = 0; i < cnt; i++) {
          const a = -Math.PI + off + i * t.step * D2R;
          const r = simShot(from, a, pred, HIT + 3.5, t.n, HIT - .5);
          if (r && !r.self) cands.push({ a, k: r.k });
        }
        if (!cands.length) continue;
        cands.sort((p, q) => p.k - q.k);
        const used = [];
        let best = null;
        const w = t.step * D2R * 1.15;
        for (const c of cands) {
          if (used.some(u => Math.abs(adiff(c.a, u)) < .14)) continue;
          used.push(c.a);
          if (used.length > 3) break;
          const valid = [];
          for (let da = -w; da <= w + 1e-9; da += .5 * D2R) {
            const a2 = c.a + da;
            const r = simShot(from, a2, pred, HIT - 1.4, t.n, HIT - .5);
            if (r && !r.self) valid.push({ a: a2, k: r.k });
          }
          if (!valid.length) continue;
          const mid = valid[valid.length >> 1];
          const sol = { angle: api.normalizeAngle(mid.a), k: mid.k, eta: mid.k * DT, width: valid.length };
          sol.score = sol.eta + (valid.length < 2 ? .35 : 0);
          if (!best || sol.score < best.score) best = sol;
        }
        if (best) return best;
      }
      return null;
    }

    /* ======================= 1. 敌人速度跟踪 ======================= */
    const seen = new Set();
    for (const e of enemies) {
      seen.add(e.id);
      const h = memory.vel[e.id] && memory.vel[e.id].hist || [];
      h.push({ f: frame, x: e.x, y: e.y });
      if (h.length > 8) h.shift();
      let vx = 0, vy = 0, s = 0;
      if (h.length >= 4) {
        const a = h[0], b = h[h.length - 1], df = (b.f - a.f) * DT;
        if (df > 0) { vx = (b.x - a.x) / df; vy = (b.y - a.y) / df; s = Math.hypot(vx, vy); }
      }
      memory.vel[e.id] = { hist: h, vx, vy, s };
    }
    for (const id of Object.keys(memory.vel)) if (!seen.has(id)) { delete memory.vel[id]; delete memory.sols[id]; }

    /* ======================= 2. 威胁推演（真子弹 + 幽灵弹） ======================= */
    const threats = [];   // { path:[{x,y,vx,vy}|null], ghost:bool }
    for (const b of state.bullets) {
      if (Math.hypot(b.x - me.x, b.y - me.y) > 210) continue;
      threats.push({ path: api.traceBullet(b, LOOK), ghost: false });
    }
    for (const e of enemies) {
      if (e.ammo <= 0 || e.cooldown > .3) continue;
      if (Math.hypot(e.x - me.x, e.y - me.y) > 420) continue;
      const g = api.bulletFrom(e, e.angle);
      if (api.blocked(g.x, g.y, BR)) continue;
      const tr = api.traceBullet(g, LOOK);
      const delay = Math.max(0, Math.ceil(e.cooldown / DT));
      let near = false;
      for (let i = 0; i < tr.length - delay; i++) if (Math.hypot(tr[i].x - me.x, tr[i].y - me.y) < HIT + 26) { near = true; break; }
      if (!near) continue;
      const path = new Array(LOOK).fill(null);
      for (let i = delay; i < LOOK; i++) path[i] = tr[i - delay];
      threats.push({ path, ghost: true });
    }

    // 对一个动作序列评估：首次被命中帧、幽灵命中帧、最小净空
    function evalTraj(sim) {
      let hit = Infinity, ghost = Infinity, clear = 99, hv = null;
      const lim = HIT + 2.4;
      for (let i = 0; i < sim.length; i++) {
        const sx = sim[i].x, sy = sim[i].y;
        for (const t of threats) {
          const q = t.path[i];
          if (!q) continue;
          const d = Math.hypot(sx - q.x, sy - q.y);
          if (d < clear) clear = d;
          if (d < lim) {
            if (t.ghost) { if (i < ghost) ghost = i; }
            else if (i < hit) { hit = i; hv = q; }
            if (t.ghost && i < hit && hv === null) hv = q;
          }
        }
      }
      return { hit, ghost, clear: clear - HIT, hv };
    }
    const GHOST_LIM = 46;
    const isSafe = r => r.hit === Infinity && r.ghost > GHOST_LIM;

    /* ======================= 3. 射击解（带迟滞缓存） ======================= */
    const targets = enemies.slice(0, 3);
    const preds = {};
    let solvesLeft = 1;
    for (const e of targets) {
      const pred = preds[e.id] = makePred(e, SOLVE_FRAMES);
      let s = memory.sols[e.id];
      if (s) {
        const r = simShot(me, s.angle, pred, HIT - .2, SOLVE_FRAMES, HIT - .5);
        if (r && !r.self) { s.k = r.k; s.eta = r.k * DT; } else s = null;
      }
      const since = frame - (memory.lastSolve[e.id] || -99);
      if ((!s && since >= 3 && solvesLeft > 0) || (s && since >= 40 && solvesLeft > 0 && s.eta > .6)) {
        const ns = solve(me, pred);
        memory.lastSolve[e.id] = frame; solvesLeft--;
        if (ns && (!s || ns.eta < s.eta - .3)) s = ns;
      }
      if (s) memory.sols[e.id] = s; else delete memory.sols[e.id];
    }
    // 弹药纪律：弹匣越空，越只打飞行时间短（对手来不及躲）的把握弹
    const maxEta = me.ammo >= 5 ? 2.2 : me.ammo >= 4 ? 1.7 : me.ammo >= 3 ? 1.3 : me.ammo >= 2 ? 1.0 : .7;
    let primary = null;
    for (const e of targets) {
      const s = memory.sols[e.id];
      if (s && s.eta <= maxEta && (!primary || s.eta < primary.sol.eta)) primary = { e, sol: s };
    }

    /* ======================= 4. 计划动作 ======================= */
    function pathMove(tgt) {
      const path = api.findPath(me.x, me.y, tgt.x, tgt.y);
      const here = api.cellOf(me.x, me.y);
      let target = tgt;
      if (path.length) {
        target = { x: (here.c + .5) * C.cell, y: (here.r + .5) * C.cell };
        for (let i = Math.min(3, path.length - 1); i >= 0; i--) {
          if (api.lineClear(me.x, me.y, path[i].x, path[i].y, TR + 1.5)) { target = path[i]; break; }
        }
      }
      const want = api.angleTo(me, target), off = Math.abs(adiff(want, me.angle));
      return { turnTo: want, forward: off < .5 && dist(me, target) > 3 };
    }

    let plan = {};
    let approachTarget = null;
    if (now < memory.unstuckUntil) {
      plan = { backward: true }; plan[memory.unstuckDir > 0 ? "right" : "left"] = true;
    } else if (primary) {
      plan = { turnTo: primary.sol.angle };
    } else if (enemies.length) {
      let bestLen = Infinity;
      for (const e of enemies) {
        const p = api.findPath(me.x, me.y, e.x, e.y);
        const len = p.length ? p.length : 0;
        if (len < bestLen) { bestLen = len; approachTarget = e; }
      }
      plan = pathMove(approachTarget);
      // 卡墙检测
      if (plan.forward) {
        if (!memory.stuck || frame - memory.stuck.f >= 24) {
          if (memory.stuck && dist(memory.stuck, me) < 3) { memory.unstuckUntil = now + .45; memory.unstuckDir = Math.random() < .5 ? 1 : -1; }
          memory.stuck = { x: me.x, y: me.y, f: frame };
        }
      } else memory.stuck = null;
    }

    /* ======================= 5. 安全过滤 + 机动搜索 ======================= */
    let final = plan;
    if (threats.length) {
      const base = api.simulateMove(me, plan, LOOK, enemies);
      const ev0 = evalTraj(base);
      if (!isSafe(ev0)) {
        const objAngle = primary ? primary.sol.angle : null;
        const MV = [{}, { forward: true }, { backward: true }];
        const TN = [{}, { left: true }, { right: true }];
        const cands = [];
        for (const m of MV) for (const t of TN) cands.push(Object.assign({}, m, t));
        if (objAngle !== null) for (const m of MV) cands.push(Object.assign({ turnTo: objAngle }, m));
        if (ev0.hv) {
          const ph = Math.atan2(ev0.hv.vy, ev0.hv.vx);
          for (const pa of [ph + Math.PI / 2, ph - Math.PI / 2]) {
            cands.push({ turnTo: pa, forward: true });
            cands.push({ turnTo: pa + Math.PI, backward: true });
          }
        }
        cands.push(plan);

        const score = (r, end, isPlan) => {
          let s = (r.hit === Infinity ? 100 : r.hit * .6) + (r.ghost === Infinity ? 24 : Math.min(r.ghost, 60) * .35) + Math.min(r.clear, 25) * .5;
          if (objAngle !== null) s -= Math.abs(adiff(objAngle, end.angle)) * 2;
          if (isPlan) s += 2;
          return s;
        };
        let best = null;
        for (const c of cands) {
          const sim = api.simulateMove(me, c, LOOK, enemies);
          const r = evalTraj(sim);
          const sc = score(r, sim[sim.length - 1], c === plan);
          if (!best || sc > best.sc) best = { act: c, sc, r };
        }
        // 仍不安全 → 两段式组合机动（前 K1 帧动作 A，之后动作 B）
        if (best.r.hit !== Infinity || best.r.clear < 2) {
          const K1 = 14;
          const t0 = typeof performance !== "undefined" ? performance.now() : 0;
          for (const a1 of cands) {
            if (t0 && performance.now() - t0 > 10) break;
            const s1 = api.simulateMove(me, a1, K1, enemies);
            const end1 = s1[s1.length - 1];
            if (!end1) continue;
            for (const a2 of cands) {
              const s2 = api.simulateMove(end1, a2, LOOK - K1, enemies);
              const sim = s1.concat(s2);
              const r = evalTraj(sim);
              const sc = score(r, sim[sim.length - 1], false) - .5;
              if (sc > best.sc) best = { act: a1, sc, r };
            }
          }
        }
        final = best.act;
      }
    }

    /* ======================= 6. 机会开火 ======================= */
    if (me.canFire && targets.length) {
      const s1 = api.simulateMove(me, final, 1, enemies)[0];
      if (s1) {
        const from = { x: s1.x, y: s1.y };
        let pick = null;
        for (const e of targets) {
          const pred = preds[e.id];
          const r = simShot(from, s1.angle, pred, HIT - .5, SOLVE_FRAMES, HIT - .5);
          if (r && !r.self && (!pick || r.k < pick.k)) pick = { e, k: r.k };
        }
        if (pick) {
          // 己方已有子弹会命中该目标则不再浪费弹药
          let covered = false;
          if (me.ammo <= 3) {
            const pred = preds[pick.e.id];
            for (const b of state.bullets) {
              if (b.owner !== "me") continue;
              const tr = api.traceBullet(b, 48);
              for (let i = 0; i < tr.length; i++) if (Math.hypot(tr[i].x - pred.x[i], tr[i].y - pred.y[i]) < HIT - 2) { covered = true; break; }
              if (covered) break;
            }
          }
          const eta = pick.k * DT;
          if (!covered && eta <= maxEta) final = Object.assign({}, final, { fire: true });
        }
      }
    }

    return final;
  }
});
