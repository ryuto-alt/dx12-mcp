/**
 * shotMetrics（視覚レビューの指標）のテスト。pngjs で作る合成画像だけ。エンジン不要。
 * 実行: node shotMetrics.test.ts
 */
import assert from "node:assert/strict";
import { stillMetrics, temporalMetrics, targetMetrics, localContrastMedian, downscaleLuma } from "./shotMetrics.ts";
import { castImage, crushedImage, makeImage, noisyFrames, normalImage, stableFrames } from "./reviewFixtures.ts";

let passed = 0;
const pass = (label: string) => { passed++; console.log(`  OK  ${label}`); };

console.log("[1] 露出");
{
  const m = stillMetrics(normalImage());
  assert.ok(Math.abs(m.exposure.deltaEv) < 0.15, `基準の絵の ΔEV が 0 に近い: ${m.exposure.deltaEv}`);
  assert.equal(m.exposure.clipRate, 0);
  assert.equal(m.exposure.crushRate, 0);
  assert.equal(m.exposure.histogram.length, 16);
  assert.ok(Math.abs(m.exposure.histogram.reduce((a, b) => a + b, 0) - 1) < 1e-3, "ヒストグラムの合計が 1");
  pass("基準の絵: ΔEV≈0・クリップ 0・黒つぶれ 0・ヒストグラム 16 ビン");
  const up = stillMetrics(normalImage(128, 128, 4));
  assert.ok(Math.abs(up.exposure.deltaEv - 2) < 0.2, `+2EV の絵の ΔEV ≈ +2: ${up.exposure.deltaEv}`);
  const down = stillMetrics(normalImage(128, 128, 0.25));
  assert.ok(Math.abs(down.exposure.deltaEv + 2) < 0.25, `-2EV の絵の ΔEV ≈ -2: ${down.exposure.deltaEv}`);
  pass("ΔEV は露出の倍率（±2EV）を ±2 前後で返す");
  const clip = stillMetrics(makeImage(64, 64, (_x, _y, odd) => (odd ? [1, 1, 1] : [0.2, 0.2, 0.2])));
  assert.ok(Math.abs(clip.exposure.clipRate - 0.5) < 0.02, `半分が 250 以上: ${clip.exposure.clipRate}`);
  pass("クリップ率: max(R,G,B) >= 250 の割合");
  const cr = stillMetrics(crushedImage());
  assert.equal(cr.exposure.crushRate, 1);
  pass("黒つぶれ率: 線形輝度 < 閾値の割合");
}

console.log("[2] 色");
{
  const n = stillMetrics(normalImage());
  assert.ok(n.color.castMagnitude < 1, `無彩色は色かぶり 0 近辺: ${n.color.castMagnitude}`);
  assert.ok(n.color.chromaMean < 1);
  const c = stillMetrics(castImage());
  assert.ok(c.color.castMagnitude > 12 && c.color.midA > 0 && c.color.midB > 0, `暖色の色かぶり: a=${c.color.midA} b=${c.color.midB}`);
  assert.ok(c.color.chromaP95 > c.color.chromaMean * 0.9);
  pass("CIELAB: 無彩色は a*,b*≈0 / 暖色の被りは a*,b* が正で大きい");
}

console.log("[3] 局所コントラスト");
{
  const flat = stillMetrics(makeImage(64, 64, () => [0.18, 0.18, 0.18]));
  const chk = stillMetrics(normalImage(64, 64));
  assert.equal(flat.contrast.localMedian, 0);
  assert.ok(chk.contrast.localMedian > 0.05, `市松は局所コントラストがある: ${chk.contrast.localMedian}`);
  assert.equal(localContrastMedian(new Float32Array(4 * 4), 4, 4, 8), 0, "タイルに満たない画像は 0");
  pass("8x8 タイルの L* の標準偏差の中央値");
}

console.log("[4] 時間の安定");
{
  const noisy = temporalMetrics(noisyFrames(4));
  const still = temporalMetrics(stableFrames(4));
  assert.equal(still.lumaStdMean, 0);
  assert.equal(still.shimmerRatio, 0);
  assert.ok(noisy.lumaStdMean > 3, `ノイズの連写は標準偏差が大きい: ${noisy.lumaStdMean}`);
  assert.ok(noisy.shimmerRatio > 0.1, `符号反転の割合が大きい: ${noisy.shimmerRatio}`);
  assert.throws(() => temporalMetrics(stableFrames(2)), /3 枚以上/);
  const d = downscaleLuma(normalImage(8, 8), 4);
  assert.equal(d.w, 2);
  pass("1/4 縮小の輝度の標準偏差と vfx_shimmer の符号反転の割合（import した analyze）");
}

console.log("[5] 丸めと対象");
{
  const m = stillMetrics(normalImage());
  const s = JSON.stringify(m);
  assert.ok(!/\d\.\d{5,}/.test(s), `小数 4 桁に丸めてある: ${s.slice(0, 200)}`);
  const t = targetMetrics({ fullyInView: true, projectedExtent: [0.3333333, 0.4], litFacing: 0.81234567, share: 0.1 });
  assert.deepEqual(t, { fullyInView: true, extentMax: 0.4, litFacing: 0.8123, share: 0.1 });
  assert.deepEqual(targetMetrics(null), {});
  pass("結果は小数 4 桁 / perceive の対象から fullyInView・extentMax・litFacing");
}

console.log(`\nOK: shotMetrics ${passed} 項目すべて通過`);
