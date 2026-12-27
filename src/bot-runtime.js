"use strict";

const ArenaBotRuntime = (() => {
  const engine = typeof module === "object" ? require("./engine.js") : ArenaEngine;
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const GeneratorFunction = Object.getPrototypeOf(function* () {}).constructor;
  const AsyncGeneratorFunction = Object.getPrototypeOf(async function* () {}).constructor;

  function requireSync(fn) {
    const constructor = Object.getPrototypeOf(fn).constructor;
    if ([AsyncFunction, GeneratorFunction, AsyncGeneratorFunction].includes(constructor)) {
      throw new TypeError("AI 回调必须是同步函数");
    }
    return fn;
  }

  function compile(source, getConstants, random = Math.random) {
    let definition;
    function register(first, second) {
      if (definition) throw new Error("每个脚本只能注册一个 AI");
      const raw = typeof first === "string" ? second : first;
      const decide = typeof raw === "function" ? raw : raw?.decide ?? raw?.think;
      if (typeof decide !== "function") throw new Error("请提供 decide(state, api, memory) 函数");
      const start = typeof raw?.onRoundStart === "function" ? requireSync(raw.onRoundStart) : null;
      definition = { name: typeof raw?.name === "string" && typeof raw !== "function" ? engine.cleanName(raw.name) : "", decide: requireSync(decide), start };
    }
    const arena = Object.freeze({ register, get constants() { return getConstants(); } });
    const math = Object.create(Math, { random: { value: random } });
    new Function("registerBot", "TankArena", "Math", source)(register, arena, math);
    if (!definition) throw new Error("脚本没有同步调用 registerBot(...)");
    return definition;
  }

  function withField(state, field) {
    return { ...state, walls: field.walls, maze: field.maze, constants: field.constants };
  }

  function actionFrom(value) {
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        typeof value.then === "function" || typeof value.next === "function") {
      throw new TypeError("decide 必须同步返回动作对象，例如 {}");
    }
    return {
      name: typeof value.name === "string" ? engine.cleanName(value.name) : "",
      forward: Boolean(value.forward), backward: Boolean(value.backward),
      left: Boolean(value.left), right: Boolean(value.right), fire: Boolean(value.fire),
      turnTo: Number.isFinite(value.turnTo) ? value.turnTo : undefined
    };
  }

  return { compile, withField, actionFrom };
})();

if (typeof module === "object") module.exports = ArenaBotRuntime;
