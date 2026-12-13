/**
 * shotReview（視覚レビューの段取り）のテスト。偽エンジン（画像を合成して返す）だけ。ネット・エディタ不要。
 *   [1] カメラ（純関数）  [2] 遮蔽の回避  [3] detail の寄り  [4] レビュー本体（4 視点・トークン・決定論・時間・比較）
 *   [5] 閉じたループ（+2EV → OVEREXPOSED と fix → fix を当てる → issue が消える）  [6] autoFix がシーンを変えない
 *   [7] stdio: dx12_shot_review が長尾に登録され dx12_call で動く / review:true のフック
 * 実行: node shotReview.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import { McpStdio, payload, startFakeEngine } from "./jev/testHarness.ts";
import { loadReviewLimits } from "./reviewRules.ts";
import { buildResult } from "./toolset/review.ts";
import {
  avoidOcclusion, heroDistance, orbitAround, planCameras, planDetailViews, runShotReview, type EngineLike, type Vec3,
} from "./shotReview.ts";
import { noisyFrames, normalImage, rng, toPngBuffer } from "./reviewFixtures.ts";

let passed = 0;
const pass = (label: string) => { passed++; console.log(`  OK  ${label}`); };
const lim = loadReviewLimits();
const D2R = Math.PI / 180;
const dist = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shotreview_test_"));
process.on("exit", () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 無視 */ } });

// ───────────────────────── 偽の世界 ─────────────────────────
type World = {
  gain: number; noisy: boolean; encode: boolean; saturation: number; taa: boolean;
  blockedYaws: (yaw: number) => boolean;   // true の視点は手前に別のエンティティがある
  log: { method: string; params: any }[];
  seed: number;
  regions: any;
};
function makeWorld(over: Partial<World> = {}): World {
  return {
    gain: 1, noisy: false, encode: true, saturation: 1, taa: true, blockedYaws: () => false, log: [], seed: 1,
    regions: { top: { empty: 0, lumaStd: 0.1 }, bottom: { empty: 0, lumaStd: 0.02 }, left: { empty: 0.99, lumaStd: 0 }, right: { empty: 0, lumaStd: 0.05 } },
    ...over,
  };
}
function handle(w: World, method: string, p: any): any {
  w.log.push({ method, params: p });
  switch (method) {
    case "get_bounds": return { min: [-1, 0, -1], max: [1, 2, 1], center: [0, 1, 0], hasMesh: true };
    case "get_entity": return { entityId: 7, name: "Boss", transform: { position: [0, 1, 0] } };
    case "get_hierarchy": return { roots: [{ entityId: 7, name: "Boss", children: [{ entityId: 8, name: "Boss_Arm" }] }] };
    case "get_editor_camera": return { mode: "Editor", position: [3, 3, 3], yawDeg: 10, pitchDeg: -5, fovYDeg: 50 };
    case "set_editor_camera": return { ok: true };
    case "step_frames": return { ok: true };
    case "ping": return { baseDir: path.join(tmp, "proj") };
    case "get_post_process": return { exposureMode: 0, exposureOn: true, exposure: w.gain, saturation: w.saturation };
    case "set_post_process":
      if (typeof p.exposure === "number") w.gain = p.exposure;
      if (typeof p.saturation === "number") w.saturation = p.saturation;
      return { applied: true };
    case "get_taa": return { enabled: w.taa };
    case "set_taa": if (typeof p.enabled === "boolean") w.taa = p.enabled; return { applied: true };
    case "get_ssgi": return { enabled: true, feedback: 0.5 };
    case "list_lights": return { lights: [{ type: "Directional" }] };
    case "apply_lighting_preset": return { applied: true, preset: p.preset };
    case "transaction_begin": case "transaction_commit": case "transaction_rollback": return { ok: true };
    case "raycast_precise": {
      const yaw = (Math.atan2(-p.direction[0], -p.direction[2]) / D2R + 360) % 360;
      return w.blockedYaws(yaw) ? { hits: [{ entityId: 99, name: "Wall", distance: 1 }] } : { hits: [{ entityId: 7, name: "Boss", distance: Math.max(0.1, p.maxDistance - 1) }] };
    }
    case "perceive": return { targets: [{ name: "Boss", fullyInView: true, projectedExtent: [0.4, 0.4], litFacing: 0.8, share: 0.2 }], scene: { regions: w.regions } };
    case "screenshot_final": {
      const small = p.maxEdge === lim.capture.temporalMaxEdge;
      let img;
      if (small && w.noisy) img = noisyFrames(1, 96, 54, 40, w.seed++)[0];
      else img = normalImage(small ? 96 : 192, small ? 54 : 108, w.gain);
      fs.mkdirSync(path.dirname(p.path), { recursive: true });
      fs.writeFileSync(p.path, toPngBuffer(img));
      return { path: p.path, width: img.width, height: img.height };
    }
    case "image_encode": {
      if (!w.encode) return undefined;
      const out = p.out as string;
      const bytes = Buffer.alloc(60_000); const r = rng(5); for (let i = 0; i < bytes.length; i++) bytes[i] = (r() * 256) | 0;
      fs.writeFileSync(out, bytes);
      return { path: out, mime: "image/jpeg", bytes: bytes.length };
    }
    default: return undefined;
  }
}
// 実エンジン同様、step_frames / screenshot_final は 1 つずつしか受けない（ModeConflict）。
const inflight = new Map<string, number>();
const engineOf = (w: World): EngineLike => ({
  async call(method, params = {}) {
    if (method === "step_frames" || method === "screenshot_final") {
      if ((inflight.get(method) ?? 0) > 0) throw Object.assign(new Error(`E_MODE_CONFLICT: ${method} is already pending`), { code: 5 });
      inflight.set(method, 1);
      await new Promise((r) => setTimeout(r, 0));
      inflight.set(method, 0);
    }
    const r = handle(w, method, params);
    if (r === undefined) throw Object.assign(new Error(`unknown method: ${method}`), { code: 1 });
    return r;
  },
});
const review = (w: World, input: any, deps: any = {}) => runShotReview(engineOf(w), input, { outDir: tmp, ...deps });
const methods = (w: World) => w.log.map((l) => l.method);

// ───────────────────────── [1] カメラ ─────────────────────────
console.log("[1] カメラ（純関数）");
{
  const b = { center: [0, 1, 0] as Vec3, radius: 2 };
  const [hero] = planCameras(b, "hero", 1, 50);
  const d = heroDistance(2, 50);
  assert.ok(Math.abs(d - 2 / Math.tan(0.2 * 50 * D2R)) < 1e-9, "d = r / tan(0.2 × vfov)");
  assert.ok(Math.abs(dist(hero.position, b.center) - d) < 2e-3, `被写体までの距離が d: ${dist(hero.position, b.center)} vs ${d}`);
  assert.equal(hero.position[1], Math.max(lim.capture.heroMinEyeHeight, 1 + lim.capture.heroEyeHeightRadiusFactor * 2), "目の高さ = max(1.6, c.y + 0.25r)");
  const yaw = Math.atan2(hero.position[0] - b.center[0], hero.position[2] - b.center[2]) / D2R;
  assert.ok(Math.abs(yaw - lim.capture.heroYawDeg) < 1e-2, `hero の yaw: ${yaw}`);
  const ang = 2 * Math.atan(b.radius / dist(hero.position, b.center));
  assert.ok(Math.abs(ang / D2R - 0.4 * 50) < 0.05, `被写体の角が縦の画角の 40%: ${ang / D2R}°`);
  assert.deepEqual(planCameras(b, "hero", 4, 50), planCameras(b, "hero", 4, 50), "同じ入力は同じ結果");
  const high = planCameras({ center: [0, 5, 0], radius: 4 }, "hero", 1, 50)[0];
  assert.ok(Math.abs(high.position[1] - 6) < 1e-9, "c.y + 0.25r が 1.6 を超えるときはそちら");
  pass("hero: 距離 d・目の高さ・yaw 35°・角の大きさ 40%");
  const ov = planCameras(b, "overview", 1, 50)[0];
  assert.ok(Math.abs(dist(ov.position, b.center) - d * lim.capture.overviewDistanceFactor) < 2e-3, "overview は d の 1.6 倍");
  const pitch = Math.asin((ov.position[1] - b.center[1]) / dist(ov.position, b.center)) / D2R;
  assert.ok(Math.abs(pitch - lim.capture.overviewPitchDeg) < 0.05, `俯角 60°: ${pitch}`);
  pass("overview: 俯角 60°・距離 1.6d");
  const tt = planCameras(b, "turntable", 8, 50);
  assert.equal(tt.length, 8);
  assert.deepEqual(tt.map((c) => c.yawDeg), [0, 45, 90, 135, 180, 225, 270, 315]);
  pass("turntable: 45° ずつ 8 方向");
  const o = orbitAround([3, 1.6, 4], [0, 1, 0], 15);
  assert.ok(Math.abs(Math.hypot(o[0], o[2]) - 5) < 1e-9 && o[1] === 1.6, "水平距離と高さは保つ");
  const y0 = Math.atan2(3, 4) / D2R, y1 = Math.atan2(o[0], o[2]) / D2R;
  assert.ok(Math.abs(y1 - y0 - 15) < 1e-9, `yaw が +15° 動く: ${y1 - y0}`);
  pass("orbitAround: 水平距離と高さを保って yaw だけ回る");
}

// ───────────────────────── [2] 遮蔽 ─────────────────────────
console.log("[2] 遮蔽の回避");
{
  const cam = { position: [5.7, 1.6, 8.1] as Vec3, target: [0, 1, 0] as Vec3 };
  const yawOf = (p: Vec3) => (Math.atan2(p[0], p[2]) / D2R + 360) % 360;
  const base = yawOf(cam.position);
  const ids = new Set([7, 8]);
  // 元の yaw が塞がれていて、+15° は空いている
  const w1 = makeWorld({ blockedYaws: (y) => Math.abs(((y - base + 540) % 360) - 180) < 5 });
  const r1 = await avoidOcclusion(engineOf(w1), cam, ids, 2);
  assert.equal(r1.shiftedDeg, 15); assert.equal(r1.occluded, false);
  assert.ok(Math.abs(yawOf(r1.position) - base - 15) < 0.1);
  // +15 と -15 が塞がれていれば +30 / -30 の順（最大 4 回）
  const w2 = makeWorld({ blockedYaws: (y) => { const d = ((y - base + 540) % 360) - 180; return Math.abs(d) < 20; } });
  const r2 = await avoidOcclusion(engineOf(w2), cam, ids, 2);
  assert.equal(r2.shiftedDeg, 30);
  // 全部塞がれている
  const w3 = makeWorld({ blockedYaws: () => true });
  const r3 = await avoidOcclusion(engineOf(w3), cam, ids, 2);
  assert.equal(r3.occluded, true); assert.deepEqual(r3.position, cam.position);
  assert.equal(w3.log.filter((l) => l.method === "raycast_precise").length, 1 + lim.capture.occlusionMaxTries, "試行は元 + 最大 4 回");
  // 被写体自身に当たるのは遮蔽ではない / シーン全体は調べない
  const r4 = await avoidOcclusion(engineOf(makeWorld()), cam, ids, 2);
  assert.equal(r4.shiftedDeg, 0);
  const w5 = makeWorld();
  assert.equal((await avoidOcclusion(engineOf(w5), cam, null, 2)).shiftedDeg, 0);
  assert.equal(w5.log.length, 0, "scene は光線を飛ばさない");
  pass("pick の光線で手前の別エンティティを検出 → yaw を ±15° ずつ最大 4 回ずらす");
}

// ───────────────────────── [3] detail ─────────────────────────
console.log("[3] detail の寄り");
{
  const b = { center: [0, 1, 0] as Vec3, radius: 2 };
  const hero = planCameras(b, "hero", 1, 50)[0];
  const regions = makeWorld().regions;
  const ds = planDetailViews(hero, b, regions);
  assert.deepEqual(ds.map((d) => d.name), ["detail_1_bottom", "detail_2_right", "detail_3_top"], "texture の低い順・空の領域は除く");
  for (const d of ds) assert.ok(dist(d.position, d.target) < dist(hero.position, b.center) * 0.6, "hero より寄っている");
  assert.ok(ds[0].target[1] < b.center[1], "bottom は被写体の下側");
  pass("texture（lumaStd）の低い領域の上位 3 か所へ寄る");
}

// ───────────────────────── [4] レビュー本体 ─────────────────────────
console.log("[4] レビュー本体");
{
  const w = makeWorld();
  const out = await review(w, { target: "Boss" });
  const s = out.structured;
  assert.equal(s.views.length, 4);
  assert.deepEqual(s.issues, [], `正常は 0 件: ${JSON.stringify(s.issues)}`);
  assert.deepEqual(s.summary, { blocking: 0, major: 0, minor: 0 });
  assert.equal(s.imageTokens, 56 * 31, "1568x868 = 56x31 パッチ = 1,736 トークン（1,800 以下）");
  assert.ok(s.imageTokens <= lim.sheet.standardImageTokens);
  assert.equal(out.images.length, 1);
  assert.equal(out.images[0].mimeType, "image/jpeg");
  assert.ok(s.payloadBytes >= Math.ceil(out.images[0].data.length / 3) * 4, "payloadBytes は inline の画像（base64）を含む");
  assert.ok(s.payloadBytes <= lim.sheet.payloadBudgetBytes, `450KB 以下: ${s.payloadBytes}`);
  assert.ok(methods(w).includes("image_encode"), "JPEG 化はエンジンの image_encode");
  const enc = w.log.find((l) => l.method === "image_encode")!.params;
  assert.equal(enc.format, "jpeg"); assert.equal(enc.maxEdge, "std");
  for (const v of s.views) {
    assert.ok(fs.existsSync(v.file), "原寸の各視点は file にある");
    assert.ok(v.metrics.exposure && v.metrics.color && v.metrics.contrast && v.metrics.temporal && v.metrics.target);
    assert.equal(v.metrics.temporal.frames, lim.capture.temporalFrames);
  }
  pass("4 視点・正常は 0 件・シート 1 枚の JPEG・画像トークン 1,736・450KB 以下");
  // 撮影の手順
  const seq = methods(w);
  const iShot = seq.indexOf("screenshot_final");
  assert.equal(seq[iShot - 1], "step_frames", "各視点は step_frames の後に撮る");
  const first = w.log.find((l) => l.method === "screenshot_final")!.params;
  assert.equal(first.deterministic, true); assert.equal(first.format, "png"); assert.equal(first.gizmos, false);
  const tShots = w.log.filter((l) => l.method === "screenshot_final" && l.params.maxEdge === lim.capture.temporalMaxEdge);
  assert.equal(tShots.length, 4 * lim.capture.temporalFrames);
  assert.equal(w.log.filter((l) => l.method === "set_editor_camera").at(-1)!.params.release, true, "カメラは撮影の最後に解放する");
  assert.ok(w.log.some((l) => l.method === "set_editor_camera" && l.params.yawDeg === 10), "元のカメラへ戻す");
  pass("撮影: step_frames{8} → screenshot_final{deterministic, png}、時間の連写、カメラは元へ戻す");

  const hi = await review(makeWorld(), { target: "Boss", detail: "high" });
  assert.equal(hi.structured.imageTokens, 92 * 52);
  pass("detail:high は 2576x1456（92x52 パッチ）");

  // 決定論: 同じ入力 2 回で structuredContent の JSON がバイト一致
  const a = await review(makeWorld(), { target: "Boss" });
  const b = await review(makeWorld(), { target: "Boss" });
  assert.equal(JSON.stringify(a.structured), JSON.stringify(b.structured));
  assert.ok(Buffer.compare(a.images[0].data, b.images[0].data) === 0);
  pass("決定論: 同じ入力 2 回で structuredContent の JSON がバイト一致");

  // オフライン（image_encode が無い）: PNG のまま返し、payloadBytes は記録だけ
  const off = await review(makeWorld({ encode: false }), { target: "Boss" });
  assert.equal(off.images[0].mimeType, "image/png");
  assert.ok(off.structured.notes?.some((n) => /image_encode/.test(n)));
  assert.ok(off.structured.payloadBytes > 0);
  pass("エンジンが無い / image_encode が無いときは PNG のまま（記録だけ）");

  // returnImages
  const none = await review(makeWorld(), { target: "Boss", returnImages: "none" });
  assert.equal(none.images.length, 0);
  assert.equal(none.structured.imageTokens, 0);
  const views = await review(makeWorld(), { target: "Boss", returnImages: "views", views: 2 });
  assert.equal(views.images.length, 2);
  for (const im of views.images) assert.ok(im.mimeType === "image/jpeg", "views も縮小 JPEG（原寸 PNG を inline で返さない）");
  pass("returnImages: none / views（縮小 JPEG。原寸 PNG は inline にしない）");

  // 時間の指標
  const calm = await review(makeWorld(), { target: "Boss", views: 1 });
  assert.ok(!calm.structured.issues.some((i) => i.code === "TEMPORAL_SHIMMER"), "既定のシーンでは TEMPORAL_SHIMMER が出ない");
  const shim = await review(makeWorld({ noisy: true }), { target: "Boss", views: 1 });
  assert.ok(shim.structured.issues.some((i) => i.code === "TEMPORAL_SHIMMER"), "時間蓄積を切った（ノイズの）シーンでは出る");
  const t0 = await review(makeWorld({ noisy: true }), { target: "Boss", views: 1, temporalFrames: 0 });
  assert.equal(t0.structured.views[0].metrics.temporal, undefined, "temporalFrames:0 は時間の指標を省く");
  pass("TEMPORAL_SHIMMER: ノイズのシーンで出て、既定のシーンでは出ない（temporalFrames:0 で省ける）");

  // detail プリセット
  const wd = makeWorld();
  const det = await review(wd, { target: "Boss", preset: "detail", temporalFrames: 0 });
  assert.deepEqual(det.structured.views.map((v) => v.name), ["hero_1", "detail_1_bottom", "detail_2_right", "detail_3_top"]);
  pass("detail: hero 1 枚 + 寄り 3 枚");

  // 比較（基準が無いときは skipped）
  const cmp = await review(makeWorld(), { target: "Boss", views: 1, compareTo: "baseline", baselineId: "x", temporalFrames: 0 });
  assert.equal((cmp.structured.views[0].compare as any).status, "skipped");
  pass("compareTo: 基準画像が無ければ skipped（理由つき）");
}

// ───────────────────────── [5] 閉じたループ ─────────────────────────
console.log("[5] 閉じたループ");
{
  const w = makeWorld({ gain: 4 });   // +2EV
  const r1 = await review(w, { target: "Boss", views: 1, temporalFrames: 0 });
  const over = r1.structured.issues.find((i) => i.code === "OVEREXPOSED");
  assert.ok(over, `OVEREXPOSED が出る: ${JSON.stringify(r1.structured.issues)}`);
  assert.ok(over!.fix && over!.fix.tool === "dx12_set_post_process");
  // fix をそのまま呼ぶ（dx12_call 相当 = エンジンの method 名へ）
  await engineOf(w).call(over!.fix!.tool.replace(/^dx12_/, ""), over!.fix!.args);
  const r2 = await review(w, { target: "Boss", views: 1, temporalFrames: 0 });
  assert.ok(!r2.structured.issues.some((i) => i.code === "OVEREXPOSED"), `再レビューで issue が消える: ${JSON.stringify(r2.structured.issues)}`);
  assert.deepEqual(r2.structured.issues, []);
  pass("+2EV → OVEREXPOSED と fix → fix を呼ぶ → 再レビューで issue が消える");
}

// ───────────────────────── [6] autoFix ─────────────────────────
console.log("[6] autoFix");
{
  const w = makeWorld({ gain: 4 });
  const out = await review(w, { target: "Boss", views: 1, temporalFrames: 0, autoFix: true }, { paramKeys: (t: string) => (t === "dx12_set_post_process" ? ["exposure", "exposureOn"] : undefined) });
  const a = out.structured.autoFix!;
  assert.equal(a.rerun, true); assert.equal(a.applied.length, 1);
  assert.ok(!out.structured.issues.some((i) => i.code === "OVEREXPOSED"), "撮り直した結果では消えている");
  const ms = methods(w);
  const writes = ms.filter((m) => /^(set_|create_|delete_|spawn_|rename_|add_|remove_|apply_)/.test(m) && m !== "set_editor_camera");
  assert.deepEqual(writes, ["set_post_process"], `シーンのエンティティは変えない（書いたのはポストだけ）: ${writes}`);
  const i0 = ms.indexOf("transaction_begin"), i1 = ms.indexOf("set_post_process"), i2 = ms.indexOf("transaction_commit");
  assert.ok(i0 >= 0 && i0 < i1 && i1 < i2, "MCP のトランザクションの中で当てる（Undo 1 回）");
  assert.equal(ms.filter((m) => m === "transaction_begin").length, 1);
  pass("autoFix: トランザクション内でポストだけ変え、1 回だけ撮り直す");
  // 宣言に無い引数の fix は当てない
  const w2 = makeWorld({ gain: 4 });
  const o2 = await review(w2, { target: "Boss", views: 1, temporalFrames: 0, autoFix: true }, { paramKeys: () => ["enabled"] });
  assert.equal(o2.structured.autoFix!.rerun, false);
  assert.ok(!methods(w2).includes("set_post_process"));
  pass("fix の引数が宣言の部分集合でなければ当てない");
  // autoFix:false は何も書かない
  const w3 = makeWorld({ gain: 4 });
  await review(w3, { target: "Boss", views: 1, temporalFrames: 0 });
  assert.ok(!methods(w3).includes("set_post_process") && !methods(w3).includes("transaction_begin"));
  pass("既定（autoFix:false）は何も書かない");
}

// ───────────────────────── [6b] 返り値の形 ─────────────────────────
console.log("[6b] 返り値の形（content / resource_link / structuredContent）");
{
  const out = await review(makeWorld(), { target: "Boss", views: 2, temporalFrames: 0 });
  const res = buildResult(out) as any;
  assert.equal(res.content.filter((c: any) => c.type === "image").length, 1, "inline の画像はシート 1 枚だけ");
  assert.ok(res.content.every((c: any) => c.type !== "image" || c.mimeType === "image/jpeg"), "原寸の PNG を inline で返さない");
  const links = res.content.filter((c: any) => c.type === "resource_link");
  assert.equal(links.length, 2);
  for (const l of links) assert.ok(l.uri.startsWith("file://") && l.annotations.audience.length === 1 && l.annotations.audience[0] === "user");
  assert.deepEqual(Object.keys(res.structuredContent).sort(), ["imageTokens", "issues", "payloadBytes", "summary", "views"]);
  assert.equal(JSON.stringify(res.structuredContent), JSON.stringify(out.structured));
  const sheetB64 = res.content.find((c: any) => c.type === "image").data.length;
  assert.ok(sheetB64 < lim.sheet.payloadBudgetBytes);
  pass("content=[シート 1 枚(JPEG), text, resource_link ×視点(audience:user)] / structuredContent={views, issues, summary, payloadBytes, imageTokens}");
}

// ───────────────────────── [7] stdio ─────────────────────────
console.log("[7] stdio: 長尾の登録・dx12_call・review:true のフック");
{
  const w = makeWorld();
  const eng = await startFakeEngine((m, p) => handle(w, m, p));
  const mcp = new McpStdio({ enginePort: eng.port, jevUrl: "http://127.0.0.1:9/none", key: "", env: { TMPDIR: tmp, TEMP: tmp, TMP: tmp } });
  try {
    await mcp.init();
    const names = (await mcp.listTools()).result.tools.map((t: any) => t.name);
    assert.ok(!names.includes("dx12_shot_review"), "tools/list には出ない（長尾）");
    const res = await mcp.call("dx12_call", { name: "dx12_shot_review", args: { target: "Boss", views: 2, temporalFrames: 0 } }, 60000);
    const r = res.result;
    assert.ok(!r.isError, JSON.stringify(r).slice(0, 400));
    assert.equal(r.content.filter((c: any) => c.type === "image").length, 1);
    const env = JSON.parse(r.content.filter((c: any) => c.type === "text").at(-1).text);
    assert.equal(env.ok, true);
    assert.equal(env.result.views.length, 2);
    assert.deepEqual(env.result.issues, []);
    assert.ok(env.result.imageTokens <= lim.sheet.standardImageTokens && env.result.payloadBytes > 0);
    const bad = await mcp.call("dx12_call", { name: "dx12_shot_review", args: { target: "Boss", bogus: 1 } });
    assert.ok(bad.result.isError || /bogus/.test(JSON.stringify(bad)), "未知の引数は構造化エラー");
    pass("dx12_shot_review は dx12_call で動き、画像 1 枚 + issue / fix 付きの JSON の text");

    const n0 = w.log.length;
    const lp = await mcp.call("dx12_apply_lighting_preset", { preset: "day" }, 30000);
    assert.equal(w.log.slice(n0).filter((l) => l.method === "screenshot_final").length, 0, "review を付けなければ撮らない（旧の返り値の形は不変）");
    assert.ok(!JSON.stringify(lp).includes("\"review\""));
    w.log.length = 0;
    const lr = await mcp.call("dx12_apply_lighting_preset", { preset: "day", review: true }, 60000);
    const text = lr.result.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
    assert.ok(/"review"/.test(text), `review が付く: ${text.slice(0, 300)}`);
    assert.equal(lr.result.content.filter((c: any) => c.type === "image").length, 1, "ミニレビューの画像は 1 枚");
    const shots = w.log.filter((l) => l.method === "screenshot_final");
    assert.equal(shots.length, 1, "hero 1 視点・時間の連写なし");
    assert.equal(shots[0].params.maxEdge, lim.capture.mini.maxEdge, "長辺 768px");
    pass("review:true のフック: hero 1 視点・長辺 768px・連写なしのミニレビューが付く");
  } finally { mcp.kill(); eng.server.close(); }
}

console.log(`\nOK: shotReview ${passed} 項目すべて通過`);
process.exit(0);
