// shotMetrics / reviewRules / shotReview のテストが使う合成画像（pngjs で作る。バイナリの fixture はコミットしない）。テスト専用。
import { PNG } from "pngjs";
import type { Rgba } from "./shotMetrics.ts";

export const srgb8 = (lin: number): number => {
  const c = Math.max(0, Math.min(1, lin));
  return Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055));
};

/** fn が線形 RGB（0..1）を返す。4px のチェッカーで局所コントラストを持たせる。 */
export function makeImage(w: number, h: number, fn: (x: number, y: number, odd: boolean) => [number, number, number]): Rgba {
  const data = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const odd = (((x >> 2) + (y >> 2)) & 1) === 1;
      const [r, g, b] = fn(x, y, odd);
      const o = (y * w + x) * 4;
      data[o] = srgb8(r); data[o + 1] = srgb8(g); data[o + 2] = srgb8(b); data[o + 3] = 255;
    }
  }
  return { width: w, height: h, data };
}

/** 基準の絵。中間灰の周りの 2 値の市松（対数平均 ≈ 0.18）。gain は線形の倍率（2^EV）。 */
export function normalImage(w = 128, h = 128, gain = 1): Rgba {
  return makeImage(w, h, (_x, _y, odd) => { const v = (odd ? 0.23 : 0.14) * gain; return [v, v, v]; });
}

export function castImage(w = 128, h = 128): Rgba {
  return makeImage(w, h, (_x, _y, odd) => { const v = odd ? 0.23 : 0.14; return [v * 1.9, v, v * 0.4]; });
}

export function crushedImage(w = 128, h = 128): Rgba {
  return makeImage(w, h, (_x, _y, odd) => { const v = odd ? 0.0015 : 0.0004; return [v, v, v]; });
}

/** 決定論の乱数（mulberry32）。 */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** 画素ごとに ±amp（sRGB の値）のノイズを乗せた連写。 */
export function noisyFrames(n: number, w = 96, h = 54, amp = 40, seed = 1): Rgba[] {
  const rand = rng(seed);
  const out: Rgba[] = [];
  for (let f = 0; f < n; f++) {
    const img = normalImage(w, h);
    for (let i = 0; i < w * h; i++) {
      const d = Math.round((rand() * 2 - 1) * amp);
      for (let c = 0; c < 3; c++) img.data[i * 4 + c] = Math.max(0, Math.min(255, img.data[i * 4 + c] + d));
    }
    out.push(img);
  }
  return out;
}

export const stableFrames = (n: number, w = 96, h = 54): Rgba[] => Array.from({ length: n }, () => normalImage(w, h));

export const toPngBuffer = (img: Rgba): Buffer => {
  const p = new PNG({ width: img.width, height: img.height });
  Buffer.from(img.data).copy(p.data);
  return PNG.sync.write(p);
};
