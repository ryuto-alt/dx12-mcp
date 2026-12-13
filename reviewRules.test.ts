/**
 * reviewRules（指標 → issue）のテスト。pngjs の合成画像で、期待する issue code が出て、正常では 0 件であること。
 * fix の tool が TOOL_PARAM_KEYS に実在し、args のキーが宣言の部分集合であること。閾値は reviewRules.limits.json だけにあること。
 * 実行: node reviewRules.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "./toolset/all.ts";
import { TOOL_PARAM_KEYS } from "./toolset/core.ts";
import { evaluateRules, exposureShiftArgs, isAutoFixable, mergeAutoFixes, loadReviewLimits, summarize, type ReviewState } from "./reviewRules.ts";
import { stillMetrics, temporalMetrics } from "./shotMetrics.ts";
import { castImage, crushedImage, noisyFrames, normalImage, stableFrames } from "./reviewFixtures.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
let passed = 0;
const pass = (label: string) => { passed++; console.log(`  OK  ${label}`); };
const codes = (m: Record<string, any>, st: ReviewState = {}) => evaluateRules(m, "hero_1", st).map((i) => i.code).sort();
const still = (img: any) => ({ ...stillMetrics(img) } as Record<string, any>);

console.log("[1] 正常は 0 件、異常は期待する code");
{
  assert.deepEqual(codes(still(normalImage())), [], "正常な絵は issue 0 件");
  pass("正常: issue 0 件");
  const over = evaluateRules(still(normalImage(128, 128, 4)), "hero_1", { exposureMode: 0, exposure: 1 });
  const o = over.find((i) => i.code === "OVEREXPOSED");
  assert.ok(o, "+2EV は OVEREXPOSED");
  assert.equal(o!.severity, "blocking");
  assert.equal(o!.evidence.metric, "exposure.deltaEv");
  assert.equal(o!.fix?.tool, "dx12_set_post_process");
  assert.ok(Math.abs((o!.fix!.args.exposure as number) - 0.25) < 0.04, `exposure を 2EV 戻す: ${JSON.stringify(o!.fix)}`);
  pass("+2EV: OVEREXPOSED(blocking) と dx12_set_post_process の fix");
  const under = codes(still(normalImage(128, 128, 0.0625)));
  assert.ok(under.includes("UNDEREXPOSED"), `-4EV は UNDEREXPOSED: ${under}`);
  pass("-4EV: UNDEREXPOSED");
  const crushed = codes(still(crushedImage()));
  assert.ok(crushed.includes("CRUSHED_SHADOWS"), `黒つぶれ: ${crushed}`);
  pass("黒つぶれ: CRUSHED_SHADOWS");
  const cast = codes(still(castImage()));
  assert.ok(cast.includes("COLOR_CAST"), `色かぶり: ${cast}`);
  pass("暖色の被り: COLOR_CAST");
  const noisy = evaluateRules({ ...still(normalImage()), temporal: temporalMetrics(noisyFrames(4)) }, "hero_1", {});
  assert.ok(noisy.some((i) => i.code === "TEMPORAL_SHIMMER"), "4 連写のノイズは TEMPORAL_SHIMMER");
  const calm = evaluateRules({ ...still(normalImage()), temporal: temporalMetrics(stableFrames(4)) }, "hero_1", {});
  assert.deepEqual(calm.map((i) => i.code), [], "静止した連写は 0 件");
  pass("4 連写: ノイズは TEMPORAL_SHIMMER / 静止は 0 件");
  const clip = codes({ exposure: { deltaEv: 0, clipRate: 0.3, crushRate: 0 } });
  assert.deepEqual(clip, ["CLIPPED_HIGHLIGHTS"]);
  assert.deepEqual(codes({ color: { chromaP95: 130, castMagnitude: 0 } }), ["OVERSATURATED"]);
  assert.deepEqual(codes({ target: { fullyInView: false, extentMax: 1.4 } }), ["TARGET_OFFSCREEN"]);
  assert.deepEqual(codes({ target: { fullyInView: true, extentMax: 0.02 } }), ["TARGET_TOO_SMALL"]);
  assert.deepEqual(codes({ contrast: { localMedian: 0.001 }, target: { litFacing: 0.1 } }), ["FLAT_LIGHTING"]);
  assert.deepEqual(codes({ contrast: { localMedian: 0.001 } }), [], "litFacing が無ければ FLAT_LIGHTING は出さない");
  assert.deepEqual(codes({ vfx: { coverageMaxPct: 0.1 } }), ["VFX_LOW_COVERAGE"]);
  assert.deepEqual(codes({ vfx: { coverageMaxPct: 5 } }), []);
  pass("白飛び・彩度・対象が視野外・小さい・平坦な光・VFX の被覆");
}

console.log("[2] 閾値は limits.json（vfx_shimmer の値も参照）");
{
  const lim = loadReviewLimits();
  const sh = JSON.parse(fs.readFileSync(path.join(here, "..", "bench", "vfx_shimmer.limits.json"), "utf8"));
  const just = (v: number) => evaluateRules({ temporal: { shimmerRatio: v } }, "v", {});
  assert.equal(just(sh.shimmerRatioMax + 0.001).length, 1, "vfx_shimmer の shimmerRatioMax を超えると出る");
  assert.equal(just(sh.shimmerRatioMax).length, 0, "ちょうどは出ない");
  assert.equal(just(sh.shimmerRatioMax + 0.001)[0].evidence.limit, sh.shimmerRatioMax, "evidence.limit は参照先の値");
  assert.ok(Array.isArray(lim.history) && lim.history.length >= 1 && lim.history[0].date && lim.history[0].reason, "変更履歴が先頭にある");
  assert.ok(/RQ-M11/.test(lim._lock), "固定の注記");
  const edited = JSON.parse(JSON.stringify(lim));
  edited.rules.find((r: any) => r.code === "OVEREXPOSED").above.blocking = 99;
  const none = evaluateRules({ exposure: { deltaEv: 2 } }, "v", {}, edited).find((i) => i.code === "OVEREXPOSED");
  assert.equal(none?.severity, "major", "閾値を JSON で動かすと結果が変わる = TS に数値が無い");
  pass("閾値は JSON だけ（変更履歴つき。vfx_shimmer.limits.json の値は参照）");
  for (const f of ["reviewRules.ts", "shotMetrics.ts", "shotReview.ts"]) {
    const src = fs.readFileSync(path.join(here, f), "utf8").split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
    const bad = src.match(/(?<![\w.])(?:0\.\d*[1-9]\d*|[2-9]\d+\.\d+|\d{3,})(?![\w])/g)?.filter((x) => !["0.2126", "0.7152", "0.0722", "0.2126729", "0.7151522", "0.072175", "0.4124564", "0.3575761", "0.1804375", "0.0193339", "0.119192", "0.9503041", "0.95047", "1.08883", "0.04045", "0.0031308", "0.055", "0.25", "0.5", "0.75", "1000", "300", "100", "255", "256", "1e4", "216", "24389", "116", "500", "200", "180", "360"].includes(x)) ?? [];
    assert.deepEqual(bad, [], `${f} に閾値らしい数値リテラルがある`);
  }
  pass("TS に閾値の数値リテラルが無い（色空間の定数と構造上の定数を除く）");
}

console.log("[3] fix の宛先が実在し、引数が宣言の部分集合");
{
  const states: ReviewState[] = [
    { exposureMode: 0, exposure: 1, saturation: 1, taaEnabled: true, ssgiFeedback: 0, ssgiEnabled: true, hasFillLight: false },
    { exposureMode: 1, evComp: 0, saturation: 1, taaEnabled: false, hasFillLight: false },
    { exposureMode: 2, evComp: 0.5, saturation: 1.2, taaEnabled: true, ssgiFeedback: 0.5, hasFillLight: true },
  ];
  const hits: Record<string, any>[] = [
    { exposure: { deltaEv: 3, clipRate: 0.3, crushRate: 0.9 } }, { exposure: { deltaEv: -4, clipRate: 0, crushRate: 0 } },
    { color: { chromaP95: 130, castMagnitude: 40 } }, { temporal: { shimmerRatio: 0.5, lumaStdMean: 9 } },
    { exposure: { deltaEv: 0, clipRate: 0.3, crushRate: 0.9 } },
  ];
  const seen = new Set<string>();
  for (const st of states) for (const m of hits) for (const i of evaluateRules(m, "v", st)) {
    if (!i.fix) continue;
    const keys = TOOL_PARAM_KEYS.get(i.fix.tool);
    assert.ok(keys, `fix の tool が TOOL_PARAM_KEYS に無い: ${i.fix.tool}`);
    for (const k of Object.keys(i.fix.args)) assert.ok(keys!.includes(k), `${i.fix.tool} に宣言の無い引数 ${k}`);
    seen.add(`${i.code}→${i.fix.tool}`);
  }
  for (const want of ["OVEREXPOSED→dx12_set_post_process", "UNDEREXPOSED→dx12_set_post_process", "CLIPPED_HIGHLIGHTS→dx12_set_post_process", "CRUSHED_SHADOWS→dx12_apply_lighting_preset", "OVERSATURATED→dx12_set_post_process", "TEMPORAL_SHIMMER→dx12_set_taa", "TEMPORAL_SHIMMER→dx12_set_ssgi"]) {
    assert.ok(seen.has(want), `fix が出ていない: ${want}（出た: ${[...seen].join(", ")}）`);
  }
  pass(`${seen.size} 種の fix の宛先と引数キーを TOOL_PARAM_KEYS と突き合わせた`);
  assert.deepEqual(exposureShiftArgs({ exposureMode: 1, evComp: 0.5 }, -1), { evComp: -0.5 });
  assert.deepEqual(exposureShiftArgs({ exposureMode: 0, exposure: 2 }, -1), { exposureOn: true, exposure: 1 });
  pass("露出の補正はモード 0（exposure の乗算）と 1/2（evComp）で引数が違う");
}

console.log("[4] autoFix の対象は表示の設定だけ・blocking だけ");
{
  const mk = (m: Record<string, any>, st: ReviewState = { exposureMode: 0, exposure: 1 }) => evaluateRules(m, "v", st);
  const over = mk({ exposure: { deltaEv: 3 } })[0];
  assert.equal(isAutoFixable(over), true);
  const major = mk({ exposure: { deltaEv: 1.2 } })[0];
  assert.equal(major.severity, "major");
  assert.equal(isAutoFixable(major), false, "major は自動で当てない");
  const crush = mk({ exposure: { crushRate: 0.9 } }).find((i) => i.code === "CRUSHED_SHADOWS")!;
  assert.equal(crush.fix?.tool, "dx12_apply_lighting_preset");
  assert.equal(isAutoFixable(crush), false, "ライティングのプリセットは自動で当てない");
  assert.deepEqual(summarize([over, major, crush]), { blocking: 2, major: 1, minor: 0 });
  pass("blocking かつ post / taa の fix だけ（ライティングのプリセット・ssgi は人の判断）");
}

{
  const lim = loadReviewLimits();
  const both = { exposure: { deltaEv: 2, clipRate: 0.25 } };
  for (const [st, key] of [[{ exposureMode: 0, exposure: 1 }, "exposure"], [{ exposureMode: 1, evComp: 0 }, "evComp"]] as [ReviewState, string][]) {
    const is = evaluateRules(both, "v", st).filter((i) => isAutoFixable(i));
    assert.ok(is.some((i) => i.code === "OVEREXPOSED") && is.some((i) => i.code === "CLIPPED_HIGHLIGHTS"), "両方 blocking");
    const fx = mergeAutoFixes(is, st, lim);
    assert.equal(fx.length, 1, `露出の fix は 1 つに畳む: ${JSON.stringify(fx)}`);
    if (key === "exposure") assert.ok(Math.abs((fx[0].args.exposure as number) - 0.25) < 0.001);
    else assert.ok(Math.abs((fx[0].args.evComp as number) + 2) < 0.001);
  }
  // 複数視点: ΔEV は平均 1 つ
  const st: ReviewState = { exposureMode: 1, evComp: 0 };
  const mv = [...evaluateRules({ exposure: { deltaEv: 2, clipRate: 0.25 } }, "a", st), ...evaluateRules({ exposure: { deltaEv: 3, clipRate: 0.25 } }, "b", st)].filter((i) => isAutoFixable(i));
  const fx2 = mergeAutoFixes(mv, st, lim);
  assert.equal(fx2.length, 1);
  assert.ok(Math.abs((fx2[0].args.evComp as number) + 2.5) < 0.001, JSON.stringify(fx2));
  // CLIPPED だけなら従来のステップ
  const cl = evaluateRules({ exposure: { clipRate: 0.25 } }, "v", st).filter((i) => isAutoFixable(i));
  const fx3 = mergeAutoFixes(cl, st, lim);
  assert.equal(fx3.length, 1);
  assert.ok(Math.abs((fx3[0].args.evComp as number) + lim.fixes.exposureStepEv) < 0.001);
  pass("autoFix: 露出の fix は OVEREXPOSED + CLIPPED_HIGHLIGHTS・複数視点でも 1 つの ΔEV に畳む");
}

console.log(`\nOK: reviewRules ${passed} 項目すべて通過`);
