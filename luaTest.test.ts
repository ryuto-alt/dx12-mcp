// dx12_lua_test(Lua のユニットテストを --lua-test の別プロセスで走らせる合成ツール)のテスト。エンジン本体は使わない。
//   [1] 結果の整形(失敗だけ全文・通ったものは名前だけ・verbose で全部)
//   [2] exe の探索(明示したパスが無ければ黙って別の exe にしない)
//   [3] 引数の検査: 未知のキー・project が無い・exe が無い
//   [4] 面: どの面でも tools/list に出ない長尾(dx12_tool_search で見つかり dx12_call で呼べる。core は dx12_tool_describe でも引ける)
import path from "node:path";
import fs from "node:fs";
import "./testEnv.ts";
import { startMcp, type McpClient } from "./stdioClient.ts";
import { startMockEngine } from "./mockEngine.ts";
import { shapeLuaTestResult, resolveEngineExe, projectProblem, isCrashExit } from "./toolset/luaTest.ts";
import { tmpDir, rmTree } from "./fleetTestKit.ts";

let failed = 0, total = 0;
function check(label: string, cond: boolean, detail?: unknown) {
  total++;
  if (cond) console.log(`  OK  ${label}`);
  else { failed++; console.log(`  NG  ${label}${detail !== undefined ? `\n      ${typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 900)}` : ""}`); }
}

console.log("[1] 結果の整形");
{
  const raw = {
    ok: false, project: "C:/p", pattern: "", total: 3, passed: 2, failed: 1, durationMs: 12.5, files: ["a.test.lua"], errors: [],
    cases: [
      { file: "a.test.lua", name: "ok1", passed: true, message: "", ms: 1 },
      { file: "a.test.lua", name: "ng", passed: false, message: "tests/a.test.lua:4: 期待 2 / 実際 1", ms: 2 },
      { file: "a.test.lua", name: "ok2", passed: true, message: "", ms: 1 },
    ],
  };
  const r: any = shapeLuaTestResult(raw, 1, false);
  check("失敗だけが cases に入り、通ったものは名前だけ passedNames に入る", r.cases.length === 1 && r.cases[0].name === "ng" && JSON.stringify(r.passedNames) === JSON.stringify(["a.test.lua :: ok1", "a.test.lua :: ok2"]), r);
  check("ok は false(失敗がある)、exitCode と件数が入る", r.ok === false && r.exitCode === 1 && r.total === 3 && r.passed === 2 && r.failed === 1, r);
  const v: any = shapeLuaTestResult(raw, 1, true);
  check("verbose は全部入れる(passedNames は無し)", v.cases.length === 3 && v.passedNames === undefined, v);
  const okRaw = { ...raw, ok: true, failed: 0, passed: 3, cases: raw.cases.filter((c: any) => c.passed) };
  check("全部通って exit 0 なら ok:true", (shapeLuaTestResult(okRaw, 0, false) as any).ok === true);
  check("JSON の ok:true でも exit が 0 でなければ ok:false", (shapeLuaTestResult(okRaw, 2, false) as any).ok === false);
}

console.log("[2] exe の探索");
{
  check("DX12_LUA_TEST_EXE が無いパスなら null(別の exe を黙って使わない)", resolveEngineExe({ DX12_LUA_TEST_EXE: path.join(tmpDir("none"), "DX12Engine.exe") } as any) === null);
  const d = tmpDir("exe");
  const f = path.join(d, "DX12Engine.exe");
  fs.writeFileSync(f, "x");
  check("DX12_LUA_TEST_EXE を見る", resolveEngineExe({ DX12_LUA_TEST_EXE: f } as any) === path.resolve(f));
  const evil = path.join(d, "calc.exe");
  fs.writeFileSync(evil, "x");
  check("ファイル名が DX12Engine.exe でなければ使わない", resolveEngineExe({ DX12_LUA_TEST_EXE: evil } as any) === null);
  // project は .dx12proj があるフォルダに限る
  const pj = tmpDir("pj");
  check("project: .dx12proj が無いフォルダは断る", (projectProblem(pj) ?? "").includes(".dx12proj"));
  fs.writeFileSync(path.join(pj, "g.dx12proj"), "{}");
  check("project: .dx12proj があれば通る(フォルダでも .dx12proj 自体でも)", projectProblem(pj) === null && projectProblem(path.join(pj, "g.dx12proj")) === null);
  check("project: 無いフォルダは断る", projectProblem(path.join(pj, "nope")) !== null);
  // 終了コードの分類
  check("クラッシュの終了コード(0xC0000005 など・null)を見分ける", isCrashExit(0xC0000005) && isCrashExit(-1073741819) && isCrashExit(null) && !isCrashExit(0) && !isCrashExit(1) && !isCrashExit(2));
  rmTree(d); rmTree(pj);
}

console.log("[3][4] MCP 越しの呼び出し");
const dirs: string[] = [];
const mk = (l: string) => { const d = tmpDir(l); dirs.push(d); return d; };
const mock = await startMockEngine({ safety: true, methods: [] });
const clients: McpClient[] = [];
// DX12_LUA_TEST_EXE: "missing" = 存在しないパス / "fake" = 名前だけ DX12Engine.exe の空ファイル(起動の手前の検査だけを通す。実際には起動しない)
const fakeExeDir = tmpDir("fakeexe");
const fakeExe = path.join(fakeExeDir, "DX12Engine.exe");
fs.writeFileSync(fakeExe, "x");
const missingExe = path.join(tmpDir("missingexe"), "DX12Engine.exe");
function server(surface: "full" | "core", exe: string = missingExe): McpClient {
  const c = startMcp({ DX12_LUA_TEST_EXE: exe, DX12_MCP_SURFACE: surface, DX12_MCP_PORT: String(mock.port), DX12_MCP_PORT_FILE: path.join(mk("pf"), "none.port"), DX12_JOBS_DIR: mk("jobs") });
  clients.push(c);
  return c;
}
const full = server("full");
await full.initialize();
{
  const names = (await full.rpc("tools/list")).result.tools.map((t: any) => t.name);
  check("full 面でも tools/list には出ない(長尾。M0 の総バイト数の上限のため)", !names.includes("dx12_lua_test"), names.length);
  // dx12_tool_search で見つかる(日本語・英語どちらでも)
  const s1 = await full.call("dx12_tool_search", { query: "Lua ユニットテスト" });
  check("dx12_tool_search(日本語)で見つかる", JSON.stringify(s1).includes("dx12_lua_test"), s1);
  const s2 = await full.call("dx12_tool_search", { query: "dx12_lua_test" });
  check("dx12_tool_search(名前)で見つかる", JSON.stringify(s2).includes("dx12_lua_test"), s2);
  // dx12_call で呼べる
  const e1 = await full.call("dx12_call", { name: "dx12_lua_test", args: { project: mk("proj") } });
  check("dx12_call で呼べて、exe が無ければ分かるエラー(見つからない + 直し方)", e1.ok === false && JSON.stringify(e1).includes("見つからない") && JSON.stringify(e1).includes("DX12_LUA_TEST_EXE"), e1);
  const e2 = await full.call("dx12_call", { name: "dx12_lua_test", args: { project: mk("proj"), bogus: 1 } });
  check("未知のキーは弾かれる", JSON.stringify(e2).includes("bogus"), e2);
  const e3 = await full.call("dx12_call", { name: "dx12_lua_test", args: { project: mk("proj"), engine: fakeExe } });
  check("engine 引数は廃止(任意の exe を起動させない)", JSON.stringify(e3).includes("engine") && e3.ok === false, e3);
}
const full2 = server("full", fakeExe);
await full2.initialize();
{
  const e4 = await full2.call("dx12_call", { name: "dx12_lua_test", args: { project: mk("noproj") } });
  check(".dx12proj が無いフォルダは起動せず断る", e4.ok === false && JSON.stringify(e4).includes(".dx12proj"), e4);
  const pj = mk("withproj");
  fs.writeFileSync(path.join(pj, "g.dx12proj"), "{}");
  const e5 = await full2.call("dx12_call", { name: "dx12_lua_test", args: { project: pj, pattern: "--out" } });
  check("- で始まる pattern は断る", e5.ok === false && JSON.stringify(e5).includes("pattern"), e5);
}
const core = server("core");
await core.initialize();
{
  const names = (await core.rpc("tools/list")).result.tools.map((t: any) => t.name);
  check("core 面の tools/list には出ない", !names.includes("dx12_lua_test"), names.length);
  const d = await core.call("dx12_tool_describe", { name: "dx12_lua_test" });
  check("dx12_tool_describe で引ける", JSON.stringify(d).includes("dx12_lua_test"), d);
}

for (const c of clients) { try { c.proc.stdin!.end(); } catch { /* 無視 */ } }
await new Promise<void>((r) => setTimeout(r, 300));
for (const c of clients) { try { c.close(); } catch { /* 無視 */ } }
await mock.close();
for (const d of dirs) rmTree(d);
rmTree(fakeExeDir); rmTree(path.dirname(missingExe));
if (failed) { console.log(`\nNG: ${failed}/${total} 件失敗`); process.exit(1); }
console.log(`\nOK: lua_test テスト ${total} 項目すべて通過`);
process.exit(0);
