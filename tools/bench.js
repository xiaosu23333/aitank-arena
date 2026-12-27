"use strict";

const { execFile } = require("node:child_process");
const { join } = require("node:path");
const { promisify } = require("node:util");
const { parseOptions, printReport } = require("./sim.js");

const run = promisify(execFile);
const usage = "用法：node tools/bench.js [--procs 6] [--rounds 10] [--maze 8x6] [--limit 40] [--seed 100] [--sym] AI1.js AI2.js";

async function main() {
  const options = parseOptions(process.argv.slice(2), {
    procs: { type: "string", default: "6" },
    rounds: { type: "string", default: "10" },
    limit: { type: "string", default: "40" },
    seed: { type: "string", default: "100" }
  });
  if (options.procs > 32) throw new Error("--procs 最多为 32");
  const results = await Promise.all(Array.from({ length: options.procs }, async (_, index) => {
    const args = [join(__dirname, "sim.js"), "--rounds", options.rounds, "--maze", options.maze,
      "--limit", options.limit, "--seed", options.seed + index, "--json"];
    if (options.sym) args.push("--sym");
    try {
      const { stdout } = await run(process.execPath, [...args.map(String), "--", ...options.files]);
      const line = stdout.trimEnd().split("\n").at(-1);
      if (!line?.startsWith("JSON:")) throw new Error("模拟器未返回结果");
      return JSON.parse(line.slice(5));
    } catch (error) {
      throw new Error("种子 " + (options.seed + index) + " 执行失败：" + (error.stderr?.trim() || error.message));
    }
  }));
  const sum = (values, field) => values.reduce((total, value) => total + value[field], 0);
  const tanks = options.files.map((_, index) => {
    const stats = results.map(result => result.tanks[index]);
    const calls = sum(stats, "calls");
    const total = sum(stats, "total");
    return {
      name: stats[0].name, wins: sum(stats, "wins"), calls, total, ms: calls ? total / calls : 0,
      max: Math.max(...stats.map(item => item.max)), err: sum(stats, "err"),
      firstError: stats.find(item => item.firstError)?.firstError
    };
  });
  const report = {
    rounds: sum(results, "rounds"), draws: sum(results, "draws"), timeouts: sum(results, "timeouts"),
    time: sum(results, "time"), tanks, maze: options.maze
  };
  if (options.json) console.log("JSON:" + JSON.stringify(report));
  else printReport(report);
}

main().catch(error => {
  console.error(error.message + "\n" + usage);
  process.exitCode = 1;
});
