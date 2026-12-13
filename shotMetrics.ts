// 視覚レビューの指標（DN1）。LDR の PNG（RGBA）から数える純関数。数値の出どころは reviewRules.limits.json の measure。
//   露出: 対数平均輝度の中間灰に対する ΔEV / クリップ率 / 黒つぶれ率 / 対数輝度 16 ビンのヒストグラム
//   色: CIELAB の彩度の平均と p95 / 中間調の a*・b* の平均（色かぶり）
//   局所コントラスト: 8x8 タイルの L* の RMS（標準偏差）の中央値
//   時間: 1/4 に縮めた輝度の画素ごとの標準偏差 + vfx_shimmer.mjs の符号反転の割合（同じ関数を import する）
// 結果は小数 4 桁に丸める。
import { analyze as shimmerAnalyze } from "../bench/vfx_shimmer.mjs";
import { loadReviewLimits, type ReviewLimits } from "./reviewRules.ts";

export type Rgba = { width: number; height: number; data: Uint8Array | Buffer };

const SRGB_TO_LINEAR = (() => {
  const t = new Float64Array(256);
  for (let i = 0; i < 256; i++) { const c = i / 255; t[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
  return t;
})();

const round = (v: number, d: number) => { const k = Math.pow(10, d); return Math.round(v * k) / k; };

// D65 の白色点
const XN = 0.95047, YN = 1.0, ZN = 1.08883;
const fLab = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);

export type ExposureMetrics = { logMeanLuma: number; deltaEv: number; clipRate: number; crushRate: number; histogram: number[] };
export type ColorMetrics = { chromaMean: number; chromaP95: number; midA: number; midB: number; castMagnitude: number };
export type StillMetrics = { exposure: ExposureMetrics; color: ColorMetrics; contrast: { localMedian: number }; width: number; height: number };

export function stillMetrics(img: Rgba, lim: ReviewLimits = loadReviewLimits()): StillMetrics {
  const m = lim.measure;
  const { width: w, height: h, data } = img;
  const n = w * h;
  if (n <= 0) throw new Error("画像が空です");
  const L = new Float32Array(n);   // L*（局所コントラスト用）
  const bins = m.histogramBins;
  const hist = new Float64Array(bins);
  const chromaBins = m.chromaHistogramBins;
  const chromaHist = new Float64Array(chromaBins + 1);
  const floor = m.logLumaFloor;
  let sumLog = 0, clip = 0, crush = 0, chromaSum = 0, midN = 0, midA = 0, midB = 0;
  const evSpan = m.histogramMaxEv - m.histogramMinEv;
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    const r8 = data[p], g8 = data[p + 1], b8 = data[p + 2];
    const r = SRGB_TO_LINEAR[r8], g = SRGB_TO_LINEAR[g8], b = SRGB_TO_LINEAR[b8];
    const Y = 0.2126729 * r + 0.7151522 * g + 0.072175 * b;
    const X = 0.4124564 * r + 0.3575761 * g + 0.1804375 * b;
    const Z = 0.0193339 * r + 0.119192 * g + 0.9503041 * b;
    sumLog += Math.log(Math.max(Y, floor));
    if (Math.max(r8, g8, b8) >= m.clipLevel8bit) clip++;
    if (Y < m.crushLinearLuma) crush++;
    const ev = Math.log2(Math.max(Y, floor));
    let bi = Math.floor(((ev - m.histogramMinEv) / evSpan) * bins);
    hist[bi < 0 ? 0 : bi >= bins ? bins - 1 : bi]++;
    const fx = fLab(X / XN), fy = fLab(Y / YN), fz = fLab(Z / ZN);
    const Ls = 116 * fy - 16, a = 500 * (fx - fy), bb = 200 * (fy - fz);
    L[i] = Ls;
    const C = Math.sqrt(a * a + bb * bb);
    chromaSum += C;
    let ci = Math.floor((C / m.chromaHistogramMax) * chromaBins);
    chromaHist[ci >= chromaBins ? chromaBins : ci]++;
    if (Ls >= m.midtoneLabMin && Ls <= m.midtoneLabMax) { midN++; midA += a; midB += bb; }
  }
  const logMean = Math.exp(sumLog / n);
  // p95: 彩度ヒストグラムの累積から
  const target = m.chromaP95Quantile * n;
  let acc = 0, p95 = 0;
  for (let i = 0; i <= chromaBins; i++) { acc += chromaHist[i]; if (acc >= target) { p95 = ((i + 1) / chromaBins) * m.chromaHistogramMax; break; } }
  const ma = midN ? midA / midN : 0, mb = midN ? midB / midN : 0;
  return {
    width: w, height: h,
    exposure: {
      logMeanLuma: round(logMean, m.digits),
      deltaEv: round(Math.log2(logMean / m.midGray), m.digits),
      clipRate: round(clip / n, m.digits),
      crushRate: round(crush / n, m.digits),
      histogram: Array.from(hist, (c) => round(c / n, m.digits)),
    },
    color: {
      chromaMean: round(chromaSum / n, m.digits), chromaP95: round(p95, m.digits),
      midA: round(ma, m.digits), midB: round(mb, m.digits), castMagnitude: round(Math.hypot(ma, mb), m.digits),
    },
    contrast: { localMedian: round(localContrastMedian(L, w, h, m.contrastTile) / 100, m.digits) },
  };
}

/** タイルごとの値の標準偏差の中央値（端の欠けたタイルは捨てる）。 */
export function localContrastMedian(v: Float32Array, w: number, h: number, tile: number): number {
  const rms: number[] = [];
  for (let ty = 0; ty + tile <= h; ty += tile) {
    for (let tx = 0; tx + tile <= w; tx += tile) {
      let s = 0, s2 = 0;
      for (let y = 0; y < tile; y++) for (let x = 0; x < tile; x++) { const q = v[(ty + y) * w + tx + x]; s += q; s2 += q * q; }
      const k = tile * tile, mean = s / k;
      rms.push(Math.sqrt(Math.max(0, s2 / k - mean * mean)));
    }
  }
  if (rms.length === 0) return 0;
  rms.sort((a, b) => a - b);
  const mid = rms.length >> 1;
  return rms.length % 2 ? rms[mid] : 0.5 * (rms[mid - 1] + rms[mid]);
}

/** 1/f に縮めた輝度（sRGB の値 0..255 の Rec.709 重み。vfx_shimmer の lumaOf と同じ式）。 */
export function downscaleLuma(img: Rgba, f: number): { w: number; h: number; v: Float32Array } {
  const w = Math.max(1, Math.floor(img.width / f)), h = Math.max(1, Math.floor(img.height / f));
  const v = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0, c = 0;
      for (let yy = y * f; yy < Math.min(img.height, (y + 1) * f); yy++) {
        for (let xx = x * f; xx < Math.min(img.width, (x + 1) * f); xx++) {
          const p = (yy * img.width + xx) * 4;
          s += 0.2126 * img.data[p] + 0.7152 * img.data[p + 1] + 0.0722 * img.data[p + 2]; c++;
        }
      }
      v[y * w + x] = s / c;
    }
  }
  return { w, h, v };
}

export type TemporalMetrics = { frames: number; lumaStdMean: number; shimmerRatio: number; roiPixels: number; coverageMaxPct: number };

/** 同じカメラ・同じ露出の連写（3 枚以上）から時間の安定性を測る。 */
export function temporalMetrics(frames: Rgba[], lim: ReviewLimits = loadReviewLimits()): TemporalMetrics {
  const m = lim.measure;
  if (frames.length < 3) throw new Error("時間の指標には 3 枚以上の連写が要る");
  const small = frames.map((f) => downscaleLuma(f, m.temporalDownscale));
  const n = small[0].w * small[0].h, k = small.length;
  let sumStd = 0;
  for (let i = 0; i < n; i++) {
    let mean = 0;
    for (let f = 0; f < k; f++) mean += small[f].v[i];
    mean /= k;
    let s2 = 0;
    for (let f = 0; f < k; f++) { const d = small[f].v[i] - mean; s2 += d * d; }
    sumStd += Math.sqrt(s2 / k);
  }
  const sh = shimmerAnalyze(frames.map((f) => ({ width: f.width, height: f.height, data: f.data })));
  return {
    frames: k,
    lumaStdMean: round(sumStd / n, m.digits),
    shimmerRatio: round(sh.shimmer.ratio, m.digits),
    roiPixels: sh.shimmer.roiPixels,
    coverageMaxPct: round(sh.coverage.maxPct, m.digits),
  };
}

export type TargetMetrics = { fullyInView?: boolean; extentMax?: number; litFacing?: number; share?: number };

/** perceive の対象 1 件（PerceiveStatsRaw）から、レビューに使う 3 つ + 画面占有。 */
export function targetMetrics(s: any, digits = 4): TargetMetrics {
  if (!s) return {};
  const out: TargetMetrics = {};
  if (typeof s.fullyInView === "boolean") out.fullyInView = s.fullyInView;
  if (Array.isArray(s.projectedExtent) && s.projectedExtent.length >= 2) out.extentMax = round(Math.max(s.projectedExtent[0], s.projectedExtent[1]), digits);
  if (typeof s.litFacing === "number") out.litFacing = round(s.litFacing, digits);
  if (typeof s.share === "number") out.share = round(s.share, digits);
  return out;
}
