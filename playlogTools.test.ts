// プレイ記録の MCP ツール 9 本の stdio テスト(偽エンジン + fixture)。
//   [1] 長尾: tools/list には出ず、dx12_tool_search で見つかり dx12_call で呼べる
//   [2] list / digest / issues / window / shot(画像)
//   [3] ゲート: resolve(discard が有効)・discard は dryRun 以外 confirm が要る。dryRun は要らない
//   [4] 一巡: digest → resolve(confirm) → 再発で regressed(エンジンの台帳合流の代わりに台帳へ書いて確認)
//   [5] bookmark(エンジンの playlog_bookmark)・to_playtest の dryRun・未知キー
import fs from "node:fs";
import path from "node:path";
import "./testEnv.ts";
import { startMcp, type McpClient } from "./stdioClient.ts";
import { startMockEngine } from "./mockEngine.ts";
import { tmpDir, rmTree } from "./fleetTestKit.ts";
import { ledgerEntry, makeFixtureProject, sessionMeta, SIG_DOOR, SIG_ENEMY, writeLedger, writeSession } from "./playlog/fixtures.ts";
import { readLedger } from "./playlog/store.ts";

let failed = 0, total = 0;
function check(label: string, cond: boolean, detail?: unknown) {
  total++;
  if (cond) console.log(`  OK  ${label}`);
  else { failed++; console.log(`  NG  ${label}${detail !== undefined ? `\n      ${typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 1200)}` : ""}`); }
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const dirs: string[] = [];
const mk = (l: string) => { const d = tmpDir(l); dirs.push(d); return d; };

const project = mk("proj");
const fx = makeFixtureProject(project);
const root = fx.root;
writeLedger(root, [
  ledgerEntry(SIG_DOOR, { count: 7, sessions: [fx.ids.a, fx.ids.b, fx.ids.c, fx.ids.pinned], msg: "attempt to index a nil value (field 'target')" }),
  ledgerEntry(SIG_ENEMY, { count: 2, sessions: [fx.ids.a, fx.ids.c] }),
]);

const engineBase = { dir: root };   // エンジンが報告する playlogs(既定は同じ場所)
const M = (name: string, effect: string) => ({ name, category: "test", summary: name, effect, mode: "any", timeoutMs: 8000, params: [], source: "meta" }) as any;
const mock = await startMockEngine({
  methods: [
    { ...M("playlog_bookmark", "write_setting"), handler: (p: any) => ({ id: "b9", note: p.note, by: p.by }) },
    // エンジン(D1)の playlog_list / playlog_set_status の代役。set_status resolved はフォルダを消す(台帳は D1 側で更新される)
    { ...M("playlog_list", "read"), handler: () => ({ baseDir: engineBase.dir, sessions: [] }) },
    { ...M("playlog_set_status", "write_file"), handler: (p: any) => { fs.rmSync(path.join(root, p.sessionId), { recursive: true, force: true }); return { sessionId: p.sessionId, status: p.status, deleted: true }; } },
  ],
  pingExtra: () => ({ baseDir: project }),
});
const clients: McpClient[] = [];
const server = (surface: "full" | "core") => {
  const c = startMcp({ DX12_MCP_SURFACE: surface, DX12_MCP_PORT: String(mock.port), DX12_MCP_PORT_FILE: path.join(mk("pf"), "none.port"), DX12_JOBS_DIR: mk("jobs") });
  clients.push(c);
  return c;
};
const full = server("full");
await full.initialize();
const callTool = (name: string, args: any = {}, confirm = false) => full.call("dx12_call", { name, args, ...(confirm ? { confirm: true } : {}) });

console.log("[1] 長尾");
{
  const names = (await full.rpc("tools/list")).result.tools.map((t: any) => t.name);
  check("tools/list には出ない(長尾)", !names.some((n: string) => n.startsWith("dx12_playlog_")), names.filter((n: string) => n.includes("playlog")));
  const s = await full.call("dx12_tool_search", { query: "人が遊んだプレイ記録の要約" });
  check("dx12_tool_search で digest が見つかる", JSON.stringify(s).includes("dx12_playlog_digest"), JSON.stringify(s).slice(0, 400));
  const d = await full.call("dx12_tool_describe", { name: "dx12_playlog_resolve" });
  check("describe で引ける", JSON.stringify(d).includes("dx12_playlog_resolve"));
}

console.log("[2] 読む");
{
  const l = await callTool("dx12_playlog_list");
  check("list: 4 セッション・新しい順・台帳の件数", l.ok === true && (l.result ?? l).sessions?.length === 4 && (l.result ?? l).sessions[0].id === fx.ids.c && (l.result ?? l).ledger.open === 2, l);
  const l2 = await callTool("dx12_playlog_list", { status: "resolved" });
  check("list: status で絞る", (l2.result ?? l2).sessions.length === 0);
  const dg = (await callTool("dx12_playlog_digest", { sessionId: fx.ids.a, judge: false }));
  const g = dg.result ?? dg;
  check("digest: errors・ヒッチ・しおり・台帳の状態", g.errors?.length === 3 && g.hitches?.total === 2 && g.bookmarks?.length === 1 && g.errors.find((e: any) => e.sig === SIG_DOOR)?.ledger === "open", JSON.stringify(g).slice(0, 600));
  const dgNew = await callTool("dx12_playlog_digest", { judge: false });
  check("digest: sessionId 省略 = いちばん新しい", (dgNew.result ?? dgNew).session?.id === fx.ids.c);
  const dgJ = await callTool("dx12_playlog_digest", { sessionId: fx.ids.a });
  check("digest: 判断段つき(鍵が無くてもルールで動く)でも返る", (dgJ.result ?? dgJ).session?.id === fx.ids.a, JSON.stringify(dgJ).slice(0, 500));
  const iss = await callTool("dx12_playlog_issues");
  check("issues: 件数と並び", (iss.result ?? iss).counts.open === 2 && (iss.result ?? iss).issues.length === 2, iss);
  const w = await callTool("dx12_playlog_window", { sessionId: fx.ids.a, t: 6, sec: 2, kinds: ["lua_error"] });
  check("window: 前後の生イベント", (w.result ?? w).events.length >= 1 && (w.result ?? w).events.every((e: any) => e.k === "lua_error"), w);
  const shotRaw = await full.rpc("tools/call", { name: "dx12_call", arguments: { name: "dx12_playlog_shot", args: { sessionId: fx.ids.a, bookmark: "b1" } } });
  const img = shotRaw.result.content.find((c: any) => c.type === "image");
  check("shot: 画像ブロックで返る(jpeg)", img?.mimeType === "image/jpeg" && Buffer.from(img.data, "base64").toString().startsWith("JPEGDATA"), shotRaw.result.content.map((c: any) => c.type));
  const noShot = await callTool("dx12_playlog_shot", { sessionId: fx.ids.b, t: 1 });
  check("shot: 無いときは理由と存在一覧つきのエラー", noShot.ok === false || !!noShot.error_code || /スクショ/.test(JSON.stringify(noShot)), noShot);
  const badId = await callTool("dx12_playlog_digest", { sessionId: "../x" });
  check("不正な sessionId は拒否", badId.ok === false || !!badId.error_code || /不正/.test(JSON.stringify(badId)), badId);
  const unk = await callTool("dx12_playlog_list", { statuss: "new" });
  check("未知キーは近い正解つきで弾く", /status/.test(JSON.stringify(unk)) && (unk.ok === false || !!unk.error_code), unk);
}

console.log("[3] ゲート");
{
  const g0 = await callTool("dx12_playlog_resolve", { sigs: [SIG_DOOR], note: "x" });
  check("resolve(discard 既定)は confirm 無しで E_GUARDED", g0.error_code === "E_GUARDED", g0);
  check("…何も書いていない", readLedger(root).entries.every((e) => e.status === "open") && fs.existsSync(path.join(root, fx.ids.b)));
  const g1 = await callTool("dx12_playlog_resolve", { sigs: [SIG_DOOR], dryRun: true });
  check("dryRun は confirm 無しで通る", (g1.result ?? g1).dryRun === true && (g1.result ?? g1).wouldDiscard.length === 1, g1);
  const g2 = await callTool("dx12_playlog_resolve", { sigs: [SIG_DOOR], discard: false, note: "台帳だけ" });
  check("discard:false は confirm 無しで通る(台帳だけ)", (g2.result ?? g2).resolved?.length === 1 && readLedger(root).entries.find((e) => e.sig === SIG_DOOR)!.status === "resolved" && fs.existsSync(path.join(root, fx.ids.b)), g2);
  const g3 = await callTool("dx12_playlog_discard", { sessionId: fx.ids.b });
  check("discard は confirm 無しで E_GUARDED", g3.error_code === "E_GUARDED", g3);
  const g4 = await callTool("dx12_playlog_discard", { sessionId: fx.ids.b, dryRun: true });
  check("discard の dryRun は通る", (g4.result ?? g4).dryRun === true);
  const g5 = await callTool("dx12_playlog_discard", { sessionId: fx.ids.pinned }, true);
  check("pinned は confirm があっても拒否", JSON.stringify(g5).includes("pinned") && fs.existsSync(path.join(root, fx.ids.pinned)), g5);
}

console.log("[4] 一巡(digest → resolve → 再発)");
{
  writeLedger(root, [
    ledgerEntry(SIG_DOOR, { count: 7, sessions: [fx.ids.a, fx.ids.b, fx.ids.c, fx.ids.pinned] }),
    ledgerEntry(SIG_ENEMY, { count: 2, sessions: [fx.ids.a, fx.ids.c] }),
  ]);
  const r = await callTool("dx12_playlog_resolve", { sigs: [SIG_DOOR], note: "door を直した", commit: "abc" }, true);
  const res = r.result ?? r;
  check("resolve(confirm): 台帳が resolved・b が消える", res.dryRun === false && res.discarded?.some((x: any) => x.id === fx.ids.b) && !fs.existsSync(path.join(root, fx.ids.b)) && readLedger(root).entries.find((e) => e.sig === SIG_DOOR)!.status === "resolved", r);
  // エンジンが再発を台帳へ合流させたあとの姿(PlaylogLogic.h MergeLedger と同じ: resolved の署名が出たら regressed)
  const led = readLedger(root);
  led.entries.find((e) => e.sig === SIG_DOOR)!.status = "regressed";
  fs.writeFileSync(path.join(root, "ledger.json"), JSON.stringify(led));
  const dg = await callTool("dx12_playlog_digest", { sessionId: fx.ids.a, judge: false });
  const e = (dg.result ?? dg).errors.find((x: any) => x.sig === SIG_DOOR);
  check("再発: digest に regressed の印が付き、先頭に来る", e?.regressed === true && e?.ledger === "regressed" && (dg.result ?? dg).errors[0].sig === SIG_DOOR, e);
  const iss = await callTool("dx12_playlog_issues");
  check("issues の先頭も regressed", (iss.result ?? iss).issues[0].status === "regressed");
}

console.log("[5] bookmark / to_playtest");
{
  mock.received.length = 0;
  const b = await callTool("dx12_playlog_bookmark", { note: "ここで落ちる" });
  const pb = mock.received.find((r) => r.method === "playlog_bookmark");
  check("bookmark: エンジンの playlog_bookmark へ note と by:ai を渡す", pb?.params.note === "ここで落ちる" && pb?.params.by === "ai" && (b.result ?? b).id === "b9", { pb, b });
  const t = await callTool("dx12_playlog_to_playtest", { sessionId: fx.ids.a, name: "door_walk", dryRun: true });
  const tr = t.result ?? t;
  check("to_playtest dryRun: キー列と警告(エンジンは使わない)", tr.dryRun === true && tr.steps === 2 && tr.scene === "scenes/main.json", t);
  const t2 = await callTool("dx12_playlog_to_playtest", { sessionId: fx.ids.c, name: "x", dryRun: true });
  check("入力が無いセッションは変換を拒否", /キー入力/.test(JSON.stringify(t2)), t2);
}

console.log("[6] エンジンが動いているとき: 削除は playlog_set_status に任せる");
{
  const id1 = "20261219-100000-eng", id2 = "20261219-110000-eng";
  const evs = [{ t: 1, f: 60, k: "lua_error", sev: "error", sig: SIG_DOOR, msg: "m", d: { script: "assets/scripts/door.lua", line: 42 } }];
  writeSession(root, id1, sessionMeta(id1), evs, []);
  writeSession(root, id2, sessionMeta(id2), evs, []);
  writeLedger(root, [ledgerEntry(SIG_DOOR, { sessions: [id1, id2, fx.ids.a], status: "open" })]);
  mock.received.length = 0;
  const r = await callTool("dx12_playlog_resolve", { sigs: [SIG_DOOR], note: "e" }, true);
  const res = r.result ?? r;
  const calls = mock.received.filter((x) => x.method === "playlog_set_status").map((x) => x.params);
  check("エンジンの playlog_set_status {status:resolved} が各セッションに撃たれる(ID が一致)", calls.length === 2 && calls.every((c: any) => c.status === "resolved") && calls.map((c: any) => c.sessionId).sort().join() === [id1, id2].join(), { calls, res });
  check("結果に deletedVia:engine・フォルダは消えている", res.deletedVia?.startsWith("engine") && !fs.existsSync(path.join(root, id1)) && !fs.existsSync(path.join(root, id2)), res);
  check("しおり付きの a は消えない(理由つき)", fs.existsSync(path.join(root, fx.ids.a)) && res.kept.some((k: any) => k.id === fx.ids.a));
  check("台帳は MCP 側でも resolved になる(エンジンが書かなくても整合)", readLedger(root).entries.find((e) => e.sig === SIG_DOOR)!.status === "resolved");

  // エンジンが別の playlogs を見ているときは使わない(ローカルで消す)
  const id3 = "20261219-120000-eng";
  writeSession(root, id3, sessionMeta(id3), evs, []);
  writeLedger(root, [ledgerEntry(SIG_DOOR, { sessions: [id3], status: "open" })]);
  engineBase.dir = path.join(project, "other", "playlogs");
  mock.received.length = 0;
  const r2 = await callTool("dx12_playlog_resolve", { sigs: [SIG_DOOR] }, true);
  const res2 = r2.result ?? r2;
  check("別の baseDir を見ているエンジンには任せない(local で消す)", res2.deletedVia === "local" && !mock.received.some((x) => x.method === "playlog_set_status") && !fs.existsSync(path.join(root, id3)), res2);
  engineBase.dir = root;
}

console.log("[7] しおりの画像: d.shot を最優先・無ければ 3 秒以内の最も近い bookmark 画像");
{
  const id = "20261220-100000-shot";
  const bm = (t: number, n: string, shot?: string) => ({ t, f: t * 60, k: "bookmark", sev: "info", msg: n, d: { id: n, note: n, by: "human", ...(shot ? { shot } : {}) } });
  const evs = [bm(10, "b1", "shots/000010.8_bookmark.jpg"), bm(30, "b2", "shots/000099.0_bookmark.jpg"), bm(60, "b3")];
  const shotDir = writeSession(root, id, sessionMeta(id, { counts: { errors: 0, warnings: 0, hitches: 0, bookmarks: 3, anomalies: 0 } }), evs, [],
    ["000009.9_bookmark.jpg", "000010.8_bookmark.jpg", "000031.0_bookmark.jpg", "000045.0_bookmark.jpg"]);
  const dg = await callTool("dx12_playlog_digest", { sessionId: id, judge: false, snapshots: false });
  const bms: any[] = (dg.result ?? dg).bookmarks ?? [];
  const byId = (n: string) => bms.find((b) => b.id === n);
  const norm = (p?: string) => (p ?? "").replace(/\\/g, "/");
  check("d.shot がある b1 は、より近い別の画像ではなく d.shot のファイルを返す", norm(byId("b1")?.shot).endsWith("/shots/000010.8_bookmark.jpg"), bms);
  check("d.shot のファイルが無い b2 は 3 秒以内の最も近い bookmark 画像へフォールバック", norm(byId("b2")?.shot).endsWith("/shots/000031.0_bookmark.jpg"), bms);
  check("d.shot が無く 3 秒以内にも画像が無い b3 はパスを出さない", byId("b3") && byId("b3").shot === undefined, bms);
  const sh = await full.rpc("tools/call", { name: "dx12_call", arguments: { name: "dx12_playlog_shot", args: { sessionId: id, bookmark: "b1" } } });
  const img = sh.result.content.find((c: any) => c.type === "image");
  check("dx12_playlog_shot の bookmark も d.shot を使う", Buffer.from(img?.data ?? "", "base64").toString() === "JPEGDATA-000010.8_bookmark.jpg", sh.result.content.map((c: any) => c.type));
  void shotDir;
}

for (const c of clients) { try { c.proc.stdin!.end(); } catch { /* 無視 */ } }
await sleep(300);
for (const c of clients) { try { c.close(); } catch { /* 無視 */ } }
await mock.close();
for (const d of dirs) rmTree(d);
if (failed) { console.log(`\nNG: ${failed}/${total} 件失敗`); process.exit(1); }
console.log(`\nOK: playlog ツールテスト ${total} 項目すべて通過`);
process.exit(0);
