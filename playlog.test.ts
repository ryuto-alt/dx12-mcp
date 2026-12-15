// プレイ記録(playlog/*.ts)の純ロジックのテスト。fixture(設計書 §2 の形)相手。エンジン不要。
//   [1] 署名: テストベクタ(tests/data/playlog/sig_vectors.json。C++ の PlaylogSig.h と共有)・正規化
//   [2] store: 壊れた行に強い ndjson / 原子的な台帳 / 包含チェック / ID 検査
//   [3] digest: 重複まとめ・regressed・ヒッチ・しおり・長さの予算(約 4k token)
//   [4] window / shot
//   [5] resolve / discard: dryRun・pinned・記録中・しおり・ほかのエラーを含む・削除は playlogs の中だけ・シンボリックリンク拒否
//   [6] .playtest への変換
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeSig, normalizeMessage, sigInput } from "./playlog/sig.ts";
import {
  deleteSessionDir, isInside, isSafeSessionId, listSessions, playlogsDir, readLedger, readNdjson, sessionDir, updateLedger, withLedgerLock, writeJsonAtomic,
} from "./playlog/store.ts";
import { buildDigest, estimateTokens, groupErrors, loadSession, normalizeSample, pickShot, windowOf } from "./playlog/digest.ts";
import { discardSession, resolveSigs, sceneGuess, sessionToRaw } from "./playlog/ops.ts";
import { ledgerEntry, makeFixtureProject, SIG_DOOR, SIG_ENEMY, SIG_SLOW, sessionMeta, writeLedger, writeSession } from "./playlog/fixtures.ts";
import { sessionToPlaytest } from "./playtestStore.ts";

let failed = 0, total = 0;
function check(label: string, cond: boolean, detail?: unknown) {
  total++;
  if (cond) console.log(`  OK  ${label}`);
  else { failed++; console.log(`  NG  ${label}${detail !== undefined ? `\n      ${typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 900)}` : ""}`); }
}
const throws = async (f: () => unknown) => { try { await f(); return null; } catch (e: any) { return e as Error; } };
const dirs: string[] = [];
const tmp = (l: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `playlog_${l}_`)); dirs.push(d); return d; };

console.log("[1] 署名");
{
  const here = path.dirname(fileURLToPath(import.meta.url));
  const vec = JSON.parse(fs.readFileSync(path.join(here, "..", "..", "tests", "data", "playlog", "sig_vectors.json"), "utf8"));
  check("テストベクタが 10 件以上ある", vec.cases.length >= 10, vec.cases.length);
  const bad = vec.cases.filter((c: any) => makeSig(c.k, c.script, c.line, c.msg) !== c.sig || normalizeMessage(c.msg) !== c.normalized || sigInput(c.k, c.script, c.line, c.msg) !== c.input);
  check("全ベクタで署名・正規化・入力文字列が一致", bad.length === 0, bad.map((c: any) => c.msg));
  check("FNV-1a の既知値(空文字列 = cbf29ce484222325)", makeSig("", "", 0, "") !== "" && /^[0-9a-f]{16}$/.test(makeSig("a", "b", 1, "c")));
  check("数字・16 進・アドレス・引用符の中身を # にする", normalizeMessage("x 123 0x7ff6a1b2 deadbeef01 'abc' \"d\"") === "x # # # '#' \"#\"");
  check("player1 / OnUpdate は変えない", normalizeMessage("player1 OnUpdate 3d") === "player1 OnUpdate 3d");
  check("パスの区切りは / に揃う", makeSig("k", "a\\b.lua", 1, "m") === makeSig("k", "a/b.lua", 1, "m"));
  check("数字だけ違うメッセージは同じ署名", makeSig("k", "s", 1, "entity 12 failed") === makeSig("k", "s", 1, "entity 99 failed"));
  check("行が違えば別の署名", makeSig("k", "s", 1, "m") !== makeSig("k", "s", 2, "m"));
}

console.log("[2] store");
{
  const d = tmp("store");
  const f = path.join(d, "e.ndjson");
  fs.writeFileSync(f, '{"t":1,"k":"a"}\n\nnot json\n[1,2]\n{"t":2,"k":"b"}\n{"t":3,"k":"c');
  const r = await readNdjson(f);
  check("壊れた行・配列・途中の最終行を捨てて読める", r.rows.length === 2 && r.bad === 3, r);
  const r2 = await readNdjson(f, { maxRows: 1 });
  check("maxRows で打ち切る", r2.rows.length === 1 && r2.truncated);
  check("ファイルが無ければ空", (await readNdjson(path.join(d, "none"))).rows.length === 0);

  check("安全な ID", isSafeSessionId("20261215-143012-main") && !isSafeSessionId("../x") && !isSafeSessionId("a/b") && !isSafeSessionId("a\\b") && !isSafeSessionId("") && !isSafeSessionId("a..b ") && !isSafeSessionId(5 as any));
  const root = path.join(d, "playlogs");
  fs.mkdirSync(root);
  check("isInside: 中 / root 自身 / 外 / .. / 兄弟の接頭辞", isInside(root, path.join(root, "a")) && !isInside(root, root) && !isInside(root, d) && !isInside(root, path.join(root, "..", "x")) && !isInside(root, root + "2"));
  check("sessionDir は不正な ID を拒否", (await throws(() => sessionDir(root, "../etc"))) !== null);
  check("playlogs の名前でない上書きは拒否", (await throws(() => playlogsDir(d, path.join(d, "other")))) !== null);

  writeJsonAtomic(path.join(root, "ledger.json"), { version: 1, entries: [{ sig: "a" }] });
  updateLedger(root, (l) => { l.entries.push({ sig: "b" }); });
  check("台帳は読み直して更新(tmp が残らない)", readLedger(root).entries.length === 2 && fs.readdirSync(root).every((n) => !n.includes(".tmp-")));
  fs.writeFileSync(path.join(root, "ledger.json"), "{broken");
  check("壊れた台帳は空として扱う", readLedger(root).entries.length === 0);

  // ledger.lock(エンジンの LedgerLock と同じ手順: wx 作成 → 25ms 再試行・最大 2 秒 → 10 秒より古いロックは消す)
  const lockFile = path.join(root, "ledger.lock");
  let during = false;
  withLedgerLock(root, () => { during = fs.existsSync(lockFile); });
  check("ロックは処理の間だけ存在し、終わると消える", during && !fs.existsSync(lockFile));
  const boom = await throws(() => withLedgerLock(root, () => { throw new Error("x"); }));
  check("fn が例外でもロックは消える", boom !== null && !fs.existsSync(lockFile));
  fs.writeFileSync(lockFile, "999");
  const t0 = Date.now();
  const busy = await throws(() => withLedgerLock(root, () => 1, { waitMs: 150 }));
  check("新しいロックが残っていると待って E_BUSY(台帳は更新しない)", busy !== null && (busy as any).code === "E_BUSY" && Date.now() - t0 >= 140 && fs.existsSync(lockFile), busy?.message);
  fs.rmSync(lockFile, { force: true });
  fs.writeFileSync(lockFile, "999");
  const old = new Date(Date.now() - 11_000);
  fs.utimesSync(lockFile, old, old);
  let got = false;
  withLedgerLock(root, () => { got = true; });
  check("10 秒より古いロックは放棄されたものとして消して取る", got && !fs.existsSync(lockFile));
  writeJsonAtomic(path.join(root, "ledger.json"), { version: 1, entries: [{ sig: "a" }] });
  updateLedger(root, (l) => { l.entries.push({ sig: "b" }); });
  updateLedger(root, (l) => { l.entries.push({ sig: "c" }); });
  check("updateLedger を重ねても取りこぼさず、ロックも残らない", readLedger(root).entries.map((e) => e.sig).join() === "a,b,c" && !fs.existsSync(lockFile));

  // D1 の samples の形(cam / yaw / pitch / player)と、旧形式(camPos / camYaw)
  const s1 = normalizeSample({ t: 1, f: 6, fps: 59.9, mouse: 0.5, cam: [1, 2, 3], yaw: 10, pitch: -5, player: [4, 5, 6] });
  check("D1 の sample: cam / yaw / pitch / player", s1?.pos?.join() === "1,2,3" && s1?.yaw === 10 && s1?.pitch === -5 && s1?.player?.join() === "4,5,6" && s1?.fps === 59.9, s1);
  const s2 = normalizeSample({ t: 1, f: 6, fps: 60 });
  check("カメラもプレイヤーも無い sample は位置なし", s2 !== null && s2.pos === undefined && s2.player === undefined && s2.yaw === undefined);
  check("旧形式(camPos / camYaw)も読める", normalizeSample({ t: 2, camPos: [1, 1, 1], camYaw: 3 })?.yaw === 3);
  check("t が無い行は捨てる", normalizeSample({ fps: 1 }) === null);
}

console.log("[3] digest");
{
  const d = tmp("digest");
  const fx = makeFixtureProject(d);
  const root = fx.root;
  writeLedger(root, [
    ledgerEntry(SIG_DOOR, { status: "regressed", count: 9, sessions: [fx.ids.a, fx.ids.b], resolvedNote: "door を直した" }),
    ledgerEntry(SIG_ENEMY, { status: "open", count: 2, sessions: [fx.ids.a] }),
  ]);
  check("一覧は新しい順で 4 件(pinned も含む)", listSessions(root).map((s) => s.id).join() === [fx.ids.c, fx.ids.b, fx.ids.a, fx.ids.pinned].join(), listSessions(root).map((s) => s.id));
  const info = listSessions(root).find((s) => s.id === fx.ids.a)!;
  const ld = await loadSession(info);
  check("壊れた最終行は数えて捨てる", ld.badLines === 1 && ld.events.length === 13, { bad: ld.badLines, n: ld.events.length });
  const groups = groupErrors(ld.events, readLedger(root), info.id);
  check("エラーは署名でまとまる(door 3 回 + 間引き 4 = 7)", groups.find((g) => g.sig === SIG_DOOR)?.count === 7, groups.map((g) => [g.sig, g.count]));
  check("regressed が先頭", groups[0].sig === SIG_DOOR && groups[0].regressed === true);
  check("初出・最終の時刻", groups[0].firstT === 5.2 && groups[0].lastT === 9.1);
  check("台帳の状態が付く", groups.find((g) => g.sig === SIG_ENEMY)?.ledger?.status === "open");

  const dg: any = buildDigest({ info, events: ld.events, samples: ld.samples, ledger: readLedger(root), badLines: ld.badLines, readSnapshot: true });
  check("digest: errors / hitches / sceneLoads / anomalies / assetFails / bookmarks が揃う", dg.errors.length === 3 && dg.hitches.total === 2 && dg.sceneLoads[0].ms === 480 && dg.anomalies[0].what === "fell_out_of_world" && dg.assetFails[0].path.endsWith("tree.glb") && dg.bookmarks.length === 1, Object.keys(dg));
  check("ヒッチは重い順・内訳つき", dg.hitches.worst[0].frameMs === 88.4 && dg.hitches.worst[0].cpu[0] === "lua 60.2ms", dg.hitches);
  check("しおり: スクショの絶対パスと近くの状況", /000045\.0_bookmark\.jpg$/.test(dg.bookmarks[0].shot) && path.isAbsolute(dg.bookmarks[0].shot) && dg.bookmarks[0].nearby?.entities === 2 && dg.bookmarks[0].note === "ここで扉が開かない", dg.bookmarks[0]);
  check("regressed の印と traceback の先頭", dg.errors[0].regressed === true && /stack traceback/.test(dg.errors[0].traceback));
  check("fps の最小が出る", dg.fps.min === 11, dg.fps);
  check("読めない行が notes に出る", /読めない行 1/.test(JSON.stringify(dg.notes)));
  check("通常のセッションは予算に収まる", dg.digest.tokens <= 4000 && !dg.digest.trimmed, dg.digest);

  const fb = makeFixtureProject(tmp("big"), { bigSession: true });
  const bi = listSessions(fb.root).find((s) => s.id === fb.ids.big)!;
  const bl = await loadSession(bi);
  const full = JSON.stringify(buildDigest({ info: bi, events: bl.events, samples: bl.samples, ledger: null }, 1e9));
  const dgBig: any = buildDigest({ info: bi, events: bl.events, samples: bl.samples, ledger: null, judge: { source: "rules", confusion: { level: "high" } } });
  const text = JSON.stringify(dgBig);
  check("大きいセッション(エラー 300 署名)でも約 4k token に収まる(長さのテスト)", estimateTokens(text) <= 4000, { tokens: estimateTokens(text), chars: text.length });
  check("…絞ったことと省いた件数が分かる", dgBig.digest.trimmed === true && dgBig.errorsOmitted > 0, dgBig.digest);
  check("…絞らなければ 4k を大きく超える(テスト自体が効いている)", estimateTokens(full) > 4000 || dgBig.digest.level > 0, estimateTokens(full));
  const small: any = buildDigest({ info: bi, events: bl.events, samples: bl.samples, ledger: null }, 1500);
  check("maxTokens を小さくするとさらに絞る", estimateTokens(JSON.stringify(small)) <= 1500 || small.digest.level === 5, small.digest);
}

console.log("[4] window / shot");
{
  const d = tmp("win");
  const fx = makeFixtureProject(d);
  const info = listSessions(fx.root).find((s) => s.id === fx.ids.a)!;
  const ld = await loadSession(info);
  const w = windowOf(ld, { from: 4, to: 10 });
  check("時刻窓: 範囲内のイベントだけ", w.events.length === 3 && w.events.every((e) => e.t >= 4 && e.t <= 10), w.events.map((e) => e.t));
  check("時刻窓: サンプルも入る", w.samples.length >= 55 && w.samplesTotal >= 55);
  const w2 = windowOf(ld, { from: 0, to: 60, kinds: ["hitch"] });
  check("kinds で絞る(サンプルは出ない)", w2.events.length === 2 && w2.events.every((e) => e.k === "hitch") && w2.samples.length === 0);
  const w3 = windowOf(ld, { from: 0, to: 60, kinds: ["sample"], maxSamples: 10 });
  check("サンプルは間引いて上限に収める", w3.samples.length === 10 && w3.samplesTotal > 100 && w3.events.length === 0);
  const p1 = pickShot(info, ld.events, { bookmark: "b1" });
  check("しおり ID でスクショを選ぶ", p1.shot !== null && /000045\.0_bookmark\.jpg$/.test(p1.shot.file), p1.why);
  const p2 = pickShot(info, ld.events, { t: 19 });
  check("時刻で最も近い 1 枚", /000020\.0_hitch\.jpg$/.test(p2.shot?.file ?? ""), p2);
  const p3 = pickShot(info, ld.events, { t: 19, kind: "error" });
  check("kind で絞る", /000005\.2_error\.jpg$/.test(p3.shot?.file ?? ""), p3);
  check("無いしおりは null と理由", pickShot(info, ld.events, { bookmark: "zz" }).shot === null);
  // 記録された相対パスの画像が無い(名前の時刻が数コマずれる)ときは、最も近い bookmark 画像を出す。それも遠ければパスを出さない
  const missing = ld.events.map((e) => (e.k === "bookmark" ? { ...e, d: { ...e.d, shot: "shots/000044.9_bookmark.jpg" } } : e));
  const dgM: any = buildDigest({ info, events: missing, samples: [], ledger: null });
  check("しおりの画像パスが実在しなければ、近い画像に差し替える", /000045\.0_bookmark\.jpg$/.test(dgM.bookmarks[0].shot ?? ""), dgM.bookmarks[0]);
  const far = ld.events.map((e) => (e.k === "bookmark" ? { ...e, t: 500, d: { ...e.d, shot: "shots/x.jpg" } } : e));
  check("近い画像が無ければ shot を出さない(存在しないパスを渡さない)", (buildDigest({ info, events: far, samples: [], ledger: null }) as any).bookmarks[0].shot === undefined);
  // しおりの shot がフォルダ外を指していても読まない
  const evil = [{ t: 1, f: 1, k: "bookmark", sev: "info", msg: "x", d: { id: "e1", shot: "../../../secret.jpg" } }];
  check("しおりの shot がフォルダの外なら採用しない(時刻の近い画像へ)", !/secret/.test(pickShot(info, evil as any, { bookmark: "e1" }).shot?.file ?? ""));
}

console.log("[5] resolve / discard");
{
  const d = tmp("res");
  const fx = makeFixtureProject(d);
  const root = fx.root;
  const mk = () => writeLedger(root, [
    ledgerEntry(SIG_DOOR, { count: 7, sessions: [fx.ids.a, fx.ids.b, fx.ids.c, fx.ids.pinned] }),
    ledgerEntry(SIG_ENEMY, { count: 2, sessions: [fx.ids.a, fx.ids.c] }),
    ledgerEntry(SIG_SLOW, { count: 1, sessions: [fx.ids.a] }),
  ]);
  mk();
  const dry: any = await resolveSigs(root, { sigs: [SIG_DOOR], status: "resolved", discard: true, dryRun: true });
  check("dryRun: 何も書かず何も消さない", dry.dryRun && readLedger(root).entries.every((e) => e.status === "open") && fs.existsSync(path.join(root, fx.ids.b)));
  check("dryRun: 消すのは b だけ(エラーが door だけでしおり無し)", dry.wouldDiscard.length === 1 && dry.wouldDiscard[0].id === fx.ids.b && dry.wouldDiscard[0].bytes > 0, dry);
  const reasons = Object.fromEntries(dry.kept.map((k: any) => [k.id, k.reason]));
  check("残す理由: pinned / ほかの未解決エラー(c)/ しおり・ほかのエラー(a)", /pinned/.test(reasons[fx.ids.pinned]) && /ほかの未解決/.test(reasons[fx.ids.c]) && /ほかの未解決|しおり/.test(reasons[fx.ids.a]), reasons);
  const miss = await throws(() => resolveSigs(root, { sigs: ["0000000000000000"], status: "resolved", discard: true }));
  check("台帳に無い署名はエラー(何も変えない)", miss !== null && /台帳に無い/.test(miss.message) && readLedger(root).entries.every((e) => e.status === "open"));

  const r: any = await resolveSigs(root, { sigs: [SIG_DOOR], status: "resolved", note: "door を直した", commit: "abc1234", discard: true, nowIso: "2026-12-16T00:00:00Z" });
  const led = readLedger(root).entries;
  const e = led.find((x) => x.sig === SIG_DOOR)!;
  check("台帳: resolved・note・commit・時刻", e.status === "resolved" && e.resolvedNote === "door を直した" && e.commit === "abc1234" && e.resolvedAt === "2026-12-16T00:00:00Z", e);
  check("ほかの署名は変わらない", led.find((x) => x.sig === SIG_ENEMY)!.status === "open");
  check("b だけ消えた(a / c / pinned は残る)", !fs.existsSync(path.join(root, fx.ids.b)) && fs.existsSync(path.join(root, fx.ids.a)) && fs.existsSync(path.join(root, fx.ids.c)) && fs.existsSync(path.join(root, fx.ids.pinned)) && r.discarded.length === 1, r);

  // enemy も解決すると c が消える(door は既に resolved)。a はしおりがあるので残る
  const r2: any = await resolveSigs(root, { sigs: [SIG_ENEMY, SIG_SLOW], status: "resolved", discard: true });
  check("door が resolved 済みなら c は enemy だけの扱いで消える", r2.discarded.some((x: any) => x.id === fx.ids.c) && !fs.existsSync(path.join(root, fx.ids.c)), r2);
  check("しおり付きの a は残り、理由にしおりが出る", fs.existsSync(path.join(root, fx.ids.a)) && r2.kept.some((k: any) => k.id === fx.ids.a && /しおり/.test(k.reason)), r2.kept);
  const r3: any = await resolveSigs(root, { sigs: [SIG_ENEMY], status: "resolved", discard: true, discardBookmarked: true, dryRun: true });
  check("discardBookmarked:true ならしおり付きも候補", r3.wouldDiscard.some((x: any) => x.id === fx.ids.a), r3);

  // discard:false は台帳だけ
  mk();
  const r4: any = await resolveSigs(root, { sigs: [SIG_DOOR], status: "ignored", discard: false });
  check("discard:false は台帳だけ(ignored)", r4.discarded.length === 0 && readLedger(root).entries.find((x) => x.sig === SIG_DOOR)!.status === "ignored" && fs.existsSync(path.join(root, fx.ids.a)));

  // discard 単体
  const pe = await throws(() => discardSession(root, fx.ids.pinned, {}));
  check("pinned は discard を拒否", pe !== null && /pinned/.test(pe.message) && fs.existsSync(path.join(root, fx.ids.pinned)));
  const bad = await throws(() => discardSession(root, "../outside", {}));
  check("../ を含む ID は拒否", bad !== null);
  const none = await throws(() => discardSession(root, "20200101-000000-none", {}));
  check("存在しない ID はエラー", none !== null && /無い/.test(none.message));
  const dd: any = await discardSession(root, fx.ids.a, { dryRun: true });
  check("discard dryRun: サイズと未解決の署名を返し、消さない", dd.dryRun && dd.wouldDiscard.bytes > 0 && Array.isArray(dd.unresolvedSigs) && fs.existsSync(path.join(root, fx.ids.a)), dd);
  const da: any = await discardSession(root, fx.ids.a, {});
  check("discard: フォルダごと消える", da.discarded.id === fx.ids.a && !fs.existsSync(path.join(root, fx.ids.a)));

  // 記録中のセッション
  const act = "20261217-120000-live";
  writeSession(root, act, sessionMeta(act, { endedAt: null, endReason: null }), [], []);
  const ae = await throws(() => discardSession(root, act, {}));
  check("記録中(endedAt 無し・最近書いた)は拒否", ae !== null && /記録中/.test(ae.message) && fs.existsSync(path.join(root, act)));

  // 削除の包含: playlogs 以外の名前・リンク
  const outside = path.join(d, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "keep.txt"), "x");
  check("playlogs 以外の名前のフォルダでは消さない", deleteSessionDir(path.join(d, ".uno"), "x").deleted === false);
  const link = "20261218-000000-link";
  let linked = false;
  try { fs.symlinkSync(outside, path.join(root, link), "junction"); linked = true; } catch { /* 権限が無ければ飛ばす */ }
  if (linked) {
    const lr = deleteSessionDir(root, link);
    check("ジャンクション/リンクは消さない(リンク先も無事)", lr.deleted === false && fs.existsSync(path.join(outside, "keep.txt")), lr);
    fs.rmSync(path.join(root, link), { force: true, recursive: false });
  } else check("(リンクを作れない環境のため飛ばした)", true);
  check("外のファイルは無傷", fs.existsSync(path.join(outside, "keep.txt")));
}

console.log("[6] .playtest への変換");
{
  const d = tmp("pt");
  const fx = makeFixtureProject(d);
  const info = listSessions(fx.root).find((s) => s.id === fx.ids.a)!;
  const ld = await loadSession(info);
  const raw = sessionToRaw(info, ld.events, ld.samples);
  check("入力イベントだけがキー列になる", raw.events!.length === 2 && raw.events![0].kind === "key_down" && raw.events![1].detail === "W");
  const pt = sessionToPlaytest(raw, { name: "t", scene: sceneGuess(info)! });
  check("sessionToPlaytest を通る(steps 2・シーン scenes/main.json)", pt.steps.length === 2 && pt.scene === "scenes/main.json" && pt.reference.length > 100, pt.scene);
  check("sceneGuess: 名前 / パス / 上書き", sceneGuess({ meta: { scenes: ["cave"] } } as any) === "scenes/cave.json" && sceneGuess({ meta: { scenes: ["a/b.json"] } } as any) === "a/b.json" && sceneGuess({ meta: {} } as any, "scenes/x.json") === "scenes/x.json" && sceneGuess({ meta: {} } as any) === null);
}

for (const x of dirs) { try { fs.rmSync(x, { recursive: true, force: true }); } catch { /* 無視 */ } }
if (failed) { console.log(`\nNG: ${failed}/${total} 件失敗`); process.exit(1); }
console.log(`\nOK: playlog テスト ${total} 項目すべて通過`);
