/*
 * 影刃·Zero v2 —— 稳杀型混战 AI (1v1 / 2~6 人通用)
 * 思路：
 *   A. 躲弹优先：预测近处子弹轨迹，用「自身未来轨迹 vs 所有子弹未来轨迹」联合评估逃生动作；
 *   B. 开火求稳：直射优先、打实际目标点（不过度提前量），反弹弹道缓存扫描；
 *      每帧用 willHit 复核，绝不打空、绝不打到自己；
 *   C. 反弹解迟滞缓存：只在旧解失效时重扫，避免炮口来回乱甩；
 *   D. 逼近：无射击机会时沿迷宫最短路推进，卡墙自动脱困；
 *   E. 残局缓冲期持续躲流弹。
 */
registerBot({
  name: "影刃·Zero",

  onRoundStart(state, api, memory) {
    memory.shot = null;
    memory.goal = null;
    memory.last = null;
    memory.stuck = 0;
  },

  decide(state, api, memory) {
    const me = state.me;
    if (!me.alive) return {};
    const C = api.constants, A = state.arena, now = state.time;
    const others = state.enemies || [];

    /* ---------- 1. 挑目标：近、通视、背对、弹少 ---------- */
    let target = null;
    if (others.length) {
      let best = -Infinity;
      for (const e of others) {
        const d = api.distance(me, e);
        const back = Math.cos(api.angleDiff(api.angleTo(e, me), e.angle));
        let s = -d / 90;
        if (api.lineClear(me.x, me.y, e.x, e.y, C.bulletRadius)) s += 0.8;
        if (back < -0.3) s += 0.5;
        if (e.ammo <= 1) s += 0.3;
        if (s > best) { best = s; target = e; }
      }
    }

    /* ---------- 2. 威胁评估：所有近处子弹的未来轨迹 ---------- */
    const LOOK = 36;
    const paths = [];
    let danger = false;
    for (const b of state.bullets) {
      if (api.distance(b, me) > 360) continue;
      const p = api.traceBullet(b, LOOK);
      paths.push(p);
      if (p.some(pt => Math.hypot(pt.x - me.x, pt.y - me.y) < C.hitDistance + 7)) danger = true;
    }

    /* ---------- 3. 躲弹：联合评估所有候选逃生动作 ---------- */
    if (danger) {
      const opts = [
        { forward: true }, { backward: true },
        { forward: true, left: true }, { forward: true, right: true },
        { backward: true, left: true }, { backward: true, right: true },
        { left: true }, { right: true },
        target ? { turnTo: api.angleTo(me, target), backward: true } : {}
      ];
      let best = null;
      for (const o of opts) {
        const mine = api.simulateMove(me, o, LOOK, others);
        let clear = Infinity;
        for (let i = 0; i < LOOK; i++) {
          for (const p of paths) {
            const q = p[i];
            if (!q) continue;
            const d = Math.hypot(mine[i].x - q.x, mine[i].y - q.y);
            if (d < clear) clear = d;
          }
        }
        if (clear === Infinity) clear = 60;
        let score = Math.min(clear, 60) * 10;
        if (clear < C.hitDistance + 1) score -= 2000;
        // 尽量别顶墙
        const end = mine[mine.length - 1];
        if ((o.forward || o.backward) && Math.hypot(end.x - me.x, end.y - me.y) < 4) score -= 20;
        if (target) score += (1 - Math.abs(api.angleDiff(api.angleTo(me, target), end.angle)) / Math.PI) * 3;
        if (!best || score > best.score) best = { o, score };
      }
      return best.o;
    }

    // 残局缓冲期：没有目标时保持移动、继续警戒
    if (!target) {
      const a = api.angleTo(me, { x: A.width / 2, y: A.height / 2 });
      return { turnTo: a, forward: true };
    }

    /* ---------- 4. 求射击解：直射优先；反弹解只在失效时才重扫（迟滞，防角度乱跳） ---------- */
    let aim = null, isDirect = false;
    const direct = api.angleTo(me, target);
    const dr = api.willHit(me, target, direct, 300);
    if (dr.hit && !dr.selfHit) { aim = direct; isDirect = true; }

    if (aim === null) {
      const c = memory.shot;
      if (c && c.id === target.id && Number.isFinite(c.angle)) {
        const still = api.willHit(me, target, c.angle, 300);
        if (still.hit && !still.selfHit) aim = c.angle; // 旧解仍有效 -> 继续用，保持姿态稳定
      }
      if (aim === null) {
        const r = api.aimRicochet(me, target, 3, 300);
        memory.shot = { id: target.id, angle: r && r.eta < 4 ? r.angle : null };
        if (memory.shot.angle !== null) aim = memory.shot.angle;
      }
    }

    if (aim !== null) {
      const act = { turnTo: aim };
      const d = api.distance(me, target);
      // 远距离直射且弹药充足时压上；反弹弹道时原地不动，避免几何变化打空
      if (isDirect && d > 230 && me.ammo >= 3) act.forward = true;
      const diff = Math.abs(api.angleDiff(aim, me.angle));
      const aligned = diff <= C.rotationSpeed * C.dt + 1e-9;
      if (aligned && me.canFire && api.willHit(me, target, aim).hit) act.fire = true;
      return act;
    }

    /* ---------- 5. 逼近：沿迷宫最短路，兼顾脱困 ---------- */
    // 卡墙检测：连续两次记录位置几乎没变则换方向
    if (!memory.last || now - memory.last.t > 0.35) {
      if (memory.last && api.distance(memory.last, me) < 3) memory.stuck++;
      else memory.stuck = 0;
      memory.last = { x: me.x, y: me.y, t: now };
    }
    if (memory.stuck >= 2) { memory.goal = null; memory.stuck = 0; }

    if (!memory.goal || now > memory.goal.until || api.distance(me, memory.goal) < 18) {
      const ec = api.cellOf(target.x, target.y);
      const dc = Math.round(Math.random() * 4 - 2), dr = Math.round(Math.random() * 4 - 2);
      const c = Math.max(0, Math.min(A.cols - 1, ec.c + dc));
      const r = Math.max(0, Math.min(A.rows - 1, ec.r + dr));
      memory.goal = { x: (c + 0.5) * C.cell, y: (r + 0.5) * C.cell, until: now + 2.5 };
    }
    const path = api.findPath(me.x, me.y, memory.goal.x, memory.goal.y);
    const here = api.cellOf(me.x, me.y);
    let wp = { x: (here.c + 0.5) * C.cell, y: (here.r + 0.5) * C.cell };
    for (let i = Math.min(3, path.length - 1); i >= 0; i--) {
      if (api.lineClear(me.x, me.y, path[i].x, path[i].y, C.tankRadius + 1)) { wp = path[i]; break; }
    }
    if (!path.length) wp = memory.goal;
    const want = api.angleTo(me, wp);
    return { turnTo: want, forward: Math.abs(api.angleDiff(want, me.angle)) < 0.4 && api.distance(me, wp) > 4 };
  }
});
