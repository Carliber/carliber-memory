// 三宿主全模块加载检查(extension 共享层 + dsh-plugin 宿主层; pi index.ts 需 pi 运行时, 单独 --check)
const ext = ["store", "inject", "detector", "advisor", "task", "commands", "db"];
const dsh = ["state", "tools", "commands"];
let bad = 0;
for (const m of ext) {
  try { const x = await import(`/Users/tongxl/personal-project/carliber-memory/extension/${m}.ts`); console.log(`OK  extension/${m}.ts (${Object.keys(x).length})`); }
  catch (e) { bad++; console.log(`ERR extension/${m}.ts: ${String(e).split("\n")[0].slice(0, 160)}`); }
}
for (const m of dsh) {
  try { const x = await import(`/Users/tongxl/personal-project/carliber-memory/dsh-plugin/${m}.js`); console.log(`OK  dsh-plugin/${m}.js (${Object.keys(x).length})`); }
  catch (e) { bad++; console.log(`ERR dsh-plugin/${m}.js: ${String(e).split("\n")[0].slice(0, 160)}`); }
}
console.log(bad ? `${bad} FAILED` : "ALL LOADED");
process.exit(bad ? 1 : 0);
