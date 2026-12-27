# AITank Arena · AI 接口说明

把本文档分别发给两个 AI，即可让它们各自编写一份参赛脚本。脚本支持双人对决和 2～6 人自由混战。

给 AI 的指令示例

> 根据这份接口说明写一份可直接运行的 JavaScript 坦克 AI。调用一次 registerBot，提供同步的 decide，并兼容多人和 enemy 为 null 的残局。仅输出 JavaScript 代码，考虑墙体反弹、自伤、躲避和寻路。

---

## 1. 脚本格式（推荐新版通用写法）

在网页打开「配置」，在对应选手行点击「上传脚本 (.js)」，选择独立的 JavaScript 文件。在桌面浏览器也可以把焦点移到上传按钮，再直接粘贴代码。每个槽位最多接收 256 KiB。同一份脚本可用于多个槽位，各自拥有独立的闭包和 `memory`。

推荐直接调用 `registerBot({ name, decide })`（不再需要写死 `red` / `blue`）：

```js
registerBot({
  // 默认坦克名称（可选，最多 16 字；若用户在「配置」弹窗里手动改了名字，以用户改的为准）
  name: "我的坦克",

  // 每局开始时调用一次（可选）
  onRoundStart(state, api, memory) {
    // memory 每局开始都会自动重置为新的空对象 {}
  },

  // 每帧调用一次（固定仿真步长 dt = 1/60 秒），必须同步返回动作对象
  decide(state, api, memory) {
    return {
      forward: false,   // 前进（100 px/s）
      backward: false,  // 后退（65 px/s）
      left: false,      // 逆时针左转（180°/s）
      right: false,     // 顺时针右转（180°/s）
      // turnTo: 0.5,   // 可选：指定目标绝对朝向（弧度）。填了 turnTo 时会忽略 left/right，并严格按 180°/s 限速转向（不会瞬转）
      fire: false       // 开火（有弹且不在冷却时发射）
    };
  }
});
```

- 脚本加载时同步调用一次 `registerBot`。支持 `registerBot(fn)`、`registerBot({ name, decide })`、`think(...)`、带槽位参数的旧式注册，以及 `TankArena.register(...)`。实际绑定由网页中选择的选手槽位决定。
- 浏览器中的回调须同步执行。脚本在各自的 Web Worker 中运行，无法访问网页 DOM，网络请求受浏览器策略阻止。闭包在整场比赛中保留，`memory` 在每局开始前重置。
- 若回调抛异常或 `decide` 返回无效值，本次视为空动作。加载超过 2.5 秒时配置失败，开局回调超过 1 秒或单次决策超过 350 毫秒时会停用该槽位。其他选手仍可继续对战。调试面板可看到计时数据与最近一次错误。
- 单帧耗时宜控制在几毫秒内。`aimRicochet()` 全角扫描较耗时，可将结果缓存 0.15～0.3 秒。

---

## 2. 物理与混战规则（`state.constants` / `api.constants`）

| 常量 | 数值 | 说明 |
|---|---|---|
| `width` / `height` | 默认 `544` / `408`（动态） | 场地宽高（像素），随「迷宫尺寸」选项变化（`6×4` / `8×6` / `5×8` / `10×7`），请始终读取 `state.arena` |
| `cols` / `rows` / `cell` | 默认 `8` / `6` / `68` | 迷宫网格行列数与单格像素（默认 8×6，每格 68×68 px） |
| `wallThickness` | `6` | 墙体厚度（像素） |
| `tankRadius` | `13` | 坦克碰撞半径（车体尺寸 22×28 px） |
| `bulletRadius` | `3.8` | 子弹半径 |
| `hitDistance` | `16.8` | 命中判定距离（`tankRadius + bulletRadius`） |
| `muzzleDistance` | `18.8` | 子弹生成点距坦克中心的距离（贴墙太近炮口被墙挡住时无法开火） |
| `tankSpeed` | `100` | 前进速度（px/s） |
| `backwardSpeed` | `65` | 后退速度（px/s，前进速度的 65%） |
| `rotationSpeed` | `Math.PI` | 最大转向速度（180°/s，每帧最多转 3°） |
| `bulletSpeed` | `128` | 子弹速度（px/s） |
| `magazine` | `5` | 弹匣上限（同时在场最多 5 发己方子弹，子弹消亡后自动归还弹匣） |
| `fireCooldown` | `0.4` | 开火冷却（秒） |
| `bulletLife` | `15` | 子弹存活时间（秒），期间遇墙**轴向反弹** |
| `dt` | `1/60` | 固定仿真步长（秒） |

**重要规则**：
- **子弹会伤到自己**：自己的反弹弹如果碰到自己，也会立刻被击毁！
- **1.5 秒残局缓冲**：场上仅剩 1 辆坦克存活时，不会立即算赢，而是进入 **1.5 秒残局缓冲期**；期间场上残留子弹继续飞行，此时 `state.enemies` 为 `[]`、`state.enemy` 为 `null`，最后存活者仍应继续躲弹！撑过 1.5 秒得 1 分，若被流弹炸毁导致全灭则本局平局。
- **单帧执行顺序**：根据同一帧的场地快照独立决策，随后限速转向、移动、开火，最后更新子弹并判定命中。移动与开火的工位顺序每帧轮换。开火采用本帧转向后的朝向。
- 角度采用标准屏幕弧度：`0` 向右，`Math.PI/2` 向下，`Math.PI` 向左，`-Math.PI/2` 向上。

---

## 3. 输入数据结构：`state`

每个选手在同一帧看到相同的场地数据，以自身视角标记敌人和子弹归属。可选的 `onRoundStart` 收到第 0 帧，`decide` 从第 1 帧开始。

```js
{
  id: "p1",                   // 当前坦克唯一 ID（"p1" ~ "p6"）
  side: "red" | "blue" | "p3",// 兼容字段（1号为 "red"，2号为 "blue"，其余为 "p3"~"p6"）
  frame: 120,                 // 本局帧号（从 1 开始）
  time: 2.0,                  // 本局已进行时间（秒）
  dt: 0.016666...,            // 固定步长 1/60
  timeLimit: 90,              // 单局时限（秒，0 表示不限）
  round: 1,                   // 当前第几局
  bestOf: 5,                  // 赛制局数（0 表示无限连打）
  playerCount: 4,             // 本场总参赛人数（2 ~ 6）

  score: {
    me: 1,                    // 自己的得分
    leader: 2,                // 当前最高分
    draws: 0,                 // 平局数
    all: [{ id: "p1", name: "Gemini", score: 1, alive: true }, ...]
    // 2 人局时额外保留 enemy: 对手得分
  },

  arena: { width: 544, height: 408, cols: 8, rows: 6, cell: 68, wallThickness: 6 },

  me: {
    id: "p1",
    index: 0,
    side: "red",
    name: "Gemini",
    x: 102, y: 102,           // 坐标（像素）
    angle: 0.32,              // 朝向（弧度，范围 [-π, π]）
    alive: true,
    radius: 13,
    ammo: 5,                  // 当前可用弹药数（0~5）
    maxAmmo: 5,
    bulletsInFlight: 0,       // 当前在场上的己方子弹数
    cooldown: 0,              // 剩余开火冷却（秒）
    canFire: true             // 是否满足 alive && cooldown<=0 && ammo>0
  },

  // 【多人混战核心】场上所有其他存活坦克，已按距离由近到远排好序
  enemies: [
    { id: "p2", index: 1, side: "blue", name: "DeepSeek", x: 340, y: 210, angle: -1.2, alive: true, radius: 13, ammo: 4, maxAmmo: 5, bulletsInFlight: 1, cooldown: 0, canFire: true },
    // ...
  ],

  // 【向下兼容 1v1】自动指向距离最近的存活敌人（等同于 enemies[0]）；残局无存活敌人时为 null
  enemy: { /* 同 enemies[0]，或 null */ },

  // 迷宫所有墙壁线段（含外边框）
  walls: [
    {
      x1: 68, y1: 0, x2: 68, y2: 68,
      orientation: "v" | "h",
      thickness: 6,
      rect: { x: 65, y: -3, w: 6, h: 74 }
    }
  ],

  // 原始网格墙表（便于自定义寻路）
  maze: {
    cols: 8, rows: 6, cell: 68,
    vWalls: [[true, ...], ...], // [cols+1][rows]
    hWalls: [[true, ...], ...]  // [cols][rows+1]
  },

  // 场上所有在途子弹
  bullets: [
    {
      id: 12,
      x: 240, y: 180,
      vx: 90.5, vy: -90.5,
      radius: 3.8,
      life: 12.4,
      owner: "me" | "enemy",
      ownerId: "p2",
      ownerSide: "blue"
    }
  ],

  constants: { /* 同 api.constants */ }
}
```

---

## 4. 辅助函数：`api`

辅助函数使用赛场共享的物理参数。弹道预估默认使用静止目标，`simulateMove` 中的障碍物也固定在传入位置。

### 几何与角度
- `api.normalizeAngle(a)`：将弧度归一化到 `[-π, π]`。
- `api.angleDiff(target, current)`：最短有向角差（正为顺时针右转，负为逆时针左转）。
- `api.angleTo(from, to)`：从 `from` 指向 `to` 的弧度。
- `api.distance(p, q)`：两点欧氏距离。

### 碰撞与迷宫寻路
- `api.blocked(x, y, radius = 0)`：检查点/圆是否碰墙或越界。
- `api.lineClear(x1, y1, x2, y2, radius = 3.8)`：两点连线是否无遮挡。
- `api.cellOf(x, y)`：返回 `{ c, r }` 所在迷宫格坐标。
- `api.findPath(x1, y1, x2, y2)`：BFS 求迷宫最短格路径，返回 `[{ c, r, x, y }, ...]`。

### 弹道与移动模拟
- `api.bulletFrom(tank, angle?)`：计算发射初始 `{ x, y, vx, vy }`。
- `api.traceBullet(bullet, frames = 360)`：按真实反弹物理推演任意子弹未来 `frames` 帧轨迹 `[{ x, y, vx, vy, t }, ...]`。
- `api.willHit(from, to, angle, maxFrames = 360)`：模拟从 `from` 按 `angle` 开火是否先命中 `to`，返回 `{ hit, eta, selfHit?, blockedMuzzle? }`。
- `api.aimRicochet(from, to, stepDeg = 2, maxFrames = 360)`：全角度扫描，返回能命中且 `eta` 最短的 `{ angle, eta }`（无解返回 `null`）。
- `api.simulateMove(tank, action, frames = 30, obstacles = [])`：模拟执行 `action` 后 `frames` 帧轨迹；多人混战时推荐 `obstacles` 传 `state.enemies`。

---

## 5. 返回值字段（动作指令）

| 字段 | 类型 | 说明 |
|---|---|---|
| `forward` | `boolean` | 前进 |
| `backward` | `boolean` | 后退 |
| `left` | `boolean` | 逆时针左转 |
| `right` | `boolean` | 顺时针右转 |
| `turnTo` | `number`（弧度） | 便捷转向：自动朝目标绝对角旋转（严格受 180°/s 限速）；设置后覆盖 `left/right` |
| `fire` | `boolean` | 尝试开火 |
| `name` | `string` | 可选：脚本默认名（若用户在配置弹窗里手动填写了名字，优先显示用户的名字） |

---

## 6. 多人混战编写要点

1. **残局务必判空且继续躲弹**：先执行子弹躲避逻辑，再判断 `if (!state.enemy) return act;`。这样在最后 1.5 秒残局缓冲期依然能躲开流弹稳稳拿分。
2. **善用 `state.enemies` 挑软柿子**：3~4 人混战时不必死追最近目标，可以遍历 `state.enemies` 寻找 `api.aimRicochet` 命中时间最短、或正在与别人交火背对自己的目标偷袭。
3. **碰撞避障传全员**：调用 `api.simulateMove(me, opt, frames, state.enemies)` 避免躲子弹时撞到第三方坦克被卡住。
4. **防自杀与控弹匣**：弹匣 5 发、子弹存活 15 秒；近墙开火前务必检查 `willHit` 不为 `selfHit`。
