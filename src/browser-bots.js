"use strict";

const BrowserBots = (() => {
  async function readText(path) {
    const response = await fetch(path);
    if (!response.ok) throw new Error("无法读取 " + path + "（" + response.status + "）");
    return response.text();
  }

  async function create() {
    const [sandbox, ...scripts] = await Promise.all([
      "src/bot-sandbox.html", "src/engine.js", "src/bot-runtime.js", "src/bot-worker.js"
    ].map(readText));
    const frame = document.createElement("iframe");
    frame.hidden = true;
    frame.title = "选手运行空间";
    frame.setAttribute("sandbox", "allow-scripts");
    frame.srcdoc = sandbox;
    const { port1: control, port2 } = new MessageChannel();
    const clients = new Map();
    let nextId = 0;

    try {
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("选手运行空间启动超时")), 3000);
        frame.addEventListener("load", () => {
          frame.contentWindow.postMessage(scripts.join("\n"), "*", [port2]);
        }, { once: true });
        control.onmessage = ({ data }) => {
          if (data.ready) {
            clearTimeout(timeout);
            resolve();
          }
        };
        document.body.append(frame);
      });
    } catch (error) {
      frame.remove();
      control.close();
      port2.close();
      throw error;
    }

    control.onmessage = ({ data }) => clients.get(data.id)?.close(data.error);

    function open() {
      const id = ++nextId;
      const { port1, port2 } = new MessageChannel();
      let pending, closed = false;

      function close(reason = "已停止") {
        if (closed) return;
        closed = true;
        clients.delete(id);
        port1.close();
        control.postMessage({ op: "close", id });
        if (pending) {
          clearTimeout(pending.timer);
          pending.resolve({ error: reason, stopped: true });
          pending = null;
        }
      }

      function request(op, data) {
        if (closed) return Promise.resolve({ stopped: true });
        if (pending) throw new Error("该选手仍在执行上一条指令");
        const limit = { load: 2500, round: 1000, decide: 350 }[op];
        const deadline = { load: "加载", round: "开局初始化", decide: "单帧决策" }[op];
        return new Promise(resolve => {
          const timer = setTimeout(() => close(deadline + "超时（" + limit + " ms），已停用脚本"), limit);
          pending = { timer, resolve };
          port1.postMessage({ ...data, op });
        });
      }

      port1.onmessage = ({ data }) => {
        if (!pending) return;
        clearTimeout(pending.timer);
        const { resolve } = pending;
        pending = null;
        resolve(data);
      };
      const client = { request, close, get closed() { return closed; } };
      clients.set(id, client);
      control.postMessage({ op: "open", id }, [port2]);
      return client;
    }

    return { open };
  }

  return { create, readText };
})();
