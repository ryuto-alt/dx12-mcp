// プレイ記録のテスト用 fixture(設計書 §2 の形)。D1(エンジンの記録)が無くても D2 を開発・検証できるようにする。
// 使い方: const p = makeFixtureProject(dir) → p.root(.uno/playlogs)/ p.ids(セッション ID)/ p.sigs(署名)
import fs from "node:fs";
import path from "node:path";
import { makeSig } from "./sig.ts";

export type FixtureOpts = { bigSession?: boolean };

const nd = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const w = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, "utf8"); };

export const SIG_DOOR = makeSig("lua_error", "assets/scripts/door.lua", 42, "attempt to index a nil value (field 'target')");
export const SIG_ENEMY = makeSig("lua_error", "assets/scripts/enemy.lua", 7, "bad argument #1 to 'setPosition' (number expected, got nil)");
export const SIG_SLOW = makeSig("asset_fail", "", 0, "failed to load assets/models/tree.glb");

function luaErr(t: number, sig: string, script: string, line: number, msg: string, entity = "Door", extra: Record<string, unknown> = {}) {
  return { t, f: Math.round(t * 60), k: "lua_error", sev: "error", sig, msg, d: { script, line, entity, func: "OnUpdate", traceback: `${msg}\nstack traceback:\n\t${script}:${line}: in function 'OnUpdate'\n\t[C]: in ?`, ...extra } };
}

export function sessionMeta(id: string, over: Record<string, unknown> = {}) {
  return {
    version: 1, sessionId: id, engineVersion: "3.3.0", mode: "editor", project: "Fixture", projectCommit: null, scenes: ["main"],
    startedAt: `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}T${id.slice(9, 11)}:${id.slice(11, 13)}:${id.slice(13, 15)}`, endedAt: "2026-12-15T14:40:00", durationSec: 60,
    endReason: "stop", machine: { gpu: "test", cpu: "test", os: "test" }, status: "new", pinned: false, note: "",
    counts: { errors: 0, warnings: 0, hitches: 0, bookmarks: 0, anomalies: 0 }, ...over,
  };
}

/** セッション 1 つを書く。 */
export function writeSession(root: string, id: string, meta: Record<string, unknown>, events: unknown[], samples: unknown[] = [], shots: string[] = []) {
  const dir = path.join(root, id);
  w(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2));
  w(path.join(dir, "events.ndjson"), nd(events));
  w(path.join(dir, "samples.ndjson"), nd(samples));
  w(path.join(dir, "stats.ndjson"), nd([{ t: 1, fps: 60 }]));
  for (const s of shots) w(path.join(dir, "shots", s), "JPEGDATA-" + s);
  return dir;
}

/** 10Hz の歩くサンプル(+z 方向へ)。 */
export function walkSamples(sec: number, fpsAt?: (t: number) => number) {
  const out = [];
  for (let i = 0; i <= sec * 10; i++) { const t = i / 10; out.push({ t, f: i * 6, fps: fpsAt ? fpsAt(t) : 60, mouse: 0, cam: [0, 1.6, t * 2], yaw: 0, pitch: 0, player: [0, 0, t * 2] }); }
  return out;
}

export function makeFixtureProject(projectDir: string, opts: FixtureOpts = {}) {
  const root = path.join(projectDir, ".uno", "playlogs");
  const ids = { a: "20261215-143012-main", b: "20261215-150000-main", c: "20261215-160000-cave", pinned: "20261214-090000-main" };

  // a: door と enemy のエラー(door 3 回・enemy 1 回)・ヒッチ・しおり 1 つ・入力
  const evA = [
    { t: 0.5, f: 30, k: "input", sev: "info", d: { key: "W", down: true } },
    { t: 3, f: 180, k: "scene_load", sev: "info", msg: "シーン読み込み", d: { scene: "main", ms: 480, stages: { S0: 20, S1: 300, S2: 160 } } },
    luaErr(5.2, SIG_DOOR, "assets/scripts/door.lua", 42, "attempt to index a nil value (field 'target')"),
    luaErr(6.3, SIG_DOOR, "assets/scripts/door.lua", 42, "attempt to index a nil value (field 'target')", "Door", { repeat: 4 }),
    luaErr(9.1, SIG_DOOR, "assets/scripts/door.lua", 42, "attempt to index a nil value (field 'target')"),
    luaErr(12, SIG_ENEMY, "assets/scripts/enemy.lua", 7, "bad argument #1 to 'setPosition' (number expected, got nil)", "Goblin"),
    { t: 20, f: 1200, k: "hitch", sev: "warn", msg: "ヒッチ 88ms", d: { frameMs: 88.4, medianMs: 16.6, cpuScopeMs: { lua: 60.2, physics: 8, anim: 2 }, gpuPassMs: { shadow: 4, main: 3 } } },
    { t: 30, f: 1800, k: "hitch", sev: "warn", msg: "ヒッチ 40ms", d: { frameMs: 40, medianMs: 16.6, cpuScopeMs: { physics: 20 } } },
    { t: 35, f: 2100, k: "anomaly", sev: "warn", msg: "落下", d: { what: "fell_out_of_world", entity: "Player" } },
    { t: 40, f: 2400, k: "asset_fail", sev: "error", sig: SIG_SLOW, msg: "failed to load assets/models/tree.glb", d: { path: "assets/models/tree.glb", reason: "not found" } },
    { t: 45, f: 2700, k: "bookmark", sev: "info", msg: "ここで扉が開かない", d: { id: "b1", note: "ここで扉が開かない", shot: "shots/000045.0_bookmark.jpg", snapshot: "snapshots/b1.json", by: "human" } },
    { t: 50, f: 3000, k: "input", sev: "info", d: { key: "W", down: false } },
    { t: 52, f: 3100, k: "log", sev: "warn", msg: "texture too large", d: { level: "warn", src: "renderer" } },
  ];
  const dirA = writeSession(root, ids.a, sessionMeta(ids.a, { counts: { errors: 5, warnings: 1, hitches: 2, bookmarks: 1, anomalies: 1 }, durationSec: 60 }), evA,
    walkSamples(60, (t) => (t > 19.8 && t < 20.3 ? 11 : 60)), ["000045.0_bookmark.jpg", "000005.2_error.jpg", "000020.0_hitch.jpg"]);
  w(path.join(dirA, "snapshots", "b1.json"), JSON.stringify({ scene: "main", time: 45, player: { position: [0, 1.6, 90] }, camera: { position: [0, 3, 80] }, entities: [{ name: "Door" }, { name: "Key" }] }));
  // 書き込み中の途中行(壊れた行)
  fs.appendFileSync(path.join(dirA, "events.ndjson"), '{"t":55,"k":"lua_err');

  // b: door と同じ署名のみ(破棄候補)。しおり無し
  writeSession(root, ids.b, sessionMeta(ids.b, { counts: { errors: 2, warnings: 0, hitches: 0, bookmarks: 0, anomalies: 0 } }),
    [luaErr(2, SIG_DOOR, "assets/scripts/door.lua", 42, "attempt to index a nil value (field 'target')"), luaErr(3, SIG_DOOR, "assets/scripts/door.lua", 42, "attempt to index a nil value (field 'target')")], walkSamples(10));

  // c: door と enemy の両方(door だけ解決しても残る)
  writeSession(root, ids.c, sessionMeta(ids.c, { scenes: ["cave"], counts: { errors: 2, warnings: 0, hitches: 0, bookmarks: 0, anomalies: 0 } }),
    [luaErr(2, SIG_DOOR, "assets/scripts/door.lua", 42, "attempt to index a nil value (field 'target')"), luaErr(3, SIG_ENEMY, "assets/scripts/enemy.lua", 7, "bad argument #1 to 'setPosition' (number expected, got nil)", "Goblin")], []);

  // pinned: door のみだが固定
  writeSession(root, ids.pinned, sessionMeta(ids.pinned, { pinned: true, counts: { errors: 1, warnings: 0, hitches: 0, bookmarks: 0, anomalies: 0 } }),
    [luaErr(2, SIG_DOOR, "assets/scripts/door.lua", 42, "attempt to index a nil value (field 'target')")], []);

  if (opts.bigSession) {
    // 大量のエラー署名・ヒッチ・しおり(digest が長さの予算に収まるかのテスト)
    const id = "20261216-100000-big";
    const ev: unknown[] = [];
    for (let i = 0; i < 300; i++) {
      const script = `assets/scripts/mod${i}.lua`;
      const msg = `attempt to call a nil value (method 'onThing${i}') あいうえおかきくけこ`.repeat(2);
      ev.push(luaErr(i * 0.3, makeSig("lua_error", script, i + 1, msg), script, i + 1, msg, `Entity_${i}`, {
        traceback: Array.from({ length: 30 }, (_, j) => `\t${script}:${j}: in function <${script}:${j}> 長い traceback の行 ${j}`).join("\n"),
      }));
      ev.push({ t: i * 0.3, f: i, k: "hitch", sev: "warn", msg: "hitch", d: { frameMs: 40 + i, medianMs: 16, cpuScopeMs: { lua: i, physics: 3, anim: 1, a: 1, b: 1 }, gpuPassMs: { shadow: 2, main: 3, post: 1 } } });
      ev.push({ t: i * 0.3, f: i, k: "bookmark", sev: "info", msg: `しおりのメモ ${i} `.repeat(5), d: { id: `b${i}`, note: "n", shot: `shots/${i}.jpg`, by: "human" } });
    }
    writeSession(root, id, sessionMeta(id, { counts: { errors: 300, hitches: 300, bookmarks: 300 } }), ev, walkSamples(100));
    return { root, ids: { ...ids, big: id }, sigs: { door: SIG_DOOR, enemy: SIG_ENEMY, asset: SIG_SLOW } };
  }
  return { root, ids, sigs: { door: SIG_DOOR, enemy: SIG_ENEMY, asset: SIG_SLOW } };
}

/** 台帳(エンジンが書く形)を作る。 */
export function writeLedger(root: string, entries: Record<string, unknown>[]) {
  w(path.join(root, "ledger.json"), JSON.stringify({ version: 1, entries }, null, 2));
}
export function ledgerEntry(sig: string, over: Record<string, unknown> = {}) {
  return { sig, k: "lua_error", msg: "m", script: "s.lua", line: 1, count: 1, sessions: [], firstSeen: "2026-12-15T14:00:00Z", lastSeen: "2026-12-15T14:00:00Z", status: "open", resolvedAt: null, resolvedNote: "", commit: "", ...over };
}
