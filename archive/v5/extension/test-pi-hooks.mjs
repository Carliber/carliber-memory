// pi 包解析钩子(仅测试用): 把 pi 运行时的三个包重定向到本机 pi 安装目录, 使 index.ts 可在 pi 进程外被原生 import
import { readdirSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const rel = join(homedir(), ".pi", "agent", "install", "releases");
let latest = "";
try { latest = readdirSync(rel).filter((d) => /^\d/.test(d)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).pop() ?? ""; } catch { /* 无 pi 安装 */ }
export const PI_NODE_MODULES = latest ? join(rel, latest, "node_modules") : "";
export const PI_AVAILABLE = !!PI_NODE_MODULES && existsSync(join(PI_NODE_MODULES, "typebox"));

/** 包目录 → 入口文件(package.json exports/main; ESM 不支持目录 import) */
function pkgEntry(pkgDir) {
  try {
    const pj = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
    const ex = pj.exports;
    if (ex) {
      const dot = typeof ex === "string" ? ex : (ex["."] ?? ex);
      const pick = typeof dot === "string" ? dot : (dot.import?.default ?? dot.import?.node ?? dot.import ?? dot.default ?? dot.node ?? dot.default);
      if (typeof pick === "string") return join(pkgDir, pick);
      if (pick && typeof pick === "object" && typeof pick.default === "string") return join(pkgDir, pick.default);
    }
    return join(pkgDir, pj.main ?? "index.js");
  } catch { return join(pkgDir, "index.js"); }
}

export async function resolve(specifier, context, next) {
  if (PI_AVAILABLE && (specifier === "typebox" || specifier === "@earendil-works/pi-ai" || specifier === "@earendil-works/pi-coding-agent")) {
    return next(pathToFileURL(pkgEntry(join(PI_NODE_MODULES, specifier))).href, context);
  }
  return next(specifier, context);
}
