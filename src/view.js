"use strict";

const ArenaView = (() => {
  // 使用原版贴边墙体、车体、炮塔和灰色画布。
  const colors = Object.freeze([
    Object.freeze({ id: "red",    name: "纯红", body: "#c81e1e", turret: "#d92b2b", stroke: "#6b0f0f", ui: "#c81e1e" }),
    Object.freeze({ id: "black",  name: "炭黑", body: "#262626", turret: "#4a4a4a", stroke: "#0d0d0d", ui: "#262626" }),
    Object.freeze({ id: "blue",   name: "经典蓝", body: "#2563eb", turret: "#3b82f6", stroke: "#1d4ed8", ui: "#2563eb" }),
    Object.freeze({ id: "green",  name: "草绿", body: "#16a34a", turret: "#22c55e", stroke: "#14532d", ui: "#16a34a" }),
    Object.freeze({ id: "purple", name: "紫色", body: "#7c3aed", turret: "#8b5cf6", stroke: "#5b21b6", ui: "#7c3aed" }),
    Object.freeze({ id: "orange", name: "橙色", body: "#d97706", turret: "#f59e0b", stroke: "#92400e", ui: "#d97706" })
  ]);
  const paletteOf = id => colors.find(color => color.id === id) ?? colors[0];
  const colorOf = id => paletteOf(id).ui;
  const WT = 6, TANK_W = 22, TANK_L = 28, TR = 13, BR = 3.8;
  const TAU = Math.PI * 2;
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

  function create(cv, stageEl) {
    const ctx = cv.getContext("2d");
    let field, FW = 0, FH = 0, debris = [];

    function spawnDebris(t) {
      const pal = paletteOf(t.colorId);
      const colors = [pal.body, pal.turret, pal.stroke];
      const count = 14 + (Math.random() * 5 | 0);
      for (let i = 0; i < count; i++) {
        const a = (i / count) * TAU + (Math.random() - .5) * .45;
        const spd = 45 + Math.random() * 115;
        const max = .52 + Math.random() * .2;
        debris.push({
          x: t.x + (Math.random() - .5) * 10, y: t.y + (Math.random() - .5) * 10,
          vx: Math.cos(a) * spd, vy: Math.sin(a) * spd,
          rot: Math.random() * TAU, vrot: (Math.random() - .5) * 10,
          w: 3 + Math.random() * 4, h: 3 + Math.random() * 4,
          poly: i % 3 === 0, color: colors[i % colors.length], life: max, max
        });
      }
    }

    function updateDebris(elapsed) {
      for (const p of debris) {
        p.life -= elapsed; p.x += p.vx * elapsed; p.y += p.vy * elapsed;
        const drag = Math.pow(.93, elapsed * 60);
        p.vx *= drag; p.vy *= drag; p.rot += p.vrot * elapsed;
      }
      debris = debris.filter(p => p.life > 0);
    }

    function resizeCanvas() {
      const logicalW = FW + WT, logicalH = FH + WT;
      if (!field) return;
      const availW = Math.max(1, stageEl.clientWidth - 20);
      const availH = Math.max(1, stageEl.clientHeight - 16);
      const sc = Math.min(availW / logicalW, availH / logicalH);
      const cssW = Math.floor(logicalW * sc), cssH = Math.floor(logicalH * sc);
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const pxW = Math.max(1, Math.round(cssW * dpr)), pxH = Math.max(1, Math.round(cssH * dpr));
      if (cv.width !== pxW || cv.height !== pxH) { cv.width = pxW; cv.height = pxH; }
      cv.style.width = cssW + "px";
      cv.style.height = cssH + "px";
      ctx.setTransform(pxW / logicalW, 0, 0, pxH / logicalH, 0, 0);
    }

    function drawMaze() {
      ctx.fillStyle = "#e6e6e6";
      ctx.fillRect(0, 0, FW, FH);
      ctx.strokeStyle = "#4d4d4d";
      ctx.lineWidth = WT;
      ctx.lineCap = "square";
      ctx.lineJoin = "miter";
      ctx.beginPath();
      for (const { x1, y1, x2, y2 } of field.walls) {
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
      }
      ctx.stroke();
    }

    function drawTank(t, label) {
      if (!t.alive) return;
      const pal = paletteOf(t.colorId);
      const halfL = TANK_L / 2, halfW = TANK_W / 2;
      const turretX = -2, turretR = TANK_W * .32;
      const barrelLen = halfL - turretX + TANK_L * .25;

      ctx.save();
      ctx.translate(t.x, t.y);
      ctx.rotate(t.a);
      ctx.lineJoin = "miter";
      ctx.lineCap = "butt";

      // 车体
      ctx.fillStyle = pal.body;
      ctx.strokeStyle = pal.stroke;
      ctx.lineWidth = 2;
      ctx.fillRect(-halfL, -halfW, TANK_L, TANK_W);
      ctx.strokeRect(-halfL, -halfW, TANK_L, TANK_W);

      // 极简履带边线
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(-halfL + 1, -halfW + 3.5); ctx.lineTo(halfL - 1, -halfW + 3.5);
      ctx.moveTo(-halfL + 1,  halfW - 3.5); ctx.lineTo(halfL - 1,  halfW - 3.5);
      ctx.stroke();

      // 炮管
      ctx.fillStyle = pal.turret;
      ctx.strokeStyle = pal.stroke;
      ctx.lineWidth = 1.6;
      ctx.fillRect(turretX, -2.5, barrelLen, 5);
      ctx.strokeRect(turretX, -2.5, barrelLen, 5);

      // 炮塔
      ctx.beginPath();
      ctx.arc(turretX, 0, turretR, 0, TAU);
      ctx.fillStyle = pal.turret;
      ctx.fill();
      ctx.lineWidth = 1.8;
      ctx.strokeStyle = pal.stroke;
      ctx.stroke();
      ctx.restore();

      // 头顶水平正向名称
      ctx.save();
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      ctx.font = "bold 12px system-ui, 'Microsoft YaHei', sans-serif";
      ctx.lineWidth = 2.5;
      ctx.lineJoin = "round";
      ctx.strokeStyle = "#e6e6e6";
      ctx.strokeText(label, t.x, t.y - TR - 6);
      ctx.fillStyle = "#333333";
      ctx.fillText(label, t.x, t.y - TR - 6);
      ctx.restore();
    }

    function drawBullet(b) {
      ctx.fillStyle = "#111111";
      ctx.beginPath();
      ctx.arc(b.x, b.y, BR, 0, TAU);
      ctx.fill();
    }

    function drawDebris() {
      for (const p of debris) {
        const alpha = clamp(p.life / p.max, 0, 1);
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.fillStyle = p.color;
        if (p.poly) {
          ctx.beginPath();
          ctx.moveTo(-p.w / 2, p.h / 2); ctx.lineTo(0, -p.h / 2); ctx.lineTo(p.w / 2, p.h / 3);
          ctx.closePath(); ctx.fill();
        } else {
          ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
        }
        ctx.restore();
      }
    }

    function render(game, elapsed) {
      if (field !== game.field) {
        field = game.field;
        FW = field.constants.width;
        FH = field.constants.height;
        debris = [];
        resizeCanvas();
      }
      updateDebris(elapsed);
      ctx.clearRect(0, 0, FW + WT, FH + WT);
      ctx.save();
      ctx.translate(WT / 2, WT / 2);
      drawMaze();
      for (const bullet of game.bullets) drawBullet(bullet);
      for (const tank of game.tanks) drawTank(tank, game.nameOf(tank));
      drawDebris();
      ctx.restore();
    }

    new ResizeObserver(resizeCanvas).observe(stageEl);
    return { render, burst: spawnDebris };
  }

  return { create, colors, colorOf, paletteOf };
})();
