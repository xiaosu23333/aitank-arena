"use strict";

const { createServer } = require("node:http");
const { createReadStream } = require("node:fs");
const { stat } = require("node:fs/promises");
const { resolve, extname, sep } = require("node:path");

const root = resolve(__dirname, "..");
const port = Number(process.argv[2] ?? 8080);
const prefix = process.argv[3] ?? "/";
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".md": "text/plain" };

if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^\/(?:[a-zA-Z0-9_-]+\/)?$/.test(prefix)) {
  console.error("用法：npm start -- [端口号] [/发布目录/]");
  process.exit(1);
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (!["GET", "HEAD"].includes(req.method)) {
      res.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }
    if (!url.pathname.startsWith(prefix)) throw new Error();
    const relative = decodeURIComponent(url.pathname.slice(prefix.length)) || "index.html";
    if (!/^(?:index\.html|arena\.js|README\.md|AI接口说明\.md|(?:src|bots)\/[a-z_-]+\.(?:html|css|js))$/.test(relative)) throw new Error();
    const file = resolve(root, relative);
    if (!file.startsWith(root + sep) || !(await stat(file)).isFile()) throw new Error();
    res.writeHead(200, { "Content-Type": types[extname(file)] + "; charset=utf-8", "X-Content-Type-Options": "nosniff" });
    if (req.method === "HEAD") res.end();
    else createReadStream(file).on("error", () => res.destroy()).pipe(res);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("找不到页面");
  }
}).on("error", error => {
  console.error(error.message);
  process.exitCode = 1;
}).listen(port, "localhost", () => console.log("赛场地址 http://localhost:" + port + prefix));
