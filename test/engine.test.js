"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { MAZE_PRESETS, createField, createMatch, seededRandom, DT } = require("../src/engine.js");
const { compile, withField, actionFrom } = require("../src/bot-runtime.js");

test("四张迷宫支持连通寻路、六人不同出生位及双人镜像", () => {
  for (const key of Object.keys(MAZE_PRESETS)) {
    const field = createField(key, { symmetric: true, random: seededRandom(29) });
    const { width, height, cell, cols, rows } = field.constants;
    for (let c = 0; c < cols; c++) {
      for (let r = 0; r < rows; r++) {
        if (!c && !r) continue;
        assert.ok(field.api.findPath(cell / 2, cell / 2, (c + .5) * cell, (r + .5) * cell).length);
      }
    }
    field.maze.vWalls.forEach((column, c) => column.forEach((wall, r) =>
      assert.equal(wall, field.maze.vWalls[cols - c][rows - r - 1])));
    field.maze.hWalls.forEach((column, c) => column.forEach((wall, r) =>
      assert.equal(wall, field.maze.hWalls[cols - c - 1][rows - r])));
    assert.equal(new Set(field.spawns(6).map(tank => tank.x + ";" + tank.y)).size, 6);
    const [first, second] = field.spawns(2);
    assert.equal(first.x + second.x, width);
    assert.equal(first.y + second.y, height);
    assert.ok(Math.abs(Math.abs(field.api.angleDiff(first.a, second.a)) - Math.PI) < 1e-12);
    assert.equal(field.api.lineClear(10, 10, Infinity, 10), false);
  }
});

function gameWithTwo({ bestOf = 1, timeLimit = 60 } = {}) {
  const game = createMatch({ mazeSize: "6x4", timeLimit, bestOf }, [{}, {}], { random: seededRandom(33) });
  Object.assign(game.tanks[0], { x: 20, y: 34, a: 0 });
  Object.assign(game.tanks[1], { x: 48, y: 34, a: Math.PI });
  game.start();
  return game;
}

test("命中后需等足 90 帧，期间兼容 enemy 的空值", () => {
  const game = gameWithTwo();
  game.step([{ fire: true }, {}]);
  assert.equal(game.phase, "closing");
  const state = game.stateFor(game.tanks[0], true);
  assert.equal(state.enemy, null);
  assert.deepEqual(state.enemies, []);
  assert.equal(state.time, 2 * DT);
  for (let frame = 0; frame < 89; frame++) game.step([{}, {}]);
  assert.equal(game.phase, "closing");
  game.step([{}, {}]);
  assert.equal(game.phase, "match");
  assert.equal(game.tanks[0].score, 1);
});

test("同帧双方开火可互相击毁，单局正确结算平局", () => {
  const game = gameWithTwo();
  game.step([{ fire: true }, { fire: true }]);
  assert.equal(game.phase, "match");
  assert.equal(game.history[0].outcome, "draw");
  assert.equal(game.draws, 1);
});

test("物理时间严格按帧计算，时限和跳过均计入赛制", () => {
  const game = gameWithTwo({ bestOf: 3, timeLimit: 1 });
  for (let frame = 0; frame < 59; frame++) game.step([]);
  assert.equal(game.phase, "playing");
  game.step([]);
  assert.equal(game.phase, "over");
  assert.equal(game.history[0].outcome, "timeout");
  assert.equal(game.time, 1);
  game.nextRound();
  game.skip();
  assert.equal(game.history[0].outcome, "skipped");
  game.nextRound();
  game.skip();
  assert.equal(game.phase, "match");
  assert.equal(game.draws, 3);
});

test("相同旧版 AI 可以独立装载，异步注册与非法返回会明确失败", () => {
  const game = gameWithTwo();
  const field = game.field;
  const source = 'let count = 0; TankArena.register("red", {name: "计数", think() { return { turnTo: ++count }; }});';
  const first = compile(source, () => field.constants);
  const second = compile(source, () => field.constants);
  const state = withField(game.stateFor(game.tanks[0]), field);
  assert.equal(first.name, "计数");
  assert.equal(first.decide(state, field.api, {}).turnTo, 1);
  assert.equal(first.decide(state, field.api, {}).turnTo, 2);
  assert.equal(second.decide(state, field.api, {}).turnTo, 1);
  assert.equal(state.constants, field.api.constants);
  assert.ok(Object.isFrozen(state.maze.vWalls[0]));
  assert.throws(() => compile("registerBot({ async decide() {} });", () => field.constants), /同步/);
  assert.throws(() => compile("registerBot(() => ({})); registerBot(() => ({}));", () => field.constants), /只能注册一个/);
  assert.throws(() => actionFrom(Promise.resolve({})), /同步返回/);
  assert.throws(() => actionFrom(null), /动作对象/);
});

test("多人内置策略都能通过与浏览器相同的注册方式载入", () => {
  const field = createField("8x6");
  const source = readFileSync(join(__dirname, "../bots/presets.js"), "utf8");
  for (const key of ["hunter", "sniper", "rusher", "ranger", "bastion"]) {
    const bot = compile(source + "\nregisterBot(BUILTIN_BOTS[" + JSON.stringify(key) + "]);", () => field.constants);
    assert.ok(bot.name);
  }
});
