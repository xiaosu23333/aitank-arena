/* =====================================================================
 * 苍穹幽灵 (Phantom Ace) —— 高阶竞技坦克 AI
 * 兼容 1v1 单挑与 2~6 人自由混战，自适应所有迷宫尺寸 (6x4 / 8x6 / 5x8 / 10x7)
 *
 * 核心技术栈：
 *   1. 零分配本地物理内核：与引擎 100% 对齐的分步轴向反弹 + 扁平墙体网格 + 全源最短路预计算
 *   2. 90 帧 (1.5s) MPC 预测躲避 + 生命期感知 + 敌方炮口幽灵弹预判 + 防走廊死胡同双阶段脱困
 *   3. 多目标时空提前量 + 全角度粗精两级反弹狙击：最小化 (转向时间 + 飞行时间)，取命中窗口中心角
 *   4. 发射前精确推演“转向+移动后”真坐标与偏靶回弹自杀检测（防自毁、支持移动/躲避中抓机会反杀）
 *   5. 1v1 控距绕角压制 / 多人混战防夹击高出度选位 / 残局 1.5s 极限保命
 * ===================================================================== */
(function () {
  "use strict";

  const TAU = Math.PI * 2;
  const GRID_M = 28;
  const DODGE_H = 84;        // 1.4s 预测躲避视野
  const MAX_BULLETS = 48;    // 含真实子弹 + 敌方幽灵弹上限
  const COARSE_STEP_DEG = 3; // 120 射线全向扫描
  const FINE_STEP_DEG = 0.6; // 精扫步长

  function normAngle(a) {
    return ((a + Math.PI) % TAU + TAU) % TAU - Math.PI;
  }
  function angleDiff(target, current) {
    return normAngle(target - current);
  }
  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  /* ==================== 1. 本地物理与迷宫拓扑内核 ==================== */
  function buildEnv(state) {
    const C = state.constants;
    const A = state.arena;
    const COLS = A.cols, ROWS = A.rows, CELL = A.cell, WT = A.wallThickness;
    const FW = A.width, FH = A.height;
    const TR = C.tankRadius, BR = C.bulletRadius;
    const TSPD = C.tankSpeed, BSPD = C.bulletSpeed;
    const BACK_RATIO = C.backwardSpeed / C.tankSpeed;
    const ROT = C.rotationSpeed, DT = C.dt;
    const HIT_R = C.hitDistance;
    const MUZZLE_D = C.muzzleDistance;

    // 扁平化墙体矩形数组，供超高速碰撞检测
    const rawWalls = state.walls || [];
    const totalCells = COLS * ROWS;
    const wallGrid = new Array(totalCells);
    for (let c = 0; c < COLS; c++) {
      for (let r = 0; r < ROWS; r++) {
        const x0 = c * CELL - GRID_M, y0 = r * CELL - GRID_M;
        const x1 = (c + 1) * CELL + GRID_M, y1 = (r + 1) * CELL + GRID_M;
        const hits = [];
        for (let i = 0; i < rawWalls.length; i++) {
          const w = rawWalls[i].rect;
          if (w.x < x1 && w.x + w.w > x0 && w.y < y1 && w.y + w.h > y0) {
            hits.push(w.x, w.y, w.x + w.w, w.y + w.h);
          }
        }
        wallGrid[c * ROWS + r] = new Float64Array(hits);
      }
    }

    // 迷宫邻接图 + 出度 + 全源最短路径（N <= 70，仅耗时 ~0.04ms）
    const vWalls = state.maze.vWalls;
    const hWalls = state.maze.hWalls;
    const adj = new Array(totalCells);
    const deg = new Uint8Array(totalCells);
    const cellCX = new Float64Array(totalCells);
    const cellCY = new Float64Array(totalCells);
    for (let c = 0; c < COLS; c++) {
      for (let r = 0; r < ROWS; r++) {
        const idx = c * ROWS + r;
        cellCX[idx] = (c + 0.5) * CELL;
        cellCY[idx] = (r + 0.5) * CELL;
        const nb = [];
        if (c > 0 && !vWalls[c][r]) nb.push((c - 1) * ROWS + r);
        if (c < COLS - 1 && !vWalls[c + 1][r]) nb.push((c + 1) * ROWS + r);
        if (r > 0 && !hWalls[c][r]) nb.push(c * ROWS + r - 1);
        if (r < ROWS - 1 && !hWalls[c][r + 1]) nb.push(c * ROWS + r + 1);
        adj[idx] = nb;
        deg[idx] = nb.length;
      }
    }

    const apspDist = new Int16Array(totalCells * totalCells).fill(999);
    const apspNext = new Int16Array(totalCells * totalCells).fill(-1);
    const q = new Int16Array(totalCells);
    for (let s = 0; s < totalCells; s++) {
      const base = s * totalCells;
      apspDist[base + s] = 0;
      apspNext[base + s] = s;
      let head = 0, tail = 0;
      q[tail++] = s;
      while (head < tail) {
        const cur = q[head++];
        const dNext = apspDist[base + cur] + 1;
        const nb = adj[cur];
        for (let k = 0; k < nb.length; k++) {
          const nxt = nb[k];
          if (apspDist[base + nxt] > dNext) {
            apspDist[base + nxt] = dNext;
            apspNext[base + nxt] = cur === s ? nxt : apspNext[base + cur];
            q[tail++] = nxt;
          }
        }
      }
    }

    // 预分配复用缓冲，避免每帧 GC
    const bX = new Float64Array(MAX_BULLETS * DODGE_H);
    const bY = new Float64Array(MAX_BULLETS * DODGE_H);
    const bLen = new Int16Array(MAX_BULLETS);
    const bStart = new Int16Array(MAX_BULLETS); // 幽灵弹延迟发射帧
    const bPhantom = new Uint8Array(MAX_BULLETS);
    const bVx0 = new Float64Array(MAX_BULLETS);
    const bVy0 = new Float64Array(MAX_BULLETS);
    const bDangerX = new Float64Array(MAX_BULLETS);
    const bDangerY = new Float64Array(MAX_BULLETS);
    const bDangerVx = new Float64Array(MAX_BULLETS);
    const bDangerVy = new Float64Array(MAX_BULLETS);

    const simX = new Float64Array(DODGE_H);
    const simY = new Float64Array(DODGE_H);
    const simA = new Float64Array(DODGE_H);

    const bulletSubN = Math.max(3, Math.ceil(BSPD * DT / 3));
    const bulletDtSub = DT / bulletSubN;

    const env = {
      sig: `${COLS}x${ROWS}_${rawWalls.length}`,
      COLS, ROWS, CELL, WT, FW, FH, TR, BR, TSPD, BSPD, BACK_RATIO, ROT, DT,
      HIT_R, HIT_R2: HIT_R * HIT_R, MUZZLE_D,
      TANK_COL_R2: (TR * 2) * (TR * 2),
      MAX_TURN_STEP: ROT * DT,
      totalCells, wallGrid, adj, deg, cellCX, cellCY, apspDist, apspNext,
      bX, bY, bLen, bStart, bPhantom, bVx0, bVy0, bDangerX, bDangerY, bDangerVx, bDangerVy,
      simX, simY, simA,
      bulletSubN, bulletDtSub,
      bCount: 0
    };

    env.cellIdx = function (x, y) {
      let c = (x / CELL) | 0, r = (y / CELL) | 0;
      if (c < 0) c = 0; else if (c >= COLS) c = COLS - 1;
      if (r < 0) r = 0; else if (r >= ROWS) r = ROWS - 1;
      return c * ROWS + r;
    };

    env.blocked = function (x, y, r) {
      const m = r + WT * 0.5;
      if (!(x >= m && y >= m && x <= FW - m && y <= FH - m)) return true;
      let c = (x / CELL) | 0, rr = (y / CELL) | 0;
      if (c < 0) c = 0; else if (c >= COLS) c = COLS - 1;
      if (rr < 0) rr = 0; else if (rr >= ROWS) rr = ROWS - 1;
      const arr = wallGrid[c * ROWS + rr];
      for (let i = 0; i < arr.length; i += 4) {
        if (x + r > arr[i] && x - r < arr[i + 2] && y + r > arr[i + 1] && y - r < arr[i + 3]) return true;
      }
      return false;
    };

    env.lineClear = function (x1, y1, x2, y2, r) {
      const dx = x2 - x1, dy = y2 - y1;
      const dist = Math.hypot(dx, dy);
      const n = Math.max(1, Math.ceil(dist * 0.25));
      for (let i = 0; i <= n; i++) {
        const k = i / n;
        if (env.blocked(x1 + dx * k, y1 + dy * k, r)) return false;
      }
      return true;
    };

    env.tankBlocked = function (x, y, obsX, obsY, obsCount) {
      if (env.blocked(x, y, TR)) return true;
      const r2 = env.TANK_COL_R2;
      for (let i = 0; i < obsCount; i++) {
        const dx = obsX[i] - x, dy = obsY[i] - y;
        if (dx * dx + dy * dy < r2) return true;
      }
      return false;
    };

    env.turnStep = function (a, turnTo, left, right) {
      if (turnTo !== undefined) {
        const d = angleDiff(turnTo, a);
        const step = env.MAX_TURN_STEP;
        if (d > step) return normAngle(a + step);
        if (d < -step) return normAngle(a - step);
        return normAngle(a + d);
      }
      if (right && !left) return normAngle(a + env.MAX_TURN_STEP);
      if (left && !right) return normAngle(a - env.MAX_TURN_STEP);
      return a;
    };

    return env;
  }

  /* ==================== 2. 敌方速度与运动轨迹预测 ==================== */
  function updateEnemyTracks(state, env, memory) {
    if (!memory.tracks) memory.tracks = {};
    const tracks = memory.tracks;
    const now = state.time;
    const enemies = state.enemies || [];
    const aliveIds = new Set();

    const predicted = [];
    const PRED_F = 45; // 预测 0.75s

    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i];
      aliveIds.add(e.id);
      let tr = tracks[e.id];
      if (!tr || now - tr.t > 0.15) {
        tr = { x: e.x, y: e.y, a: e.angle, vx: 0, vy: 0, va: 0, spd: 0, t: now };
        tracks[e.id] = tr;
      } else {
        const dt = Math.max(env.DT, now - tr.t);
        const rawVx = (e.x - tr.x) / dt;
        const rawVy = (e.y - tr.y) / dt;
        const rawVa = angleDiff(e.angle, tr.a) / dt;
        // 低延迟 EMA 平滑
        tr.vx = tr.vx * 0.35 + rawVx * 0.65;
        tr.vy = tr.vy * 0.35 + rawVy * 0.65;
        tr.va = tr.va * 0.4 + rawVa * 0.6;
        tr.spd = Math.hypot(tr.vx, tr.vy);
        tr.x = e.x; tr.y = e.y; tr.a = e.angle; tr.t = now;
      }

      // 预测敌人未来 45 帧轨迹（带沿墙滑动与置信度衰减）
      const px = new Float64Array(PRED_F);
      const py = new Float64Array(PRED_F);
      let sx = e.x, sy = e.y;
      let svx = tr.vx, svy = tr.vy;
      // 过低速度按静止处理，减少抖动误导
      if (tr.spd < 10) { svx = 0; svy = 0; }
      for (let f = 0; f < PRED_F; f++) {
        const decay = f < 15 ? 0.992 : 0.962;
        svx *= decay;
        svy *= decay;
        const nx = sx + svx * env.DT;
        if (!env.blocked(nx, sy, env.TR)) sx = nx; else svx *= 0.2;
        const ny = sy + svy * env.DT;
        if (!env.blocked(sx, ny, env.TR)) sy = ny; else svy *= 0.2;
        px[f] = sx;
        py[f] = sy;
      }

      predicted.push({
        e,
        vx: tr.vx,
        vy: tr.vy,
        spd: tr.spd,
        px,
        py,
        predLen: PRED_F,
        cellIdx: env.cellIdx(e.x, e.y),
        threatLevel: 0
      });
    }

    for (const id of Object.keys(tracks)) {
      if (!aliveIds.has(id)) delete tracks[id];
    }
    return predicted;
  }

  /* ==================== 3. 子弹轨迹预计算 + 敌方幽灵弹预判 ==================== */
  function buildBulletGrid(state, env, predicted) {
    const bullets = state.bullets || [];
    const me = state.me;
    let count = 0;
    const H = DODGE_H;
    const subN = env.bulletSubN;
    const dtSub = env.bulletDtSub;
    const BR = env.BR;

    // 3a. 真实在途子弹（按真实 life 截断！）
    for (let i = 0; i < bullets.length && count < MAX_BULLETS; i++) {
      const b = bullets[i];
      // 远处子弹略过优化（1.4s 最多走 180px，放宽到 290px）
      const dx0 = b.x - me.x, dy0 = b.y - me.y;
      if (dx0 * dx0 + dy0 * dy0 > 310 * 310) continue;

      const maxF = Math.min(H, Math.ceil(b.life / env.DT));
      if (maxF <= 0) continue;

      const idx = count++;
      const base = idx * H;
      let bx = b.x, by = b.y, vx = b.vx, vy = b.vy;
      env.bStart[idx] = 0;
      env.bLen[idx] = maxF;
      env.bPhantom[idx] = 0;
      env.bVx0[idx] = vx;
      env.bVy0[idx] = vy;

      let minD2 = Infinity;
      let dVx = vx, dVy = vy, dX = bx, dY = by;
      for (let f = 0; f < maxF; f++) {
        for (let s = 0; s < subN; s++) {
          const nx = bx + vx * dtSub;
          if (env.blocked(nx, by, BR)) vx = -vx; else bx = nx;
          const ny = by + vy * dtSub;
          if (env.blocked(bx, ny, BR)) vy = -vy; else by = ny;
        }
        env.bX[base + f] = bx;
        env.bY[base + f] = by;
        const ddx = bx - me.x, ddy = by - me.y;
        const d2 = ddx * ddx + ddy * ddy;
        if (d2 < minD2) {
          minD2 = d2; dX = bx; dY = by; dVx = vx; dVy = vy;
        }
      }
      env.bDangerX[idx] = dX;
      env.bDangerY[idx] = dY;
      env.bDangerVx[idx] = dVx;
      env.bDangerVy[idx] = dVy;
    }

    const realCount = count;

    // 3b. 敌方炮口幽灵弹（预判即将开火的直射/近距反弹威胁）
    for (let i = 0; i < predicted.length && count < MAX_BULLETS; i++) {
      const p = predicted[i];
      const e = p.e;
      if (e.ammo <= 0 || e.cooldown > 0.16) continue;
      const dist = Math.hypot(e.x - me.x, e.y - me.y);
      if (dist > 260) continue;

      const bx0 = e.x + Math.cos(e.angle) * env.MUZZLE_D;
      const by0 = e.y + Math.sin(e.angle) * env.MUZZLE_D;
      if (env.blocked(bx0, by0, BR)) continue;

      const delayF = Math.max(1, Math.ceil(e.cooldown / env.DT));
      const maxF = Math.min(H, delayF + 64);
      let bx = bx0, by = by0;
      let vx = Math.cos(e.angle) * env.BSPD;
      let vy = Math.sin(e.angle) * env.BSPD;

      // 先测试这发假想子弹是否在 1.0s 内逼近我们
      let threatensMe = false;
      const tmpX = new Float64Array(maxF);
      const tmpY = new Float64Array(maxF);
      let dVx = vx, dVy = vy, minD2 = Infinity;
      for (let f = delayF; f < maxF; f++) {
        for (let s = 0; s < subN; s++) {
          const nx = bx + vx * dtSub;
          if (env.blocked(nx, by, BR)) vx = -vx; else bx = nx;
          const ny = by + vy * dtSub;
          if (env.blocked(bx, ny, BR)) vy = -vy; else by = ny;
        }
        tmpX[f] = bx;
        tmpY[f] = by;
        const ddx = bx - me.x, ddy = by - me.y;
        const d2 = ddx * ddx + ddy * ddy;
        if (d2 < minD2) { minD2 = d2; dVx = vx; dVy = vy; }
        if (d2 < (env.HIT_R + 18) * (env.HIT_R + 18)) threatensMe = true;
      }

      if (threatensMe) {
        p.threatLevel = 2;
        const idx = count++;
        const base = idx * H;
        env.bStart[idx] = delayF;
        env.bLen[idx] = maxF;
        env.bPhantom[idx] = 1;
        env.bVx0[idx] = Math.cos(e.angle) * env.BSPD;
        env.bVy0[idx] = Math.sin(e.angle) * env.BSPD;
        env.bDangerVx[idx] = dVx;
        env.bDangerVy[idx] = dVy;
        for (let f = delayF; f < maxF; f++) {
          env.bX[base + f] = tmpX[f];
          env.bY[base + f] = tmpY[f];
        }
      }
    }

    env.bCount = count;
    return realCount;
  }

  /* ==================== 4. 射线模拟与反弹自杀检测 ==================== */
  // 单射线精确推演：同时检测所有敌人的预测位与静止位 + 自身安全
  function traceShotRay(env, ox, oy, angle, predicted, maxFrames, checkMissSafety) {
    const cos = Math.cos(angle), sin = Math.sin(angle);
    let bx = ox + cos * env.MUZZLE_D;
    let by = oy + sin * env.MUZZLE_D;
    const BR = env.BR;
    if (env.blocked(bx, by, BR)) return null;

    let vx = cos * env.BSPD, vy = sin * env.BSPD;
    const subN = env.bulletSubN, dtSub = env.bulletDtSub;
    const hitR = env.HIT_R;
    const hitR2 = env.HIT_R2;
    const selfDangerR2 = (hitR + 2.5) * (hitR + 2.5);
    const selfWarnR2 = (hitR + 9) * (hitR + 9);

    const nTargets = predicted.length;
    let bounces = 0;
    let bestHit = null;
    let selfNearPenalty = 0;

    // 第一阶段：寻找最早命中（静态或预测）
    for (let f = 0; f < maxFrames; f++) {
      let bouncedThisFrame = false;
      for (let s = 0; s < subN; s++) {
        const nx = bx + vx * dtSub;
        if (env.blocked(nx, by, BR)) { vx = -vx; bouncedThisFrame = true; } else bx = nx;
        const ny = by + vy * dtSub;
        if (env.blocked(bx, ny, BR)) { vy = -vy; bouncedThisFrame = true; } else by = ny;

        // 绝不允许先打中自己！
        const sdx = ox - bx, sdy = oy - by;
        const sd2 = sdx * sdx + sdy * sdy;
        if (sd2 < selfDangerR2) {
          if (!bestHit) return null; // 未命中敌人就先自杀
          // 命中后若敌人躲开会回弹打自己
          if (f < 105) selfNearPenalty += (105 - f) * 0.04;
        } else if (f > 6 && f < 95 && sd2 < selfWarnR2) {
          selfNearPenalty += 0.015;
        }

        if (!bestHit) {
          for (let ti = 0; ti < nTargets; ti++) {
            const p = predicted[ti];
            const pf = f < p.predLen ? f : p.predLen - 1;
            // 同时判定预测轨迹点与当前静止点（静止点权重在目标低速时高，预测点在目标移动时高）
            const pdx = p.px[pf] - bx, pdy = p.py[pf] - by;
            const pd2 = pdx * pdx + pdy * pdy;
            const edx = p.e.x - bx, edy = p.e.y - by;
            const ed2 = edx * edx + edy * edy;

            const isMoving = p.spd > 18;
            if (isMoving) {
              // 移动目标优先打提前量；如果极近(<0.35s)静态点也算命中
              if (pd2 < hitR2) {
                bestHit = {
                  targetIdx: ti, targetId: p.e.id, eta: (f + 1) * env.DT,
                  frame: f + 1, bounces, centerDist: Math.sqrt(pd2),
                  isLead: true, angle
                };
              } else if (f < 22 && ed2 < (hitR - 1.5) * (hitR - 1.5)) {
                bestHit = {
                  targetIdx: ti, targetId: p.e.id, eta: (f + 1) * env.DT,
                  frame: f + 1, bounces, centerDist: Math.sqrt(ed2),
                  isLead: false, angle
                };
              }
            } else {
              // 静止/慢速目标：严格用真实位置
              if (ed2 < hitR2) {
                bestHit = {
                  targetIdx: ti, targetId: p.e.id, eta: (f + 1) * env.DT,
                  frame: f + 1, bounces, centerDist: Math.sqrt(ed2),
                  isLead: false, angle
                };
              }
            }
            if (bestHit) break;
          }
        }
      }
      if (bouncedThisFrame) bounces++;
      if (bestHit && (!checkMissSafety || f >= Math.min(maxFrames - 1, Math.max(bestHit.frame + 45, 95)))) {
        break;
      }
    }

    if (!bestHit) return null;
    // 如果偏靶回弹在 1.1s 内几乎必定撞自己且不是贴脸秒杀，拒绝该射击
    if (checkMissSafety && selfNearPenalty > 2.2 && bestHit.eta > 0.4) return null;
    bestHit.selfPenalty = selfNearPenalty;
    return bestHit;
  }

  // 严格安全验证：确认从 (ox, oy, angle) 开火绝不会先自杀，且在真实静态或提前量下能命中
  function verifyFireSafe(env, ox, oy, angle, predicted, allowMovingLead) {
    const cos = Math.cos(angle), sin = Math.sin(angle);
    let bx = ox + cos * env.MUZZLE_D;
    let by = oy + sin * env.MUZZLE_D;
    const BR = env.BR;
    if (env.blocked(bx, by, BR)) return null;

    let vx = cos * env.BSPD, vy = sin * env.BSPD;
    const subN = env.bulletSubN, dtSub = env.bulletDtSub;
    const hitR2 = env.HIT_R2;
    const selfKillR2 = (env.HIT_R + 2.0) * (env.HIT_R + 2.0);
    const maxF = 210;
    let hitInfo = null;
    let bounces = 0;

    for (let f = 0; f < maxF; f++) {
      let bFlag = false;
      for (let s = 0; s < subN; s++) {
        const nx = bx + vx * dtSub;
        if (env.blocked(nx, by, BR)) { vx = -vx; bFlag = true; } else bx = nx;
        const ny = by + vy * dtSub;
        if (env.blocked(bx, ny, BR)) { vy = -vy; bFlag = true; } else by = ny;

        const sdx = ox - bx, sdy = oy - by;
        const sd2 = sdx * sdx + sdy * sdy;
        if (sd2 < selfKillR2) {
          if (!hitInfo) return null; // 先打中自己 -> 绝对禁止！
          // 如果敌人躲开后 0.85s 内会反弹回打中自己，且当前不是极近必杀，则拒绝
          if (f < 52 && hitInfo.eta > 0.28) return null;
        }

        if (!hitInfo) {
          for (let ti = 0; ti < predicted.length; ti++) {
            const p = predicted[ti];
            const pf = f < p.predLen ? f : p.predLen - 1;
            const edx = p.e.x - bx, edy = p.e.y - by;
            const ed2 = edx * edx + edy * edy;
            if (ed2 < hitR2) {
              hitInfo = { targetIdx: ti, eta: (f + 1) * env.DT, bounces, isLead: false };
              break;
            }
            if (allowMovingLead && p.spd > 18) {
              const pdx = p.px[pf] - bx, pdy = p.py[pf] - by;
              if (pdx * pdx + pdy * pdy < (env.HIT_R - 1.2) * (env.HIT_R - 1.2)) {
                hitInfo = { targetIdx: ti, eta: (f + 1) * env.DT, bounces, isLead: true };
                break;
              }
            }
          }
        }
      }
      if (bFlag) bounces++;
      if (hitInfo && f >= Math.max(hitInfo.eta / env.DT + 35, 60)) break;
    }
    return hitInfo;
  }

  /* ==================== 5. 多目标智能寻弹道（全向粗精两级扫描） ==================== */
  function scoreShot(hit, me, env, predicted, isFFA) {
    const p = predicted[hit.targetIdx];
    const e = p.e;
    const turnTime = Math.abs(angleDiff(hit.angle, me.angle)) / env.ROT;
    const totalTime = turnTime + hit.eta;

    // 基础耗时越小越好
    let sc = 100 - totalTime * 22;
    // 弹跳越少越稳（直射最高优先级）
    sc -= hit.bounces * (isFFA ? 7.5 : 5.5);
    // 命中靶心加分
    sc += (env.HIT_R - hit.centerDist) * 0.45;
    // 命中窗口宽度（精扫后附加）
    if (hit.windowDeg) sc += Math.min(12, hit.windowDeg) * 1.1;
    // 移动目标提前量加分
    if (hit.isLead) sc += 3.0;
    // 回弹靠近自己惩罚
    sc -= (hit.selfPenalty || 0) * 8.0;
    // 敌人在死胡同(出度1)极易命中
    if (env.deg[p.cellIdx] === 1) sc += 6.0;
    // 敌人正在威胁我们 -> 优先反杀
    if (p.threatLevel > 0) sc += 7.0;
    // 敌人背对我们 -> 偷袭加分
    const angEnemyToMe = Math.atan2(me.y - e.y, me.x - e.x);
    const enemyFaceDiff = Math.abs(angleDiff(angEnemyToMe, e.angle));
    if (enemyFaceDiff > 1.3) sc += 3.5;
    // 距离近的敌人优先解决
    const dist = Math.hypot(e.x - me.x, e.y - me.y);
    if (dist < 140) sc += 5.0;

    return sc;
  }

  function findBestShot(state, env, predicted, memory) {
    if (!predicted.length) return null;
    const me = state.me;
    const isFFA = predicted.length >= 2;
    const maxFrames = isFFA ? 185 : 225;

    // 计算每个敌人的直射与一阶提前量角
    const fastAngles = [];
    fastAngles.push(me.angle);
    if (memory.lastAimAngle !== undefined) {
      fastAngles.push(memory.lastAimAngle);
      fastAngles.push(normAngle(memory.lastAimAngle + 0.025));
      fastAngles.push(normAngle(memory.lastAimAngle - 0.025));
    }
    for (let i = 0; i < predicted.length; i++) {
      const p = predicted[i];
      const e = p.e;
      const directA = Math.atan2(e.y - me.y, e.x - me.x);
      fastAngles.push(directA);
      if (p.spd > 14) {
        // 迭代 2 次求直射提前量交点
        const d0 = Math.hypot(e.x - me.x, e.y - me.y);
        const t1 = Math.min(0.65, d0 / env.BSPD);
        const f1 = Math.min(p.predLen - 1, Math.max(0, Math.round(t1 / env.DT)));
        const lx = p.px[f1], ly = p.py[f1];
        fastAngles.push(Math.atan2(ly - me.y, lx - me.x));
      }
    }

    let best = null;
    let bestScore = -1e9;

    // 5a. 每帧必扫的快速角（直射 + 提前量 + 炮口当前角 + 上帧瞄准角）
    for (let i = 0; i < fastAngles.length; i++) {
      const a = fastAngles[i];
      const h = traceShotRay(env, me.x, me.y, a, predicted, maxFrames, true);
      if (h) {
        const sc = scoreShot(h, me, env, predicted, isFFA);
        if (sc > bestScore) { bestScore = sc; best = h; }
      }
    }

    // 如果已经找到极快直射必杀 (eta < 0.85s 且 0 反弹)，直接跳过全向扫描省算力！
    if (best && best.bounces === 0 && best.eta < 0.85) {
      best.score = bestScore;
      memory.lastAimAngle = best.angle;
      return best;
    }

    // 5b. 周期性全向粗精两级反弹扫描（每 4 帧或缓存过期/无解时执行）
    const needFullScan =
      !memory.scanCache ||
      state.frame - memory.scanCache.frame >= 4 ||
      Math.hypot(me.x - memory.scanCache.mx, me.y - memory.scanCache.my) > 10 ||
      !memory.scanCache.best;

    if (needFullScan) {
      const hits = [];
      const stepRad = (COARSE_STEP_DEG * Math.PI) / 180;
      const steps = Math.round(360 / COARSE_STEP_DEG);
      for (let k = 0; k < steps; k++) {
        const a = normAngle(k * stepRad);
        const h = traceShotRay(env, me.x, me.y, a, predicted, maxFrames, false);
        if (h) {
          h.score = scoreShot(h, me, env, predicted, isFFA);
          hits.push(h);
        }
      }

      // 将相邻命中射线聚类成角度区间，找最稳的 Top 3 区间做 0.6° 精细中心定位
      let scanBest = null;
      let scanBestScore = -1e9;
      if (hits.length > 0) {
        hits.sort((a, b) => b.score - a.score);
        const seeds = [];
        for (let i = 0; i < hits.length && seeds.length < 3; i++) {
          const cand = hits[i];
          let dup = false;
          for (let j = 0; j < seeds.length; j++) {
            if (Math.abs(angleDiff(cand.angle, seeds[j].angle)) < 0.14) { dup = true; break; }
          }
          if (!dup) seeds.push(cand);
        }

        const fineRad = (FINE_STEP_DEG * Math.PI) / 180;
        for (let si = 0; si < seeds.length; si++) {
          const seed = seeds[si];
          const fineHits = [];
          for (let k = -5; k <= 5; k++) {
            const a = normAngle(seed.angle + k * fineRad);
            const h = traceShotRay(env, me.x, me.y, a, predicted, maxFrames, true);
            if (h && h.targetId === seed.targetId && Math.abs(h.bounces - seed.bounces) <= 1) {
              fineHits.push(h);
            }
          }
          if (fineHits.length > 0) {
            // 取命中窗口的中位数角（最抗抖动、最远离墙角擦边！）
            const mid = fineHits[(fineHits.length / 2) | 0];
            mid.windowDeg = fineHits.length * FINE_STEP_DEG;
            const sc = scoreShot(mid, me, env, predicted, isFFA);
            if (sc > scanBestScore) { scanBestScore = sc; scanBest = mid; scanBest.score = sc; }
          }
        }
      }

      memory.scanCache = { frame: state.frame, mx: me.x, my: me.y, best: scanBest };
    }

    const cached = memory.scanCache.best;
    if (cached) {
      // 对缓存角实时复核一次
      const recheck = traceShotRay(env, me.x, me.y, cached.angle, predicted, maxFrames, true);
      if (recheck) {
        recheck.windowDeg = cached.windowDeg || 1.2;
        const sc = scoreShot(recheck, me, env, predicted, isFFA);
        if (sc > bestScore) { bestScore = sc; best = recheck; }
      }
    }

    if (best) {
      best.score = bestScore;
      memory.lastAimAngle = best.angle;
    }
    return best;
  }

  /* ==================== 6. 战术选位与路径导航 ==================== */
  function computeTacticalGoal(state, env, predicted, memory) {
    const me = state.me;
    const myCell = env.cellIdx(me.x, me.y);
    const N = env.totalCells;

    // 统计各格子在未来 1.2s 内的子弹密度（避开弹幕重灾区）
    const cellBullets = new Float32Array(N);
    const H = DODGE_H;
    for (let bi = 0; bi < env.bCount; bi++) {
      if (env.bPhantom[bi]) continue;
      const base = bi * H;
      const len = Math.min(env.bLen[bi], 72);
      for (let f = 0; f < len; f += 6) {
        const ci = env.cellIdx(env.bX[base + f], env.bY[base + f]);
        cellBullets[ci] += 1.0 / (1 + f * 0.04);
      }
    }

    // 残局 1.5s 缓冲期（无存活敌人）：去最安全开阔的格子中心躲流弹
    if (!predicted.length) {
      let bestCell = myCell, bestSc = -1e9;
      for (let ci = 0; ci < N; ci++) {
        const dMe = env.apspDist[myCell * N + ci];
        if (dMe > 2) continue;
        const sc = env.deg[ci] * 6 - cellBullets[ci] * 25 - dMe * 3;
        if (sc > bestSc) { bestSc = sc; bestCell = ci; }
      }
      return { x: env.cellCX[bestCell], y: env.cellCY[bestCell], cellIdx: bestCell };
    }

    const isFFA = predicted.length >= 2;
    const nearest = predicted[0];

    // 1v1 模式：精准控距 + 主动压迫 + 规避死胡同
    if (!isFFA) {
      const e = nearest.e;
      const eCell = nearest.cellIdx;
      const mDist = env.apspDist[myCell * N + eCell];

      // 距离远（>=3 格）：直接沿最短路逼近
      if (mDist >= 3) {
        return { x: e.x, y: e.y, cellIdx: eCell };
      }

      // 中近距离：挑选 1~2 格内的最佳战术格（高出度、远离弹幕、距离敌人 1~2 格便于绕角反弹狙击）
      let bestCell = myCell, bestSc = -1e9;
      for (let ci = 0; ci < N; ci++) {
        const dMe = env.apspDist[myCell * N + ci];
        if (dMe > 2) continue;
        const dEn = env.apspDist[ci * N + eCell];
        let sc = 0;
        // 理想距离 1~2 格（能快速卡角反弹压制，又不会贴脸送命）
        if (dEn === 1) sc += 14;
        else if (dEn === 2) sc += 16;
        else if (dEn === 0) sc += (me.canFire && me.ammo >= 2) ? 8 : -10;
        else sc += 10 - dEn * 3;

        // 绝不钻死胡同
        if (env.deg[ci] === 1) sc -= 18;
        else sc += env.deg[ci] * 4.5;

        // 避开弹幕密集格
        sc -= cellBullets[ci] * 14;
        // 轻微连贯性奖励，避免来回抽搐
        if (memory.goalCell === ci) sc += 3.5;
        sc -= dMe * 2.2;

        if (sc > bestSc) { bestSc = sc; bestCell = ci; }
      }
      memory.goalCell = bestCell;
      return { x: env.cellCX[bestCell], y: env.cellCY[bestCell], cellIdx: bestCell };
    }

    // 3~6 人多人混战：防夹击、远离弹幕交叉点、保持 2~3 格游走偷袭优势位
    let bestCell = myCell, bestSc = -1e9;
    for (let ci = 0; ci < N; ci++) {
      const dMe = env.apspDist[myCell * N + ci];
      if (dMe > 3) continue;

      let minEnD = 999, secondEnD = 999;
      for (let i = 0; i < predicted.length; i++) {
        const d = env.apspDist[ci * N + predicted[i].cellIdx];
        if (d < minEnD) { secondEnD = minEnD; minEnD = d; }
        else if (d < secondEnD) secondEnD = d;
      }

      let sc = 0;
      // 理想距最近敌人 2~3 格，既能抓反弹偷袭又避开贴脸混战
      if (minEnD === 2) sc += 18;
      else if (minEnD === 3) sc += 16;
      else if (minEnD === 1) sc -= 6;
      else if (minEnD === 0) sc -= 22;
      else sc += 12 - (minEnD - 3) * 3.5;

      // 强烈惩罚被两个敌人同时贴身夹击的格子
      if (secondEnD <= 2) sc -= 16;
      else if (secondEnD === 3) sc -= 4;

      // 高出度路口极其保命，死胡同重罚
      if (env.deg[ci] === 1) sc -= 26;
      else if (env.deg[ci] === 2) sc += 4;
      else sc += env.deg[ci] * 6.5;

      // 弹幕密度惩罚
      sc -= cellBullets[ci] * 18;
      // 目标连贯性防抖
      if (memory.goalCell === ci) sc += 4.5;
      sc -= dMe * 2.5;

      if (sc > bestSc) { bestSc = sc; bestCell = ci; }
    }
    memory.goalCell = bestCell;
    return { x: env.cellCX[bestCell], y: env.cellCY[bestCell], cellIdx: bestCell };
  }

  // 根据全源最短路 + 视线拉直（corner cutting）计算平滑导航点
  function getNavWaypoint(me, env, goal) {
    const myCell = env.cellIdx(me.x, me.y);
    const gCell = goal.cellIdx;
    if (myCell === gCell) return { x: goal.x, y: goal.y };

    const N = env.totalCells;
    const hops = [];
    let cur = myCell;
    for (let step = 0; step < 4 && cur !== gCell; step++) {
      const nxt = env.apspNext[cur * N + gCell];
      if (nxt < 0 || nxt === cur) break;
      hops.push(nxt);
      cur = nxt;
    }

    // 尝试直接拉直线到最远无遮挡路径点
    const pad = env.TR + 1.5;
    for (let i = hops.length - 1; i >= 0; i--) {
      const hx = env.cellCX[hops[i]], hy = env.cellCY[hops[i]];
      if (env.lineClear(me.x, me.y, hx, hy, pad)) {
        return { x: hx, y: hy };
      }
    }
    // 否则先对齐当前格中心防卡墙角
    return { x: env.cellCX[myCell], y: env.cellCY[myCell] };
  }

  /* ==================== 7. 统一 MPC 安全评估与动作决策 ==================== */
  // 支持单阶段动作以及“先转向对齐再加速”的双阶段连续策略推演
  function evaluateCandidate(me, env, cand, obsX, obsY, obsCount, realBulletCount) {
    const H = DODGE_H;
    let x = me.x, y = me.y, a = me.angle;
    const hitR = env.HIT_R;
    const SAFE_PAD = 11.0;

    let hitFrame = 9999;
    let minRealClear = 9999;
    let realRisk = 0;
    let phantomRisk = 0;

    const hasDirDrive = cand.dirDrive !== undefined;
    const dirTarget = cand.dirDrive;
    const dirReverse = !!cand.dirReverse;
    const dirTol = cand.dirTol ?? 0.58;

    const simX = env.simX, simY = env.simY, simA = env.simA;
    let f0ActForward = false, f0ActBackward = false;

    for (let f = 0; f < H; f++) {
      let fwd = false, bwd = false;
      if (hasDirDrive) {
        const wantA = dirReverse ? normAngle(dirTarget + Math.PI) : dirTarget;
        a = env.turnStep(a, wantA, false, false);
        const aligned = Math.abs(angleDiff(wantA, a)) < dirTol;
        if (aligned) {
          if (dirReverse) bwd = true; else fwd = true;
        }
      } else {
        a = env.turnStep(a, cand.turnTo, cand.left, cand.right);
        fwd = !!cand.forward;
        bwd = !!cand.backward;
      }

      if (f === 0) { f0ActForward = fwd; f0ActBackward = bwd; }

      const d = fwd && !bwd ? 1 : bwd && !fwd ? -env.BACK_RATIO : 0;
      if (d !== 0) {
        const spd = env.TSPD * d * env.DT;
        const nx = x + Math.cos(a) * spd;
        if (!env.tankBlocked(nx, y, obsX, obsY, obsCount)) x = nx;
        const ny = y + Math.sin(a) * spd;
        if (!env.tankBlocked(x, ny, obsX, obsY, obsCount)) y = ny;
      }

      simX[f] = x; simY[f] = y; simA[f] = a;

      // 检查所有真实子弹与幽灵弹
      for (let bi = 0; bi < env.bCount; bi++) {
        if (f < env.bStart[bi] || f >= env.bLen[bi]) continue;
        const base = bi * H + f;
        const dx = x - env.bX[base], dy = y - env.bY[base];
        const dist = Math.hypot(dx, dy);
        const clear = dist - hitR;

        if (env.bPhantom[bi]) {
          if (clear < 9.0) {
            const pen = (9.0 - clear);
            phantomRisk += (pen * pen) / (1 + f * 0.06);
          }
        } else {
          if (clear < minRealClear) minRealClear = clear;
          if (clear < 1.8 && hitFrame === 9999) hitFrame = f;
          if (clear < SAFE_PAD) {
            const pen = SAFE_PAD - clear;
            // 越早撞到的风险权重呈指数级上升
            const w = f < 24 ? 3.2 : f < 48 ? 1.5 : 0.6;
            realRisk += w * pen * pen / (1 + f * 0.035);
          }
        }
      }
    }

    // 终点位置地形加分：不要为了躲弹钻进贴墙死角
    const endX = simX[35], endY = simY[35];
    const endCell = env.cellIdx(endX, endY);
    const movedDist = Math.hypot(simX[24] - me.x, simY[24] - me.y);

    // 把第 0 帧的真实输出动作组装出来
    const outAct = {};
    if (hasDirDrive) {
      outAct.turnTo = dirReverse ? normAngle(dirTarget + Math.PI) : dirTarget;
      outAct.forward = f0ActForward;
      outAct.backward = f0ActBackward;
    } else {
      if (cand.turnTo !== undefined) outAct.turnTo = cand.turnTo;
      else {
        if (cand.left) outAct.left = true;
        if (cand.right) outAct.right = true;
      }
      if (cand.forward) outAct.forward = true;
      if (cand.backward) outAct.backward = true;
    }

    return {
      cand,
      outAct,
      hitFrame,
      minRealClear,
      realRisk,
      phantomRisk,
      endX, endY, endCell,
      endXFull: simX[H - 1], endYFull: simY[H - 1],
      f0X: simX[0], f0Y: simY[0], f0A: simA[0],
      movedDist
    };
  }

  /* ==================== 8. 主决策入口 ==================== */
  registerBot({
    name: "苍穹幽灵",

    onRoundStart(state, api, memory) {
      memory.env = buildEnv(state);
      memory.tracks = {};
      memory.scanCache = null;
      memory.goalCell = -1;
      memory.lastShotTime = -9;
      memory.lastShotAngle = null;
      memory.lastAimAngle = undefined;
    },

    decide(state, api, memory) {
      const me = state.me;
      if (!me || !me.alive) return {};

      const sig = `${state.arena.cols}x${state.arena.rows}_${(state.walls || []).length}`;
      if (!memory.env || memory.env.sig !== sig) {
        memory.env = buildEnv(state);
      }
      const env = memory.env;
      const now = state.time;

      // 1. 更新敌人速度与轨迹预测
      const predicted = updateEnemyTracks(state, env, memory);

      // 障碍坦克坐标平铺数组
      const obsCount = predicted.length;
      const obsX = new Float64Array(obsCount);
      const obsY = new Float64Array(obsCount);
      for (let i = 0; i < obsCount; i++) {
        obsX[i] = predicted[i].e.x;
        obsY[i] = predicted[i].e.y;
      }

      // 2. 预计算所有在途子弹 + 敌方炮口幽灵弹轨迹
      const realBulletCount = buildBulletGrid(state, env, predicted);

      // 3. 寻找最优狙击/反弹弹道
      const bestShot = findBestShot(state, env, predicted, memory);

      // 4. 战术选位与导航点
      const goal = computeTacticalGoal(state, env, predicted, memory);
      const wp = getNavWaypoint(me, env, goal);
      const wpAngle = Math.atan2(wp.y - me.y, wp.x - me.x);
      const wpDist = Math.hypot(wp.x - me.x, wp.y - me.y);

      // 5. 生成丰富的候选机动策略
      const cands = [
        { tag: "idle" },
        { tag: "F", forward: true },
        { tag: "B", backward: true },
        { tag: "FL", forward: true, left: true },
        { tag: "FR", forward: true, right: true },
        { tag: "BL", backward: true, left: true },
        { tag: "BR", backward: true, right: true }
      ];

      // 导航候选（正向 + 倒车，如果目标就在身后近处倒车更快！）
      if (wpDist > 6) {
        cands.push({ tag: "navF", dirDrive: wpAngle, dirReverse: false, dirTol: 0.48, isNav: true });
        if (Math.abs(angleDiff(normAngle(wpAngle + Math.PI), me.angle)) < 0.95 && wpDist < 95) {
          cands.push({ tag: "navB", dirDrive: wpAngle, dirReverse: true, dirTol: 0.48, isNav: true });
        }
      }

      // 瞄准候选：原地快转瞄准 / 边前进边瞄准 / 边后撤边瞄准！
      if (bestShot) {
        cands.push({ tag: "aim", turnTo: bestShot.angle, isAim: true });
        cands.push({ tag: "aimF", turnTo: bestShot.angle, forward: true, isAim: true });
        cands.push({ tag: "aimB", turnTo: bestShot.angle, backward: true, isAim: true });
      }

      // 检测是否存在紧迫子弹威胁：若有，追加垂直于子弹方向 + 通向相邻开放格的脱困候选
      let urgentThreat = false;
      const myCell = env.cellIdx(me.x, me.y);
      if (env.bCount > 0) {
        // 找出距离我当前位置最近、最早到达的 2 发危险子弹，生成精准垂直闪避角
        let topIdx1 = -1, topD1 = 999, topIdx2 = -1, topD2 = 999;
        const H = DODGE_H;
        for (let bi = 0; bi < env.bCount; bi++) {
          const base = bi * H;
          const len = env.bLen[bi];
          const start = env.bStart[bi];
          let minD = 999;
          for (let f = start; f < len; f += 2) {
            const d = Math.hypot(env.bX[base + f] - me.x, env.bY[base + f] - me.y) - env.HIT_R;
            if (d < minD) minD = d;
          }
          if (minD < 14) {
            if (!env.bPhantom[bi]) urgentThreat = true;
            if (minD < topD1) { topD2 = topD1; topIdx2 = topIdx1; topD1 = minD; topIdx1 = bi; }
            else if (minD < topD2) { topD2 = minD; topIdx2 = bi; }
          }
        }

        const addPerp = bi => {
          if (bi < 0) return;
          const ba = Math.atan2(env.bDangerVy[bi], env.bDangerVx[bi]);
          const p1 = normAngle(ba + Math.PI * 0.5);
          const p2 = normAngle(ba - Math.PI * 0.5);
          cands.push({ tag: "perp1F", dirDrive: p1, dirReverse: false, dirTol: 0.65 });
          cands.push({ tag: "perp2F", dirDrive: p2, dirReverse: false, dirTol: 0.65 });
          cands.push({ tag: "perp1B", dirDrive: p1, dirReverse: true, dirTol: 0.65 });
          cands.push({ tag: "perp2B", dirDrive: p2, dirReverse: true, dirTol: 0.65 });
        };
        addPerp(topIdx1);
        addPerp(topIdx2);

        // 追加通往相邻迷宫格出口的“转弯+穿门”脱困机动（专克走廊追尾弹！）
        if (urgentThreat || topIdx1 >= 0) {
          const nb = env.adj[myCell];
          for (let k = 0; k < nb.length; k++) {
            const ni = nb[k];
            const da = Math.atan2(env.cellCY[ni] - me.y, env.cellCX[ni] - me.x);
            cands.push({ tag: "exitF", dirDrive: da, dirReverse: false, dirTol: 0.52 });
            cands.push({ tag: "exitB", dirDrive: da, dirReverse: true, dirTol: 0.52 });
          }
        }
      }

      // 6. 评估所有候选机动并统一打分
      const evals = new Array(cands.length);
      let anyCompletelySafe = false;
      for (let i = 0; i < cands.length; i++) {
        const ev = evaluateCandidate(me, env, cands[i], obsX, obsY, obsCount, realBulletCount);
        evals[i] = ev;
        if (ev.hitFrame === 9999 && ev.minRealClear >= 5.5) anyCompletelySafe = true;
      }

      // 判断最佳开火机会是否值得优先转向瞄准
      const wantToShoot =
        bestShot &&
        predicted.length > 0 &&
        (me.canFire || me.cooldown < 0.32) &&
        (
          (me.ammo >= 3 && bestShot.eta < 3.1) ||
          (me.ammo === 2 && bestShot.eta < 2.2 && bestShot.bounces <= 2) ||
          (me.ammo === 1 && bestShot.eta < 1.25 && bestShot.bounces <= 1) ||
          (bestShot.bounces === 0 && bestShot.eta < 1.6 && me.ammo >= 1)
        );

      let chosen = evals[0];
      let bestTotal = -1e18;

      for (let i = 0; i < evals.length; i++) {
        const ev = evals[i];
        const c = ev.cand;
        let score = 0;

        // 层级 A：真实子弹生死硬约束
        if (ev.hitFrame < 9999) {
          // 必然被击中：拖得越久越好（争取下帧出现新躲避窗口或子弹消失）
          score -= 1e7 - ev.hitFrame * 5000 + ev.minRealClear * 200;
        } else if (anyCompletelySafe && ev.minRealClear < 5.5) {
          // 存在完全安全选项时，强烈规避擦弹险招
          score -= 5e5 - ev.minRealClear * 10000;
        } else {
          // 安全裕度评分
          score -= ev.realRisk * 45;
          score += Math.min(28, ev.minRealClear) * 18;
        }

        // 层级 B：幽灵弹预判躲避（敌方已瞄准我且可开火）
        score -= ev.phantomRisk * 3.2;

        // 层级 C：战术进攻与走位评分
        if (predicted.length > 0) {
          const nearest = predicted[0].e;
          const distNearest = Math.hypot(ev.endX - nearest.x, ev.endY - nearest.y);

          if (wantToShoot) {
            // 奖励朝向最佳狙击角旋转
            const diffAfter = Math.abs(angleDiff(bestShot.angle, ev.f0A));
            const diffBefore = Math.abs(angleDiff(bestShot.angle, me.angle));
            const progress = diffBefore - diffAfter;
            score += progress * 900;
            if (c.isAim) score += 160;
            // 如果能边撤退/边走位边瞄准，稍微倾向于保持机动防敌方反狙
            if (c.tag === "aimB" && distNearest < 130) score += 28;
            if (c.tag === "aimF" && distNearest > 220 && bestShot.eta > 0.7) score += 18;
            // 一发即可在下一帧对齐开火 -> 极高优先级！
            if (diffAfter <= 1e-6 && me.canFire) score += 220;
          } else {
            // 优先沿战术导航路线平滑移动
            const goalDistBefore = Math.hypot(wp.x - me.x, wp.y - me.y);
            const goalDistAfter = Math.hypot(wp.x - ev.endX, wp.y - ev.endY);
            score += (goalDistBefore - goalDistAfter) * 6.5;
            if (c.isNav) score += 85;
            // 移动时略微预瞄最近敌人或走廊前方
            if (bestShot && !c.isNav) {
              const diffA = Math.abs(angleDiff(bestShot.angle, ev.f0A));
              score -= diffA * 25;
            }
          }

          // 地形安全：惩罚终点落入死胡同
          if (env.deg[ev.endCell] === 1) score -= 45;
          else score += env.deg[ev.endCell] * 8;

          // 紧急躲避时，额外鼓励位移远离原危险点
          if (urgentThreat) {
            score += ev.movedDist * 1.4;
          }
        } else {
          // 残局 1.5s 缓冲：全力最大化安全距离 + 向高出度中心点靠近
          const goalDistAfter = Math.hypot(goal.x - ev.endX, goal.y - ev.endY);
          score -= goalDistAfter * 1.5;
          score += env.deg[ev.endCell] * 12;
        }

        if (score > bestTotal) {
          bestTotal = score;
          chosen = ev;
        }
      }

      const finalAct = chosen.outAct;

      // 7. 发射决策：基于“本帧转向+移动后”的精确位姿 (f0X, f0Y, f0A) 做最终安全校验！
      //    这样即使正在躲子弹或边走边打，只要枪口刚好扫过致命角，立刻抓机会反杀！
      if (me.canFire && predicted.length > 0) {
        const hitCheck = verifyFireSafe(env, chosen.f0X, chosen.f0Y, chosen.f0A, predicted, true);
        if (hitCheck) {
          const sinceLast = now - (memory.lastShotTime ?? -9);
          const sameAngleSpam =
            memory.lastShotAngle !== null &&
            sinceLast < 0.72 &&
            Math.abs(angleDiff(chosen.f0A, memory.lastShotAngle)) < 0.08 &&
            hitCheck.eta > 0.65;

          let allowFire = false;
          if (hitCheck.eta < 0.42 && hitCheck.bounces === 0) {
            // 贴脸直射必杀：无视弹药保留与连射节流，立即开火！
            allowFire = true;
          } else if (!sameAngleSpam) {
            if (me.ammo >= 3 && hitCheck.eta < 3.1) allowFire = true;
            else if (me.ammo === 2 && hitCheck.eta < 2.2 && hitCheck.bounces <= 2) allowFire = true;
            else if (me.ammo === 1 && hitCheck.eta < 1.25 && hitCheck.bounces <= 1) allowFire = true;
            else if (hitCheck.bounces === 0 && hitCheck.eta < 1.6) allowFire = true;
          }

          if (allowFire) {
            finalAct.fire = true;
            memory.lastShotTime = now;
            memory.lastShotAngle = chosen.f0A;
          }
        }
      }

      return finalAct;
    }
  });
})();
