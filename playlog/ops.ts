// 台帳の解決(resolve)・破棄(discard)・.playtest への変換。ファイルを書く操作はここに集める(toolset/playlog.ts は薄い口)。
//   ・台帳は 読み直し → 変更 → tmp → rename(store.updateLedger)
//   ・削除は playlogs の中だけ(store.deleteSessionDir)、pinned・記録中・しおり付きは消さない(しおりは discardBookmarked:true のときだけ)
import fs from "node:fs";
import path from "node:path";
import { errorSigsOf, loadSession, type EvRow, type SampleRow } from "./digest.ts";
import {
  PlaylogError, deleteSessionDir, dirSize, isActiveSession, isSafeSessionId, listSessions, readLedger, sessionDir, updateLedger,
  type SessionInfo,
} from "./store.ts";
import type { RawSession } from "../playtestStore.ts";

export type DiscardPlanItem = { id: string; bytes: number; files: number; sigs: string[] };
export type KeptItem = { id: string; reason: string };

/** 署名の前方一致で候補を返す(打ち間違い用)。 */
function suggest(sig: string, known: string[]): string[] {
  const p = sig.slice(0, 6);
  return known.filter((k) => k.startsWith(p) || sig.startsWith(k.slice(0, 6))).slice(0, 5);
}

/**
 * resolve の影響を計算する(何も書かない)。
 * 破棄の候補 = ledger がその署名を見たセッションのうち、エラー署名が【すべて】(今回 resolve する署名 + 既に resolved/ignored の署名)に含まれるもの。
 */
export async function planResolve(root: string, sigs: string[], opts: { discard: boolean; discardBookmarked?: boolean }) {
  if (sigs.length === 0 || sigs.some((s) => !s)) throw new PlaylogError("sigs が空(dx12_playlog_issues の sig を 1 つ以上渡す)", "E_INVALID_PARAM");
  const ledger = readLedger(root);
  const known = ledger.entries.map((e) => e.sig);
  const unknown = sigs.filter((s) => !known.includes(s));
  if (unknown.length) {
    throw new PlaylogError(`台帳に無い署名: ${unknown.join(", ")}`, "E_NOT_FOUND",
      `dx12_playlog_issues で署名を確かめる。${unknown.map((u) => suggest(u, known)).flat().length ? "近い署名: " + unknown.map((u) => suggest(u, known)).flat().join(", ") : ""}`);
  }
  const target = new Set(sigs);
  const closed = new Set(ledger.entries.filter((e) => e.status === "resolved" || e.status === "ignored").map((e) => e.sig));
  const candidateIds = new Set<string>();
  for (const e of ledger.entries) if (target.has(e.sig)) for (const s of e.sessions ?? []) if (isSafeSessionId(s)) candidateIds.add(s);

  const wouldDiscard: DiscardPlanItem[] = [];
  const kept: KeptItem[] = [];
  if (opts.discard) {
    const byId = new Map(listSessions(root).map((s) => [s.id, s]));
    for (const id of candidateIds) {
      const info = byId.get(id);
      if (!info) continue;   // もう無い
      if (info.meta.pinned) { kept.push({ id, reason: "pinned" }); continue; }
      if (isActiveSession(info)) { kept.push({ id, reason: "記録中" }); continue; }
      const ld = await loadSession(info);
      const sessSigs = errorSigsOf(ld.events);
      const others = [...sessSigs].filter((s) => !target.has(s) && !closed.has(s));
      if (others.length) { kept.push({ id, reason: `ほかの未解決エラーを含む(${others.slice(0, 3).join(", ")}${others.length > 3 ? " ほか" : ""})` }); continue; }
      const marks = ld.events.filter((e) => e.k === "bookmark").length;
      if (marks > 0 && !opts.discardBookmarked) { kept.push({ id, reason: `しおり ${marks} 件(人が打ったもの。消すなら discardBookmarked:true)` }); continue; }
      const sz = dirSize(info.dir);
      wouldDiscard.push({ id, bytes: sz.bytes, files: sz.files, sigs: [...sessSigs] });
    }
  }
  return { ledger, wouldDiscard, kept };
}

export type ResolveArgs = { sigs: string[]; status: "resolved" | "ignored"; note?: string; commit?: string; discard: boolean; discardBookmarked?: boolean; dryRun?: boolean; nowIso?: string;
  /** セッションを消す手段(エンジンが動いていれば playlog_set_status)。省略 = この場で deleteSessionDir。失敗(deleted:false)は kept に理由つきで入る。 */
  deleter?: (id: string) => Promise<{ deleted: boolean; reason?: string }>;
};

export async function resolveSigs(root: string, a: ResolveArgs) {
  const plan = await planResolve(root, a.sigs, { discard: a.discard, discardBookmarked: a.discardBookmarked });
  const now = a.nowIso ?? new Date().toISOString();
  const entries = plan.ledger.entries.filter((e) => a.sigs.includes(e.sig)).map((e) => ({ sig: e.sig, msg: e.msg, from: e.status ?? "open", to: a.status }));
  if (a.dryRun) return { dryRun: true, resolve: entries, wouldDiscard: plan.wouldDiscard, kept: plan.kept, bytes: plan.wouldDiscard.reduce((s, x) => s + x.bytes, 0) };

  updateLedger(root, (l) => {
    for (const e of l.entries) if (a.sigs.includes(e.sig)) {
      e.status = a.status;
      e.resolvedAt = now;
      if (a.note !== undefined) e.resolvedNote = a.note;
      if (a.commit !== undefined) e.commit = a.commit;
    }
  });
  const discarded: { id: string; bytes: number }[] = [];
  const failed: KeptItem[] = [];
  for (const d of plan.wouldDiscard) {
    let r: { deleted: boolean; reason?: string };
    try { r = a.deleter ? await a.deleter(d.id) : deleteSessionDir(root, d.id); } catch (e: any) { r = { deleted: false, reason: String(e?.message ?? e) }; }
    // エンジン経由でも、結果はフォルダの有無で確かめる(消えていなければ消えたことにしない)
    if (r.deleted && fs.existsSync(path.join(root, d.id))) r = { deleted: false, reason: "削除を依頼したがフォルダが残っている" };
    if (r.deleted) discarded.push({ id: d.id, bytes: d.bytes }); else failed.push({ id: d.id, reason: r.reason ?? "消せなかった" });
  }
  return { dryRun: false, resolved: entries, discarded, kept: [...plan.kept, ...failed], freedBytes: discarded.reduce((s, x) => s + x.bytes, 0) };
}

/** セッション 1 つを破棄(フォルダごと消す)。pinned・記録中は拒否。 */
export async function discardSession(root: string, id: string, opts: { dryRun?: boolean }) {
  const dir = sessionDir(root, id);
  const info = listSessions(root).find((s) => s.id === id);
  if (!info) throw new PlaylogError(`セッションが無い: ${id}`, "E_NOT_FOUND", "dx12_playlog_list で確かめる");
  if (info.meta.pinned) throw new PlaylogError(`pinned(固定)のセッションは破棄できない: ${id}`, "E_GUARDED", "人がエディタのプレイ記録パネルで固定を外してから");
  if (isActiveSession(info)) throw new PlaylogError(`記録中のセッションは破棄できない: ${id}`, "E_BUSY", "Stop してから");
  const ld = await loadSession(info);
  const sigs = [...errorSigsOf(ld.events)];
  const open = readLedger(root).entries.filter((e) => sigs.includes(e.sig) && (e.status === "open" || e.status === "regressed")).map((e) => e.sig);
  const sz = dirSize(dir);
  if (opts.dryRun) return { dryRun: true, wouldDiscard: { id, bytes: sz.bytes, files: sz.files }, unresolvedSigs: open };
  const r = deleteSessionDir(root, id);
  if (!r.deleted) throw new PlaylogError(`消せなかった: ${r.reason}`, "E_GUARDED");
  return { dryRun: false, discarded: { id, bytes: sz.bytes, files: sz.files }, unresolvedSigs: open, note: open.length ? "未解決のエラーは台帳に残っている(dx12_playlog_issues)" : undefined };
}

// ── .playtest への変換 ────────────────────────────────────────────────

export function sessionToRaw(info: SessionInfo, events: EvRow[], samples: SampleRow[]): RawSession {
  const evs = events.filter((e) => e.k === "input" && typeof e.d.key === "string").map((e) => ({ t: e.t, kind: e.d.down ? "key_down" : "key_up", detail: String(e.d.key) }));
  const sm = samples.filter((s) => s.pos).map((s) => ({ t: s.t, camPos: s.pos!, camYaw: s.yaw ?? 0 }));
  const dur = info.meta.durationSec ?? (events.length ? events[events.length - 1].t : 0);
  return { durationSec: dur, events: evs as any, samples: sm as any } as RawSession;
}

/** meta の最初のシーン名 → assets 相対の .json パス(名前だけなら scenes/<名前>.json)。 */
export function sceneGuess(info: SessionInfo, override?: string): string | null {
  const s = override ?? info.meta.scenes?.[0];
  if (!s) return null;
  if (/[\\/]/.test(s) || /\.json$/i.test(s)) return s.replace(/\\/g, "/");
  return `scenes/${s}.json`;
}

