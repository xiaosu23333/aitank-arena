// 多人赛场的内置策略共用躲弹和寻路方法。
function makeDodge(state, api, look, range) {
  const me = state.me, C = api.constants, others = state.enemies || [];
  const near = state.bullets.filter(b => api.distance(b, me) < range);
  if (!near.length) return null;
  const paths = near.map(b => api.traceBullet(b, look));
  const danger = paths.some(p => p.some(pt => api.distance(pt, me) < C.hitDistance + 5));
  if (!danger) return null;
  const opts = [
    { forward: true }, { backward: true },
    { forward: true, left: true }, { forward: true, right: true },
    { backward: true, left: true }, { backward: true, right: true }, {}
  ];
  let best = null;
  for (const o of opts) {
    const mine = api.simulateMove(me, o, look, others);
    let clear = Infinity;
    for (let i = 0; i < look; i++) for (const p of paths) if (p[i]) clear = Math.min(clear, api.distance(mine[i], p[i]));
    if (!best || clear > best.clear) best = { o, clear };
  }
  return best ? best.o : null;
}

function moveTowardCellPath(state, api, goal, tol = .38) {
  const me = state.me, C = api.constants;
  const path = api.findPath(me.x, me.y, goal.x, goal.y);
  const here = api.cellOf(me.x, me.y);
  let target = { x: (here.c + .5) * C.cell, y: (here.r + .5) * C.cell };
  for (let i = Math.min(2, path.length - 1); i >= 0; i--) {
    if (api.lineClear(me.x, me.y, path[i].x, path[i].y, C.tankRadius + 1)) { target = path[i]; break; }
  }
  if (!path.length) target = goal;
  const want = api.angleTo(me, target);
  return { turnTo: want, forward: Math.abs(api.angleDiff(want, me.angle)) < tol && api.distance(me, target) > 4 };
}

const BUILTIN_BOTS = {
  // 1号位回退：弹道猎手
  hunter: {
    name: "弹道猎手",
    decide(state, api, memory) {
      const me = state.me, enemy = state.enemy, C = api.constants, now = state.time;
      if (!me.alive) return {};
      const dodge = makeDodge(state, api, 42, 340);
      if (dodge) return dodge;
      if (!enemy || !enemy.alive) return {};
      if (!memory.shot || memory.shot.id !== enemy.id || now - memory.shot.t > .22) {
        memory.shot = { t: now, id: enemy.id, aim: api.aimRicochet(me, enemy, 2) };
      }
      const aim = memory.shot.aim;
      if (aim && aim.eta < 4.2) {
        const ready = Math.abs(api.angleDiff(aim.angle, me.angle)) <= C.rotationSpeed * C.dt + 1e-9;
        const fire = ready && me.canFire && (now - (memory.lastShot ?? -9) > .5) && api.willHit(me, enemy, aim.angle).hit;
        if (fire) memory.lastShot = now;
        return { turnTo: aim.angle, fire };
      }
      return moveTowardCellPath(state, api, enemy);
    }
  },
  // 3号位默认：稳健狙击（重躲避、拉距离、挑稳妥反弹角开火）
  sniper: {
    name: "稳健狙击",
    decide(state, api, memory) {
      const me = state.me, enemy = state.enemy, C = api.constants, now = state.time;
      if (!me.alive) return {};
      const dodge = makeDodge(state, api, 48, 380);
      if (dodge) return dodge;
      if (!enemy || !enemy.alive) return {};
      // 优先检查所有存活敌人里最容易命中的目标
      const targets = (state.enemies || [enemy]).slice(0, 3);
      if (!memory.aim || now - memory.aim.t > .28) {
        let best = null;
        for (const t of targets) {
          const r = api.aimRicochet(me, t, 3, 280);
          if (r && r.eta < 3.4 && (!best || r.eta < best.eta)) best = { ...r, target: t };
        }
        memory.aim = { t: now, best };
      }
      const b = memory.aim.best;
      if (b && b.target && b.target.alive) {
        const ready = Math.abs(api.angleDiff(b.angle, me.angle)) <= C.rotationSpeed * C.dt + 1e-9;
        const fire = ready && me.canFire && me.ammo >= 2 && (now - (memory.lastShot ?? -9) > .65) && api.willHit(me, b.target, b.angle).hit;
        if (fire) memory.lastShot = now;
        return { turnTo: b.angle, fire };
      }
      // 距离太近则找远离最近敌人的格子，否则稳步推进
      const d = api.distance(me, enemy);
      if (d < C.cell * 1.4) {
        const away = api.angleTo(enemy, me);
        return { turnTo: away, forward: Math.abs(api.angleDiff(away, me.angle)) < .5 };
      }
      return moveTowardCellPath(state, api, enemy, .35);
    }
  },
  // 4号位默认：突击先锋（积极绕弯拉近距离、直射与短反弹快攻）
  rusher: {
    name: "突击先锋",
    decide(state, api, memory) {
      const me = state.me, enemy = state.enemy, C = api.constants, now = state.time;
      if (!me.alive) return {};
      const dodge = makeDodge(state, api, 34, 300);
      if (dodge) return dodge;
      if (!enemy || !enemy.alive) return {};
      const direct = api.angleTo(me, enemy);
      const canDirect = api.lineClear(me.x, me.y, enemy.x, enemy.y, C.bulletRadius) && api.willHit(me, enemy, direct, 240).hit;
      if (canDirect) {
        const ready = Math.abs(api.angleDiff(direct, me.angle)) <= C.rotationSpeed * C.dt + .04;
        return { turnTo: direct, forward: api.distance(me, enemy) > C.cell * 1.2 && ready, fire: ready && me.canFire };
      }
      if (!memory.scan || now - memory.scan.t > .25) {
        const r = api.aimRicochet(me, enemy, 3, 220);
        memory.scan = { t: now, aim: r && r.eta < 2.4 ? r : null };
      }
      if (memory.scan.aim) {
        const a = memory.scan.aim.angle;
        const ready = Math.abs(api.angleDiff(a, me.angle)) <= C.rotationSpeed * C.dt + 1e-9;
        return { turnTo: a, fire: ready && me.canFire && api.willHit(me, enemy, a, 220).hit };
      }
      return moveTowardCellPath(state, api, enemy, .45);
    }
  },
  // 5号位默认：弹幕游侠（中场巡逻 + 压制射击）
  ranger: {
    name: "弹幕游侠",
    decide(state, api, memory) {
      const me = state.me, enemy = state.enemy, C = api.constants, now = state.time;
      if (!me.alive) return {};
      const dodge = makeDodge(state, api, 40, 340);
      if (dodge) return dodge;
      if (!enemy || !enemy.alive) return {};
      if (!memory.scan || now - memory.scan.t > .3) {
        const r = api.aimRicochet(me, enemy, 3, 260);
        memory.scan = { t: now, aim: r && r.eta < 3.0 ? r : null };
      }
      if (memory.scan.aim && me.ammo >= 2) {
        const a = memory.scan.aim.angle;
        const ready = Math.abs(api.angleDiff(a, me.angle)) <= C.rotationSpeed * C.dt + 1e-9;
        if (ready && me.canFire && api.willHit(me, enemy, a, 260).hit) return { turnTo: a, fire: true };
        return { turnTo: a };
      }
      if (!memory.wp || now > memory.wp.until || api.distance(me, memory.wp) < 22) {
        const c = Math.random() * state.arena.cols | 0, r = Math.random() * state.arena.rows | 0;
        memory.wp = { x: (c + .5) * C.cell, y: (r + .5) * C.cell, until: now + 3.5 };
      }
      return moveTowardCellPath(state, api, memory.wp, .42);
    }
  },
  // 6号位默认：铁壁反击（强力保命 + 高把握反击）
  bastion: {
    name: "铁壁反击",
    decide(state, api, memory) {
      const me = state.me, enemy = state.enemy, C = api.constants, now = state.time;
      if (!me.alive) return {};
      const dodge = makeDodge(state, api, 52, 400);
      if (dodge) return dodge;
      if (!enemy || !enemy.alive) return {};
      if (!memory.scan || now - memory.scan.t > .24) {
        const r = api.aimRicochet(me, enemy, 2, 260);
        memory.scan = { t: now, aim: r && r.eta < 3.2 ? r : null };
      }
      if (memory.scan.aim) {
        const a = memory.scan.aim.angle;
        const ready = Math.abs(api.angleDiff(a, me.angle)) <= C.rotationSpeed * C.dt + 1e-9;
        return { turnTo: a, fire: ready && me.canFire && api.willHit(me, enemy, a, 260).hit };
      }
      return moveTowardCellPath(state, api, enemy, .35);
    }
  }
};
