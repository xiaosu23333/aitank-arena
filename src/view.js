"use strict";

const ArenaView = (() => {
  const colors = Object.freeze([
    { id: "red", name: "珊瑚红", hex: "#ff776e" },
    { id: "blue", name: "冰蓝", hex: "#72c4ff" },
    { id: "green", name: "青绿", hex: "#61dfba" },
    { id: "purple", name: "浅紫", hex: "#bba5ff" },
    { id: "orange", name: "琥珀", hex: "#ffbf6a" },
    { id: "black", name: "钢灰", hex: "#b9c6cd" }
  ]);
  const colorOf = id => colors.find(color => color.id === id)?.hex ?? colors[0].hex;

  function create(canvas, stage) {
    const ctx = canvas.getContext("2d");
    const backdrop = document.createElement("canvas");
    const floor = backdrop.getContext("2d");
    const margin = 5;
    let field, scale = 1, cssWidth = 0, cssHeight = 0, dpr = 1;
    let particles = [];

    function drawFloor() {
      const { width, height, cell } = field.constants;
      backdrop.width = width + 2 * margin;
      backdrop.height = height + 2 * margin;
      floor.translate(margin, margin);
      floor.fillStyle = "#203136";
      floor.fillRect(0, 0, width, height);
      floor.beginPath();
      for (let x = 0; x <= width; x += cell) {
        floor.moveTo(x, 0);
        floor.lineTo(x, height);
      }
      for (let y = 0; y <= height; y += cell) {
        floor.moveTo(0, y);
        floor.lineTo(width, y);
      }
      floor.strokeStyle = "#2c4148";
      floor.lineWidth = 1;
      floor.stroke();

      for (let x = cell / 2; x < width; x += cell) {
        for (let y = cell / 2; y < height; y += cell) {
          floor.fillStyle = "#385057";
          floor.fillRect(x - 2, y, 5, 1);
          floor.fillRect(x, y - 2, 1, 5);
        }
      }
      for (const { rect } of field.walls) {
        floor.fillStyle = "#142025";
        floor.fillRect(rect.x, rect.y, rect.w, rect.h + 2);
        floor.fillStyle = "#71868b";
        floor.fillRect(rect.x, rect.y, rect.w, rect.h);
        floor.fillStyle = "#a1b6b6";
        floor.fillRect(rect.x, rect.y, rect.w, 1);
      }
    }

    function resize() {
      if (!field) return;
      const width = backdrop.width;
      const height = backdrop.height;
      scale = Math.min(Math.max(1, stage.clientWidth - 24) / width, Math.max(1, stage.clientHeight - 22) / height);
      cssWidth = Math.floor(width * scale);
      cssHeight = Math.floor(height * scale);
      dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.max(1, Math.round(cssWidth * dpr));
      canvas.height = Math.max(1, Math.round(cssHeight * dpr));
      canvas.style.width = cssWidth + "px";
      canvas.style.height = cssHeight + "px";
      ctx.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
    }

    function drawTank(tank, name) {
      const color = colorOf(tank.colorId);
      ctx.save();
      ctx.translate(tank.x, tank.y);
      ctx.rotate(tank.a);
      ctx.fillStyle = "#10191d";
      ctx.fillRect(-14, -11, 28, 6);
      ctx.fillRect(-14, 5, 28, 6);
      ctx.fillStyle = color;
      ctx.fillRect(-12, -8, 24, 16);
      ctx.fillStyle = "#1d2a30";
      ctx.fillRect(1, -3, 18, 6);
      ctx.fillStyle = color;
      ctx.fillRect(14, -2, 5, 4);
      ctx.beginPath();
      ctx.arc(-2, 0, 5, 0, 2 * Math.PI);
      ctx.fillStyle = "#293d42";
      ctx.fill();
      ctx.restore();

      ctx.save();
      ctx.font = "bold 10px system-ui, sans-serif";
      ctx.textBaseline = "bottom";
      ctx.textAlign = "center";
      ctx.lineWidth = 3;
      ctx.strokeStyle = "#19252a";
      ctx.fillStyle = color;
      const labelX = Math.max(30, Math.min(field.constants.width - 30, tank.x));
      ctx.strokeText(name, labelX, tank.y - 14, 102);
      ctx.fillText(name, labelX, tank.y - 14, 102);
      ctx.restore();
    }

    function burst(tank) {
      const color = colorOf(tank.colorId);
      for (let index = 0; index < 14; index++) {
        const angle = index * Math.PI / 7;
        const speed = 40 + Math.random() * 115;
        particles.push({ x: tank.x, y: tank.y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, life: .48, color });
      }
    }

    function render(game, elapsed) {
      if (field !== game.field) {
        field = game.field;
        particles = [];
        drawFloor();
        resize();
      } else if (dpr !== Math.min(2, window.devicePixelRatio || 1)) {
        resize();
      }
      ctx.clearRect(0, 0, backdrop.width, backdrop.height);
      ctx.drawImage(backdrop, 0, 0);
      ctx.save();
      ctx.translate(margin, margin);
      for (const shot of game.bullets) {
        ctx.fillStyle = colorOf(shot.owner.colorId);
        ctx.beginPath();
        ctx.arc(shot.x, shot.y, field.constants.bulletRadius, 0, 2 * Math.PI);
        ctx.fill();
      }
      for (const tank of game.tanks) {
        if (tank.alive) drawTank(tank, game.nameOf(tank));
      }
      particles = particles.filter(particle => {
        particle.life -= elapsed;
        if (particle.life <= 0) return false;
        particle.x += particle.vx * elapsed;
        particle.y += particle.vy * elapsed;
        ctx.globalAlpha = particle.life / .48;
        ctx.fillStyle = particle.color;
        ctx.fillRect(particle.x, particle.y, 3, 3);
        return true;
      });
      ctx.restore();
    }

    new ResizeObserver(resize).observe(stage);
    return { render, burst };
  }

  return { create, colors, colorOf };
})();
