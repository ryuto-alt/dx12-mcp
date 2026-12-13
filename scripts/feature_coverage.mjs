// mcp_feature_coverage(DN2): エンジンの MCP method と Lua のポストのフィールドが、AI から「見つかり・使え・読める」状態かを表にして、欠けを棚卸し方式(ラチェット)で赤にする。
//   node scripts/feature_coverage.mjs --check              赤なら終了コード 1(表は %TEMP% に書く。コミットしない)
//   node scripts/feature_coverage.mjs                      表(markdown)を標準出力へ
//   node scripts/feature_coverage.mjs --update-baseline    解消した欠けを feature_coverage.allow.json から外し、baselineCount を下げる(増やす方向には動かない)
//   node scripts/feature_coverage.mjs --init               許可リストを今の欠けから新規に作る(許可リストが無いときだけ。最初の 1 回用)
//   --manifest <file> / --allow <file>                     スナップショット・許可リストの差し替え(テスト用。マニフェストは実行時に作り直さず、ファイルを読むだけ)
// 列:
//   example  例が 1 件以上(カタログの examples = マニフェストの examples + TS 側の EXTRA_EXAMPLES)
//   hints    searchHints.ts に日本語・英語の両方の語がある
//   desc     summary が 20 字以上で、params のすべてに desc がある
//   surface  TS の面(core / full / tail=長尾)のどこかから引ける(カタログに項目がある)
//   lua      ポストのフィールドだけ: LuaBindList.inc に BindPost があり、bind/Post.cpp が名前表(DX12E_POST_FIELDS / _V2 / SSAO)を
//            get / set / names に展開している。他の method は n/a。
//   mcp      (フィールド行のみ)名前表のフィールドが set_post_process / set_ssao の引数に出ている(逆向きも: 引数にあって名前表に無い項目は lua が欠け)
// 判定: 新しい method / フィールドの欠けは赤。既存の欠けは feature_coverage.allow.json に {name, missing[]} で載せる。
//   許可リストの項目数(name × 列)が baselineCount を超えたら赤。もう欠けていない項目が許可リストに残っていても赤(--update-baseline で外す)。
//   = 許可リストを増やして緑にはできない(解消済みの項目と入れ替えても、残った項目が赤になる)。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const mcpRoot = path.dirname(here);
const repoRoot = path.resolve(mcpRoot, "..", "..");
export const DEFAULT_ALLOW = path.join(here, "feature_coverage.allow.json");
const MIN_SUMMARY = 20;
const LUA_METHODS = { set_post_process: "post", get_post_process: "post", set_ssao: "ssao", get_ssao: "ssao" };
const FIELD_SETTERS = { post: "set_post_process", ssao: "set_ssao" };

// ── 名前表と Lua bind の読み取り(ソースを読むだけ) ───────────────────────────────
/** `#define NAME(...)  \ ... ` の本体から B(x) F(x) I(x) V(x) S(x) の x を取り出す。 */
export function parseFieldTable(headerText, macro) {
  const lines = headerText.split(/\r?\n/);
  const start = lines.findIndex((l) => new RegExp(`^\\s*#\\s*define\\s+${macro}\\s*\\(`).test(l));
  if (start < 0) return null;
  let body = "";
  for (let i = start; i < lines.length; i++) {
    const l = lines[i];
    body += l.replace(/\/\/.*$/, "").replace(/\\\s*$/, " ") + "\n";
    if (!/\\\s*$/.test(l)) break;
  }
  body = body.replace(/^\s*#\s*define\s+\w+\s*\([^)]*\)/, "");
  return [...body.matchAll(/\b[BFIVS]\(\s*(\w+)\s*\)/g)].map((m) => m[1]);
}

export function readLuaPostInfo(root = repoRoot) {
  const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "");
  const header = read(path.join(root, "src/renderer/PostProcessSettings.h"));
  const post = [...(parseFieldTable(header, "DX12E_POST_FIELDS") ?? []), ...(parseFieldTable(header, "DX12E_POST_FIELDS_V2") ?? [])];
  const ssao = parseFieldTable(header, "DX12E_SSAO_FIELDS") ?? [];
  const bindList = read(path.join(root, "src/scripting/LuaBindList.inc"));
  const postCpp = read(path.join(root, "src/scripting/bind/Post.cpp"));
  const registered = /^\s*UNO_LUA_BIND\(\s*BindPost\s*\)/m.test(bindList);
  const defined = /\bvoid\s+BindPost\s*\(/.test(postCpp);
  const funcs = (v) => new Set([...postCpp.matchAll(new RegExp(`\\b${v}\\.set_function\\(\\s*"(\\w+)"`, "g"))].map((m) => m[1]));
  const need = ["get", "set", "setMany", "names"];
  const count = (re) => (postCpp.match(re) ?? []).length;
  const problems = [];
  if (!registered) problems.push("LuaBindList.inc に UNO_LUA_BIND(BindPost) が無い");
  if (!defined) problems.push("bind/Post.cpp に BindPost が無い");
  for (const [t, v] of [["post", "po"], ["ssao", "so"]]) {
    const have = funcs(v);
    for (const n of need) if (!have.has(n)) problems.push(`bind/Post.cpp に ${t}.${n} が無い`);
  }
  // get / set / names の 3 か所で名前表を展開している
  if (count(/\bDX12E_POST_FIELDS\s*\(/g) < 3) problems.push("bind/Post.cpp が DX12E_POST_FIELDS を get/set/names の 3 か所で展開していない");
  if (count(/\bDX12E_POST_FIELDS_V2\s*\(/g) < 3) problems.push("bind/Post.cpp が DX12E_POST_FIELDS_V2 を get/set/names の 3 か所で展開していない");
  if (count(/\bDX12E_SSAO_FIELDS\s*\(/g) < 3) problems.push("bind/Post.cpp が DX12E_SSAO_FIELDS を get/set/names の 3 か所で展開していない");
  if (post.length === 0) problems.push("PostProcessSettings.h の DX12E_POST_FIELDS を読めない");
  if (ssao.length === 0) problems.push("PostProcessSettings.h の DX12E_SSAO_FIELDS を読めない");
  return { post, ssao, problems };
}

// ── 入力(スナップショットと TS のカタログ。実行時にマニフェストを作り直さない) ──────────────
export async function loadInputs({ manifestPath } = {}) {
  process.env.DX12_MCP_PORT ??= "1";
  process.env.DX12_MCP_CONNECT_BACKOFF_MS ??= "0";
  const imp = (rel) => import(pathToFileURL(path.join(mcpRoot, rel)).href);
  await imp("toolset/all.ts");
  const { buildCatalog } = await imp("catalog.ts");
  const { TOOL_REGISTRY } = await imp("toolRuntime.ts");
  const { loadSnapshot } = await imp("manifest.ts");
  const { SEARCH_HINTS, SEARCH_HINTS_EN } = await imp("searchHints.ts");
  const { TOOL_PARAM_KEYS } = await imp("toolset/core.ts");
  const manifest = loadSnapshot(manifestPath ?? undefined);
  if (!manifest) throw new Error(`マニフェストのスナップショットを読めない: ${manifestPath ?? "manifest.snapshot.json"}`);
  const catalog = buildCatalog(TOOL_REGISTRY, manifest);
  return { manifest, docs: catalog.docs, hintsJa: SEARCH_HINTS, hintsEn: SEARCH_HINTS_EN, toolParamKeys: TOOL_PARAM_KEYS, lua: readLuaPostInfo() };
}

// ── 表を作る ───────────────────────────────────────────────────────────────────────
const NA = "n/a";
const missingOf = (cols) => Object.entries(cols).filter(([, v]) => v === false).map(([k]) => k);

export function computeRows({ manifest, docs, hintsJa, hintsEn, toolParamKeys, lua }) {
  const docOf = new Map();
  for (const d of docs) if (d.method && !docOf.has(d.method)) docOf.set(d.method, d);
  const luaOk = lua.problems.length === 0;
  const rows = [];
  for (const [name, mf] of [...manifest.methods.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const d = docOf.get(name);
    const cols = {};
    cols.example = !!d && (d.examples?.length ?? 0) >= 1;
    cols.hints = !!(hintsJa[name] ?? "").trim() && !!(hintsEn[name] ?? "").trim();
    const params = mf.params ?? [];
    cols.desc = (mf.summary ?? "").trim().length >= MIN_SUMMARY && params.every((p) => (p.desc ?? "").trim().length > 0);
    let surface = null;
    if (d) surface = d.core || mf.expose === "core" ? "core" : d.kind === "tool" || toolParamKeys?.has("dx12_" + name) ? "full" : "tail";
    cols.surface = surface !== null;
    cols.lua = LUA_METHODS[name] ? luaOk : NA;
    rows.push({ kind: "method", name, surface: surface ?? "-", cols, missing: missingOf(cols) });
  }
  // ポストのフィールド: 名前表 ∪ set_post_process / set_ssao の引数。
  for (const [prefix, setter] of Object.entries(FIELD_SETTERS)) {
    const table = new Set(prefix === "post" ? lua.post : lua.ssao);
    const mcp = new Set((manifest.methods.get(setter)?.params ?? []).map((p) => p.name));
    for (const f of [...new Set([...table, ...mcp])].sort()) {
      const cols = { mcp: mcp.has(f), lua: table.has(f) && luaOk };
      rows.push({ kind: "field", name: `${prefix}.${f}`, surface: "-", cols, missing: missingOf(cols) });
    }
  }
  return rows;
}

// ── 判定 ───────────────────────────────────────────────────────────────────────────
export function readAllow(file = DEFAULT_ALLOW) {
  const j = JSON.parse(fs.readFileSync(file, "utf8"));
  return { baselineCount: j.baselineCount, allow: (j.allow ?? []).map((a) => ({ name: a.name, missing: [...(a.missing ?? [])] })) };
}
const items = (list) => list.flatMap((a) => a.missing.map((m) => `${a.name}:${m}`));
const liveItems = (rows) => new Set(rows.flatMap((r) => r.missing.map((m) => `${r.name}:${m}`)));

export function judge(rows, { allow, baselineCount }) {
  const live = liveItems(rows);
  const allowed = items(allow);
  const allowedSet = new Set(allowed);
  const errors = [];
  for (const x of [...live].filter((x) => !allowedSet.has(x)).sort()) errors.push(`新しい欠け: ${x}(例・searchHints・説明を足す。許可リストへは足さない)`);
  for (const x of allowed.filter((x) => !live.has(x)).sort()) errors.push(`許可リストに解消済み・消えた項目が残っている: ${x}(--update-baseline で外す)`);
  for (const x of allowed.filter((x, i) => allowed.indexOf(x) !== i)) errors.push(`許可リストに重複: ${x}`);
  if (!Number.isInteger(baselineCount)) errors.push("baselineCount が整数でない");
  else if (allowed.length > baselineCount) errors.push(`許可リストの項目数 ${allowed.length} が baselineCount ${baselineCount} を超えた(許可リストを増やして緑にしない)`);
  return { ok: errors.length === 0, errors, liveCount: live.size, allowedCount: allowed.length, baselineCount };
}

/** 解消した項目を許可リストから外し、baselineCount を今の許可リストの項目数へ下げる。新しい欠けは足さない。 */
export function shrinkAllow(rows, { allow, baselineCount }) {
  const live = liveItems(rows);
  const next = allow
    .map((a) => ({ name: a.name, missing: a.missing.filter((m) => live.has(`${a.name}:${m}`)) }))
    .filter((a) => a.missing.length > 0);
  return { baselineCount: Math.min(baselineCount, items(next).length), allow: next };
}

export function initAllow(rows) {
  const allow = rows.filter((r) => r.missing.length).map((r) => ({ name: r.name, missing: r.missing }));
  return { baselineCount: items(allow).length, allow };
}

export function writeAllow(file, data) {
  const out = {
    _doc: "mcp_feature_coverage(DN2)の許可リスト(既存の欠け)。減らす方向にだけ動かす。新しい method / フィールドを足したら、ここへ足さず例・searchHints・説明を足す。項目数が baselineCount を超えると赤。scripts/feature_coverage.mjs を参照",
    baselineCount: data.baselineCount,
    allow: data.allow,
  };
  fs.writeFileSync(file, JSON.stringify(out, null, 1) + "\n");
}

// ── 出力 ───────────────────────────────────────────────────────────────────────────
const mark = (v) => (v === undefined ? "" : v === NA ? "n/a" : v ? "OK" : "NG");
export function toMarkdown(rows, verdict) {
  const lines = [
    "# mcp_feature_coverage", "",
    `methods: ${rows.filter((r) => r.kind === "method").length} / fields: ${rows.filter((r) => r.kind === "field").length}`,
    `欠け(live): ${verdict.liveCount} / 許可リスト: ${verdict.allowedCount} / baselineCount: ${verdict.baselineCount} → ${verdict.ok ? "緑" : "赤"}`, "",
  ];
  for (const e of verdict.errors) lines.push(`- ${e}`);
  lines.push("", "| name | kind | 面 | example | hints | desc | surface | mcp | lua |", "|---|---|---|---|---|---|---|---|---|");
  for (const r of rows) {
    const c = r.cols;
    lines.push(`| ${r.name} | ${r.kind} | ${r.surface} | ${mark(c.example)} | ${mark(c.hints)} | ${mark(c.desc)} | ${mark(c.surface)} | ${mark(c.mcp)} | ${mark(c.lua)} |`);
  }
  return lines.join("\n") + "\n";
}

export function writeReports(rows, verdict, dir = os.tmpdir()) {
  const json = path.join(dir, "feature_coverage.json");
  const md = path.join(dir, "feature_coverage.md");
  fs.writeFileSync(json, JSON.stringify({ verdict, rows }, null, 1));
  fs.writeFileSync(md, toMarkdown(rows, verdict));
  return { json, md };
}

// ── CLI ────────────────────────────────────────────────────────────────────────────
async function main() {
  const argv = process.argv.slice(2);
  const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const allowFile = opt("--allow") ?? DEFAULT_ALLOW;
  const inputs = await loadInputs({ manifestPath: opt("--manifest") });
  const rows = computeRows(inputs);
  if (argv.includes("--init")) {
    if (fs.existsSync(allowFile)) { console.error(`許可リストが既にある(--init は最初の 1 回だけ): ${allowFile}`); process.exit(2); }
    const a = initAllow(rows);
    writeAllow(allowFile, a);
    console.log(`許可リストを作った: ${a.baselineCount} 項目`);
    return;
  }
  let allow = readAllow(allowFile);
  if (argv.includes("--update-baseline")) {
    const next = shrinkAllow(rows, allow);
    writeAllow(allowFile, next);
    console.log(`許可リストを更新: ${items(allow.allow).length} → ${items(next.allow).length} 項目 / baselineCount ${allow.baselineCount} → ${next.baselineCount}`);
    allow = next;
  }
  const verdict = judge(rows, allow);
  const files = writeReports(rows, verdict);
  if (argv.includes("--check")) {
    if (!verdict.ok) for (const e of verdict.errors) console.error("NG " + e);
    console.log(`feature_coverage: ${verdict.ok ? "緑" : "赤"}(欠け ${verdict.liveCount} / 許可 ${verdict.allowedCount} / baseline ${verdict.baselineCount})。表: ${files.md}`);
    process.exit(verdict.ok ? 0 : 1);
  }
  process.stdout.write(toMarkdown(rows, verdict));
  console.error(`表: ${files.json} / ${files.md}`);
  process.exit(verdict.ok ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
