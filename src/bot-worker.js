"use strict";

(() => {
  self.addEventListener("message", event => {
    const port = event.ports[0];
    const reply = port.postMessage.bind(port);
    const now = performance.now.bind(performance);
    let field, bot, memory;

    // 只让赛场创建选手线程，避免脚本脱离赛场的调度与终止控制。
    Object.defineProperties(self, {
      Worker: { value: undefined },
      SharedWorker: { value: undefined }
    });

    port.onmessage = ({ data }) => {
      const started = now();
      try {
        if (data.op === "load") {
          field = ArenaEngine.createField(data.preset, { maze: data.maze });
          bot = ArenaBotRuntime.compile(data.source, () => field.constants);
          reply({ name: bot.name });
        } else if (data.op === "round") {
          field = ArenaEngine.createField(data.preset, { maze: data.maze });
          memory = {};
          bot.start?.(ArenaBotRuntime.withField(data.state, field), field.api, memory);
          reply({});
        } else if (data.op === "decide") {
          const action = ArenaBotRuntime.actionFrom(bot.decide(ArenaBotRuntime.withField(data.state, field), field.api, memory));
          reply({ action, cost: now() - started });
        }
      } catch (error) {
        reply({ error: String(error?.message ?? error).slice(0, 240), cost: now() - started });
      }
    };
  }, { once: true });
})();
