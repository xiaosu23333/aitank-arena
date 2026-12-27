"use strict";

const ArenaEngine = (() => {
  const MAZE_PRESETS = Object.freeze({
    "6x4":  { cols: 6,  rows: 4, label: "紧凑 6×4" },
    "8x6":  { cols: 8,  rows: 6, label: "标准 8×6" },
    "5x8":  { cols: 5,  rows: 8, label: "竖屏 5×8" },
    "10x7": { cols: 10, rows: 7, label: "大图 10×7" }
  });

  const CELL = 68, WT = 6;
  const TR = 13, BR = 3.8;
  const TSPD = 100, BSPD = 128, BACK_RATIO = .65;
  const MAG = 5, FIRECD = .4, BLIFE = 15, ROT = Math.PI;
  const DT = 1 / 60, WALL_DENSITY = .32, GRID_M = 28;
  const CLOSE_BUFFER = 1.5;

  const TAU = Math.PI * 2;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  function normAngle(a) { return ((a + Math.PI) % TAU + TAU) % TAU - Math.PI; }
  function angleDiff(target, current) { return normAngle(target - current); }
  function deepFreeze(o) { if (o && typeof o === "object" && !Object.isFrozen(o)) { Object.freeze(o); for (const k of Object.keys(o)) deepFreeze(o[k]); } return o; }

  function createField(preset, { symmetric = false, random = Math.random, maze } = {}) {
    const { cols: COLS, rows: ROWS } = MAZE_PRESETS[preset];
    const FW = COLS * CELL;
    const FH = ROWS * CELL;
    let vWalls, hWalls, walls, wallGrid, wallView, mazeView;
    const currentConstants = makeConstants();
    function makeConstants() {
      return Object.freeze({
        width: FW, height: FH, cols: COLS, rows: ROWS, cell: CELL, wallThickness: WT,
        tankRadius: TR, bulletRadius: BR, tankSpeed: TSPD, backwardSpeed: TSPD * BACK_RATIO,
        bulletSpeed: BSPD, rotationSpeed: ROT, magazine: MAG, fireCooldown: FIRECD,
        bulletLife: BLIFE, dt: DT, muzzleDistance: TR + BR + 2, hitDistance: TR + BR
      });
    }

    function genMaze(sym, random) {
      vWalls = Array.from({ length: COLS + 1 }, () => Array(ROWS).fill(false));
      hWalls = Array.from({ length: COLS }, () => Array(ROWS + 1).fill(false));
      for (let r = 0; r < ROWS; r++) { vWalls[0][r] = vWalls[COLS][r] = true; }
      for (let c = 0; c < COLS; c++) { hWalls[c][0] = hWalls[c][ROWS] = true; }
      const grid = type => type === "v" ? vWalls : hWalls;
      const mirror = (type, c, r) => type === "v" ? [COLS - c, ROWS - 1 - r] : [COLS - 1 - c, ROWS - r];
      const cellsOf = (type, c, r) => type === "v" ? [(c - 1) * ROWS + r, c * ROWS + r] : [c * ROWS + r - 1, c * ROWS + r];
      const decide = (type, c, r) => {
        if (!sym) { if (random() < WALL_DENSITY) grid(type)[c][r] = true; return; }
        const [mc, mr] = mirror(type, c, r);
        if (c * 100 + r > mc * 100 + mr) return;
        if (random() < WALL_DENSITY) { grid(type)[c][r] = true; grid(type)[mc][mr] = true; }
      };
      for (let c = 1; c < COLS; c++) for (let r = 0; r < ROWS; r++) decide("v", c, r);
      for (let c = 0; c < COLS; c++) for (let r = 1; r < ROWS; r++) decide("h", c, r);

      const parents = Array.from({ length: COLS * ROWS }, (_, i) => i), edges = [];
      const root = i => { while (parents[i] !== i) { parents[i] = parents[parents[i]]; i = parents[i]; } return i; };
      const join = (a, b) => { const ra = root(a), rb = root(b); if (ra === rb) return false; parents[ra] = rb; return true; };
      for (let c = 1; c < COLS; c++) for (let r = 0; r < ROWS; r++) { const [a, b] = cellsOf("v", c, r); if (vWalls[c][r]) edges.push({ type: "v", c, r }); else join(a, b); }
      for (let c = 0; c < COLS; c++) for (let r = 1; r < ROWS; r++) { const [a, b] = cellsOf("h", c, r); if (hWalls[c][r]) edges.push({ type: "h", c, r }); else join(a, b); }
      for (let i = edges.length - 1; i > 0; i--) { const j = random() * (i + 1) | 0; [edges[i], edges[j]] = [edges[j], edges[i]]; }
      for (const e of edges) {
        if (!grid(e.type)[e.c][e.r]) continue;
        const [a, b] = cellsOf(e.type, e.c, e.r);
        if (join(a, b)) {
          grid(e.type)[e.c][e.r] = false;
          if (sym) { const [mc, mr] = mirror(e.type, e.c, e.r); grid(e.type)[mc][mr] = false; const [ma, mb] = cellsOf(e.type, mc, mr); join(ma, mb); }
        }
      }

    }

    function indexWalls() {
      walls = [];
      const segs = [];
      for (let c = 0; c <= COLS; c++) for (let r = 0; r < ROWS; r++) if (vWalls[c][r]) {
        walls.push({ x: c * CELL - WT / 2, y: r * CELL - WT / 2, w: WT, h: CELL + WT });
        segs.push({ x1: c * CELL, y1: r * CELL, x2: c * CELL, y2: (r + 1) * CELL, orientation: "v" });
      }
      for (let c = 0; c < COLS; c++) for (let r = 0; r <= ROWS; r++) if (hWalls[c][r]) {
        walls.push({ x: c * CELL - WT / 2, y: r * CELL - WT / 2, w: CELL + WT, h: WT });
        segs.push({ x1: c * CELL, y1: r * CELL, x2: (c + 1) * CELL, y2: r * CELL, orientation: "h" });
      }
      wallGrid = [];
      for (let c = 0; c < COLS; c++) for (let r = 0; r < ROWS; r++) {
        const x0 = c * CELL - GRID_M, y0 = r * CELL - GRID_M, x1 = (c + 1) * CELL + GRID_M, y1 = (r + 1) * CELL + GRID_M;
        wallGrid[c * ROWS + r] = walls.filter(w => w.x < x1 && w.x + w.w > x0 && w.y < y1 && w.y + w.h > y0);
      }
      wallView = deepFreeze(segs.map((s, i) => ({ ...s, thickness: WT, rect: { ...walls[i] } })));
      mazeView = deepFreeze({ cols: COLS, rows: ROWS, cell: CELL, vWalls: vWalls.map(a => a.slice()), hWalls: hWalls.map(a => a.slice()) });
    }

    function bfsDistances(startIdx) {
      const total = COLS * ROWS, dist = new Int16Array(total).fill(-1);
      const q = new Int16Array(total);
      let head = 0, tail = 0;
      dist[startIdx] = 0; q[tail++] = startIdx;
      while (head < tail) {
        const cur = q[head++], c = Math.floor(cur / ROWS), r = cur % ROWS, d = dist[cur] + 1;
        if (c > 0 && !vWalls[c][r]) { const n = (c - 1) * ROWS + r; if (dist[n] < 0) { dist[n] = d; q[tail++] = n; } }
        if (c < COLS - 1 && !vWalls[c + 1][r]) { const n = (c + 1) * ROWS + r; if (dist[n] < 0) { dist[n] = d; q[tail++] = n; } }
        if (r > 0 && !hWalls[c][r]) { const n = c * ROWS + r - 1; if (dist[n] < 0) { dist[n] = d; q[tail++] = n; } }
        if (r < ROWS - 1 && !hWalls[c][r + 1]) { const n = c * ROWS + r + 1; if (dist[n] < 0) { dist[n] = d; q[tail++] = n; } }
      }
      return dist;
    }

    // 贪心最大最小 BFS 网格距离采样：保证任意 2~6 辆坦克出生在不同格子且彼此尽量远离
    function pickFairSpawns(count, symmetric, random) {
      const total = COLS * ROWS;
      const centerOf = idx => ({ c: Math.floor(idx / ROWS), r: idx % ROWS, x: (Math.floor(idx / ROWS) + .5) * CELL, y: ((idx % ROWS) + .5) * CELL });

      // 2 人对称迷宫保留严格中心镜像出生点
      if (count === 2 && symmetric) {
        const minD = Math.hypot(FW, FH) * .42, pool = [];
        for (let idx = 0; idx < total; idx++) {
          const p = centerOf(idx);
          if (Math.hypot(FW - 2 * p.x, FH - 2 * p.y) >= minD) pool.push(p);
        }
        const sp = (pool.length ? pool : [centerOf(0)])[random() * (pool.length || 1) | 0];
        const a = normAngle(random() * TAU);
        const pair = [{ x: sp.x, y: sp.y, a }, { x: FW - sp.x, y: FH - sp.y, a: normAngle(a + Math.PI) }];
        return random() < .5 ? pair : [pair[1], pair[0]];
      }

      // 1 号点随机选在偏外围格子，后续每个点最大化到已选集合的最小 BFS 距离（欧氏距离作平手决胜）
      const outer = [];
      for (let c = 0; c < COLS; c++) for (let r = 0; r < ROWS; r++) {
        if (c === 0 || c === COLS - 1 || r === 0 || r === ROWS - 1) outer.push(c * ROWS + r);
      }
      const chosen = [outer[random() * outer.length | 0]];
      const used = new Uint8Array(total);
      used[chosen[0]] = 1;
      const minBfs = new Int16Array(bfsDistances(chosen[0]));

      while (chosen.length < count && chosen.length < total) {
        let bestScore = -1, bestCandidates = [];
        for (let idx = 0; idx < total; idx++) {
          if (used[idx]) continue;
          const p = centerOf(idx);
          let minEuc = Infinity;
          for (const ch of chosen) {
            const q = centerOf(ch);
            minEuc = Math.min(minEuc, Math.hypot(p.x - q.x, p.y - q.y));
          }
          const sc = minBfs[idx] * 10000 + Math.round(minEuc);
          if (sc > bestScore) { bestScore = sc; bestCandidates = [idx]; }
          else if (sc === bestScore) bestCandidates.push(idx);
        }
        const pick = bestCandidates[random() * bestCandidates.length | 0];
        chosen.push(pick); used[pick] = 1;
        const d = bfsDistances(pick);
        for (let idx = 0; idx < total; idx++) if (d[idx] < minBfs[idx]) minBfs[idx] = d[idx];
      }

      // 打乱分配顺序，避免 1 号位总是优先占角
      for (let i = chosen.length - 1; i > 0; i--) { const j = random() * (i + 1) | 0; [chosen[i], chosen[j]] = [chosen[j], chosen[i]]; }
      return chosen.map(idx => { const p = centerOf(idx); return { x: p.x, y: p.y, a: normAngle(random() * TAU) }; });
    }

    /* ==================== 碰撞与弹道物理 ==================== */
    function cellOf(x, y) { return { c: clamp(Math.floor(x / CELL), 0, COLS - 1), r: clamp(Math.floor(y / CELL), 0, ROWS - 1) }; }
    function blocked(x, y, r) {
      const m = r + WT / 2;
      if (!(x >= m && y >= m && x <= FW - m && y <= FH - m)) return true;
      let list = walls;
      if (r <= GRID_M) {
        let c = (x / CELL) | 0, rr = (y / CELL) | 0;
        if (c < 0) c = 0; else if (c > COLS - 1) c = COLS - 1;
        if (rr < 0) rr = 0; else if (rr > ROWS - 1) rr = ROWS - 1;
        list = wallGrid[c * ROWS + rr];
      }
      for (const w of list) if (x + r > w.x && x - r < w.x + w.w && y + r > w.y && y - r < w.y + w.h) return true;
      return false;
    }
    function tankBlockedAt(x, y, others) {
      if (blocked(x, y, TR)) return true;
      for (const o of others) if (Math.hypot(o.x - x, o.y - y) < TR * 2) return true;
      return false;
    }
    function moveBullet(b, onSub) {
      const n = Math.max(3, Math.ceil(Math.hypot(b.vx, b.vy) * DT / 3));
      for (let i = 0; i < n; i++) {
        const nx = b.x + b.vx * DT / n;
        if (blocked(nx, b.y, BR)) b.vx = -b.vx; else b.x = nx;
        const ny = b.y + b.vy * DT / n;
        if (blocked(b.x, ny, BR)) b.vy = -b.vy; else b.y = ny;
        if (onSub && onSub(b) === false) return false;
      }
      return true;
    }
    function turnStep(a, act) {
      if (Number.isFinite(act.turnTo)) { const d = angleDiff(act.turnTo, a); return normAngle(a + Math.sign(d) * Math.min(Math.abs(d), ROT * DT)); }
      if (act.right && !act.left) return normAngle(a + ROT * DT);
      if (act.left && !act.right) return normAngle(a - ROT * DT);
      return a;
    }

    /* ==================== 给 AI 的辅助函数（api） ==================== */
    function bulletFrom(tank, angle) {
      const a = Number.isFinite(angle) ? angle : (tank.angle ?? tank.a ?? 0), d = TR + BR + 2;
      return { x: tank.x + Math.cos(a) * d, y: tank.y + Math.sin(a) * d, vx: Math.cos(a) * BSPD, vy: Math.sin(a) * BSPD };
    }
    function traceBullet(b, frames = 360) {
      const s = { x: +b.x, y: +b.y, vx: +b.vx, vy: +b.vy }, out = [];
      frames = clamp(frames | 0, 0, 900);
      for (let i = 0; i < frames; i++) { moveBullet(s); out.push({ x: s.x, y: s.y, vx: s.vx, vy: s.vy, t: (i + 1) * DT }); }
      return out;
    }
    function willHit(from, to, angle, maxFrames = 360) {
      if (!from || !to) return { hit: false };
      const b = bulletFrom(from, angle);
      if (blocked(b.x, b.y, BR)) return { hit: false, blockedMuzzle: true };
      let res = null; maxFrames = clamp(maxFrames | 0, 1, 900);
      for (let i = 0; i < maxFrames && !res; i++) {
        moveBullet(b, s => {
          if (Math.hypot(from.x - s.x, from.y - s.y) < TR + BR) { res = { hit: false, selfHit: true, eta: (i + 1) * DT }; return false; }
          if (Math.hypot(to.x - s.x, to.y - s.y) < TR + BR) { res = { hit: true, eta: (i + 1) * DT }; return false; }
        });
      }
      return res || { hit: false };
    }
    function aimRicochet(from, to, stepDeg = 2, maxFrames = 360) {
      if (!from || !to) return null;
      stepDeg = clamp(+stepDeg || 2, .5, 45); let best = null;
      for (let deg = 0; deg < 360; deg += stepDeg) {
        const a = normAngle(deg * Math.PI / 180), r = willHit(from, to, a, maxFrames);
        if (r.hit && (!best || r.eta < best.eta)) best = { angle: a, eta: r.eta };
      }
      return best;
    }
    function lineClear(x1, y1, x2, y2, r = BR) {
      if (blocked(x1, y1, r) || blocked(x2, y2, r)) return false;
      const n = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / 4));
      for (let i = 0; i <= n; i++) { const k = i / n; if (blocked(x1 + (x2 - x1) * k, y1 + (y2 - y1) * k, r)) return false; }
      return true;
    }
    function findPath(x1, y1, x2, y2) {
      const s = cellOf(x1, y1), g = cellOf(x2, y2), id = (c, r) => c * ROWS + r;
      if (s.c === g.c && s.r === g.r) return [];
      const prev = new Array(COLS * ROWS).fill(-1), q = [id(s.c, s.r)]; prev[q[0]] = q[0];
      for (let head = 0; head < q.length; head++) {
        const cur = q[head], c = Math.floor(cur / ROWS), r = cur % ROWS;
        if (c === g.c && r === g.r) break;
        const nb = [];
        if (c > 0 && !vWalls[c][r]) nb.push(id(c - 1, r));
        if (c < COLS - 1 && !vWalls[c + 1][r]) nb.push(id(c + 1, r));
        if (r > 0 && !hWalls[c][r]) nb.push(id(c, r - 1));
        if (r < ROWS - 1 && !hWalls[c][r + 1]) nb.push(id(c, r + 1));
        for (const n of nb) if (prev[n] < 0) { prev[n] = cur; q.push(n); }
      }
      const goal = id(g.c, g.r); if (prev[goal] < 0) return [];
      const path = []; let cur = goal;
      while (cur !== id(s.c, s.r)) { const c = Math.floor(cur / ROWS), r = cur % ROWS; path.unshift({ c, r, x: (c + .5) * CELL, y: (r + .5) * CELL }); cur = prev[cur]; }
      return path;
    }
    function simulateMove(tank, action = {}, frames = 30, obstacles = []) {
      let x = +tank.x, y = +tank.y, a = +(tank.angle ?? tank.a ?? 0); const out = [];
      const act = action || {}, obs = (obstacles || []).filter(o => o && o.alive !== false && Number.isFinite(o.x) && Number.isFinite(o.y));
      frames = clamp(frames | 0, 0, 900);
      for (let i = 0; i < frames; i++) {
        a = turnStep(a, act);
        const d = act.forward && !act.backward ? 1 : act.backward && !act.forward ? -BACK_RATIO : 0;
        if (d) {
          const nx = x + Math.cos(a) * TSPD * d * DT, ny = y + Math.sin(a) * TSPD * d * DT;
          if (!tankBlockedAt(nx, y, obs)) x = nx;
          if (!tankBlockedAt(x, ny, obs)) y = ny;
        }
        out.push({ x, y, angle: a, t: (i + 1) * DT });
      }
      return out;
    }
    const api = Object.freeze({
      get constants() { return currentConstants; },
      normalizeAngle: normAngle,
      angleDiff,
      angleTo: (from, to) => Math.atan2(to.y - from.y, to.x - from.x),
      distance: (p, q) => Math.hypot(q.x - p.x, q.y - p.y),
      blocked: (x, y, r = 0) => blocked(+x, +y, Math.max(0, +r || 0)),
      lineClear: (x1, y1, x2, y2, r = BR) => lineClear(+x1, +y1, +x2, +y2, Math.max(0, +r || 0)),
      cellOf: (x, y) => cellOf(+x, +y),
      findPath: (x1, y1, x2, y2) => findPath(+x1, +y1, +x2, +y2),
      bulletFrom,
      traceBullet,
      willHit,
      aimRicochet,
      simulateMove
    });

    if (maze) {
      vWalls = maze.vWalls;
      hWalls = maze.hWalls;
    } else {
      genMaze(symmetric, random);
    }
    indexWalls();

    return {
      api, maze: mazeView, walls: wallView, constants: currentConstants,
      spawns: count => pickFairSpawns(count, symmetric, random),
      tankBlockedAt, moveBullet, turnStep
    };
  }

  function cleanName(value) {
    return String(value ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 16);
  }

  function seededRandom(seed) {
    let value = (seed * 2654435761) >>> 0 || 1;
    return () => {
      value ^= value << 13;
      value ^= value >>> 17;
      value ^= value << 5;
      return (value >>> 0) / 4294967296;
    };
  }

  function createMatch(rules, players, { random = Math.random, onDestroy = () => {} } = {}) {
    const tanks = players.map((player, index) => ({
      ...player, index, id: "p" + (index + 1),
      side: ["red", "blue"][index] ?? "p" + (index + 1),
      x: 0, y: 0, a: 0, alive: true, live: 0, cooldown: 0, score: 0, killedBy: null
    }));
    let field, bullets, phase, frame, round = 1, closeFrames, bulletId = 0;
    let draws = 0, notice = "";
    const history = [];
    const time = () => frame * DT;
    const nameOf = t => t.customName || t.scriptName || "玩家" + (t.index + 1);

    function prepare() {
      field = createField(rules.mazeSize, { symmetric: rules.symmetric, random });
      const spawns = field.spawns(tanks.length);
      bullets = [];
      frame = 0;
      closeFrames = 0;
      notice = "";
      phase = "ready";
      tanks.forEach((tank, index) => {
        Object.assign(tank, spawns[index], { alive: true, live: 0, cooldown: 0, killedBy: null });
      });
    }

    function start() {
      if (phase === "ready") phase = "playing";
    }

    function nextRound() {
      if (phase !== "over") return;
      round++;
      prepare();
      start();
    }

    function remakeRound() {
      if (phase === "match") return;
      const running = phase !== "ready";
      prepare();
      if (running) start();
    }

    function tankView(tank, next) {
      const cooldown = Math.max(0, tank.cooldown - (next ? DT : 0));
      return {
        id: tank.id, index: tank.index, side: tank.side, name: nameOf(tank),
        x: tank.x, y: tank.y, angle: tank.a, alive: tank.alive, radius: TR,
        ammo: MAG - tank.live, maxAmmo: MAG, bulletsInFlight: tank.live,
        cooldown, canFire: tank.alive && cooldown <= 0 && tank.live < MAG
      };
    }

    function stateFor(tank, next = false) {
      const me = tankView(tank, next);
      const enemies = tanks.filter(other => other !== tank && other.alive)
        .map(other => tankView(other, next))
        .sort((a, b) => Math.hypot(a.x - me.x, a.y - me.y) - Math.hypot(b.x - me.x, b.y - me.y));
      const score = {
        me: tank.score, leader: Math.max(...tanks.map(t => t.score)), draws,
        all: tanks.map(t => ({ id: t.id, name: nameOf(t), score: t.score, alive: t.alive }))
      };
      if (tanks.length === 2) score.enemy = tanks[1 - tank.index].score;
      const { width, height, cols, rows, cell, wallThickness } = field.constants;
      const stateFrame = frame + (next ? 1 : 0);
      return {
        id: tank.id, side: tank.side, frame: stateFrame, time: stateFrame * DT, dt: DT,
        timeLimit: rules.timeLimit, round, bestOf: rules.bestOf, playerCount: tanks.length,
        score, arena: { width, height, cols, rows, cell, wallThickness },
        me, enemy: enemies[0] ?? null, enemies,
        bullets: bullets.map(b => ({
          id: b.id, x: b.x, y: b.y, vx: b.vx, vy: b.vy, radius: BR, life: b.life,
          owner: b.owner === tank ? "me" : "enemy", ownerId: b.owner.id, ownerSide: b.owner.side
        }))
      };
    }

    function rankings() {
      return [...tanks].sort((a, b) => b.score - a.score || a.index - b.index);
    }

    function finish(winner, outcome, reason) {
      if (winner) winner.score++;
      else draws++;
      notice = reason;
      history.unshift({ round, winnerId: winner?.id, winnerName: winner && nameOf(winner), outcome, reason, time: time() });
      if (history.length > 50) history.pop();

      const remaining = rules.bestOf - round;
      const [first, second] = rankings();
      const finished = rules.bestOf > 0 && (remaining <= 0 || first.score > second.score + remaining);
      phase = finished ? "match" : "over";
    }

    function skip() {
      if (phase === "ready") prepare();
      else if (phase === "over") nextRound();
      else if (phase === "playing" || phase === "closing") finish(null, "skipped", "手动跳过 · 平局");
    }

    function applyMove(tank, action) {
      const direction = action.forward && !action.backward ? 1 : action.backward && !action.forward ? -BACK_RATIO : 0;
      if (!direction) return;
      const others = tanks.filter(other => other !== tank && other.alive);
      const x = tank.x + Math.cos(tank.a) * TSPD * direction * DT;
      const y = tank.y + Math.sin(tank.a) * TSPD * direction * DT;
      if (!field.tankBlockedAt(x, tank.y, others)) tank.x = x;
      if (!field.tankBlockedAt(tank.x, y, others)) tank.y = y;
    }

    function fire(tank) {
      if (tank.cooldown > 0 || tank.live >= MAG) return;
      const shot = field.api.bulletFrom(tank, tank.a);
      if (field.api.blocked(shot.x, shot.y, BR)) return;
      tank.cooldown = FIRECD;
      tank.live++;
      bullets.push({ ...shot, id: ++bulletId, owner: tank, life: BLIFE });
    }

    function updateBullets(order) {
      bullets = bullets.filter(shot => {
        shot.life -= DT;
        const inFlight = shot.life > 0 && field.moveBullet(shot, position => {
          const victim = order.find(t => t.alive && Math.hypot(t.x - position.x, t.y - position.y) < TR + BR);
          if (!victim) return;
          victim.alive = false;
          victim.killedBy = shot.owner.id;
          if (victim === shot.owner) notice = nameOf(victim) + " 反弹自毁";
          else notice = nameOf(shot.owner) + " 淘汰 " + nameOf(victim);
          onDestroy(victim);
          return false;
        });
        if (!inFlight) shot.owner.live--;
        return inFlight;
      });
    }

    function step(actions) {
      if (phase !== "playing" && phase !== "closing") return;
      frame++;
      for (const tank of tanks) tank.cooldown = Math.max(0, tank.cooldown - DT);
      const order = tanks.map((_, index) => tanks[(frame + index) % tanks.length]);
      for (const tank of order) {
        if (tank.alive) tank.a = field.turnStep(tank.a, actions[tank.index] ?? {});
      }
      for (const tank of order) {
        if (tank.alive) applyMove(tank, actions[tank.index] ?? {});
      }
      for (const tank of order) {
        if (tank.alive && actions[tank.index]?.fire) fire(tank);
      }
      updateBullets(order);

      const alive = tanks.filter(tank => tank.alive);
      if (!alive.length) {
        finish(null, "draw", phase === "closing" ? "残局流弹全灭 · 平局" : "全员同归于尽 · 平局");
      } else if (phase === "closing") {
        closeFrames--;
        if (closeFrames <= 0) finish(alive[0], "win", nameOf(alive[0]) + " 赢得本局");
      } else if (alive.length === 1) {
        phase = "closing";
        closeFrames = Math.round(CLOSE_BUFFER / DT);
      } else if (rules.timeLimit > 0 && time() >= rules.timeLimit) {
        finish(null, "timeout", "达到时限 · 平局");
      }
    }

    prepare();
    return {
      tanks, history, stateFor, nameOf, rankings, start, nextRound, remakeRound, skip, step,
      get field() { return field; },
      get bullets() { return bullets; },
      get phase() { return phase; },
      get round() { return round; },
      get time() { return time(); },
      get draws() { return draws; },
      get notice() { return notice; },
      get closingTime() { return closeFrames * DT; }
    };
  }

  return { MAZE_PRESETS, DT, createField, createMatch, cleanName, seededRandom };
})();

if (typeof module === "object") module.exports = ArenaEngine;
