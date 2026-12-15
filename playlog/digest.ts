// プレイ記録 1 セッションの要約(dx12_playlog_digest)・時刻窓(dx12_playlog_window)・スクショ検索。純ロジック(ファイルは store.ts 経由)。
//
// ★D1 との統合点(1 か所): 行の正規化は normalizeEvent / normalizeSample だけ。D1 の実際の形が違えばここだけ直す。
//   events.ndjson: {"t","f","k","sev","sig"?,"msg","d"?}(設計書 §2.2)
//   samples.ndjson: {"t","f","fps","mouse","cam":[x,y,z],"yaw","pitch","player":[x,y,z]}(D1 の実装 5efaac84 以降。間引いた件数は events の d.repeat)
import fs from "node:fs";
import path from "node:path";
import { makeSig } from "./sig.ts";
import { isInside, readJson, readNdjson, type Ledger, type LedgerEntry, type SessionInfo, type SessionMeta } from "./store.ts";

export type EvRow = { t: number; f: number; k: string; sev: string; sig?: string; msg: string; d: Record<string, any> };
/** pos = カメラの位置(D1 の cam)、player = プレイヤーの位置。 */
export type SampleRow = { t: number; fps?: number; frameMs?: number; pos?: [number, number, number]; player?: [number, number, number]; yaw?: number; pitch?: number };

export function normalizeEvent(r: any): EvRow | null {
  if (!r || typeof r !== "object" || typeof r.k !== "string") return null;
  const t = Number(r.t);
  if (!Number.isFinite(t)) return null;
  return {
    t, f: Number(r.f) || 0, k: r.k, sev: typeof r.sev === "string" ? r.sev : "info",
    sig: typeof r.sig === "string" && r.sig ? r.sig : undefined, msg: typeof r.msg === "string" ? r.msg : "",
    d: r.d && typeof r.d === "object" ? r.d : {},
  };
}

export function normalizeSample(r: any): SampleRow | null {
  if (!r || typeof r !== "object") return null;
  const t = Number(r.t);
  if (!Number.isFinite(t)) return null;
  // D1 の形: {t,f,fps,mouse,cam:[x,y,z],yaw,pitch,player:[x,y,z]}(cam/yaw/pitch はカメラがあるときだけ、player はプレイヤーがいるときだけ)。
  // 旧 PlaySession の camPos / camYaw / camPitch も受ける。
  const vec = (v: any): [number, number, number] | undefined =>
    Array.isArray(v) && v.length >= 3 && v.every((x: any) => x !== null && Number.isFinite(Number(x))) ? [Number(v[0]), Number(v[1]), Number(v[2])] : undefined;
  const num = (v: any): number | undefined => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : undefined);
  const out: SampleRow = { t };
  const fps = num(r.fps); if (fps !== undefined) out.fps = fps;
  const frameMs = num(r.frameMs); if (frameMs !== undefined) out.frameMs = frameMs;
  const cam = vec(r.cam ?? r.camPos ?? r.pos); if (cam) out.pos = cam;
  const player = vec(r.player); if (player) out.player = player;
  const yaw = num(r.yaw ?? r.camYaw); if (yaw !== undefined) out.yaw = yaw;
  const pitch = num(r.pitch ?? r.camPitch); if (pitch !== undefined) out.pitch = pitch;
  return out;
}

export type LoadedSession = { info: SessionInfo; events: EvRow[]; samples: SampleRow[]; badLines: number; truncated: boolean };

export async function loadSession(info: SessionInfo, opts: { maxRows?: number } = {}): Promise<LoadedSession> {
  const ev = await readNdjson(path.join(info.dir, "events.ndjson"), opts);
  const sm = await readNdjson(path.join(info.dir, "samples.ndjson"), opts);
  const events = ev.rows.map(normalizeEvent).filter((x): x is EvRow => !!x);
  const samples = sm.rows.map(normalizeSample).filter((x): x is SampleRow => !!x);
  events.sort((a, b) => a.t - b.t);
  samples.sort((a, b) => a.t - b.t);
  return { info, events, samples, badLines: ev.bad + sm.bad + (ev.rows.length - events.length) + (sm.rows.length - samples.length), truncated: ev.truncated || sm.truncated };
}

// ── エラーの重複まとめ ────────────────────────────────────────────────────

export type ErrorGroup = {
  sig: string; k: string; msg: string; count: number; firstT: number; lastT: number;
  script?: string; line?: number; entity?: string; func?: string; traceback?: string;
  ledger?: { status: string; count?: number; sessions?: number; resolvedAt?: string | null; resolvedNote?: string; commit?: string } | null;
  regressed: boolean;
};

const isErrorEvent = (e: EvRow) => e.k === "lua_error" || e.k === "crash" || e.sev === "error";

/** イベントの署名(行に sig があればそれ。無ければ設計書 §2.2 の式で作る)。 */
export function sigOf(e: EvRow): string {
  if (e.sig) return e.sig;
  const script = typeof e.d.script === "string" ? e.d.script : "";
  const line = Number(e.d.line) || 0;
  return makeSig(e.k, script, line, e.msg);
}

/** 1 セッションのエラーの署名集合(破棄の判定用)。 */
export function errorSigsOf(events: EvRow[]): Set<string> {
  const s = new Set<string>();
  for (const e of events) if (isErrorEvent(e)) s.add(sigOf(e));
  return s;
}

export function groupErrors(events: EvRow[], ledger: Ledger | null, sessionId: string): ErrorGroup[] {
  const byEntry = new Map<string, LedgerEntry>();
  for (const e of ledger?.entries ?? []) byEntry.set(e.sig, e);
  const groups = new Map<string, ErrorGroup>();
  for (const e of events) {
    if (!isErrorEvent(e)) continue;
    const sig = sigOf(e);
    const extra = Number(e.d.repeat) > 0 ? Number(e.d.repeat) : 0;   // 間引いた同署名の件数(D1 は d.repeat。あれば)
    let g = groups.get(sig);
    if (!g) {
      const le = byEntry.get(sig);
      g = {
        sig, k: e.k, msg: e.msg, count: 0, firstT: e.t, lastT: e.t,
        script: str(e.d.script), line: Number.isFinite(Number(e.d.line)) && e.d.line !== undefined ? Number(e.d.line) : undefined,
        entity: str(e.d.entity), func: str(e.d.func), traceback: str(e.d.traceback),
        ledger: le ? { status: le.status ?? "open", count: le.count, sessions: le.sessions?.length, resolvedAt: le.resolvedAt, resolvedNote: le.resolvedNote, commit: le.commit } : null,
        regressed: le?.status === "regressed",
      };
      groups.set(sig, g);
    }
    g.count += 1 + extra;
    g.lastT = e.t;
    if (!g.traceback && typeof e.d.traceback === "string") g.traceback = e.d.traceback;
  }
  void sessionId;
  // regressed → 回数の多い順
  return [...groups.values()].sort((a, b) => Number(b.regressed) - Number(a.regressed) || b.count - a.count || a.firstT - b.firstT);
}
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

// ── 長さの見積り(トークン) ────────────────────────────────────────────

/** 雑なトークン数: ASCII は 3 文字 ≒ 1、それ以外(日本語)は 1 文字 ≒ 1。JSON の記号が多いので控えめでなく多めに見る。 */
export function estimateTokens(text: string): number {
  let ascii = 0, other = 0;
  for (let i = 0; i < text.length; i++) (text.charCodeAt(i) < 128 ? ascii++ : other++);
  return Math.ceil(ascii / 3 + other);
}

// ── ダイジェスト ────────────────────────────────────────────────────────

export type DigestLimits = { errors: number; tbLines: number; tbChars: number; hitches: number; scenes: number; anomalies: number; assets: number; bookmarks: number; msgChars: number; judge: boolean };
const LEVELS: DigestLimits[] = [
  { errors: 12, tbLines: 6, tbChars: 600, hitches: 6, scenes: 8, anomalies: 8, assets: 6, bookmarks: 10, msgChars: 240, judge: true },
  { errors: 8, tbLines: 4, tbChars: 360, hitches: 5, scenes: 6, anomalies: 6, assets: 5, bookmarks: 8, msgChars: 180, judge: true },
  { errors: 6, tbLines: 3, tbChars: 220, hitches: 4, scenes: 4, anomalies: 4, assets: 4, bookmarks: 6, msgChars: 140, judge: true },
  { errors: 4, tbLines: 2, tbChars: 140, hitches: 3, scenes: 3, anomalies: 3, assets: 3, bookmarks: 4, msgChars: 100, judge: true },
  { errors: 3, tbLines: 1, tbChars: 90, hitches: 2, scenes: 2, anomalies: 2, assets: 2, bookmarks: 3, msgChars: 80, judge: false },
  { errors: 2, tbLines: 0, tbChars: 0, hitches: 1, scenes: 1, anomalies: 1, assets: 1, bookmarks: 2, msgChars: 60, judge: false },
];
export const DEFAULT_DIGEST_TOKENS = 4000;

const cut = (s: string | undefined, n: number) => (s === undefined ? undefined : s.length <= n ? s : s.slice(0, Math.max(0, n - 1)) + "…");
const r1 = (v: number) => Math.round(v * 10) / 10;

function topEntries(o: unknown, n: number): string[] {
  if (!o || typeof o !== "object") return [];
  return Object.entries(o as Record<string, any>).filter(([, v]) => Number.isFinite(Number(v))).sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, n).map(([k, v]) => `${k} ${r1(Number(v))}ms`);
}

export type DigestInput = {
  info: SessionInfo; events: EvRow[]; samples: SampleRow[]; ledger: Ledger | null; badLines?: number; truncated?: boolean;
  /** 既存 jev/playJudge の結果(あれば入れる。トークン予算に含める)。 */
  judge?: unknown;
  /** しおり時点の状態を読むためのルート(snapshots/ を読む)。 */
  readSnapshot?: boolean;
};

function bookmarkInfo(info: SessionInfo, e: EvRow, readSnap: boolean) {
  const d = e.d;
  const rel = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const shotRel = rel(d.shot), snapRel = rel(d.snapshot);
  const abs = (r?: string) => { if (!r) return undefined; const p = path.resolve(info.dir, r); return isInside(info.dir, p) ? p : undefined; };
  let shot = abs(shotRel);
  // 記録した相対パスの画像が無い(スクショは次の描画で非同期に書かれるので、名前の時刻が数コマずれる・まだ書かれていない)なら、
  // しおりの時刻に最も近い bookmark 種類の画像を探す(3 秒以内)。それも無ければパスは出さない(存在しないパスを渡さない)。
  if (shot && !fs.existsSync(shot)) shot = undefined;
  if (!shot) {
    const near = listShots(info).filter((s) => s.kind === "bookmark" && Math.abs(s.t - e.t) <= 3).sort((a, b) => Math.abs(a.t - e.t) - Math.abs(b.t - e.t))[0];
    if (near) shot = near.file;
  }
  const out: Record<string, unknown> = { id: d.id ?? "?", t: r1(e.t), by: d.by ?? "human", note: e.msg || d.note || "" };
  if (shot) out.shot = shot;
  const snapPath = abs(snapRel);
  if (readSnap && snapPath) {
    const s = readJson<any>(snapPath);
    if (s) {
      const near = Array.isArray(s.entities) ? s.entities.length : Array.isArray(s.nearby) ? s.nearby.length : undefined;
      out.nearby = { scene: s.scene ?? s.sceneName, time: s.time, player: s.player?.position ?? s.player?.transform?.position ?? s.playerPos, camera: s.camera?.position ?? s.cameraPos, entities: near };
    }
  }
  return out;
}

/** 1 つの制限レベルでダイジェストを組む。 */
export function buildDigestAt(inp: DigestInput, lim: DigestLimits): Record<string, unknown> {
  const { info, events, samples } = inp;
  const m: SessionMeta = info.meta;
  const errs = groupErrors(events, inp.ledger, info.id);
  const hitchEv = events.filter((e) => e.k === "hitch").sort((a, b) => Number(b.d.frameMs) - Number(a.d.frameMs));
  const sceneEv = events.filter((e) => e.k === "scene_load");
  const anom = new Map<string, { what: string; entity?: string; count: number; firstT: number }>();
  for (const e of events) if (e.k === "anomaly") {
    const key = `${e.d.what}|${e.d.entity ?? ""}`;
    const a = anom.get(key);
    if (a) a.count++; else anom.set(key, { what: String(e.d.what ?? "?"), entity: str(e.d.entity), count: 1, firstT: e.t });
  }
  const assets = new Map<string, { path: string; reason?: string; count: number }>();
  for (const e of events) if (e.k === "asset_fail") {
    const key = String(e.d.path ?? e.msg);
    const a = assets.get(key);
    if (a) a.count++; else assets.set(key, { path: key, reason: str(e.d.reason), count: 1 });
  }
  const marks = events.filter((e) => e.k === "bookmark");
  const fpsVals = samples.map((s) => s.fps).filter((v): v is number => typeof v === "number" && v > 0).sort((a, b) => a - b);
  const warns = events.filter((e) => e.sev === "warn").length;

  const out: Record<string, unknown> = {
    session: {
      id: info.id, status: m.status ?? "unknown", pinned: !!m.pinned, note: cut(m.note, 160) || undefined, mode: m.mode, project: m.project,
      scenes: m.scenes, startedAt: m.startedAt, durationSec: m.durationSec ?? (events.length ? r1(events[events.length - 1].t) : undefined),
      endReason: m.endReason ?? undefined, engineVersion: m.engineVersion, counts: m.counts,
    },
  };
  if (fpsVals.length) out.fps = { min: r1(fpsVals[0]), p5: r1(fpsVals[Math.floor(fpsVals.length * 0.05)]), median: r1(fpsVals[Math.floor(fpsVals.length / 2)]) };
  out.errors = errs.slice(0, lim.errors).map((g) => {
    const tb = g.traceback && lim.tbLines > 0 ? cut(g.traceback.split(/\r?\n/).slice(0, lim.tbLines).join("\n"), lim.tbChars) : undefined;
    return {
      sig: g.sig, k: g.k, msg: cut(g.msg, lim.msgChars), count: g.count, firstT: r1(g.firstT), lastT: r1(g.lastT),
      at: g.script ? `${g.script}${g.line ? ":" + g.line : ""}` : undefined, entity: g.entity, func: g.func, traceback: tb,
      ledger: g.ledger ? g.ledger.status : "new", regressed: g.regressed || undefined,
      ...(g.ledger && g.ledger.status !== "open" && g.ledger.resolvedNote ? { resolvedNote: cut(g.ledger.resolvedNote, 100) } : {}),
    };
  });
  if (errs.length > lim.errors) out.errorsOmitted = errs.length - lim.errors;
  out.warnings = warns || undefined;
  if (hitchEv.length) out.hitches = {
    total: hitchEv.length,
    worst: hitchEv.slice(0, lim.hitches).map((e) => ({
      t: r1(e.t), frameMs: r1(Number(e.d.frameMs)), medianMs: e.d.medianMs !== undefined ? r1(Number(e.d.medianMs)) : undefined,
      cpu: topEntries(e.d.cpuScopeMs, 3), gpu: topEntries(e.d.gpuPassMs, 3),
    })),
  };
  if (sceneEv.length) out.sceneLoads = sceneEv.slice(0, lim.scenes).map((e) => ({
    t: r1(e.t), scene: e.d.scene, ms: e.d.ms, slowStage: topEntries(e.d.stages, 1)[0],
  }));
  if (anom.size) out.anomalies = [...anom.values()].slice(0, lim.anomalies).map((a) => ({ ...a, firstT: r1(a.firstT) }));
  if (assets.size) out.assetFails = [...assets.values()].slice(0, lim.assets);
  if (marks.length) out.bookmarks = marks.slice(0, lim.bookmarks).map((e) => ({ ...bookmarkInfo(info, e, !!inp.readSnapshot), note: cut(e.msg || String(e.d.note ?? ""), lim.msgChars) }));
  if (marks.length > lim.bookmarks) out.bookmarksOmitted = marks.length - lim.bookmarks;
  if (lim.judge && inp.judge !== undefined) out.struggle = inp.judge;
  const flags: string[] = [];
  if (inp.badLines) flags.push(`読めない行 ${inp.badLines}`);
  if (inp.truncated) flags.push("行数が多く途中で打ち切り");
  if (m.endedAt === null || m.endedAt === undefined) flags.push("終了していない(記録中かクラッシュ)");
  if (flags.length) out.notes = flags;
  return out;
}

/** 予算(既定 約 4k token)に収まるまで制限を段階的に絞る。 */
export function buildDigest(inp: DigestInput, maxTokens = DEFAULT_DIGEST_TOKENS): Record<string, unknown> {
  let last: Record<string, unknown> = {};
  for (let i = 0; i < LEVELS.length; i++) {
    last = buildDigestAt(inp, LEVELS[i]);
    const tokens = estimateTokens(JSON.stringify(last));
    if (tokens <= maxTokens || i === LEVELS.length - 1) {
      last.digest = { tokens, budget: maxTokens, level: i, ...(i > 0 ? { trimmed: true } : {}) };
      break;
    }
  }
  return last;
}

/** 入力イベントとサンプルから、既存の判断段(jev/playJudge)への入力を作る。 */
export function toJudgeInput(events: EvRow[], samples: SampleRow[]) {
  const points = samples.filter((s) => s.pos).map((s) => ({ t: s.t, pos: s.pos!, ...(s.yaw !== undefined ? { yaw: s.yaw } : {}) }));
  const evs: { t: number; kind: string; detail: string }[] = [];
  for (const e of events) {
    if (e.k === "input") {
      const name = String(e.d.key ?? e.d.pad ?? e.d.button ?? "");
      const pad = e.d.pad !== undefined && e.d.key === undefined;
      evs.push({ t: e.t, kind: `${pad ? "pad" : "key"}_${e.d.down ? "down" : "up"}`, detail: name });
    } else if (e.k === "lua_error") evs.push({ t: e.t, kind: "error", detail: e.msg });
    else if (e.k === "log" && e.sev === "warn") evs.push({ t: e.t, kind: "warn", detail: e.msg });
  }
  return { kind: "human" as const, points, events: evs, goal: null };
}

// ── 窓 ─────────────────────────────────────────────────────────────────

export type WindowOpts = { from: number; to: number; kinds?: string[]; maxEvents?: number; maxSamples?: number; msgChars?: number };

export function windowOf(ld: { events: EvRow[]; samples: SampleRow[] }, o: WindowOpts) {
  const maxE = o.maxEvents ?? 200, maxS = o.maxSamples ?? 100, mc = o.msgChars ?? 300;
  const kinds = o.kinds && o.kinds.length ? new Set(o.kinds) : null;
  const wantSamples = !kinds || kinds.has("sample");
  const evs = ld.events.filter((e) => e.t >= o.from && e.t <= o.to && (!kinds || kinds.has(e.k)));
  const sms = wantSamples ? ld.samples.filter((s) => s.t >= o.from && s.t <= o.to) : [];
  return {
    from: r1(o.from), to: r1(o.to),
    events: evs.slice(0, maxE).map((e) => ({ t: Math.round(e.t * 100) / 100, k: e.k, sev: e.sev === "info" ? undefined : e.sev, sig: e.sig, msg: cut(e.msg, mc), d: trimData(e.d) })),
    eventsTotal: evs.length,
    samples: thin(sms, maxS).map((s) => ({ ...s, t: Math.round(s.t * 100) / 100 })),
    samplesTotal: sms.length,
  };
}
function thin<T>(a: T[], n: number): T[] {
  if (a.length <= n) return a;
  const step = a.length / n;
  return Array.from({ length: n }, (_, i) => a[Math.floor(i * step)]);
}
function trimData(d: Record<string, any>): Record<string, any> | undefined {
  const keys = Object.keys(d);
  if (!keys.length) return undefined;
  const o: Record<string, any> = {};
  for (const k of keys) o[k] = typeof d[k] === "string" ? cut(d[k], 400) : d[k];
  return o;
}

// ── スクショ ────────────────────────────────────────────────────────────

export type ShotFile = { file: string; t: number; kind: string };

export function listShots(info: SessionInfo): ShotFile[] {
  const dir = path.join(info.dir, "shots");
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out: ShotFile[] = [];
  for (const n of names) {
    const m = /^(\d+(?:\.\d+)?)_([^.]+)\.(jpe?g|png)$/i.exec(n);
    if (m) out.push({ file: path.join(dir, n), t: Number(m[1]), kind: m[2] });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** しおり ID(events の bookmark の d.shot)か時刻(最も近い 1 枚)でスクショを選ぶ。 */
export function pickShot(info: SessionInfo, events: EvRow[], q: { bookmark?: string; t?: number; kind?: string }): { shot: ShotFile | null; why: string; available: ShotFile[] } {
  const shots = listShots(info);
  if (q.bookmark) {
    const b = events.find((e) => e.k === "bookmark" && String(e.d.id) === q.bookmark);
    if (!b) return { shot: null, why: `しおり ${q.bookmark} が無い`, available: shots };
    if (typeof b.d.shot === "string" && b.d.shot) {
      const p = path.resolve(info.dir, b.d.shot);
      if (isInside(info.dir, p) && fs.existsSync(p)) return { shot: { file: p, t: b.t, kind: "bookmark" }, why: `しおり ${q.bookmark}`, available: shots };
    }
    const near = nearest(shots.filter((s) => s.kind === "bookmark"), b.t);
    return near ? { shot: near, why: `しおり ${q.bookmark} の時刻に最も近い bookmark 画像`, available: shots } : { shot: null, why: `しおり ${q.bookmark} のスクショが無い`, available: shots };
  }
  if (q.t !== undefined) {
    const pool = q.kind ? shots.filter((s) => s.kind === q.kind) : shots;
    const near = nearest(pool, q.t);
    return near ? { shot: near, why: `t=${q.t} に最も近い(${r1(near.t)}s, ${near.kind})`, available: shots } : { shot: null, why: "スクショが無い", available: shots };
  }
  return { shot: null, why: "bookmark か t を指定する", available: shots };
}
function nearest(a: ShotFile[], t: number): ShotFile | null {
  let best: ShotFile | null = null;
  for (const s of a) if (!best || Math.abs(s.t - t) < Math.abs(best.t - t)) best = s;
  return best;
}
