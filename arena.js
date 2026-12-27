"use strict";

(() => {
  const { MAZE_PRESETS, createMatch, cleanName, DT } = ArenaEngine;
  const { colors, colorOf } = ArenaView;
  const $ = id => document.getElementById(id);
  const storageKey = "aitank-arena.settings";
  const maxScriptBytes = 256 * 1024;
  const presets = [
    { id: "red", name: "弹道猎手（红）", path: "bots/red_bot.js" },
    { id: "blue", name: "游击手（蓝）", path: "bots/blue_bot.js" },
    { id: "sniper", name: "稳健狙击" },
    { id: "rusher", name: "突击先锋" },
    { id: "ranger", name: "弹幕游侠" },
    { id: "bastion", name: "铁壁反击" },
    { id: "hunter", name: "弹道猎手" }
  ];
  const selectOr = (value, choices, backup) => choices.includes(value) ? value : backup;
  const sizeOf = text => new TextEncoder().encode(text).length;
  const dialog = $("configDialog");
  const view = ArenaView.create($("cv"), $("stage"));
  const scriptCache = new Map();
  const settings = readSettings();
  let broker, session, draft, loading = true, validating = false, speed = settings.speed;

  function readSettings() {
    let raw = {};
    try {
      raw = JSON.parse(localStorage.getItem(storageKey) || localStorage.getItem("aitank_arena_v3") || "{}") ?? {};
    } catch { /* 浏览器禁用本地存储时仍可手动配置。 */ }
    const slots = Array.from({ length: 6 }, (_, index) => {
      const old = raw.slots?.[index] ?? {};
      return {
        colorId: selectOr(old.colorId, colors.map(color => color.id), colors[index].id),
        customName: typeof old.customName === "string" ? cleanName(old.customName) : "",
        preset: selectOr(old.preset, presets.map(preset => preset.id), presets[index].id),
        source: "", fileName: ""
      };
    });
    return {
      playerCount: selectOr(Number(raw.playerCount), [2, 3, 4, 5, 6], 2),
      bestOf: selectOr(Number(raw.bestOf), [0, 1, 3, 5, 7, 10, 20], 5),
      mazeSize: selectOr(raw.mazeSize, Object.keys(MAZE_PRESETS), "8x6"),
      timeLimit: selectOr(Number(raw.timeLimit), [0, 60, 90, 120, 180], 90),
      symmetric: raw.symmetric === true,
      speed: selectOr(Number(raw.speed), [1, 2, 4, 8], 1),
      slots
    };
  }

  function saveSettings() {
    const slots = settings.slots.map(({ colorId, customName, preset }) => ({ colorId, customName, preset }));
    try {
      localStorage.setItem(storageKey, JSON.stringify({ ...settings, speed, slots }));
    } catch { /* 当前页面仍保留设置。 */ }
  }

  function appendOption(select, label, value) {
    select.add(new Option(label, value));
  }

  function loadText(path) {
    if (!scriptCache.has(path)) {
      scriptCache.set(path, BrowserBots.readText(path).catch(error => {
        scriptCache.delete(path);
        throw error;
      }));
    }
    return scriptCache.get(path);
  }

  async function fetchSource(slot) {
    if (slot.source.trim()) return slot.source;
    const preset = presets.find(item => item.id === slot.preset);
    if (preset.path) return loadText(preset.path);
    const source = await loadText("bots/presets.js");
    return source + "\nregisterBot(BUILTIN_BOTS[" + JSON.stringify(preset.id) + "]);";
  }

  async function buildSession(config) {
    const slots = config.slots.slice(0, config.playerCount);
    const game = createMatch(config, slots.map(slot => ({ customName: cleanName(slot.customName), colorId: slot.colorId })), { onDestroy: view.burst });
    const clients = slots.map(() => broker.open());
    const stats = clients.map(() => ({ calls: 0, sum: 0, max: 0, errors: 0, lastError: "" }));
    const errors = await Promise.all(slots.map(async (slot, index) => {
      try {
        const source = await fetchSource(slot);
        const result = await clients[index].request("load", { source, preset: config.mazeSize, maze: game.field.maze });
        game.tanks[index].scriptName = result.name;
        return result.error;
      } catch (error) {
        return error.message;
      }
    }));
    if (errors.some(Boolean)) {
      clients.forEach(client => client.close());
      return { errors };
    }
    return { config, game, clients, stats, paused: false, debt: 0, intermission: 0, revision: 0, roundField: null };
  }

  function setSession(next) {
    session?.clients.forEach(client => client.close());
    session = next;
    refreshCards();
  }

  function statsFor(current, index, result) {
    const stat = current.stats[index];
    if (Number.isFinite(result.cost)) {
      stat.calls++;
      stat.sum += result.cost;
      stat.max = Math.max(stat.max, result.cost);
    }
    if (result.error) {
      stat.errors++;
      stat.lastError = result.error;
    }
  }

  async function runFrames(current) {
    current.busy = true;
    const { game, clients } = current;
    const revision = current.revision;
    const until = performance.now() + 12;
    try {
      while (current === session && !current.paused && !dialog.open && !document.hidden &&
             current.debt >= DT && ["playing", "closing"].includes(game.phase)) {
        if (current.roundField !== game.field) {
          const field = game.field;
          const results = await Promise.all(clients.map((client, index) => client.request("round", {
            preset: current.config.mazeSize, maze: field.maze, state: game.stateFor(game.tanks[index])
          })));
          if (current !== session || revision !== current.revision) break;
          current.roundField = field;
          results.forEach((result, index) => statsFor(current, index, result));
          if (current.paused || dialog.open || document.hidden) break;
        }
        if (!current.actions) {
          const results = await Promise.all(clients.map((client, index) => {
            const tank = game.tanks[index];
            return tank.alive ? client.request("decide", { state: game.stateFor(tank, true) }) : null;
          }));
          if (current !== session || revision !== current.revision) break;
          results.forEach((result, index) => {
            if (!result) return;
            statsFor(current, index, result);
            if (result.action?.name) game.tanks[index].scriptName = result.action.name;
          });
          current.actions = results.map(result => result?.action);
          if (current.paused || dialog.open || document.hidden) break;
        }
        current.debt -= DT;
        game.step(current.actions);
        current.actions = null;
        if (performance.now() >= until) break;
      }
    } finally {
      current.busy = false;
    }
  }

  function refreshCards() {
    const board = $("scoreboard");
    board.replaceChildren();
    board.style.setProperty("--columns", Math.min(3, session.game.tanks.length));
    session.cards = session.game.tanks.map(tank => {
      const card = document.createElement("article");
      card.className = "score-card";
      card.style.setProperty("--player-color", colorOf(tank.colorId));
      card.innerHTML = '<span class="player-dot" aria-hidden="true"></span><div><strong class="player-name"></strong><span class="player-status"></span></div><b class="player-score"></b>';
      board.append(card);
      return card;
    });
  }

  function updateHUD() {
    const { game, config, stats, cards } = session;
    const phase = game.phase;
    const playing = phase === "playing" || phase === "closing" || phase === "over";
    const locked = loading || validating;
    const seconds = Math.floor(game.time);
    $("roundClock").textContent = String(Math.floor(seconds / 60)).padStart(2, "0") + ":" + String(seconds % 60).padStart(2, "0");
    const stateLabel = { ready: "待开赛", playing: "对战中", closing: "残局缓冲", over: "局间休息", match: "比赛结束" }[phase];
    const roundLabel = "第 " + game.round + " 局" + (config.bestOf ? " / " + config.bestOf : "");
    const status = locked ? "加载选手中" : session.paused && playing ? "已暂停" : stateLabel + " · " + roundLabel;
    if ($("roundMeta").textContent !== status) $("roundMeta").textContent = status;
    $("matchRules").textContent = config.playerCount + " 人 · " + MAZE_PRESETS[config.mazeSize].label +
      (config.symmetric ? "（对称）" : "") + (config.timeLimit ? " · " + config.timeLimit + " 秒 / 局" : " · 不限时");
    $("mainActionBtn").textContent = phase === "ready" ? "开始对战"
      : phase === "match" ? "再来一场" : session.paused ? "继续" : "暂停";
    $("skipBtn").textContent = phase === "ready" ? "换地图" : phase === "over" ? "下一局" : "跳过本局";
    $("skipBtn").disabled = locked || phase === "match";
    for (const id of ["configBtn", "mainActionBtn", "restartBtn"]) $(id).disabled = locked;

    cards.forEach((card, index) => {
      const tank = game.tanks[index];
      const stat = stats[index];
      card.classList.toggle("eliminated", !tank.alive);
      card.querySelector(".player-name").textContent = game.nameOf(tank);
      card.querySelector(".player-score").textContent = tank.score;
      const line = card.querySelector(".player-status");
      line.classList.toggle("error", stat.errors > 0);
      line.textContent = session.clients[index].closed ? "脚本已停用" : stat.errors ? "脚本报错 ×" + stat.errors
        : !tank.alive ? "已淘汰" : phase === "ready" ? "已就绪" : "余弹 " + (game.field.constants.magazine - tank.live);
      line.title = stat.lastError;
    });

    let title = "", detail = "";
    if (phase === "match") {
      const ordered = game.rankings();
      title = ordered[0].score === ordered[1].score ? "并列第一" : game.nameOf(ordered[0]) + " 获胜";
      detail = ordered.map(tank => game.nameOf(tank) + " " + tank.score).join(" · ");
    } else if (session.paused && playing) {
      title = "已暂停";
    } else if (phase === "over") {
      title = game.notice;
    }
    const overlay = $("stageOverlay");
    overlay.hidden = !title;
    if (title && overlay.dataset.title !== title + "|" + detail) {
      overlay.dataset.title = title + "|" + detail;
      const heading = document.createElement("strong");
      heading.textContent = title;
      const summary = document.createElement("p");
      summary.textContent = detail;
      overlay.replaceChildren(heading);
      if (detail) overlay.append(summary);
    }

    if (!$("debugDrawer").hidden) {
      const players = stats.map((stat, index) => {
        const line = document.createElement("p");
        const average = stat.calls ? stat.sum / stat.calls : 0;
        line.textContent = game.nameOf(game.tanks[index]) + " · 平均 " + average.toFixed(2) + " ms · 峰值 " + stat.max.toFixed(2) + " ms";
        if (stat.lastError) {
          const error = document.createElement("span");
          error.className = "error";
          error.textContent = stat.lastError;
          line.append(document.createElement("br"), error);
        }
        return line;
      });
      $("dbgPlayers").replaceChildren(...players);
      if ($("history").dataset.key !== String(game.round) + "|" + phase || historySession !== session) {
        $("history").dataset.key = String(game.round) + "|" + phase;
        historySession = session;
        const entries = game.history.map(round => {
          const item = document.createElement("li");
          item.textContent = "第 " + round.round + " 局 · " + round.reason + " · " + round.time.toFixed(1) + " 秒";
          return item;
        });
        if (!entries.length) {
          const item = document.createElement("li");
          item.textContent = "本场尚无已结束的对局";
          entries.push(item);
        }
        $("history").replaceChildren(...entries);
      }
    }
  }

  function fillConfig() {
    $("cfgCount").value = draft.playerCount;
    $("cfgBestOf").value = draft.bestOf;
    $("cfgMazeSize").value = draft.mazeSize;
    $("cfgTimeLimit").value = draft.timeLimit;
    $("cfgSymmetric").checked = draft.symmetric;
  }

  function renderSlots() {
    const list = $("cfgPlayerList");
    list.replaceChildren();
    draft.slots.slice(0, draft.playerCount).forEach((slot, index) => {
      const row = document.createElement("details");
      row.className = "slot";
      row.open = index < 2 || Boolean(slot.error);
      row.innerHTML = '<summary></summary><div class="slot-grid"><label>名称<input type="text" maxlength="16" placeholder="使用脚本名称"></label><label>颜色<select class="slot-color"></select></label><label>脚本来源<select class="slot-preset"></select></label></div><div class="editor"><label class="editor-label">JavaScript 代码<textarea spellcheck="false" placeholder="registerBot({ decide(state, api, memory) { return {}; } });"></textarea></label><div class="editor-actions"><button type="button">导入 .js 文件</button><input type="file" accept=".js,.mjs,.txt,text/javascript,text/plain" hidden><span></span></div></div><p class="slot-error" role="alert" hidden></p>';
      const title = row.querySelector("summary");
      const name = row.querySelector('input[type="text"]');
      const color = row.querySelector(".slot-color");
      const preset = row.querySelector(".slot-preset");
      const editor = row.querySelector(".editor");
      const code = row.querySelector("textarea");
      const fileInput = editor.querySelector('input[type="file"]');
      const fileLabel = editor.querySelector("span");
      const issue = row.querySelector(".slot-error");

      function refresh() {
        const selected = presets.find(item => item.id === slot.preset);
        const source = slot.edit ? "自定义脚本" : selected.name;
        title.textContent = "选手 " + (index + 1) + " · " + (slot.customName || source);
        title.style.color = colorOf(slot.colorId);
        editor.hidden = !slot.edit;
        fileLabel.textContent = slot.fileName || "支持粘贴代码，或从文件导入。";
        issue.hidden = !slot.error;
        issue.textContent = slot.error || "";
      }

      name.value = slot.customName;
      colors.forEach(item => appendOption(color, item.name, item.id));
      color.value = slot.colorId;
      presets.forEach(item => appendOption(preset, item.name, item.id));
      appendOption(preset, "粘贴 / 导入 JavaScript", "custom");
      preset.value = slot.edit ? "custom" : slot.preset;
      code.value = slot.source;
      name.oninput = () => { slot.customName = name.value; refresh(); };
      color.onchange = () => { slot.colorId = color.value; refresh(); };
      preset.onchange = () => {
        slot.edit = preset.value === "custom";
        if (!slot.edit) slot.preset = preset.value;
        slot.error = "";
        refresh();
        if (slot.edit) code.focus();
      };
      let fileVersion = 0;
      code.oninput = () => {
        fileVersion++;
        slot.source = code.value;
        slot.fileName = "";
        slot.error = "";
        refresh();
      };
      editor.querySelector("button").onclick = () => { fileInput.value = ""; fileInput.click(); };
      fileInput.onchange = async () => {
        const file = fileInput.files[0];
        if (!file) return;
        const version = ++fileVersion;
        if (file.size > maxScriptBytes) {
          slot.error = "文件超过 256 KiB";
        } else {
          try {
            const source = await file.text();
            if (version !== fileVersion) return;
            slot.source = source;
            slot.fileName = file.name;
            slot.error = "";
            code.value = source;
          } catch {
            if (version !== fileVersion) return;
            slot.error = "读取文件失败";
          }
        }
        refresh();
      };
      refresh();
      list.append(row);
    });
  }

  function openConfig() {
    if (loading || dialog.open) return;
    draft = { ...settings, slots: settings.slots.map(slot => ({ ...slot, edit: Boolean(slot.source), error: "" })) };
    $("cfgStatus").textContent = "";
    fillConfig();
    renderSlots();
    dialog.showModal();
    updateHUD();
  }

  function setValidating(value) {
    validating = value;
    for (const id of ["cfgRules", "cfgSlots", "cfgCancel", "cfgClose", "cfgApply", "cfgApplyStart"]) $(id).disabled = value;
  }

  async function applyConfig(start) {
    if (validating) return;
    draft.slots.slice(0, draft.playerCount).forEach(slot => {
      if (!slot.edit) slot.error = "";
      else if (!slot.source.trim()) slot.error = "请粘贴 JavaScript 代码或导入文件";
      else if (sizeOf(slot.source) > maxScriptBytes) slot.error = "脚本超过 256 KiB";
      else slot.error = "";
    });
    if (draft.slots.slice(0, draft.playerCount).some(slot => slot.error)) {
      $("cfgStatus").textContent = "请检查标记的选手脚本";
      renderSlots();
      return;
    }
    const config = {
      ...draft,
      slots: draft.slots.map(({ colorId, customName, preset, source, fileName, edit }) => ({
        colorId, customName: cleanName(customName), preset, source: edit ? source : "", fileName: edit ? fileName : ""
      }))
    };
    setValidating(true);
    $("cfgStatus").textContent = "正在验证选手脚本…";
    try {
      const next = await buildSession(config);
      if (next.errors) {
        next.errors.forEach((error, index) => { draft.slots[index].error = error; });
        $("cfgStatus").textContent = "请检查标记的选手脚本";
        renderSlots();
        return;
      }
      setSession(next);
      Object.assign(settings, config);
      saveSettings();
      if (start) next.game.start();
      dialog.close();
    } finally {
      setValidating(false);
      updateHUD();
    }
  }

  async function reboot(start) {
    if (loading || validating || dialog.open) return;
    loading = true;
    session.paused = true;
    updateHUD();
    try {
      const next = await buildSession(settings);
      if (next.errors) throw new Error(next.errors.find(Boolean));
      setSession(next);
      if (start) next.game.start();
      $("fatal").hidden = true;
    } catch (error) {
      showError("重开失败：" + error.message);
    } finally {
      loading = false;
      updateHUD();
    }
  }

  function showError(message) {
    $("fatal").textContent = message;
    $("fatal").hidden = false;
  }

  function mainAction() {
    if (loading || validating || dialog.open || !session) return;
    const { game } = session;
    if (game.phase === "ready") game.start();
    else if (game.phase === "match") reboot(true);
    else session.paused = !session.paused;
    updateHUD();
  }

  function skip() {
    if (loading || !session) return;
    session.revision++;
    session.actions = null;
    session.debt = 0;
    session.intermission = 0;
    session.game.skip();
    updateHUD();
  }

  function setPure(active) {
    document.body.classList.toggle("pure-mode", active);
    $("pureBtn").setAttribute("aria-pressed", active);
    $("pureExit").hidden = !active;
    $(active ? "pureExit" : "pureBtn").focus();
  }

  function bindControls() {
    for (const [key, preset] of Object.entries(MAZE_PRESETS)) appendOption($("cfgMazeSize"), preset.label, key);
    const controls = { cfgCount: "playerCount", cfgBestOf: "bestOf", cfgMazeSize: "mazeSize", cfgTimeLimit: "timeLimit", cfgSymmetric: "symmetric" };
    for (const [id, key] of Object.entries(controls)) {
      $(id).onchange = ({ target }) => {
        draft[key] = target.type === "checkbox" ? target.checked : key === "mazeSize" ? target.value : Number(target.value);
        if (key === "playerCount") renderSlots();
      };
    }
    $("configBtn").onclick = openConfig;
    $("cfgClose").onclick = $("cfgCancel").onclick = () => dialog.close();
    dialog.addEventListener("cancel", event => { if (validating) event.preventDefault(); });
    $("configForm").onsubmit = event => {
      event.preventDefault();
      applyConfig(event.submitter?.value === "start").catch(error => { $("cfgStatus").textContent = error.message; });
    };
    $("mainActionBtn").onclick = mainAction;
    $("skipBtn").onclick = skip;
    $("restartBtn").onclick = () => reboot(session.game.phase !== "ready");
    $("speed").value = speed;
    $("speed").onchange = event => { speed = Number(event.target.value); saveSettings(); };
    $("pureBtn").onclick = () => setPure(true);
    $("pureExit").onclick = () => setPure(false);
    $("debugBtn").onclick = () => {
      $("debugDrawer").hidden = !$("debugDrawer").hidden;
      $("debugBtn").setAttribute("aria-expanded", !$("debugDrawer").hidden);
      if (session) updateHUD();
    };
    window.addEventListener("keydown", event => {
      if (event.repeat || event.ctrlKey || event.altKey || event.metaKey || dialog.open || !session) return;
      if (event.target.matches("input,select,textarea,[contenteditable]")) return;
      if (event.code === "Space" && !event.target.closest("button,a,summary")) {
        event.preventDefault();
        mainAction();
      } else if (event.key.toLowerCase() === "r") reboot(session.game.phase !== "ready");
      else if (event.key.toLowerCase() === "h") setPure($("pureExit").hidden);
      else if (event.key === "Escape" && !$("pureExit").hidden) setPure(false);
    });
  }

  let last = performance.now(), hudAt = 0, historySession;

  function loop(now) {
    const real = Math.min(.1, Math.max(0, (now - last) / 1000));
    last = now;
    if (session) {
      view.render(session.game, real);
      if (now >= hudAt) {
        hudAt = now + 100;
        updateHUD();
      }
      if (!loading && !session.paused && !dialog.open && !document.hidden) {
        const game = session.game;
        if (game.phase === "over") {
          session.intermission += real * speed;
          if (session.intermission >= 1.15 && !session.busy) {
            session.intermission = 0;
            session.debt = 0;
            game.nextRound();
          }
        } else if (game.phase === "playing" || game.phase === "closing") {
          session.debt = Math.min(.3, session.debt + real * speed);
          if (!session.busy && session.debt >= DT) {
            runFrames(session).catch(error => { session.paused = true; showError(error.message); });
          }
        }
      }
    }
    requestAnimationFrame(loop);
  }

  async function boot() {
    if (location.protocol === "file:") throw new Error("请通过本地 HTTP 或 GitHub Pages 打开。项目目录执行 npm start，再访问 http://localhost:8080。");
    broker = await BrowserBots.create();
    const next = await buildSession(settings);
    if (next.errors) throw new Error(next.errors.find(Boolean));
    setSession(next);
    loading = false;
    updateHUD();
    if (location.hash === "#pure") setPure(true);
    requestAnimationFrame(loop);
  }

  bindControls();
  boot().catch(error => {
    $("roundMeta").textContent = "启动失败";
    showError(error.message);
  });
})();
