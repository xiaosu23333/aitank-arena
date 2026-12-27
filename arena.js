"use strict";

(() => {
  const { MAZE_PRESETS, createMatch, cleanName, DT } = ArenaEngine;
  const { colors, colorOf, paletteOf } = ArenaView;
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
  const dialog = $("configBackdrop");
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
      if (stat.lastError !== result.error) stat.dismissedError = "";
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
    session.cards = session.game.tanks.map(tank => {
      const card = document.createElement("div");
      card.className = "p-card";
      card.style.setProperty("--pcol", colorOf(tank.colorId));
      card.innerHTML = '<div class="p-main"><span class="p-swatch"></span><span class="p-name"></span><span class="p-ammo"></span><b class="p-score"></b></div><div class="p-err" hidden><span class="pe-txt"></span><button class="pe-x" type="button" aria-label="关闭本条报错">×</button></div>';
      const ammo = card.querySelector(".p-ammo");
      const pips = Array.from({ length: session.game.field.constants.magazine }, () => {
        const pip = document.createElement("span");
        pip.className = "pip";
        ammo.append(pip);
        return pip;
      });
      const error = card.querySelector(".p-err");
      card.querySelector(".pe-x").onclick = () => {
        session.stats[tank.index].dismissedError = session.stats[tank.index].lastError;
        error.hidden = true;
      };
      board.append(card);
      return { card, name: card.querySelector(".p-name"), score: card.querySelector(".p-score"), pips, error, errorText: card.querySelector(".pe-txt") };
    });
  }

  function setText(element, value) {
    const text = String(value);
    if (element.textContent !== text) element.textContent = text;
  }

  function updateOverlay(current) {
    const { game } = current;
    const overlay = $("stageOverlay");
    const key = loading ? "" : game.phase === "match" ? "match"
      : game.phase === "ready" ? "ready" : current.paused ? "pause" : "";
    overlay.hidden = !key;
    if (current.overlayKey === key) return;
    current.overlayKey = key;
    if (!key) return;
    overlay.replaceChildren();

    function button(label, action, primary = false) {
      const element = document.createElement("button");
      element.type = "button";
      element.textContent = label;
      if (primary) element.className = "btn-primary";
      element.onclick = action;
      return element;
    }

    if (key === "ready") {
      const bar = document.createElement("div");
      bar.className = "ov-ready-bar";
      const label = document.createElement("span");
      label.className = "ov-ready-txt";
      label.textContent = "准备就绪";
      bar.append(label, button("配置", openConfig), button("开始对战", mainAction, true));
      overlay.append(bar);
      return;
    }

    const card = document.createElement("div");
    card.className = "ov-card";
    const title = document.createElement("div");
    title.className = "ov-title";
    card.append(title);
    const actions = document.createElement("div");
    actions.className = "ov-btns";
    if (key === "pause") {
      title.textContent = "已暂停";
      actions.append(button("继续对战", mainAction, true));
    } else {
      const ordered = game.rankings();
      title.textContent = ordered[0].score === ordered[1].score ? "系列赛结束 · 并列第一" : game.nameOf(ordered[0]) + " 获胜";
      const subtitle = document.createElement("div");
      subtitle.className = "ov-sub";
      subtitle.textContent = "共 " + game.round + " 局 · 平局 " + game.draws;
      const rankings = document.createElement("div");
      rankings.className = "rank-list";
      ordered.forEach((tank, index) => {
        const row = document.createElement("div");
        row.className = "rank-row";
        row.innerHTML = '<span class="rk-no"></span><span class="rk-dot"></span><span class="rk-name"></span><b class="rk-sc"></b>';
        row.querySelector(".rk-no").textContent = index + 1;
        row.querySelector(".rk-dot").style.backgroundColor = colorOf(tank.colorId);
        row.querySelector(".rk-name").textContent = game.nameOf(tank);
        row.querySelector(".rk-sc").textContent = tank.score;
        rankings.append(row);
      });
      card.append(subtitle, rankings);
      actions.append(button("配置", openConfig), button("再来一场", mainAction, true));
    }
    card.append(actions);
    overlay.append(card);
  }

  function updateHUD() {
    const { game, config, stats, cards } = session;
    const phase = game.phase;
    const running = phase === "playing" || phase === "closing" || phase === "over";
    const locked = loading || validating;
    const seconds = Math.floor(game.time);
    const clock = String(Math.floor(seconds / 60)).padStart(2, "0") + ":" + String(seconds % 60).padStart(2, "0");
    const round = "第 " + game.round + (config.bestOf ? " / " + config.bestOf : "") + " 局";
    setText($("roundMeta"), locked ? "加载选手中…" : round + " · " + clock);
    const notice = $("notice");
    const status = locked ? "" : session.paused && running ? "已暂停"
      : phase === "ready" ? "待开赛" : phase === "closing" ? "残局缓冲" : game.notice;
    notice.hidden = !status;
    if (status) setText(notice, status);
    setText($("mainActionBtn"), phase === "ready" ? "开始对战" : phase === "match" ? "再来一场" : session.paused ? "继续" : "暂停");
    setText($("skipBtn"), phase === "ready" ? "换地图" : phase === "over" ? "下一局" : "跳过");
    $("skipBtn").disabled = locked || phase === "match";
    for (const id of ["configBtn", "mainActionBtn", "restartBtn"]) $(id).disabled = locked;

    cards.forEach((item, index) => {
      const tank = game.tanks[index];
      const stat = stats[index];
      const name = game.nameOf(tank);
      item.card.classList.toggle("dead", !tank.alive);
      setText(item.name, name);
      item.name.title = name;
      setText(item.score, tank.score);
      const ammo = game.field.constants.magazine - tank.live;
      item.pips.forEach((pip, index) => pip.classList.toggle("on", index < ammo));
      item.error.hidden = !stat.lastError || stat.lastError === stat.dismissedError;
      if (stat.lastError) {
        const message = (session.clients[index].closed ? "脚本已停用 · " : "") + stat.lastError;
        setText(item.errorText, message);
        item.errorText.title = message;
      }
    });

    if (document.body.classList.contains("pure-mode")) {
      const key = game.tanks.map(tank => [game.nameOf(tank), tank.colorId, tank.score]).join("|");
      const score = $("pureScore");
      if (score.dataset.key !== key) {
        score.dataset.key = key;
        score.replaceChildren(...game.tanks.map(tank => {
          const item = document.createElement("span");
          item.className = "ps-item";
          const dot = document.createElement("i");
          dot.className = "ps-dot";
          dot.style.backgroundColor = colorOf(tank.colorId);
          item.append(dot, game.nameOf(tank) + " " + tank.score);
          return item;
        }));
      }
    }
    updateOverlay(session);

    if (!$("debugDrawer").hidden) {
      $("dbgPlayers").replaceChildren(...stats.map((stat, index) => {
        const column = document.createElement("div");
        column.className = "dbg-col";
        const label = document.createElement("b");
        label.textContent = game.nameOf(game.tanks[index]);
        const result = document.createElement("span");
        const average = stat.calls ? stat.sum / stat.calls : 0;
        result.textContent = "平均 " + average.toFixed(2) + " ms · 峰值 " + stat.max.toFixed(2) + " ms · 报错 " + stat.errors;
        column.append(label, result);
        if (stat.lastError) {
          const error = document.createElement("pre");
          error.className = "dbg-err";
          error.textContent = stat.lastError;
          column.append(error);
        }
        return column;
      }));
      const history = $("history");
      const historyKey = game.history.map(item => item.round).join(",");
      if (history.dataset.key !== historyKey || historySession !== session) {
        history.dataset.key = historyKey;
        historySession = session;
        history.replaceChildren(...game.history.map(entry => {
          const item = document.createElement("li");
          const time = document.createElement("small");
          time.textContent = " · " + entry.time.toFixed(1) + " 秒";
          item.append("第 " + entry.round + " 局 · " + entry.reason, time);
          return item;
        }));
      }
    }
  }

  function fillConfig() {
    $("cfgBestOf").value = draft.bestOf;
    $("cfgMazeSize").value = draft.mazeSize;
    $("cfgTimeLimit").value = draft.timeLimit;
    $("cfgSymmetric").checked = draft.symmetric;
    document.querySelectorAll("[data-pcount]").forEach(button => {
      button.classList.toggle("on", Number(button.dataset.pcount) === draft.playerCount);
    });
  }

  function renderSlots() {
    const list = $("cfgPlayerList");
    list.replaceChildren();
    draft.slots.slice(0, draft.playerCount).forEach((slot, index) => {
      const row = document.createElement("div");
      row.className = "cfg-row";
      row.innerHTML = '<div class="cfg-row-main"><span class="cfg-idx"></span><button type="button" class="cfg-color"></button><input type="text" class="cfg-name" maxlength="16"><div class="cfg-script"><button type="button" class="cfg-upload">上传脚本 (.js)</button><span class="cfg-fname"></span><button type="button" class="cfg-reset">恢复默认</button><input type="file" accept=".js,.txt,.mjs,text/javascript" hidden></div></div><div class="cfg-err" role="alert" hidden></div>';
      const name = row.querySelector(".cfg-name");
      const color = row.querySelector(".cfg-color");
      const upload = row.querySelector(".cfg-upload");
      const file = row.querySelector('input[type="file"]');
      const reset = row.querySelector(".cfg-reset");
      const label = row.querySelector(".cfg-fname");
      const issue = row.querySelector(".cfg-err");
      row.querySelector(".cfg-idx").textContent = (index + 1) + "号";
      name.setAttribute("aria-label", "玩家 " + (index + 1) + " 名称");
      name.placeholder = "玩家" + (index + 1) + "（留空用脚本名）";
      name.value = slot.customName;

      function refresh() {
        const palette = paletteOf(slot.colorId);
        const preset = presets.find(item => item.id === slot.preset);
        const sourceName = slot.fileName || (slot.source ? "粘贴的脚本" : "默认内置 (" + (preset.path?.split("/").at(-1) ?? preset.name) + ")");
        color.style.backgroundColor = palette.ui;
        color.title = "当前：" + palette.name + "（点击切换颜色）";
        color.setAttribute("aria-label", color.title);
        label.textContent = sourceName;
        label.title = sourceName;
        label.classList.toggle("custom", Boolean(slot.source));
        reset.disabled = !slot.source && slot.preset === presets[index].id;
        issue.hidden = !slot.error;
        issue.textContent = slot.error || "";
      }

      function setSource(source, fileName) {
        if (!source.trim()) {
          slot.error = "脚本为空";
        } else if (sizeOf(source) > maxScriptBytes) {
          slot.error = "脚本超过 256 KiB";
        } else {
          slot.source = source;
          slot.fileName = fileName;
          slot.error = "";
        }
        refresh();
      }

      name.oninput = () => { slot.customName = name.value; };
      color.onclick = () => {
        const position = colors.findIndex(item => item.id === slot.colorId);
        slot.colorId = colors[(position + 1) % colors.length].id;
        refresh();
      };
      upload.title = "选择 .js 文件，或在本按钮上粘贴 JavaScript 代码";
      upload.onclick = () => { file.value = ""; file.click(); };
      upload.onpaste = event => {
        event.preventDefault();
        slot.reading = false;
        slot.fileToken = (slot.fileToken || 0) + 1;
        setSource(event.clipboardData.getData("text/plain"), "");
      };
      file.onchange = async () => {
        const input = file.files[0];
        if (!input) return;
        const token = slot.fileToken = (slot.fileToken || 0) + 1;
        if (input.size > maxScriptBytes) {
          slot.reading = false;
          slot.error = "文件超过 256 KiB";
          refresh();
          return;
        }
        slot.reading = true;
        try {
          const source = await input.text();
          if (token === slot.fileToken) setSource(source, input.name);
        } catch {
          if (token === slot.fileToken) {
            slot.error = "读取文件失败";
            refresh();
          }
        } finally {
          if (token === slot.fileToken) slot.reading = false;
        }
      };
      reset.onclick = () => {
        slot.fileToken = (slot.fileToken || 0) + 1;
        Object.assign(slot, { preset: presets[index].id, source: "", fileName: "", error: "", reading: false });
        refresh();
      };
      refresh();
      list.append(row);
    });
  }

  function openConfig() {
    if (loading || dialog.open) return;
    draft = { ...settings, slots: settings.slots.map(slot => ({ ...slot, error: "" })) };
    $("cfgStatus").textContent = "";
    fillConfig();
    renderSlots();
    dialog.showModal();
    updateHUD();
  }

  function setValidating(value) {
    validating = value;
    dialog.querySelector(".mdl-body").inert = value;
    for (const id of ["cfgCancel", "cfgCloseX", "cfgApply", "cfgApplyStart"]) $(id).disabled = value;
  }

  async function applyConfig(start) {
    if (validating || !draft) return;
    const active = draft.slots.slice(0, draft.playerCount);
    if (active.some(slot => slot.reading)) {
      $("cfgStatus").textContent = "正在读取脚本…";
      return;
    }
    if (active.some(slot => slot.error)) {
      $("cfgStatus").textContent = "请检查标记的选手脚本";
      return;
    }
    const config = {
      ...draft,
      slots: draft.slots.map(({ colorId, customName, preset, source, fileName }) => ({
        colorId, customName: cleanName(customName), preset, source, fileName
      }))
    };
    setValidating(true);
    $("cfgStatus").textContent = "正在验证选手脚本…";
    try {
      const next = await buildSession(config);
      if (next.errors) {
        next.errors.forEach((error, index) => { draft.slots[index].error = error || ""; });
        $("cfgStatus").textContent = "请检查标记的选手脚本";
        renderSlots();
        return;
      }
      setSession(next);
      Object.assign(settings, config);
      saveSettings();
      syncRules();
      if (start) next.game.start();
      dialog.close();
    } catch (error) {
      $("cfgStatus").textContent = error.message;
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

  function resetTiming() {
    session.revision++;
    session.actions = null;
    session.debt = 0;
    session.intermission = 0;
  }

  function skip() {
    if (loading || !session) return;
    resetTiming();
    session.game.skip();
    updateHUD();
  }

  function setSpeed(value) {
    speed = Number(value);
    document.querySelectorAll("[data-speed]").forEach(button => {
      button.classList.toggle("on", Number(button.dataset.speed) === speed);
    });
    saveSettings();
  }

  function setPure(active) {
    document.body.classList.toggle("pure-mode", active);
    $("pureBtn").classList.toggle("on", active);
    if (active) {
      $("debugDrawer").hidden = true;
      $("debugBtn").classList.remove("on");
    }
    if (session) updateHUD();
  }

  function syncRules() {
    $("bestOf").value = settings.bestOf;
    $("mazeSize").value = settings.mazeSize;
    $("timeLimit").value = settings.timeLimit;
    $("symmetric").checked = settings.symmetric;
  }

  function setRule(key, value) {
    if (!session || loading) return;
    settings[key] = value;
    session.config[key] = value;
    if (key === "mazeSize" || key === "symmetric" && session.game.phase === "ready") {
      resetTiming();
      session.game.remakeRound();
    }
    saveSettings();
    updateHUD();
  }

  function bindControls() {
    syncRules();
    document.querySelectorAll("[data-pcount]").forEach(button => {
      button.onclick = () => {
        draft.playerCount = Number(button.dataset.pcount);
        fillConfig();
        renderSlots();
      };
    });
    const rules = { BestOf: "bestOf", MazeSize: "mazeSize", TimeLimit: "timeLimit", Symmetric: "symmetric" };
    for (const [suffix, rule] of Object.entries(rules)) {
      const readValue = input => input.type === "checkbox" ? input.checked : rule === "mazeSize" ? input.value : Number(input.value);
      $(rule).onchange = ({ target }) => { setRule(rule, readValue(target)); };
      $("cfg" + suffix).onchange = ({ target }) => { draft[rule] = readValue(target); };
    }
    document.querySelectorAll("[data-speed]").forEach(button => {
      button.classList.toggle("on", Number(button.dataset.speed) === speed);
      button.onclick = () => setSpeed(button.dataset.speed);
    });

    $("configBtn").onclick = openConfig;
    $("cfgCloseX").onclick = $("cfgCancel").onclick = () => dialog.close();
    $("cfgApply").onclick = () => applyConfig(false);
    $("cfgApplyStart").onclick = () => applyConfig(true);
    dialog.addEventListener("cancel", event => { if (validating) event.preventDefault(); });
    dialog.addEventListener("click", event => { if (event.target === dialog && !validating) dialog.close(); });
    $("mainActionBtn").onclick = mainAction;
    $("skipBtn").onclick = skip;
    $("restartBtn").onclick = () => reboot(session.game.phase !== "ready");
    $("pureBtn").onclick = () => setPure(true);
    $("pureExit").onclick = () => setPure(false);
    $("debugBtn").onclick = () => {
      $("debugDrawer").hidden = !$("debugDrawer").hidden;
      $("debugBtn").classList.toggle("on", !$("debugDrawer").hidden);
      if (session) updateHUD();
    };
    window.addEventListener("keydown", event => {
      if (event.repeat || event.ctrlKey || event.altKey || event.metaKey || dialog.open || !session) return;
      if (event.target.matches("input,select,textarea,[contenteditable]")) return;
      const key = event.key.toLowerCase();
      const pure = document.body.classList.contains("pure-mode");
      if (event.code === "Space" && !event.target.closest("button,a")) {
        event.preventDefault();
        mainAction();
      } else if (key === "r") reboot(session.game.phase !== "ready");
      else if (key === "h") setPure(!pure);
      else if (key === "escape" && pure) setPure(false);
      else if (["1", "2", "4", "8"].includes(key)) setSpeed(key);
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
            const current = session;
            runFrames(current).catch(error => {
              if (current !== session) return;
              current.paused = true;
              showError(error.message);
            });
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
