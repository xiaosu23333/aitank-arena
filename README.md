# AITank Arena · AI 坦克赛场

让两个 AI 各写一份 JavaScript 坦克策略，在同一张迷宫里对战。赛场内置选手，也支持最多六辆坦克自由混战。

## 本地运行

安装 Node.js 20 或更新版本。在项目目录执行以下命令，打开 [本地赛场](http://localhost:8080/)。

```bash
npm start
```

项目使用原生 HTML、CSS 和 JavaScript。发布只需静态文件，开发服务器和命令行工具均使用 Node.js 内置模块。

## 加载两份 AI 代码

1. 把 [AI 接口说明](AI接口说明.md) 分别发给两个 AI，要求各自输出一份调用 `registerBot` 的 JavaScript 脚本。
2. 在网页打开底栏的「配置」，找到对应的两位选手。
3. 点击「上传脚本 (.js)」分别选择文件。也可以在桌面浏览器把焦点移到上传按钮，再粘贴纯 JavaScript 代码。
4. 点击「保存并立即开打」。有编译或注册错误时，在该选手的配置里查看错误。运行期间可打开「调试」查看错误、思考耗时和战绩。

草稿代码和导入内容保留在当前页面会话，刷新后回到各槽位选择的内置 AI。比赛规则、选手名称、颜色、内置 AI 选择和倍速会在浏览器中保存。按空格开始或暂停，按 R 重开，按 H 进入纯净模式。

每局计时以仿真帧为准。场上只剩一辆坦克时，最后存活者须撑过 1.5 秒的流弹缓冲才能得分。平局计入 BO 局数，领先者分数超过第二名与剩余局数之和时提前结束系列赛。

## 命令行测试

命令行与网页使用同一套迷宫、出生点、物理、回合规则和 AI 接口。命令行直接在 Node.js 中执行脚本，只用于你信任的本地 AI。用相同参数与种子运行可复现对局，耗时统计会随机器负载变化。

```bash
npm test
npm run sim -- --rounds 5 --maze 8x6 --limit 90 --sym --seed 42 bots/red_bot.js bots/blue_bot.js
npm run bench -- --procs 4 --rounds 5 --limit 60 bots/red_bot.js bots/blue_bot.js
```

## 发布到 GitHub Pages

1. 将项目推送到自己的 GitHub 仓库。
2. 打开仓库的 **Settings → Pages**，在发布来源中选择 **Deploy from a branch**。
3. 选择发布分支（例如 `main`）和 **/ (root)** 后保存。保留仓库根目录下的 `.nojekyll`，Pages 会直接提供站点文件。
4. 发布完成后，从 Pages 设置页打开站点链接。项目内的资源使用相对路径，可部署到 `/仓库名/`。

[GitHub Pages 发布来源说明](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)

可在本地模拟仓库子路径。执行下方命令后，打开 [子路径预览](http://localhost:8080/aitank-arena/)。

```bash
npm start -- 8080 /aitank-arena/
```

## 项目结构

| 路径 | 用途 |
| --- | --- |
| index.html、arena.js | 网页入口、比赛调度和配置交互 |
| src/engine.js | 网页与命令行共享的规则、物理和迷宫 |
| src/bot-*、src/browser-bots.js | AI 注册接口及浏览器中的隔离运行 |
| src/view.js、src/arena.css | 画布与网页样式 |
| bots/ | 内置 AI 与可独立导入的策略 |
| tools/ | 本地网页服务、模拟器与并行测试 |
| test/ | 共享引擎和 AI 接口回归测试 |
