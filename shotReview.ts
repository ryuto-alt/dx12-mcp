// 視覚レビューの段取り（DN1）。被写体の bounds からカメラを決め、各視点を撮り、指標 → issue → シート 1 枚にして返す。
//   カメラの決め方は純関数（planCameras / planDetailViews / orbitAround）でテストで固定する。数値は reviewRules.limits.json。
//   エンジンへは EngineLike（call だけ）経由なので、テストでは偽エンジンを差し込める。
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import { buildContactSheet, diffRatioPercent, resizeArea } from "./contactSheet.ts";
import { perceptionFacts } from "./perceive.ts";
import { stillMetrics, targetMetrics, temporalMetrics, type Rgba } from "./shotMetrics.ts";
import {
  evaluateRules, isAutoFixable, mergeAutoFixes, loadReviewLimits, summarize,
  type Issue, type ReviewLimits, type ReviewState,
} from "./reviewRules.ts";

export type EngineLike = { call(method: string, params?: any, opts?: { timeout?: number }): Promise<any> };
export type Vec3 = [number, number, number];

export type ReviewInput = {
  target: number | string | { group: (number | string)[] };
  preset?: "hero" | "overview" | "detail" | "turntable";
  views?: number;
  temporalFrames?: number;
  vfxSeek?: number;
  compareTo?: "baseline" | "pt";
  baselineId?: string;
  detail?: "standard" | "high";
  returnImages?: "sheet" | "views" | "none";
  autoFix?: boolean;
  /** 内部用（自動のフックのミニレビュー）。各視点の長辺の上限 px。 */
  maxEdge?: number;
};

export type Bounds = { center: Vec3; radius: number };
export type CameraPlan = { name: string; position: Vec3; target: Vec3; yawDeg: number; fovDeg: number };

const D2R = Math.PI / 180;
const round4 = (v: number) => Math.round(v * 1e4) / 1e4;
const r3 = (v: Vec3): Vec3 => [round4(v[0]), round4(v[1]), round4(v[2])];

// ───────────────────────── カメラ（純関数） ─────────────────────────

/** 被写体の角の大きさが縦の画角の fillFraction になる距離。 */
export function heroDistance(radius: number, vfovDeg: number, lim: ReviewLimits = loadReviewLimits()): number {
  const half = (lim.capture.heroFillVerticalFraction / 2) * vfovDeg * D2R;
  return radius / Math.tan(half);
}

/** 目の高さ = max(下限, c.y + 係数 × r)。 */
export function heroEyeHeight(center: Vec3, radius: number, lim: ReviewLimits = loadReviewLimits()): number {
  return Math.max(lim.capture.heroMinEyeHeight, center[1] + lim.capture.heroEyeHeightRadiusFactor * radius);
}

/** 被写体の中心まわりを yaw だけ回した位置（高さと水平距離は固定）。 */
export function orbitAround(position: Vec3, center: Vec3, deltaYawDeg: number): Vec3 {
  const dx = position[0] - center[0], dz = position[2] - center[2];
  const c = Math.cos(deltaYawDeg * D2R), s = Math.sin(deltaYawDeg * D2R);
  // yaw は +Z を 0°、+X を 90° とする向き（position = c + h·(sin yaw, ·, cos yaw)）。yaw を増やす = この式の回転。
  return [center[0] + dx * c + dz * s, position[1], center[2] - dx * s + dz * c];
}

export function planCameras(
  b: Bounds, preset: "hero" | "overview" | "turntable", views: number, vfovDeg: number, lim: ReviewLimits = loadReviewLimits(),
): CameraPlan[] {
  const cap = lim.capture;
  const r = Math.max(b.radius, cap.minRadius);
  const d = heroDistance(r, vfovDeg, lim);
  const out: CameraPlan[] = [];
  for (let i = 0; i < views; i++) {
    let yaw: number, pos: Vec3;
    if (preset === "turntable") yaw = i * cap.turntableYawStepDeg;
    else yaw = cap.heroYawDeg + (i * 360) / views;
    const s = Math.sin(yaw * D2R), c = Math.cos(yaw * D2R);
    if (preset === "overview") {
      const dist = d * cap.overviewDistanceFactor, p = cap.overviewPitchDeg * D2R;
      pos = [b.center[0] + dist * Math.cos(p) * s, b.center[1] + dist * Math.sin(p), b.center[2] + dist * Math.cos(p) * c];
    } else {
      const eye = heroEyeHeight(b.center, r, lim);
      const dy = eye - b.center[1];
      const h = Math.sqrt(Math.max(d * d - dy * dy, (0.25 * d) ** 2));
      pos = [b.center[0] + h * s, eye, b.center[2] + h * c];
    }
    out.push({ name: `${preset}_${i + 1}`, position: r3(pos), target: r3(b.center), yawDeg: round4(yaw), fovDeg: vfovDeg });
  }
  return out;
}

export type RegionRaw = { empty: number; lumaStd: number };
export type Regions = { top: RegionRaw; bottom: RegionRaw; left: RegionRaw; right: RegionRaw };

/**
 * detail: 1 枚目（hero）を perceive に掛けた上下左右の領域のうち、texture（lumaStd）の低い（何も描かれていない領域は除く）上位から、
 * その方向の被写体の側面へ寄る。画面の左右 = カメラの右、上下 = 上。
 */
export function planDetailViews(hero: CameraPlan, b: Bounds, regions: Regions, lim: ReviewLimits = loadReviewLimits()): CameraPlan[] {
  const cap = lim.capture;
  const r = Math.max(b.radius, cap.minRadius);
  const fwd = norm([b.center[0] - hero.position[0], b.center[1] - hero.position[1], b.center[2] - hero.position[2]]);
  const right = norm(cross(fwd, [0, 1, 0]));
  const up = norm(cross(right, fwd));
  const dir: Record<keyof Regions, Vec3> = { top: up, bottom: neg(up), left: neg(right), right };
  const ranked = (Object.keys(regions) as (keyof Regions)[])
    .filter((k) => regions[k].empty < cap.detailEmptyMax)
    .sort((a, c) => regions[a].lumaStd - regions[c].lumaStd || (a < c ? -1 : 1))
    .slice(0, cap.detailViews);
  const dist = d3(hero.position, b.center) * cap.detailDistanceFactor;
  return ranked.map((k, i) => {
    const t: Vec3 = [
      b.center[0] + dir[k][0] * r * cap.detailOffsetRadiusFactor,
      b.center[1] + dir[k][1] * r * cap.detailOffsetRadiusFactor,
      b.center[2] + dir[k][2] * r * cap.detailOffsetRadiusFactor,
    ];
    const pos: Vec3 = [t[0] - fwd[0] * dist, t[1] - fwd[1] * dist, t[2] - fwd[2] * dist];
    return { name: `detail_${i + 1}_${k}`, position: r3(pos), target: r3(t), yawDeg: hero.yawDeg, fovDeg: hero.fovDeg };
  });
}
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: Vec3): Vec3 => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const neg = (a: Vec3): Vec3 => [-a[0], -a[1], -a[2]];
const d3 = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

// ───────────────────────── 被写体の解決 ─────────────────────────

export type ResolvedTarget = {
  bounds: Bounds;
  /** perceive に渡す名前（scene は無し）。 */
  names: string[];
  /** 被写体とその子孫の entityId（遮蔽の判定用。scene は null）。 */
  ids: Set<number> | null;
  isVfx: boolean;
};

const bbCenterRadius = (min: Vec3, max: Vec3): Bounds => ({
  center: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2],
  radius: Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2,
});

export function collectIds(node: any, out: Set<number>) {
  if (!node || typeof node !== "object") return;
  const id = node.entityId ?? node.id;
  if (typeof id === "number") out.add(id);
  for (const c of node.children ?? []) collectIds(c, out);
}

export async function resolveTarget(eng: EngineLike, target: ReviewInput["target"], lim: ReviewLimits = loadReviewLimits()): Promise<ResolvedTarget> {
  const ref = (t: number | string) => (typeof t === "number" ? { entity: t } : { name: t });
  let mins: Vec3[] = [], maxs: Vec3[] = [];
  const take = (b: any) => { if (b?.hasMesh !== false && Array.isArray(b?.min) && Array.isArray(b?.max)) { mins.push(b.min); maxs.push(b.max); } };
  const names: string[] = [];
  let ids: Set<number> | null = new Set();
  let isVfx = false;
  const items = target === "scene" ? null : typeof target === "object" ? target.group : [target];
  if (items === null) {
    ids = null;
    const h = await eng.call("get_hierarchy", { maxDepth: 0, limit: lim.capture.sceneBoundsMaxRoots * 4 });
    const roots: any[] = h?.roots ?? h?.nodes ?? h?.hierarchy ?? (Array.isArray(h) ? h : []);
    for (const n of roots.slice(0, lim.capture.sceneBoundsMaxRoots)) {
      const id = n.entityId ?? n.id;
      if (typeof id !== "number") continue;
      take(await eng.call("get_bounds", { entity: id, includeChildren: true }).catch(() => null));
    }
  } else {
    for (const t of items) {
      take(await eng.call("get_bounds", { ...ref(t), includeChildren: true }));
      const info = await eng.call("get_entity", ref(t)).catch(() => null);
      const nm = info?.name ?? (typeof t === "string" ? t : undefined);
      if (nm) names.push(nm);
      if (info?.particleEmitter) isVfx = true;
      const hier = await eng.call("get_hierarchy", { root: typeof t === "number" ? t : (info?.entityId ?? t) }).catch(() => null);
      const sub = new Set<number>();
      for (const root of hier?.roots ?? hier?.nodes ?? (hier ? [hier] : [])) collectIds(root, sub);
      if (typeof info?.entityId === "number") sub.add(info.entityId);
      if (typeof t === "number") sub.add(t);
      sub.forEach((x) => ids!.add(x));
    }
  }
  if (mins.length === 0) throw new Error("被写体の大きさ（bounds）が取れなかった。メッシュを持つエンティティか、メッシュのあるシーンを指定すること");
  const min: Vec3 = [Math.min(...mins.map((m) => m[0])), Math.min(...mins.map((m) => m[1])), Math.min(...mins.map((m) => m[2]))];
  const max: Vec3 = [Math.max(...maxs.map((m) => m[0])), Math.max(...maxs.map((m) => m[1])), Math.max(...maxs.map((m) => m[2]))];
  const b = bbCenterRadius(min, max);
  if (isVfx) b.radius = Math.max(b.radius, lim.capture.vfxMinRadius);
  return { bounds: b, names, ids, isVfx };
}

// ───────────────────────── 遮蔽の回避（BUG-39 の 3 つ目。vfx_preview も使う） ─────────────────────────

/**
 * カメラから被写体の中心へ光線を飛ばし、被写体の手前に被写体以外のエンティティがあれば、yaw を ±step ずつ最大 N 回ずらす。
 * 戻り値の occluded:true は、全部の候補が遮られていて元の位置のまま返したという意味。
 */
export async function avoidOcclusion(
  eng: EngineLike, cam: { position: Vec3; target: Vec3 }, targetIds: Set<number> | null, radius: number, lim: ReviewLimits = loadReviewLimits(),
): Promise<{ position: Vec3; shiftedDeg: number; occluded: boolean }> {
  if (targetIds === null) return { position: cam.position, shiftedDeg: 0, occluded: false };
  const cap = lim.capture;
  const blocked = async (pos: Vec3): Promise<boolean> => {
    const dir = norm([cam.target[0] - pos[0], cam.target[1] - pos[1], cam.target[2] - pos[2]]);
    const dist = d3(pos, cam.target);
    const res = await eng.call("raycast_precise", { origin: pos, direction: dir, maxDistance: dist, all: false }).catch(() => null);
    const hit = res?.hits?.[0];
    if (!hit) return false;
    if (typeof hit.entityId === "number" && targetIds.has(hit.entityId)) return false;
    // 被写体の表面（中心から半径ぶん手前）より手前にあるものだけが遮蔽物。
    return typeof hit.distance === "number" && hit.distance < dist - radius - cap.occlusionRayMargin;
  };
  if (!(await blocked(cam.position))) return { position: cam.position, shiftedDeg: 0, occluded: false };
  for (let k = 1; k <= cap.occlusionMaxTries; k++) {
    const mag = Math.ceil(k / 2) * cap.occlusionYawStepDeg;
    const delta = k % 2 === 1 ? mag : -mag;
    const p = r3(orbitAround(cam.position, cam.target, delta));
    if (!(await blocked(p))) return { position: p, shiftedDeg: delta, occluded: false };
  }
  return { position: cam.position, shiftedDeg: 0, occluded: true };
}

// ───────────────────────── 撮影と測定 ─────────────────────────

export type ViewResult = {
  name: string;
  camera: { position: Vec3; target: Vec3; fovDeg: number; shiftedYawDeg?: number; occluded?: boolean };
  metrics: Record<string, any>;
  file: string;
  compare?: Record<string, unknown>;
  /** perceive の言葉の facts（perceptionFacts）。数値は含まない。 */
  facts?: unknown;
};

export type ReviewResult = {
  views: ViewResult[];
  issues: Issue[];
  summary: { blocking: number; major: number; minor: number };
  payloadBytes: number;
  imageTokens: number;
  autoFix?: { applied: { tool: string; args: Record<string, unknown> }[]; rerun: boolean; before: { blocking: number; major: number; minor: number }; note?: string };
  notes?: string[];
  facts?: unknown;
};

export type ReviewOutput = {
  structured: ReviewResult;
  /** シート（またはビュー）の画像。inline で返す。mime は jpeg（エンコードできなければ png）。 */
  images: { data: Buffer; mimeType: string; name: string }[];
  elapsedMs: number;
};

export type ReviewDeps = {
  /** fix の tool が宣言している引数キー（TOOL_PARAM_KEYS）。autoFix の検査に使う。 */
  paramKeys?: (tool: string) => string[] | undefined;
  /** 出力先のルート（テスト用）。既定は os.tmpdir()。 */
  outDir?: string;
  repoDir?: string;
  limits?: ReviewLimits;
};

const readPng = (file: string): PNG => PNG.sync.read(fs.readFileSync(file));
const asRgba = (p: PNG): Rgba => ({ width: p.width, height: p.height, data: p.data });

async function readState(eng: EngineLike): Promise<ReviewState> {
  const st: ReviewState = {};
  const [pp, taa, ssgi, lights] = await Promise.all([
    eng.call("get_post_process", {}).catch(() => null), eng.call("get_taa", {}).catch(() => null),
    eng.call("get_ssgi", {}).catch(() => null), eng.call("list_lights", { limit: 200 }).catch(() => null),
  ]);
  const p = pp?.postProcess ?? pp?.current ?? pp;
  if (p) {
    if (typeof p.exposureMode === "number") st.exposureMode = p.exposureMode;
    if (typeof p.exposureOn === "boolean") st.exposureOn = p.exposureOn;
    if (typeof p.exposure === "number") st.exposure = p.exposure;
    if (typeof p.evComp === "number") st.evComp = p.evComp;
    if (typeof p.saturation === "number") st.saturation = p.saturation;
    if (typeof p.saturationOn === "boolean") st.saturationOn = p.saturationOn;
  }
  const t = taa?.current ?? taa;
  if (t && typeof t.enabled === "boolean") st.taaEnabled = t.enabled;
  const g = ssgi?.current ?? ssgi;
  if (g) {
    if (typeof g.feedback === "number") st.ssgiFeedback = g.feedback;
    if (typeof g.enabled === "boolean") st.ssgiEnabled = g.enabled;
  }
  const ls: any[] = lights?.lights ?? [];
  if (lights) st.hasFillLight = ls.some((l) => !/dir|sun/i.test(String(l.type ?? l.kind ?? "")));
  return st;
}

const inputKey = (i: ReviewInput) => crypto.createHash("sha1").update(JSON.stringify(i)).digest("hex").slice(0, 12);

export async function runShotReview(eng: EngineLike, input: ReviewInput, deps: ReviewDeps = {}): Promise<ReviewOutput> {
  const t0 = Date.now();
  const lim = deps.limits ?? loadReviewLimits();
  const cap = lim.capture;
  const preset = input.preset ?? "hero";
  const detailMode = input.detail ?? "standard";
  const nTemporal = Math.max(0, Math.min(8, input.temporalFrames ?? cap.temporalFrames));
  const returnImages = input.returnImages ?? "sheet";
  const outRoot = path.join(deps.outDir ?? os.tmpdir(), "dx12_shot_review", inputKey(input));
  fs.mkdirSync(outRoot, { recursive: true });
  const notes: string[] = [];

  const target = await resolveTarget(eng, input.target, lim);
  const state = await readState(eng);
  const cam0 = await eng.call("get_editor_camera", {}).catch(() => null);
  const vfov = typeof cam0?.fovYDeg === "number" ? cam0.fovYDeg : cap.fovDegFallback;
  const defViews = preset === "turntable" ? cap.turntableViews : preset === "detail" ? 1 : cap.viewsDefault;
  const nViews = Math.max(1, Math.min(8, Math.round(input.views ?? defViews)));

  let plans: CameraPlan[] = planCameras(target.bounds, preset === "detail" ? "hero" : preset, nViews, vfov, lim);
  const seek = typeof input.vfxSeek === "number" && target.isVfx;

  const views: ViewResult[] = [];
  let heroRegions: Regions | undefined;
  const pngs: PNG[] = [];
  let savedCam: any = null;
  if (cam0 && cam0.mode !== "Playing" && Array.isArray(cam0.position) && Number.isFinite(cam0.yawDeg) && Number.isFinite(cam0.pitchDeg)) {
    savedCam = { position: cam0.position, yawDeg: cam0.yawDeg, pitchDeg: cam0.pitchDeg };
  }

  const shootView = async (plan: CameraPlan, idx: number): Promise<void> => {
    const av = await avoidOcclusion(eng, plan, target.ids, target.bounds.radius, lim);
    const position = av.position;
    await eng.call("set_editor_camera", { position, target: plan.target });
    if (seek) await eng.call("vfx_seek", { name: target.names[0], t: input.vfxSeek }).catch(() => notes.push("vfx_seek が使えなかった"));
    await eng.call("step_frames", { frames: cap.settleFrames, deterministic: true, hold: true });
    const file = path.join(outRoot, `view_${idx + 1}.png`);
    const shot = await eng.call("screenshot_final", {
      path: file, deterministic: true, gizmos: false, format: "png",
      ...(input.maxEdge ? { maxEdge: input.maxEdge } : {}),
    });
    const got = shot?.files?.png ?? shot?.path ?? file;
    const png = readPng(got);
    pngs.push(png);
    let facts: unknown;
    const m: Record<string, any> = { ...stillMetrics(asRgba(png), lim) };
    delete m.width; delete m.height;
    // 対象（perceive）
    if (target.names.length > 0) {
      const pr = await eng.call("perceive", { camera: "editor", targets: target.names.slice(0, 16) }).catch(() => null);
      const s0 = pr?.targets?.[0];
      if (s0) m.target = targetMetrics(s0, lim.measure.digits);
      if (pr?.scene) { try { facts = perceptionFacts(pr, { top: 2 }); } catch { /* 形が合わなければ言葉は付けない */ } }
      if (idx === 0 && pr?.scene?.regions) heroRegions = pr.scene.regions;
    }
    // 時間（応答を待たずに続けて送る。W1-NB4 の temporal_metrics.mjs と同じ撮り方）
    if (nTemporal >= cap.minTemporalFrames) {
      // エンジンは step_frames / screenshot_final を 1 つずつしか受けない（ModeConflict）ので、1 組ずつ送って待つ。
      const rs: any[] = [];
      for (let k = 0; k < nTemporal; k++) {
        await eng.call("step_frames", { frames: 1, deterministic: true, hold: true });
        rs.push(await eng.call("screenshot_final", { path: path.join(outRoot, `view_${idx + 1}_t${k}.png`), gizmos: false, format: "png", maxEdge: cap.temporalMaxEdge }));
      }
      const frames: Rgba[] = [];
      for (let k = 0; k < nTemporal; k++) {
        const r = rs[k];
        const f = r?.files?.png ?? r?.path ?? path.join(outRoot, `view_${idx + 1}_t${k}.png`);
        frames.push(asRgba(readPng(f)));
        try { fs.rmSync(f, { force: true }); } catch { /* 無視 */ }
      }
      const tm = temporalMetrics(frames, lim);
      m.temporal = { frames: tm.frames, lumaStdMean: tm.lumaStdMean, shimmerRatio: tm.shimmerRatio };
      if (target.isVfx && !seek) m.vfx = { coverageMaxPct: tm.coverageMaxPct };
    }
    const vr: ViewResult = {
      name: plan.name,
      camera: { position, target: plan.target, fovDeg: plan.fovDeg, ...(av.shiftedDeg ? { shiftedYawDeg: av.shiftedDeg } : {}), ...(av.occluded ? { occluded: true } : {}) },
      metrics: m, file: got, ...(facts ? { facts } : {}),
    };
    views.push(vr);
  };

  try {
    if (preset === "detail") {
      await shootView(plans[0], 0);
      const regions = heroRegions;
      const extra = regions ? planDetailViews(plans[0], target.bounds, regions, lim) : [];
      if (!regions) notes.push("perceive の領域が取れなかったので detail は hero 1 枚だけ");
      plans = [plans[0], ...extra];
      for (let i = 1; i < plans.length; i++) await shootView(plans[i], i);
    } else {
      for (let i = 0; i < plans.length; i++) await shootView(plans[i], i);
    }
  } finally {
    await eng.call("step_frames", { frames: 1, deterministic: true, hold: false }).catch(() => {});
    if (savedCam) await eng.call("set_editor_camera", savedCam).catch(() => notes.push("エディタカメラを元へ戻せなかった"));
    await eng.call("set_editor_camera", { release: true }).catch(() => {});
  }

  // 比較（任意）
  if (input.compareTo) await attachCompare(eng, views, input, deps.repoDir, lim);

  // issue
  const issues: Issue[] = [];
  for (const v of views) issues.push(...evaluateRules(v.metrics, v.name, state, lim));

  // 画像（シート or 各視点）
  const high = detailMode === "high";
  const sheetSpec = high ? lim.sheet.high : lim.sheet.standard;
  const images: ReviewOutput["images"] = [];
  let imageTokens = 0;
  if (returnImages !== "none") {
    const cols = Math.min(lim.sheet.maxColumns, pngs.length <= 1 ? 1 : pngs.length <= 4 ? 2 : 4);
    const buffers = pngs.map((p) => PNG.sync.write(p));
    const sheet = buildContactSheet(buffers, {
      patch: lim.sheet.patch, columns: cols, gap: lim.sheet.gap, label: true, names: views.map((v) => v.name),
      sheetWidth: pngs.length === 1 ? undefined : sheetSpec.width, sheetHeight: pngs.length === 1 ? undefined : sheetSpec.height,
      tileWidth: pngs.length === 1 ? Math.min(pngs[0].width, sheetSpec.width) : undefined,
    });
    imageTokens = sheet.patchGrid!.tokens;
    if (returnImages === "sheet") {
      images.push(await encodeJpeg(eng, sheet.sheetPng, path.join(outRoot, "sheet"), lim, high ? "hi" : "std", notes, "sheet"));
    } else {
      for (let i = 0; i < buffers.length; i++) images.push(await encodeJpeg(eng, buffers[i], path.join(outRoot, `inline_${i + 1}`), lim, high ? "hi" : "std", notes, views[i].name, shrinkPng(pngs[i], Math.round(sheetSpec.width / 2))));
      imageTokens = images.length ? views.reduce((a, _v, i) => a + Math.ceil(pngs[i].width / lim.sheet.patch) * Math.ceil(pngs[i].height / lim.sheet.patch), 0) : 0;
    }
  }

  let result: ReviewResult = {
    views, issues, summary: summarize(issues), payloadBytes: 0, imageTokens,
    ...(notes.length ? { notes } : {}),
  };

  // autoFix: blocking かつ表示の設定だけの fix を 1 トランザクションで当て、1 回だけ撮り直す。シーンのエンティティは変えない。
  if (input.autoFix) {
    const fixable = issues.filter((i) => isAutoFixable(i, lim));
    const todo = mergeAutoFixes(fixable, state, lim);
    const ok = todo.filter((f) => {
      const keys = deps.paramKeys?.(f.tool);
      return !keys || Object.keys(f.args).every((k) => keys.includes(k));
    });
    if (ok.length > 0) {
      const applied = await applyFixes(eng, ok);
      const before = result.summary;
      const re = await runShotReview(eng, { ...input, autoFix: false }, deps);
      re.structured.autoFix = { applied: applied.applied, rerun: true, before, ...(applied.note ? { note: applied.note } : {}) };
      finalizePayload(re.structured, re.images);
      return { ...re, elapsedMs: Date.now() - t0 };
    }
    result.autoFix = { applied: [], rerun: false, before: result.summary, note: "自動で当てられる fix（blocking で表示の設定だけ）が無かった" };
  }

  finalizePayload(result, images);
  return { structured: result, images, elapsedMs: Date.now() - t0 };
}

/** 原寸の PNG を inline にしないための縮小（長辺を maxEdge まで。拡大はしない）。 */
function shrinkPng(p: PNG, maxEdge: number): Buffer {
  const f = Math.min(1, maxEdge / Math.max(p.width, p.height));
  return PNG.sync.write(f >= 1 ? p : resizeArea(p, Math.max(1, Math.round(p.width * f)), Math.max(1, Math.round(p.height * f))));
}

/** payloadBytes = inline の画像（base64）+ 本文の JSON。自分自身を含むので 2 回回して収束させる。 */
export function finalizePayload(r: ReviewResult, images: { data: Buffer }[]) {
  const imgBytes = images.reduce((a, i) => a + Math.ceil(i.data.length / 3) * 4, 0);
  for (let k = 0; k < 3; k++) r.payloadBytes = imgBytes + Buffer.byteLength(JSON.stringify(r));
}

async function encodeJpeg(
  eng: EngineLike, png: Buffer, stem: string, lim: ReviewLimits, maxEdge: "std" | "hi", notes: string[], name: string, fallback?: Buffer,
): Promise<{ data: Buffer; mimeType: string; name: string }> {
  const inFile = `${stem}.png`;
  fs.writeFileSync(inFile, png);
  try {
    const r = await eng.call("image_encode", { in: inFile, out: `${stem}.jpg`, format: "jpeg", quality: lim.sheet.jpegQuality, maxEdge }, { timeout: lim.capture.encodeTimeoutMs });
    const outFile = r?.path ?? r?.out ?? `${stem}.jpg`;
    if (fs.existsSync(outFile)) return { data: fs.readFileSync(outFile), mimeType: "image/jpeg", name };
    notes.push("image_encode が JPEG を残さなかったので PNG のまま返した");
  } catch (e: any) {
    notes.push(`image_encode が使えないので PNG のまま返した（${String(e?.message ?? e).slice(0, 80)}）`);
  }
  return { data: fallback ?? png, mimeType: "image/png", name };
}

async function applyFixes(eng: EngineLike, fixes: { tool: string; args: Record<string, unknown> }[]): Promise<{ applied: { tool: string; args: Record<string, unknown> }[]; note?: string }> {
  let tx = false;
  let note: string | undefined;
  try { await eng.call("transaction_begin", { label: "shot_review_autofix" }); tx = true; }
  catch (e: any) { note = `トランザクションを開けなかった（${String(e?.message ?? e).slice(0, 80)}）。個別に当てた（Undo は設定ごと）`; }
  const applied: { tool: string; args: Record<string, unknown> }[] = [];
  try {
    for (const f of fixes) {
      await eng.call(f.tool.replace(/^dx12_/, ""), f.args);
      applied.push(f);
    }
    if (tx) await eng.call("transaction_commit", {});
  } catch (e) {
    if (tx) await eng.call("transaction_rollback", {}).catch(() => {});
    throw e;
  }
  return { applied, ...(note ? { note } : {}) };
}

// ───────────────────────── 比較（任意） ─────────────────────────

async function attachCompare(eng: EngineLike, views: ViewResult[], input: ReviewInput, repoDir: string | undefined, lim: ReviewLimits) {
  const ping = await eng.call("ping", {}).catch(() => null);
  const base = typeof ping?.baseDir === "string" ? ping.baseDir : null;
  const id = (input.baselineId ?? "default").replace(/[^A-Za-z0-9_-]/g, "_");
  const dir = base ? path.join(base, ".dx12", input.compareTo === "pt" ? "review_reference" : "review_baselines", id) : null;
  for (const v of views) {
    const ref = dir ? path.join(dir, `${v.name}.png`) : null;
    if (!ref || !fs.existsSync(ref)) { v.compare = { mode: input.compareTo, status: "skipped", reason: `基準画像が無い（${dir ? `${dir}\\${v.name}.png` : "baseDir が分からない"}）` }; continue; }
    if (input.compareTo === "pt") {
      const { flipMean } = await import("./testing/visualCore.ts");
      const r = flipMean(repoDir ?? path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", ".."), v.file, ref);
      v.compare = { mode: "pt", ...r };
    } else {
      const a = readPng(v.file), b = readPng(ref);
      v.compare = a.width === b.width && a.height === b.height
        ? { mode: "baseline", status: "ok", diffRatioPct: round4(diffRatioPercent(a, b, lim.measure.compareThreshold)) }
        : { mode: "baseline", status: "skipped", reason: `大きさが違う（${a.width}x${a.height} と ${b.width}x${b.height}）` };
    }
  }
}
