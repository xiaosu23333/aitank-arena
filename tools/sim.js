"use strict";

const { readFileSync } = require("node:fs");
const { basename } = require("node:path");
const { parseArgs } = require("node:util");
const { MAZE_PRESETS, createMatch, seededRandom } = require("../src/engine.js");
const { compile, withField, actionFrom } = require("../src/bot-runtime.js");

const usage = "用法：node tools/sim.js [--rounds 50] [--maze 8x6] [--limit 90] [--seed 1] [--sym] [--json] AI1.js AI2.js [AI3.js …]";

function parseOptions(args, extra = {}) {
  const { values, positionals: files } = parseArgs({
    args, allowPositionals: true,
    options: {
      rounds: { type: "string", default: "50" },
      maze: { type: "string", default: "8x6" },
      limit: { type: "string", default: "90" },
      seed: { type: "string", default: "1" },
      sym: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      ...extra
    }
  });
  if (files.length < 2 || files.length > 6) throw new Error("请指定 2 至 6 个 AI 脚本");
  if (!Object.hasOwn(MAZE_PRESETS, values.maze)) throw new Error("迷宫尺寸可选：" + Object.keys(MAZE_PRESETS).join("、"));
  for (const key of new Set(["rounds", "limit", "seed", ...Object.keys(extra)])) {
    if (!/^[1-9]\d*$/.test(values[key]) || !Number.isSafeInteger(Number(values[key]))) {
      throw new Error("--" + key + " 需要正整数");
    }
    values[key] = Number(values[key]);
  }
  return { ...values, files };
}

function simulate(options) {
  const { files, rounds, maze, limit, seed, sym } = options;
  const game = createMatch({ mazeSize: maze, symmetric: sym, timeLimit: limit, bestOf: 0 }, files.map(() => ({})), {
    random: seededRandom(seed)
  });
  const players = files.map((file, index) => {
    const source = readFileSync(file, "utf8");
    try {
      const bot = compile(source, () => game.field.constants, seededRandom(seed + index + 1));
      game.tanks[index].scriptName = bot.name || basename(file);
      return { bot, memory: {}, calls: 0, total: 0, max: 0, errors: 0, firstError: "" };
    } catch (error) {
      throw new Error(file + "：" + error.message);
    }
  });
  const totals = { rounds, draws: 0, timeouts: 0, time: 0 };

  function report(player, error) {
    player.errors++;
    if (!player.firstError) player.firstError = error.message;
  }

  game.start();
  for (let round = 0; round < rounds; round++) {
    players.forEach((player, index) => {
      player.memory = {};
      try {
        const field = game.field;
        player.bot.start?.(withField(game.stateFor(game.tanks[index]), field), field.api, player.memory);
      } catch (error) { report(player, error); }
    });
    while (game.phase === "playing" || game.phase === "closing") {
      const actions = players.map((player, index) => {
        const tank = game.tanks[index];
        if (!tank.alive) return;
        const before = performance.now();
        try {
          const field = game.field;
          const action = actionFrom(player.bot.decide(withField(game.stateFor(tank, true), field), field.api, player.memory));
          if (action.name) tank.scriptName = action.name;
          return action;
        } catch (error) {
          report(player, error);
        } finally {
          const cost = performance.now() - before;
          player.calls++;
          player.total += cost;
          player.max = Math.max(player.max, cost);
        }
      });
      game.step(actions);
    }
    totals.time += game.time;
    if (game.history[0].outcome === "timeout") totals.timeouts++;
    if (round + 1 < rounds) game.nextRound();
  }
  return {
    ...totals, draws: game.draws, maze, seed,
    tanks: players.map(({ calls, total, max, errors, firstError }, index) => ({
      name: game.nameOf(game.tanks[index]), wins: game.tanks[index].score,
      ms: calls ? total / calls : 0, calls, total, max, err: errors, firstError
    }))
  };
}

function printReport(report) {
  console.log(report.rounds + " 局 · " + report.tanks.length + " 人 · " + report.maze +
    " · 平均 " + (report.time / report.rounds).toFixed(1) + " 秒 · 平局 " + report.draws + "（超时 " + report.timeouts + "）");
  for (const tank of report.tanks) {
    console.log(tank.name + " · 胜 " + tank.wins + "（" + (100 * tank.wins / report.rounds).toFixed(1) +
      "%）· 平均 " + tank.ms.toFixed(2) + " ms · 峰值 " + tank.max.toFixed(2) + " ms · 报错 " + tank.err);
    if (tank.firstError) console.log("  首条报错：" + tank.firstError);
  }
}

if (require.main === module) {
  try {
    const options = parseOptions(process.argv.slice(2));
    const report = simulate(options);
    if (options.json || process.env.JSON === "1") console.log("JSON:" + JSON.stringify(report));
    else printReport(report);
  } catch (error) {
    console.error(error.message + "\n" + usage);
    process.exitCode = 1;
  }
}

module.exports = { parseOptions, simulate, printReport };
