// プレイ記録の MCP ツール 9 本(docs/DEBUG_TOOLS_DESIGN.md §3 / D2)。
//   人が遊ぶ(エディタの Play / 開発ビルド) → エンジンが .uno/playlogs/ へ自動記録 → dx12_playlog_digest(最初に呼ぶ口) → 直す
//   → dx12_lua_step / dx12_run_playtests で確認 → dx12_playlog_resolve(生データを破棄・台帳に署名を残す。再発は regressed)
//
// ファイルは baseDir(ping / DX12_PROJECT_DIR)から直接読む(playtestStore と同じ作法)。エンジンが要るのは bookmark と to_playtest の再生だけ。
// 純ロジックは ../playlog/*.ts。ここは zod の形・登録・結果の整形だけ。
//
// 登録の作法は luaTest.ts と同じ: legacy 面には出さない / どの面でも tools/list には出さない長尾(M0 の総バイト数の上限のため)。
//   dx12_tool_search {query:"playlog"} で見つけ、dx12_call で呼ぶ。破棄を伴う呼び出し(resolve の discard / discard)だけ引数しだいで guarded(catalog.ts CONDITIONAL_GUARDED)。
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { engine, errResult, jevProjectBaseDir, server, type ToolResult } from "./core.ts";
import { ENHANCED, SURFACE, TOOL_REGISTRY, ERROR_BODY } from "../toolRuntime.ts";
import { unknownKeyIssues, bodyFromIssues } from "../validate.ts";
import { envelope } from "../errors.ts";
import { judgePlayFor } from "./play.ts";
import { replayPlaytest } from "./playtestStore.ts";
import { bakeGoldenRun, PlaytestConvertError, playtestDir, safeName, sessionToPlaytest } from "../playtestStore.ts";
import { PlaylogError, isActiveSession, listSessions, playlogsDir, readLedger, sessionDir, type SessionInfo } from "../playlog/store.ts";
import { DEFAULT_DIGEST_TOKENS, buildDigest, loadSession, pickShot, toJudgeInput, windowOf } from "../playlog/digest.ts";
import { discardSession, resolveSigs, sceneGuess, sessionToRaw } from "../playlog/ops.ts";

export const PLAYLOG_TOOLS = [
  "dx12_playlog_list", "dx12_playlog_digest", "dx12_playlog_window", "dx12_playlog_shot", "dx12_playlog_issues",
  "dx12_playlog_resolve", "dx12_playlog_discard", "dx12_playlog_bookmark", "dx12_playlog_to_playtest",
];

async function baseAndRoot(): Promise<{ baseDir: string; root: string }> {
  const baseDir = (await jevProjectBaseDir()) ?? "";
  if (!baseDir && !process.env.DX12_PLAYLOGS_DIR) {
    throw new PlaylogError("プロジェクトのフォルダが分からない(エンジンに繋がらない)", "E_NO_ENGINE", "エンジンを起動する(dx12_doctor)か、環境変数 DX12_PROJECT_DIR / DX12_PLAYLOGS_DIR を設定する");
  }
  return { baseDir, root: playlogsDir(baseDir) };
}

function pickSession(root: string, sessionId?: string): SessionInfo {
  const all = listSessions(root);
  if (!sessionId) {
    const s = all[0];
    if (!s) throw new PlaylogError(`プレイ記録がまだ無い(${root})`, "E_NOT_FOUND", "エディタで Play して遊ぶと .uno/playlogs/ に自動で記録される");
    return s;
  }
  sessionDir(root, sessionId);   // 形式検査
  const s = all.find((x) => x.id === sessionId);
  if (!s) throw new PlaylogError(`セッションが無い: ${sessionId}`, "E_NOT_FOUND", `dx12_playlog_list で確かめる。新しい順: ${all.slice(0, 3).map((x) => x.id).join(", ") || "(なし)"}`);
  return s;
}

/**
 * エンジンが動いていて【同じ playlogs】を見ていれば、セッションの削除はエンジンの playlog_set_status {status:"resolved"} に任せる
 * (記録中のセッションの保護・台帳のロックをエンジンと揃える。エンジンは台帳でそのセッションの署名を resolved にしてからフォルダを消す。ignored は変えない)。
 * 繋がらない / 別のフォルダ / 古いエンジンなら undefined(= この場で消す)。
 */
async function engineDeleter(root: string): Promise<((id: string) => Promise<{ deleted: boolean; reason?: string }>) | undefined> {
  try {
    const l: any = await engine.call("playlog_list", { limit: 1 }, { timeout: 3000 });
    const eb = typeof l?.baseDir === "string" ? path.resolve(l.baseDir).toLowerCase() : "";
    if (!eb || eb !== path.resolve(root).toLowerCase()) return undefined;
  } catch { return undefined; }
  return async (id: string) => {
    const r: any = await engine.call("playlog_set_status", { sessionId: id, status: "resolved" });
    return { deleted: r?.deleted === true, reason: r?.deleted === true ? undefined : "エンジンが削除しなかった" };
  };
}

const r1 = (v: number) => Math.round(v * 10) / 10;
const sid = () => z.string().optional().describe("セッション ID(dx12_playlog_list の sessionId)。省略 = いちばん新しいセッション。");

type Def = {
  name: string; title: string; description: string; shape: Record<string, z.ZodTypeAny>;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  keywords: string; run: (a: any) => Promise<unknown | ToolResult>;
};

const isToolResult = (v: any): v is ToolResult => v && Array.isArray(v.content);

// ── list ────────────────────────────────────────────────────────────────
const LIST: Def = {
  name: "dx12_playlog_list", title: "プレイ記録の一覧",
  description: "人が遊んだプレイ記録(.uno/playlogs/)のセッション一覧。新しい順。{id,status,pinned,mode,startedAt,durationSec,scenes,counts,note} と台帳の open / regressed 件数。status で絞る(new|reviewing|resolved|discarded)。次は dx12_playlog_digest。",
  shape: {
    status: z.enum(["new", "reviewing", "resolved", "discarded"]).optional().describe("この状態だけ。"),
    limit: z.number().int().min(1).max(200).optional().describe("返す件数(既定 20)。"),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  keywords: "playlog プレイ記録 ログ 人が遊んだ セッション 一覧 session list",
  run: async (a) => {
    const { root } = await baseAndRoot();
    const all = listSessions(root);
    const rows = all.filter((s) => !a.status || s.meta.status === a.status).slice(0, a.limit ?? 20).map((s) => ({
      id: s.id, status: s.meta.status ?? (s.broken ? "broken" : "unknown"), pinned: s.meta.pinned || undefined, mode: s.meta.mode,
      startedAt: s.meta.startedAt, durationSec: s.meta.durationSec !== undefined ? r1(s.meta.durationSec) : undefined, scenes: s.meta.scenes,
      counts: s.meta.counts, recording: isActiveSession(s) || undefined, note: s.meta.note || undefined, broken: s.broken || undefined,
    }));
    const led = readLedger(root).entries;
    return {
      root, total: all.length, sessions: rows,
      ledger: { open: led.filter((e) => e.status === "open").length, regressed: led.filter((e) => e.status === "regressed").length },
      next: rows.length ? "dx12_playlog_digest {sessionId} で要約を読む" : "記録が無い。エディタで Play して遊ぶと自動で記録される",
    };
  },
};

// ── digest ──────────────────────────────────────────────────────────────
const DIGEST: Def = {
  name: "dx12_playlog_digest", title: "プレイ記録の要約",
  description: "★人が遊んだ後に最初に呼ぶ口。1 セッションの要約を約 4k token に収めて返す: 重複をまとめたエラー(sig・回数・初出時刻・場所・traceback 先頭・台帳の状態・regressed 印)、ヒッチ上位(内訳)、シーン切替の ms、異常(落下・NaN・スタック)、アセット失敗、しおり(メモ・スクショのパス・近くの状況)、困りごと(struggle: 既存の playJudge。鍵が無くてもルールで動く)。"
    + "流れ: digest → 原因を直す → dx12_lua_step / dx12_run_playtests で確認 → dx12_playlog_resolve。詳細は dx12_playlog_window(時刻の前後)と dx12_playlog_shot(画像)。",
  shape: {
    sessionId: sid(),
    maxTokens: z.number().int().min(500).max(20000).optional().describe(`長さの上限(token 相当。既定 ${DEFAULT_DIGEST_TOKENS})。超えるなら件数を絞る。`),
    judge: z.boolean().optional().describe("false で困りごとの判断段を止める(既定 true)。"),
    snapshots: z.boolean().optional().describe("false でしおり時点の状態(近くの状況)を読まない(既定 true)。"),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  keywords: "playlog digest 要約 まとめ エラー 重複 ヒッチ しおり ブックマーク 人が遊んだ 直す デバッグ 最初に",
  run: async (a) => {
    const { root } = await baseAndRoot();
    const info = pickSession(root, a.sessionId);
    const ld = await loadSession(info);
    let judge: unknown;
    if (a.judge !== false && ld.samples.filter((s) => s.pos).length >= 10) {
      judge = await judgePlayFor(toJudgeInput(ld.events, ld.samples) as any).catch(() => undefined);
    }
    return buildDigest({ info, events: ld.events, samples: ld.samples, ledger: readLedger(root), badLines: ld.badLines, truncated: ld.truncated, judge, readSnapshot: a.snapshots !== false }, a.maxTokens ?? DEFAULT_DIGEST_TOKENS);
  },
};

// ── window ──────────────────────────────────────────────────────────────
const WINDOW: Def = {
  name: "dx12_playlog_window", title: "プレイ記録の時刻窓",
  description: "指定時刻の前後 sec 秒の生イベントとサンプル(位置・fps)。kinds で絞る(input / log / lua_error / scene_load / hitch / anomaly / asset_fail / bookmark / scene_event / pause / resume / step / timescale / crash / sample)。digest で見つけた時刻の前後を詳しく読むとき。",
  shape: {
    sessionId: sid(),
    t: z.number().min(0).describe("中心の時刻(秒。digest の firstT / しおりの t)。"),
    sec: z.number().min(0.5).max(120).optional().describe("前後の秒数(既定 5、最大 120)。"),
    kinds: z.array(z.string()).optional().describe("この種類だけ。sample でサンプルだけ、省略で全部。"),
    maxEvents: z.number().int().min(1).max(500).optional().describe("イベントの上限(既定 200)。"),
    maxSamples: z.number().int().min(1).max(300).optional().describe("サンプルの上限(既定 100。超えたら間引く)。"),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  keywords: "playlog window 前後 時刻 生イベント サンプル 詳しく t=",
  run: async (a) => {
    const { root } = await baseAndRoot();
    const info = pickSession(root, a.sessionId);
    const ld = await loadSession(info);
    const sec = a.sec ?? 5;
    return { sessionId: info.id, ...windowOf(ld, { from: a.t - sec, to: a.t + sec, kinds: a.kinds, maxEvents: a.maxEvents, maxSamples: a.maxSamples }) };
  },
};

// ── shot ────────────────────────────────────────────────────────────────
const MAX_SHOT_BYTES = 3 * 1024 * 1024;
const SHOT: Def = {
  name: "dx12_playlog_shot", title: "プレイ記録のスクショ",
  description: "記録されたスクショ(長辺 640px の JPEG)を画像で返す。bookmark(しおり ID。b1 など)か t(秒。最も近い 1 枚)で指す。kind で種類(bookmark / error / hitch ...)を絞れる。無いときは存在する一覧を返す。",
  shape: {
    sessionId: sid(),
    bookmark: z.string().optional().describe("しおり ID(digest の bookmarks[].id)。"),
    t: z.number().min(0).optional().describe("時刻(秒)。bookmark の代わり。"),
    kind: z.string().optional().describe("t のとき、この種類のスクショだけから選ぶ。"),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  keywords: "playlog shot スクショ 画像 スクリーンショット しおり bookmark",
  run: async (a): Promise<ToolResult> => {
    const { root } = await baseAndRoot();
    const info = pickSession(root, a.sessionId);
    const ld = await loadSession(info);
    const r = pickShot(info, ld.events, { bookmark: a.bookmark, t: a.t, kind: a.kind });
    if (!r.shot) {
      throw new PlaylogError(`スクショを選べない: ${r.why}`, "E_NOT_FOUND", `ある画像: ${r.available.slice(0, 12).map((s) => path.basename(s.file)).join(", ") || "(なし)"}`);
    }
    const st = fs.statSync(r.shot.file);
    if (st.size > MAX_SHOT_BYTES) throw new PlaylogError(`画像が大きすぎる(${st.size} B)。パスを直接開く: ${r.shot.file}`);
    const data = fs.readFileSync(r.shot.file).toString("base64");
    const mime = /\.png$/i.test(r.shot.file) ? "image/png" : "image/jpeg";
    return { content: [{ type: "image", data, mimeType: mime }, { type: "text", text: JSON.stringify({ sessionId: info.id, path: r.shot.file, t: r1(r.shot.t), kind: r.shot.kind, why: r.why }) }] };
  },
};

// ── issues ──────────────────────────────────────────────────────────────
const ISSUES: Def = {
  name: "dx12_playlog_issues", title: "プレイ記録のエラー台帳",
  description: "全セッション横断のエラー台帳(ledger.json)。regressed(直したのに再発)→ open → ignored → resolved の順。{sig,k,msg,script,line,count,sessions数,firstSeen,lastSeen,status,resolvedNote,commit}。resolve に渡す sig はここで確かめる。",
  shape: {
    status: z.enum(["open", "resolved", "regressed", "ignored", "all"]).optional().describe("この状態だけ(既定 all)。"),
    limit: z.number().int().min(1).max(200).optional().describe("返す件数(既定 30)。"),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  keywords: "playlog issues 台帳 ledger エラー 未解決 再発 regressed open",
  run: async (a) => {
    const { root } = await baseAndRoot();
    const entries = readLedger(root).entries;
    const rank: Record<string, number> = { regressed: 0, open: 1, ignored: 2, resolved: 3 };
    const want = a.status && a.status !== "all" ? a.status : null;
    const rows = entries.filter((e) => !want || e.status === want)
      .sort((x, y) => (rank[x.status ?? "open"] ?? 1) - (rank[y.status ?? "open"] ?? 1) || String(y.lastSeen ?? "").localeCompare(String(x.lastSeen ?? "")))
      .slice(0, a.limit ?? 30)
      .map((e) => ({
        sig: e.sig, status: e.status ?? "open", k: e.k, msg: (e.msg ?? "").slice(0, 200), at: e.script ? `${e.script}${e.line ? ":" + e.line : ""}` : undefined,
        count: e.count, sessions: e.sessions?.length ?? 0, firstSeen: e.firstSeen, lastSeen: e.lastSeen,
        resolvedNote: e.resolvedNote || undefined, commit: e.commit || undefined,
      }));
    const count = (s: string) => entries.filter((e) => e.status === s).length;
    return { total: entries.length, counts: { regressed: count("regressed"), open: count("open"), ignored: count("ignored"), resolved: count("resolved") }, issues: rows };
  },
};

// ── resolve ─────────────────────────────────────────────────────────────
const RESOLVE: Def = {
  name: "dx12_playlog_resolve", title: "エラーを解決済みにする",
  description: "★直して確認できたエラー(sig、複数可)を台帳で resolved にし、note・commit を記録する。同じ署名がまた出たら regressed になる(再発検知)。discard:true(既定)では、そのエラーしか含まないセッションの生データ(フォルダ)を消す。"
    + "pinned・記録中・ほかの未解決エラーを含む・しおりのあるセッションは消さない(しおりは discardBookmarked:true のときだけ)。消す前に dryRun:true で何が消えるか見る。status:\"ignored\" で『直さない』にもできる。削除は .uno/playlogs/ の中だけ。",
  shape: {
    sigs: z.array(z.string()).max(50).describe("台帳の署名(dx12_playlog_issues / digest の errors[].sig)。"),
    note: z.string().max(500).optional().describe("何をどう直したか(台帳に残る)。"),
    commit: z.string().max(80).optional().describe("直したコミット(任意)。"),
    status: z.enum(["resolved", "ignored"]).optional().describe("resolved(既定)= 直した / ignored = 直さない(再発しても regressed にしない)。"),
    discard: z.boolean().optional().describe("true(既定)= 該当セッションの生データを消す。false = 台帳だけ更新。"),
    discardBookmarked: z.boolean().optional().describe("true でしおり付きのセッションも消す(人が打ったしおりが消える。既定 false)。"),
    dryRun: z.boolean().optional().describe("true で何も書かず、解決する署名と消すもの・残すもの(理由つき)だけ返す。"),
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  keywords: "playlog resolve 解決 破棄 直した 台帳 ledger 消す 再発 regressed ignore",
  run: async (a) => {
    const { root } = await baseAndRoot();
    const discard = a.discard !== false;
    const deleter = discard && a.dryRun !== true ? await engineDeleter(root) : undefined;
    const out: any = await resolveSigs(root, {
      sigs: [...new Set<string>(a.sigs)], status: a.status ?? "resolved", note: a.note, commit: a.commit,
      discard, discardBookmarked: a.discardBookmarked === true, dryRun: a.dryRun === true, deleter,
    });
    if (!out.dryRun && discard) out.deletedVia = deleter ? "engine(playlog_set_status)" : "local";
    return out;
  },
};

// ── discard ─────────────────────────────────────────────────────────────
const DISCARD: Def = {
  name: "dx12_playlog_discard", title: "プレイ記録の破棄",
  description: "セッション 1 つの生データ(フォルダごと)を消す。pinned と記録中のセッションは拒否。台帳(署名)は残る。未解決のエラーを含むと unresolvedSigs で知らせる。消す前に dryRun:true。削除は .uno/playlogs/ の中だけ。エラーを直した後は dx12_playlog_resolve の方が台帳も更新できる。",
  shape: {
    sessionId: z.string().min(1).describe("セッション ID(dx12_playlog_list の id)。"),
    dryRun: z.boolean().optional().describe("true で何も消さず、消すサイズだけ返す。"),
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  keywords: "playlog discard 破棄 削除 消す セッション",
  run: async (a) => {
    const { root } = await baseAndRoot();
    return discardSession(root, a.sessionId, { dryRun: a.dryRun === true });
  },
};

// ── bookmark ────────────────────────────────────────────────────────────
const BOOKMARK: Def = {
  name: "dx12_playlog_bookmark", title: "今の Play にしおりを打つ",
  description: "今記録中の Play に AI からしおり(メモ + スクショ + その時の状態)を打つ(エンジンの playlog_bookmark)。dx12_play 中に呼ぶ。人が F8 で打つしおりと同じ形で記録される(by:\"ai\")。",
  shape: { note: z.string().min(1).max(200).describe("何の時点か(1 行)。") },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  keywords: "playlog bookmark しおり ブックマーク 記録 メモ F8",
  run: async (a) => {
    try {
      return await engine.call("playlog_bookmark", { note: a.note, by: "ai" });
    } catch (e: any) {
      if (/unknown|E_UNKNOWN|not found|未対応/i.test(String(e?.message ?? "") + String(e?.errName ?? ""))) {
        throw new PlaylogError("このエンジンはプレイ記録(playlog_bookmark)に未対応", "E_UNSUPPORTED", "エンジンを v3.3.0 以降にビルドし直す(dx12_engine_refresh)");
      }
      throw e;
    }
  },
};

// ── to_playtest ─────────────────────────────────────────────────────────
const TO_PLAYTEST: Def = {
  name: "dx12_playlog_to_playtest", title: "プレイ記録から .playtest を作る",
  description: "セッションの入力(キーの押し離し)から回帰テスト(.playtest)を作る。dx12_record_playtest と同じ流れ(1 回再生して基準を焼き込む)なので、エンジンが要る。直した後の『同じ遊びで二度と落ちない』確認に使い、dx12_run_playtests で回す。シーンは meta の最初のシーン(違えば scene で指定)。dryRun:true で変換だけ見る(エンジン不要)。",
  shape: {
    sessionId: sid(),
    name: z.string().min(1).describe("テスト名(英数字。ファイル名になる)。"),
    scene: z.string().optional().describe("assets 相対のシーン(例 scenes/main.json)。省略 = meta の最初のシーンから推測。"),
    endTolerance: z.number().optional().describe("終点のずれの許容(m)。既定 1.0。"),
    pathTolerance: z.number().optional().describe("経路のずれの許容(m)。既定 2.0。"),
    note: z.string().optional().describe("何を確かめるテストか。"),
    dryRun: z.boolean().optional().describe("true で変換の結果だけ返す(再生も保存もしない)。"),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  keywords: "playlog to_playtest playtest 回帰テスト 入力 再生 人のプレイ テストにする",
  run: async (a) => {
    const { baseDir, root } = await baseAndRoot();
    const info = pickSession(root, a.sessionId);
    const ld = await loadSession(info);
    const scene = sceneGuess(info, a.scene);
    if (!scene) throw new PlaylogError("シーンが分からない(meta.scenes が空)", "E_INVALID_PARAM", "scene を渡す(例 scenes/main.json)");
    let draft;
    try {
      draft = sessionToPlaytest(sessionToRaw(info, ld.events, ld.samples), { name: a.name, scene, endTolerance: a.endTolerance, pathTolerance: a.pathTolerance, note: a.note ?? `プレイ記録 ${info.id} から作成` });
    } catch (e: any) {
      if (e instanceof PlaytestConvertError) throw new PlaylogError(e.message, "E_INVALID_PARAM");
      throw e;
    }
    const warnings: string[] = [];
    if (ld.events.some((e) => e.k === "scene_load" && e.t > 1)) warnings.push("プレイ中にシーンを切り替えている。.playtest は最初のシーンの入力だけを前提にするので、切り替え後は再現されない");
    if (ld.events.some((e) => e.k === "timescale" || e.k === "pause" || e.k === "step")) warnings.push("一時停止・時間倍率・コマ送りを使っている。実時間と噛み合わず再生がずれる可能性がある");
    if (a.dryRun) return { dryRun: true, scene, steps: draft.steps.length, durationSec: r1(draft.durationSec), samples: draft.reference.length, warnings };
    const first = await replayPlaytest(draft);
    const pt = bakeGoldenRun(draft, first.trace);
    const dir = playtestDir(baseDir);
    const file = path.join(dir, `${safeName(a.name)}.json`);
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(file, JSON.stringify(pt, null, 2), "utf8");
    if ((pt.humanDrift ?? 0) > 8) warnings.push(`初回再生が人の軌跡から最大 ${pt.humanDrift}m 離れた。入力だけでは再現しきれていない`);
    return { saved: file, name: safeName(a.name), scene, steps: pt.steps.length, durationSec: r1(pt.durationSec), humanDrift: pt.humanDrift, warnings, next: "dx12_run_playtests で再生して確かめる" };
  },
};

const DEFS: Def[] = [LIST, DIGEST, WINDOW, SHOT, ISSUES, RESOLVE, DISCARD, BOOKMARK, TO_PLAYTEST];

if (ENHANCED && SURFACE !== "legacy") {
  for (const def of DEFS) {
    const declared = Object.keys(def.shape);
    const invoke = async (args: any): Promise<ToolResult> => {
      const issues = unknownKeyIssues(args ?? {}, declared);
      if (issues.length > 0) {
        const body = bodyFromIssues(def.name, args ?? {}, issues, declared);
        const res: ToolResult = { content: [{ type: "text", text: JSON.stringify(envelope(body)) }], isError: true };
        ERROR_BODY.set(res, body);
        return res;
      }
      try {
        const data = await def.run(args ?? {});
        if (isToolResult(data)) return data;
        return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: { result: data as any } };
      } catch (e: any) {
        return errResult(e);
      }
    };
    // 長尾: どの面でも tools/list には出さない(full 面の総バイト数は M0 基準以下という toolSurface.test の約束)。dx12_tool_search で探して dx12_call で使う。
    const hidden = true;
    const registered = server.registerTool(
      def.name,
      { title: def.title, description: def.description, inputSchema: z.object(def.shape).passthrough() as any, annotations: { title: def.title, ...def.annotations } },
      async (args: any) => invoke(args),
    );
    if (hidden) registered.disable();
    TOOL_REGISTRY.set(def.name, {
      name: def.name, title: def.title, description: def.description, shape: def.shape, annotations: def.annotations, tier: "core", core: false,
      coreDescription: def.description, extraKeywords: def.keywords, invoke: (args: any) => invoke(args), listed: !hidden, registered,
    });
  }
}
