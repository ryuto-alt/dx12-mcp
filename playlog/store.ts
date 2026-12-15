// プレイ記録(.uno/playlogs/)の読み書き。docs/DEBUG_TOOLS_DESIGN.md §2 の形式を直接読む(エンジンには頼らない)。
//
// ★壊れた行・途中の行(書き込み中・クラッシュ)に強くする: ndjson は 1 行ずつ JSON.parse して、読めない行は数えて捨てる。
// ★台帳(ledger.json)は【読み直し → 変更 → tmp に書く → rename】。エンジンも同じ作法で合流させる(原子的な置き換え)。
// ★削除は playlogs ディレクトリの中だけ。セッション ID は安全な文字だけ・パス正規化と包含チェック・シンボリックリンク拒否。
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import crypto from "node:crypto";

export const PLAYLOG_DIRNAME = "playlogs";

export type SessionMeta = {
  version?: number; sessionId?: string; engineVersion?: string; mode?: string; project?: string; projectCommit?: string | null;
  scenes?: string[]; startedAt?: string; endedAt?: string | null; durationSec?: number; endReason?: string | null;
  machine?: Record<string, string>; status?: string; pinned?: boolean; note?: string;
  counts?: { errors?: number; warnings?: number; hitches?: number; bookmarks?: number; anomalies?: number };
};

export type LedgerEntry = {
  sig: string; k?: string; msg?: string; script?: string; line?: number; count?: number; sessions?: string[];
  firstSeen?: string; lastSeen?: string; status?: string; resolvedAt?: string | null; resolvedNote?: string; commit?: string;
};
export type Ledger = { version: number; entries: LedgerEntry[] };

export class PlaylogError extends Error {
  code: string;
  hint?: string;
  constructor(message: string, code = "E_INVALID_PARAM", hint?: string) { super(message); this.code = code; this.hint = hint; (this as any).errName = code; if (hint) (this as any).hint = hint; }
}

/** セッション ID として安全か(src/core/playlog/PlaylogLogic.h IsSafeSessionId と同じ)。 */
export function isSafeSessionId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 96 && /^[A-Za-z0-9_-]+$/.test(id);
}

/** target が root の【中】か(root 自身は含まない)。区切り・大文字小文字・.. を正規化して見る。 */
export function isInside(root: string, target: string): boolean {
  const r = path.resolve(root);
  const t = path.resolve(target);
  const rel = path.relative(r, t);
  if (!rel || rel === "") return false;
  if (path.isAbsolute(rel)) return false;
  return !(rel === ".." || rel.startsWith(".." + path.sep) || rel.startsWith("../"));
}

/** playlogs ディレクトリ。DX12_PLAYLOGS_DIR(開発ビルドの %LOCALAPPDATA%\<タイトル>\playlogs など)があればそれ。 */
export function playlogsDir(baseDir: string, override?: string | null): string {
  const o = override ?? process.env.DX12_PLAYLOGS_DIR;
  if (o) {
    const r = path.resolve(o);
    if (path.basename(r).toLowerCase() !== PLAYLOG_DIRNAME) throw new PlaylogError(`playlogs ディレクトリ名は "${PLAYLOG_DIRNAME}" でなければならない: ${o}`);
    return r;
  }
  return path.join(baseDir, ".uno", PLAYLOG_DIRNAME);
}

/** セッションのフォルダ(ID の検査と包含チェック込み)。 */
export function sessionDir(root: string, id: string): string {
  if (!isSafeSessionId(id)) throw new PlaylogError(`セッション ID が不正: ${JSON.stringify(id)}`, "E_INVALID_PARAM", "dx12_playlog_list で返った sessionId をそのまま渡す");
  const dir = path.join(root, id);
  if (!isInside(root, dir)) throw new PlaylogError(`セッションのフォルダが playlogs の外: ${id}`);
  return dir;
}

export function readJson<T = any>(file: string): T | null {
  try { return JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, "")) as T; } catch { return null; }
}

/** tmp に書いて rename(原子的)。 */
export function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, file);
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 残っても害は無い */ }
  }
}

// ── ndjson ──────────────────────────────────────────────────────────────

export type NdjsonResult<T> = { rows: T[]; bad: number; truncated: boolean };

/** 1 行 1 JSON。読めない行は捨てて bad に数える(書き込み中の最終行を含む)。maxRows を超えたら打ち切る。 */
export async function readNdjson<T = any>(file: string, opts: { maxRows?: number } = {}): Promise<NdjsonResult<T>> {
  const out: NdjsonResult<T> = { rows: [], bad: 0, truncated: false };
  if (!fs.existsSync(file)) return out;
  const max = opts.maxRows ?? 200000;
  const stream = fs.createReadStream(file, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const raw of rl) {
      const line = raw.replace(/^﻿/, "").trim();
      if (!line) continue;
      if (out.rows.length >= max) { out.truncated = true; break; }
      try {
        const v = JSON.parse(line);
        if (v && typeof v === "object" && !Array.isArray(v)) out.rows.push(v as T); else out.bad++;
      } catch { out.bad++; }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return out;
}

// ── 一覧 ────────────────────────────────────────────────────────────────

export type SessionInfo = { id: string; dir: string; meta: SessionMeta; broken: boolean };

/** playlogs 直下のセッション(安全な ID のフォルダ)。新しい順(ID は開始時刻で始まる)。meta が読めないものは broken:true。 */
export function listSessions(root: string): SessionInfo[] {
  let names: string[] = [];
  try { names = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && isSafeSessionId(d.name)).map((d) => d.name); } catch { return []; }
  const out: SessionInfo[] = names.map((id) => {
    const dir = path.join(root, id);
    const meta = readJson<SessionMeta>(path.join(dir, "meta.json"));
    return { id, dir, meta: meta ?? {}, broken: meta === null };
  });
  out.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  return out;
}

// ── 台帳 ────────────────────────────────────────────────────────────────

export function ledgerPath(root: string): string { return path.join(root, "ledger.json"); }

export function readLedger(root: string): Ledger {
  const l = readJson<Ledger>(ledgerPath(root));
  if (!l || !Array.isArray(l.entries)) return { version: 1, entries: [] };
  return { version: l.version ?? 1, entries: l.entries.filter((e) => e && typeof e.sig === "string") };
}

export function ledgerLockPath(root: string): string { return path.join(root, "ledger.lock"); }

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export const LOCK_RETRY_MS = 25;
export const LOCK_WAIT_MS = 2000;
export const LOCK_STALE_MS = 10_000;

/**
 * 台帳のロック(エンジンの PlayRecorder.cpp LedgerLock と同じ手順)。
 *   <playlogs>/ledger.lock を排他作成(wx)→ 25ms ごとに最大 2 秒再試行 → 更新時刻が 10 秒より古いロックは放棄されたものとして消す。
 *   取れたら fn(読み直し → 合流 → tmp → rename)を実行し、最後にロックを削除する。2 秒で取れなければ E_BUSY(台帳の更新を諦める)。
 */
export function withLedgerLock<T>(root: string, fn: () => T, opts: { waitMs?: number; staleMs?: number } = {}): T {
  const lock = ledgerLockPath(root);
  fs.mkdirSync(root, { recursive: true });
  const wait = opts.waitMs ?? LOCK_WAIT_MS, stale = opts.staleMs ?? LOCK_STALE_MS;
  const t0 = Date.now();
  let fd = -1;
  for (;;) {
    try { fd = fs.openSync(lock, "wx"); break; } catch (e: any) {
      if (e?.code !== "EEXIST" && e?.code !== "EPERM" && e?.code !== "EACCES") throw e;
    }
    try {
      if (Date.now() - fs.statSync(lock).mtimeMs > stale) { fs.rmSync(lock, { force: true }); continue; }   // 放棄されたロック
    } catch { continue; /* 消えた(解放された) */ }
    if (Date.now() - t0 > wait) throw new PlaylogError("ledger.lock を取れなかった(別の処理が台帳を更新中)", "E_BUSY", "少し待ってもう一度");
    sleepSync(LOCK_RETRY_MS);
  }
  try {
    try { fs.writeSync(fd, String(process.pid)); } catch { /* pid は目印だけ */ }
    fs.closeSync(fd); fd = -1;
    return fn();
  } finally {
    if (fd >= 0) { try { fs.closeSync(fd); } catch { /* 無視 */ } }
    try { fs.rmSync(lock, { force: true }); } catch { /* 無視 */ }
  }
}

/** ロックを取り、読み直して fn で変え、原子的に書く。fn が false を返したら書かない。 */
export function updateLedger(root: string, fn: (l: Ledger) => boolean | void): Ledger {
  return withLedgerLock(root, () => {
    const l = readLedger(root);
    if (fn(l) === false) return l;
    writeJsonAtomic(ledgerPath(root), l);
    return l;
  });
}

// ── 破棄(playlogs の中だけ) ─────────────────────────────────────────────

export function dirSize(dir: string): { bytes: number; files: number } {
  let bytes = 0, files = 0;
  const walk = (d: string) => {
    let ents: fs.Dirent[] = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else { try { bytes += fs.lstatSync(p).size; files++; } catch { /* 消えた */ } }
    }
  };
  walk(dir);
  return { bytes, files };
}

/**
 * セッションのフォルダを消す。playlogs の直下の安全な ID のフォルダだけ。シンボリックリンク(ジャンクション)は消さずに拒否する。
 * pinned は消さない(呼び出し側が確認済みでも、ここで meta を読み直して最後の砦にする)。
 */
export function deleteSessionDir(root: string, id: string): { deleted: boolean; reason?: string } {
  if (path.basename(path.resolve(root)).toLowerCase() !== PLAYLOG_DIRNAME) return { deleted: false, reason: "playlogs ディレクトリではない" };
  const dir = sessionDir(root, id);
  if (path.dirname(path.resolve(dir)).toLowerCase() !== path.resolve(root).toLowerCase()) return { deleted: false, reason: "playlogs の直下ではない" };
  let st: fs.Stats;
  try { st = fs.lstatSync(dir); } catch { return { deleted: false, reason: "フォルダが無い" }; }
  if (st.isSymbolicLink() || !st.isDirectory()) return { deleted: false, reason: "シンボリックリンク/ジャンクションは消さない" };
  try {
    if (fs.realpathSync(dir).toLowerCase() !== path.resolve(dir).toLowerCase()) return { deleted: false, reason: "実体のパスが違う(リンクを含む)" };
  } catch { return { deleted: false, reason: "実体を確かめられない" }; }
  const meta = readJson<SessionMeta>(path.join(dir, "meta.json"));
  if (meta?.pinned) return { deleted: false, reason: "pinned(固定)のセッションは消さない" };
  fs.rmSync(dir, { recursive: true, force: true });
  return { deleted: true };
}

/** 記録中らしいセッション(endedAt が無く、events が最近書かれている)。 */
export function isActiveSession(info: SessionInfo, nowMs = Date.now(), staleMs = 5 * 60_000): boolean {
  if (info.meta.endedAt) return false;
  for (const f of ["events.ndjson", "meta.json"]) {
    try { if (nowMs - fs.statSync(path.join(info.dir, f)).mtimeMs < staleMs) return true; } catch { /* 無い */ }
  }
  return false;
}
