/*
 * 2号位默认示例 AI —— 「游击手」
 * 思路：躲子弹 > 直射优先、其次反弹扫描 > 在最近敌人周围游走。
 * 兼容 2 人及多人混战，接口说明见《AI接口说明.md》。
 */
registerBot({
  name: "游击手",

  onRoundStart(state, api, memory) {
    memory.goal = null;
  },

  decide(state, api, memory) {
    const me = state.me, enemy = state.enemy, C = api.constants, now = state.time;
    const act = {};
    if (!me.alive) return act;
    const others = state.enemies || (enemy ? [enemy] : []);

    // ---------- 1. 躲避：找出 0.6 秒内会撞上自己的子弹，沿垂直方向闪开 ----------
    for (const b of state.bullets) {
      if (api.distance(b, me) > 320) continue;
      const path = api.traceBullet(b, 36);
      const hit = path.find(p => api.distance(p, me) < C.hitDistance + 6);
      if (!hit) continue;
      const side = Math.atan2(hit.vy, hit.vx) + Math.PI / 2;
      let best = null;
      for (const dir of [side, side + Math.PI]) {
        for (const o of [{ turnTo: dir, forward: true }, { turnTo: dir + Math.PI, backward: true }]) {
          const mine = api.simulateMove(me, o, 36, others);
          let clear = Infinity;
          mine.forEach((m, i) => { if (path[i]) clear = Math.min(clear, api.distance(m, path[i])); });
          if (!best || clear > best.clear) best = { o, clear };
        }
      }
      return Object.assign(act, best.o);
    }

    if (!enemy || !enemy.alive) return act;

    // ---------- 2. 开火：直射优先，其次每 0.35 秒扫描反弹弹道 ----------
    let aimAngle = null;
    const direct = api.angleTo(me, enemy);
    if (api.lineClear(me.x, me.y, enemy.x, enemy.y, C.bulletRadius) && api.willHit(me, enemy, direct).hit) aimAngle = direct;
    else {
      if (!memory.scan || memory.scan.targetId !== enemy.id || now - memory.scan.time > .35 || api.distance(memory.scan.me, me) > 8) {
        const r = api.aimRicochet(me, enemy, 3);
        memory.scan = { time: now, targetId: enemy.id, me: { x: me.x, y: me.y }, aim: r && r.eta < 3 ? r : null };
      }
      if (memory.scan.aim) aimAngle = memory.scan.aim.angle;
    }
    if (aimAngle !== null) {
      act.turnTo = aimAngle;
      const aligned = Math.abs(api.angleDiff(aimAngle, me.angle)) <= C.rotationSpeed * C.dt + 1e-9;
      if (aligned && me.canFire && me.ammo > 1 && api.willHit(me, enemy, aimAngle).hit) act.fire = true;
      return act;
    }

    // ---------- 3. 游走：每 3 秒在最近敌人周围选一个格子 ----------
    if (!memory.goal || now > memory.goal.until || api.distance(me, memory.goal) < 20) {
      const ec = api.cellOf(enemy.x, enemy.y);
      const dc = Math.round(Math.random() * 4 - 2), dr = Math.round(Math.random() * 4 - 2);
      const c = Math.max(0, Math.min(state.arena.cols - 1, ec.c + dc)), r = Math.max(0, Math.min(state.arena.rows - 1, ec.r + dr));
      memory.goal = { x: (c + .5) * C.cell, y: (r + .5) * C.cell, until: now + 3 };
    }
    const path = api.findPath(me.x, me.y, memory.goal.x, memory.goal.y);
    const here = api.cellOf(me.x, me.y);
    let target = { x: (here.c + .5) * C.cell, y: (here.r + .5) * C.cell };
    for (let i = Math.min(2, path.length - 1); i >= 0; i--) {
      if (api.lineClear(me.x, me.y, path[i].x, path[i].y, C.tankRadius + 1)) { target = path[i]; break; }
    }
    const want = api.angleTo(me, target), off = Math.abs(api.angleDiff(want, me.angle));
    act.turnTo = want;
    act.forward = off < .4 && api.distance(me, target) > 4;

    if (!memory.pos || now - memory.pos.t > .5) {
      if (memory.pos && act.forward && api.distance(memory.pos, me) < 3) memory.goal = null;
      memory.pos = { x: me.x, y: me.y, t: now };
    }
    return act;
  }
});
