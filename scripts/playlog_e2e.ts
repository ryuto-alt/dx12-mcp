// プレイ記録 D2 の実機一巡(--background のエンジン + MCP サーバ)。
//   node scripts/playlog_e2e.ts --exe <DX12Engine.exe のあるフォルダ> [--port 8951] [--shots <スクショの保存先>]
//
// 流れ: Play → Lua エラー(1 回きり + 洪水)・ヒッチ・落下・しおり → Stop
//   → dx12_playlog_list / digest / window / shot / issues → resolve(承認なしは E_GUARDED・dryRun・confirm で実行。エンジンの playlog_set_status が消す)
//   → もう一度 Play → 同じ署名が出て regressed(digest / issues に印)
// 窓・カーソル・音は使わない(--background。Play 前に audio:setMasterVolume(0))。使い捨てのプロジェクトとデータ領域は終わりに消す。
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startMcp } from "../stdioClient.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const argOf = (k: string, d: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const exeDir = argOf("--exe", path.resolve(here, "..", "..", "..", "build", "release"));
const port = Number(argOf("--port", "8951"));
const shotsOut = argOf("--shots", "");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const portOpen = (p: number) => new Promise<boolean>((res) => { const s = net.connect(p, "127.0.0.1"); s.on("connect", () => { s.destroy(); res(true); }); s.on("error", () => res(false)); });

let failures = 0, checks = 0;
const check = (cond: unknown, msg: string, detail?: unknown) => { checks++; if (!cond) { failures++; console.log(`FAIL ${msg}${detail !== undefined ? " " + JSON.stringify(detail).slice(0, 600) : ""}`); } else console.log(`ok   ${msg}`); };

// ---- 使い捨てプロジェクト
const project = fs.mkdtempSync(path.join(os.tmpdir(), "playlog-d2-proj-"));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "playlog-d2-data-"));
const tr = (p: number[]) => ({ position: p, rotation: [0, 0, 0], scale: [1, 1, 1] });
fs.mkdirSync(path.join(project, "assets", "scenes"), { recursive: true });
fs.mkdirSync(path.join(project, "assets", "components"), { recursive: true });
fs.writeFileSync(path.join(project, "PlaylogD2.dx12proj"), JSON.stringify({ assetsDir: "assets", defaultScene: "scenes/main.json", lastOpenedScene: "", name: "PlaylogD2", scriptsDir: "scripts", version: "0.1.0" }, null, 2));
fs.writeFileSync(path.join(project, "assets", "scenes", "main.json"), JSON.stringify({
  skybox: { iblIntensity: 1, skyboxIntensity: 1, drawSkybox: true },
  entities: [
    { name: "Sun", directionalLight: { direction: [-0.4, -1, -0.3], color: [1, 1, 1], intensity: 3 }, transform: tr([0, 5, 0]) },
    { name: "Cam", transform: tr([0, 2, -6]), camera: { fovDegrees: 55, nearClip: 0.1, farClip: 100, isActive: true } },
    { name: "Floor", primitive: "plane", primitiveSize: 20, color: [0.4, 0.4, 0.42], transform: tr([0, 0, 0]) },
    { name: "Door", primitive: "box", color: [0.8, 0.2, 0.2], transform: tr([0, 1, 0]), luaScript: { scriptPath: "components/DoorBug.lua", enabled: true } },
    { name: "Flooder", primitive: "box", color: [0.2, 0.2, 0.8], transform: tr([2, 1, 0]), luaScript: { scriptPath: "components/FloodBug.lua", enabled: true } },
  ],
}, null, 2));
fs.writeFileSync(path.join(project, "assets", "components", "DoorBug.lua"), `
function OnStart(self) self.n = 0 end
function OnUpdate(self, dt)
  self.n = self.n + 1
  if self.n == 60 then local target = nil; target.open = true end   -- 1 回きりの Lua エラー(扉が開かない)
end
`);
fs.writeFileSync(path.join(project, "assets", "components", "FloodBug.lua"), `
function OnUpdate(self, dt) error("flood error " .. tostring(math.random(1000))) end
`);

if (await portOpen(port)) { console.log(`ポート ${port} は使用中。--port で空きを指定`); process.exit(2); }
const proc = spawn(path.join(exeDir, "DX12Engine.exe"),
  ["--background", "--mcp-port", String(port), "--idle-exit", "20", "--project", project, "--scene", "scenes/main.json", "--size", "960x540", "--no-dred"],
  { cwd: exeDir, env: { ...process.env, DX12E_DATA_DIR: dataDir }, stdio: "ignore", windowsHide: true });
const mcp = startMcp({ DX12_MCP_SURFACE: "full", DX12_MCP_PORT: String(port), DX12_MCP_PORT_FILE: path.join(dataDir, "none.port") });
let exitCode = 1;
try {
  for (let i = 0; i < 360; i++) { if (await portOpen(port)) break; await sleep(500); }
  await mcp.initialize();
  const call = (name: string, a: any = {}, confirm = false) => mcp.call("dx12_call", { name, args: a, ...(confirm ? { confirm: true } : {}) });
  const R = (x: any) => x?.result ?? x;
  const ping = await mcp.call("dx12_ping", {});
  check(ping?.baseDir || ping?.pong, "エンジンに繋がる", ping);
  // 音: --background はマスター 0 に固定済み（音を消す eval_lua は要らない）
  { const st = R(await call("dx12_audio_state")); check(st?.masterLocked === true, "--background は起動時から無音（マスター固定）", st?.masterLocked); }
  // この検査は Lua エラーを故意に出す。D4 のデバッガは既定でエラーで止まるので、止まらないようにする
  await call("dx12_lua_debug", { op: "break_on_error", enabled: false });

  // ---- 1 回目の Play
  await mcp.call("dx12_play", {});
  await sleep(4000);
  const bm = await call("dx12_playlog_bookmark", { note: "扉が開かない" });
  check(R(bm)?.id, "dx12_playlog_bookmark(エンジンの playlog_bookmark)", bm);
  await sleep(3000);   // スクショ(非同期 readback)を待つ
  await mcp.call("dx12_stop", {});
  await sleep(2500);

  const list = R(await call("dx12_playlog_list"));
  check(list.sessions?.length >= 1 && list.sessions[0].counts, "list: セッションが出る", list);
  const sid1 = list.sessions[0].id;
  check(list.sessions[0].counts.errors >= 2 && list.sessions[0].counts.bookmarks === 1, "list: errors>=2 / bookmarks=1", list.sessions[0].counts);

  const dg = R(await call("dx12_playlog_digest", { sessionId: sid1 }));
  const tokens = dg.digest?.tokens;
  console.log("digest(抜粋):", JSON.stringify({ session: dg.session, errors: dg.errors, bookmarks: dg.bookmarks, digest: dg.digest, struggle: dg.struggle ? Object.keys(dg.struggle) : null }).slice(0, 2400));
  const doorErr = dg.errors?.find((e: any) => /nil value/.test(e.msg ?? "") || /DoorBug/.test(e.at ?? ""));
  check(doorErr && /DoorBug\.lua/.test(doorErr.at ?? ""), "digest: 扉のエラーが script:line つきで出る", dg.errors);
  check(doorErr?.entity === "Door" && doorErr?.traceback, "digest: entity と traceback", doorErr);
  const flood = dg.errors?.find((e: any) => /flood error/.test(e.msg ?? ""));
  // 毎フレーム error() するスクリプトは、エンジンが最初のエラーで止める版と間引いて続ける版がある。どちらでも署名は 1 つにまとまる
  check(flood && flood.count >= 1 && dg.errors.filter((e: any) => /flood error/.test(e.msg ?? "")).length === 1, "digest: 洪水は 1 つの署名にまとまる(番号違いのメッセージが別署名にならない)", dg.errors);
  check(/扉が開かない/.test(dg.bookmarks?.[0]?.note ?? "") && dg.bookmarks[0].shot && fs.existsSync(dg.bookmarks[0].shot), "digest: しおり(メモ・スクショが実在)", dg.bookmarks);
  check(dg.bookmarks?.[0]?.nearby, "digest: しおり時点の状態(nearby)", dg.bookmarks?.[0]);
  check(tokens !== undefined && tokens <= 4000, `digest: 約 4k token 以内(${tokens})`);
  check(dg.fps?.min > 0, "digest: fps", dg.fps);

  const win = R(await call("dx12_playlog_window", { sessionId: sid1, t: doorErr.firstT, sec: 2, kinds: ["lua_error", "sample"] }));
  check(win.events?.length >= 1 && win.samples?.length >= 1, "window: 前後のイベントとサンプル", { e: win.events?.length, s: win.samples?.length });

  const shotRaw = await mcp.rpc("tools/call", { name: "dx12_call", arguments: { name: "dx12_playlog_shot", args: { sessionId: sid1, bookmark: dg.bookmarks[0].id } } });
  const img = shotRaw.result.content.find((c: any) => c.type === "image");
  check(img && Buffer.from(img.data, "base64").length > 2000, "shot: しおりのスクショが画像で返る", shotRaw.result.content.map((c: any) => c.type));
  if (img && shotsOut) { fs.mkdirSync(shotsOut, { recursive: true }); fs.writeFileSync(path.join(shotsOut, "d2_playlog_bookmark.jpg"), Buffer.from(img.data, "base64")); }

  const iss = R(await call("dx12_playlog_issues"));
  check(iss.counts?.open >= 2 && iss.issues?.every((i: any) => i.status === "open"), "issues: 台帳に open が揃う", iss.counts);
  const sigs: string[] = iss.issues.filter((i: any) => i.k === "lua_error").map((i: any) => i.sig);

  // ---- resolve(ゲート → dryRun → confirm)
  const g0 = await call("dx12_playlog_resolve", { sigs, note: "扉を直した" });
  check(g0.error_code === "E_GUARDED", "resolve: 承認なしは E_GUARDED", g0);
  check(fs.existsSync(path.join(R(await call("dx12_playlog_list")).root, sid1)), "…フォルダはまだある");
  const dry = R(await call("dx12_playlog_resolve", { sigs, dryRun: true, discardBookmarked: true }));
  check(dry.dryRun && dry.wouldDiscard?.some((x: any) => x.id === sid1), "resolve dryRun: 消すセッションが分かる", dry);
  const kept = R(await call("dx12_playlog_resolve", { sigs, dryRun: true }));
  check(kept.kept?.some((k: any) => k.id === sid1 && /しおり/.test(k.reason)), "resolve dryRun: しおり付きは既定で残す", kept);
  const rs = R(await call("dx12_playlog_resolve", { sigs, note: "扉を直した", commit: "e2e", discardBookmarked: true }, true));
  check(rs.discarded?.some((x: any) => x.id === sid1) && /engine/.test(rs.deletedVia ?? ""), "resolve(confirm): エンジンの playlog_set_status で消えた", rs);
  const list2 = R(await call("dx12_playlog_list"));
  check(!fs.existsSync(path.join(list2.root, sid1)), "…フォルダが消えている");
  const iss2 = R(await call("dx12_playlog_issues", { status: "resolved" }));
  check(iss2.issues?.length >= 2 && iss2.issues.every((i: any) => i.status === "resolved"), "issues: resolved になっている", iss2.counts);
  check(!fs.existsSync(path.join(list2.root, "ledger.lock")), "ledger.lock が残らない");

  // ---- 再発
  await mcp.call("dx12_play", {});
  await sleep(4500);
  await mcp.call("dx12_stop", {});
  await sleep(2500);
  const iss3 = R(await call("dx12_playlog_issues"));
  check(iss3.counts?.regressed >= 1 && iss3.issues[0].status === "regressed", "再発: issues の先頭が regressed", iss3.counts);
  const list3 = R(await call("dx12_playlog_list"));
  const dg2 = R(await call("dx12_playlog_digest", { sessionId: list3.sessions[0].id, judge: false }));
  const reg = dg2.errors?.find((e: any) => e.regressed);
  check(reg && reg.ledger === "regressed" && dg2.errors[0].regressed, "再発: digest のエラーに regressed 印が先頭で付く", dg2.errors);
  console.log("regressed:", JSON.stringify(reg));
  check(list3.ledger?.regressed >= 1, "list: 台帳の regressed 件数", list3.ledger);
  exitCode = failures ? 1 : 0;
} catch (e: any) {
  console.log("例外:", e?.stack ?? e);
} finally {
  try { mcp.proc.stdin!.end(); } catch { /* 無視 */ }
  await sleep(300);
  try { mcp.close(); } catch { /* 無視 */ }
  try { proc.kill(); } catch { /* 無視 */ }
  await sleep(1500);
  for (const d of [project, dataDir]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 使用中 */ } }
  console.log(`\n${failures ? "NG" : "OK"}: ${checks} 項目中 ${failures} 件失敗`);
  process.exit(exitCode);
}
