/*
 * 1号位默认示例 AI —— 「弹道猎手」
 * 思路：躲子弹（含残局流弹）> 找反弹弹道开火 > 沿迷宫最短路逼近最近敌人。
 * 兼容 2 人及多人混战，接口说明见《AI接口说明.md》。
 */
registerBot({
  name: "弹道猎手",

  decide(state, api, memory) {
    const me = state.me, enemy = state.enemy, C = api.constants;
    const act = {};
    if (!me.alive) return act;
    const now = state.time;
    const others = state.enemies || (enemy ? [enemy] : []);

    // ---------- 1. 躲避：预测 0.7 秒内会打中自己的子弹（含残局流弹与自己的反弹弹）----------
    const LOOK = 42;
    const near = state.bullets.filter(b => api.distance(b, me) < 360);
    const paths = near.map(b => api.traceBullet(b, LOOK));
    const hitsMe = paths.some(p => p.some(pt => api.distance(pt, me) < C.hitDistance + 5));
    if (hitsMe) {
      const options = [
        { forward: true }, { backward: true },
        { forward: true, left: true }, { forward: true, right: true },
        { backward: true, left: true }, { backward: true, right: true }, {}
      ];
      let best = null;
      for (const o of options) {
        const mine = api.simulateMove(me, o, LOOK, others);
        let clear = Infinity;
        for (let i = 0; i < LOOK; i++) for (const p of paths) if (p[i]) clear = Math.min(clear, api.distance(mine[i], p[i]));
        if (!best || clear > best.clear) best = { o, clear };
      }
      return Object.assign(act, best.o);
    }

    // 残局缓冲期内场上已无存活敌人，保持警戒静止即可
    if (!enemy || !enemy.alive) return act;

    // ---------- 2. 瞄准：全角度扫描反弹弹道（最多每 0.2 秒扫一次）----------
    if (!memory.shot || memory.shot.targetId !== enemy.id || now - memory.shot.time > .2) {
      memory.shot = { time: now, targetId: enemy.id, aim: api.aimRicochet(me, enemy, 2) };
    }
    const aim = memory.shot.aim;
    if (aim && aim.eta < 4.5) {
      act.turnTo = aim.angle;
      const diff = Math.abs(api.angleDiff(aim.angle, me.angle));
      const ready = diff <= C.rotationSpeed * C.dt + 1e-9;
      const sinceShot = now - (memory.lastShot ?? -9);
      if (ready && me.canFire && sinceShot > .5 && api.willHit(me, enemy, aim.angle).hit) {
        act.fire = true; memory.lastShot = now;
      }
      return act;
    }

    // ---------- 3. 移动：沿迷宫最短路追击最近敌人 ----------
    const last = memory.last;
    if (last && now - last.t > .4) {
      if (api.distance(last, me) < 2 && memory.wantMove) memory.backUntil = now + .35;
      memory.last = { x: me.x, y: me.y, t: now };
    } else if (!last) memory.last = { x: me.x, y: me.y, t: now };
    if (now < (memory.backUntil || 0)) { act.backward = true; act.right = true; memory.wantMove = false; return act; }

    const path = api.findPath(me.x, me.y, enemy.x, enemy.y);
    const here = api.cellOf(me.x, me.y);
    let target = { x: (here.c + .5) * C.cell, y: (here.r + .5) * C.cell };
    for (let i = Math.min(2, path.length - 1); i >= 0; i--) {
      if (api.lineClear(me.x, me.y, path[i].x, path[i].y, C.tankRadius + 1)) { target = path[i]; break; }
    }
    if (!path.length) target = enemy;
    const want = api.angleTo(me, target);
    act.turnTo = want;
    act.forward = Math.abs(api.angleDiff(want, me.angle)) < .35 && api.distance(me, target) > 4;
    memory.wantMove = act.forward;
    return act;
  }
});
