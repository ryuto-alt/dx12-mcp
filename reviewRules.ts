// 視覚レビューの規則（DN1）。指標（shotMetrics.ts の出力）→ issue。純関数。
// 閾値・補正量は reviewRules.limits.json（出どころ 1 か所）。このファイルには数値を書かない。
//   issue = { code, severity, view, evidence:{metric, value, limit}, fix: {tool, args} | null }
// fix はそのまま dx12_call に渡せるツールと引数。宛先は TOOL_PARAM_KEYS に実在すること（reviewRules.test.ts が検査する）。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const LIMITS_FILE = path.join(here, "reviewRules.limits.json");
const TOOLS_DIR = path.resolve(here, "..");

export type Severity = "blocking" | "major" | "minor";
export const SEVERITY_ORDER: Severity[] = ["minor", "major", "blocking"];

export type Fix = { tool: string; args: Record<string, unknown> };
export type Issue = {
  code: string;
  severity: Severity;
  view: string;
  evidence: { metric: string; value: number | boolean; limit: number | boolean | string };
  fix: Fix | null;
};

type LevelRef = number | { from: string; key: string };
type Levels = Partial<Record<Severity, LevelRef>>;
export type Rule =
  | { code: string; metric: string; above?: Levels; below?: Levels; atMost?: Levels }
  | { code: string; metric: string; is: boolean; severity: Severity }
  | { code: string; severity: Severity; all: { metric: string; below: number }[] };

export type ReviewLimits = {
  measure: Record<string, number>;
  capture: Record<string, any>;
  sheet: Record<string, any>;
  fixes: { exposureStepEv: number; maxCorrectionEv: number; saturationScale: number; ssgiFeedback: number; fillPreset: string };
  autoFix: { allowedTools: string[] };
  rules: Rule[];
  [k: string]: any;
};

let cached: ReviewLimits | null = null;
export function loadReviewLimits(file = LIMITS_FILE): ReviewLimits {
  if (file === LIMITS_FILE && cached) return cached;
  const v = JSON.parse(fs.readFileSync(file, "utf8")) as ReviewLimits;
  if (file === LIMITS_FILE) cached = v;
  return v;
}

const extCache = new Map<string, Record<string, number>>();
function resolveRef(ref: LevelRef): number {
  if (typeof ref === "number") return ref;
  let f = extCache.get(ref.from);
  if (!f) { f = JSON.parse(fs.readFileSync(path.join(TOOLS_DIR, ref.from), "utf8")); extCache.set(ref.from, f!); }
  const v = f![ref.key];
  if (typeof v !== "number") throw new Error(`閾値の参照先が数値でない: ${ref.from}#${ref.key}`);
  return v;
}

export function getMetric(metrics: Record<string, any>, p: string): number | boolean | undefined {
  let cur: any = metrics;
  for (const k of p.split(".")) { if (cur == null) return undefined; cur = cur[k]; }
  return typeof cur === "number" || typeof cur === "boolean" ? cur : undefined;
}

/** fix を組むための現在の設定（取れたものだけ）。 */
export type ReviewState = {
  exposureMode?: number; exposureOn?: boolean; exposure?: number; evComp?: number;
  saturationOn?: boolean; saturation?: number;
  taaEnabled?: boolean; ssgiFeedback?: number; ssgiEnabled?: boolean;
  hasFillLight?: boolean;
};

const round4 = (v: number) => Math.round(v * 1e4) / 1e4;

/** 露出を ev だけ動かす post_process の引数（モードで効く項目が違う）。 */
export function exposureShiftArgs(state: ReviewState, ev: number): Record<string, unknown> {
  if (state.exposureMode === 1 || state.exposureMode === 2) return { evComp: round4((state.evComp ?? 0) + ev) };
  return { exposureOn: true, exposure: round4((state.exposure ?? 1) * Math.pow(2, ev)) };
}

function clampEv(ev: number, lim: ReviewLimits): number {
  const m = lim.fixes.maxCorrectionEv;
  return Math.max(-m, Math.min(m, ev));
}

function buildFix(code: string, metrics: Record<string, any>, state: ReviewState, lim: ReviewLimits): Fix | null {
  const f = lim.fixes;
  switch (code) {
    case "OVEREXPOSED":
    case "UNDEREXPOSED": {
      const d = metrics.exposure?.deltaEv;
      if (typeof d !== "number") return null;
      return { tool: "dx12_set_post_process", args: exposureShiftArgs(state, clampEv(-d, lim)) };
    }
    case "CLIPPED_HIGHLIGHTS":
      return { tool: "dx12_set_post_process", args: exposureShiftArgs(state, -f.exposureStepEv) };
    case "CRUSHED_SHADOWS":
      return state.hasFillLight ? null : { tool: "dx12_apply_lighting_preset", args: { preset: f.fillPreset } };
    case "OVERSATURATED":
      return { tool: "dx12_set_post_process", args: { saturationOn: true, saturation: round4((state.saturation ?? 1) * f.saturationScale) } };
    case "TEMPORAL_SHIMMER":
      if (state.taaEnabled === false) return { tool: "dx12_set_taa", args: { enabled: true } };
      if (state.ssgiEnabled !== false && (state.ssgiFeedback ?? 0) < f.ssgiFeedback) return { tool: "dx12_set_ssgi", args: { feedback: f.ssgiFeedback } };
      return null;
    default:
      return null;   // 色かぶり・カメラ起因・VFX の被覆は人の判断（または宛先の MCP-06 / MCP-07 待ち）
  }
}

/** levels のうち超えた最も重い severity と、そのときの閾値。 */
function pickLevel(value: number, levels: Levels, cmp: (v: number, l: number) => boolean): { severity: Severity; limit: number } | null {
  let hit: { severity: Severity; limit: number } | null = null;
  for (const sev of SEVERITY_ORDER) {
    const ref = levels[sev];
    if (ref === undefined) continue;
    const limit = resolveRef(ref);
    if (cmp(value, limit)) hit = { severity: sev, limit };
  }
  return hit;
}

export function evaluateRules(
  metrics: Record<string, any>, view: string, state: ReviewState = {}, lim: ReviewLimits = loadReviewLimits(),
): Issue[] {
  const found = new Map<string, Issue>();
  const put = (i: Omit<Issue, "fix" | "view">) => {
    const prev = found.get(i.code);
    if (prev && SEVERITY_ORDER.indexOf(prev.severity) >= SEVERITY_ORDER.indexOf(i.severity)) return;
    found.set(i.code, { ...i, view, fix: buildFix(i.code, metrics, state, lim) });
  };
  for (const rule of lim.rules) {
    if ("all" in rule) {
      const vals = rule.all.map((c) => getMetric(metrics, c.metric));
      if (vals.some((v) => typeof v !== "number")) continue;
      if (rule.all.every((c, i) => (vals[i] as number) < c.below)) {
        put({ code: rule.code, severity: rule.severity, evidence: { metric: rule.all[0].metric, value: round4(vals[0] as number), limit: rule.all[0].below } });
      }
      continue;
    }
    const v = getMetric(metrics, rule.metric);
    if (v === undefined) continue;
    if ("is" in rule) {
      if (v === rule.is) put({ code: rule.code, severity: rule.severity, evidence: { metric: rule.metric, value: v, limit: rule.is } });
      continue;
    }
    if (typeof v !== "number") continue;
    const hit =
      rule.above ? pickLevel(v, rule.above, (a, l) => a > l)
      : rule.below ? pickLevel(v, rule.below, (a, l) => a < l)
      : rule.atMost ? pickLevel(v, rule.atMost, (a, l) => a <= l)
      : null;
    if (hit) put({ code: rule.code, severity: hit.severity, evidence: { metric: rule.metric, value: round4(v), limit: hit.limit } });
  }
  return [...found.values()];
}

export function summarize(issues: Issue[]): Record<Severity, number> {
  const s: Record<Severity, number> = { blocking: 0, major: 0, minor: 0 };
  for (const i of issues) s[i.severity]++;
  return s;
}

/** autoFix に使ってよい fix か（表示の設定だけ・blocking だけ）。 */
export function isAutoFixable(i: Issue, lim: ReviewLimits = loadReviewLimits()): boolean {
  return i.severity === "blocking" && !!i.fix && lim.autoFix.allowedTools.includes(i.fix.tool);
}

/**
 * autoFix 用に fix を畳む。露出の fix（OVEREXPOSED / UNDEREXPOSED / CLIPPED_HIGHLIGHTS）は
 * どれも同じ前状態からの絶対値なので、そのまま全部当てると最後の 1 つが勝つ。
 * レビュー全体で 1 つの ΔEV にする: OVER/UNDER があればそれらの ΔEV の平均、無ければ CLIPPED の ΔEV
 * （OVER/UNDER が有る間 CLIPPED は冗長として落とす）。他の fix は JSON が同じものだけ重複を除く。
 */
export function mergeAutoFixes(issues: Issue[], state: ReviewState, lim: ReviewLimits = loadReviewLimits()): Fix[] {
  const isExp = (i: Issue) => i.fix?.tool === "dx12_set_post_process" && ("exposure" in i.fix.args || "evComp" in i.fix.args);
  const deltaOf = (f: Fix): number => {
    if ("evComp" in f.args) return Number(f.args.evComp) - (state.evComp ?? 0);
    return Math.log2(Number(f.args.exposure) / (state.exposure ?? 1));
  };
  const out: Fix[] = [];
  const seen = new Set<string>();
  const push = (f: Fix) => { const k = JSON.stringify(f); if (!seen.has(k)) { seen.add(k); out.push(f); } };
  const exp = issues.filter(isExp);
  if (exp.length > 0) {
    const primary = exp.filter((i) => i.code === "OVEREXPOSED" || i.code === "UNDEREXPOSED");
    const src = primary.length > 0 ? primary : exp;
    const ds = src.map((i) => deltaOf(i.fix!)).filter(Number.isFinite);
    if (ds.length > 0) {
      const d = clampEv(ds.reduce((a, b) => a + b, 0) / ds.length, lim);
      push({ tool: "dx12_set_post_process", args: exposureShiftArgs(state, d) });
    }
  }
  for (const i of issues) if (!isExp(i) && i.fix) push(i.fix);
  return out;
}
