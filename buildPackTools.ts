// ビルド・パック・ロード画面のツール(エンジン method: unopak_inspect / build_verify_output / loading_screen_get / loading_screen_set /
// loading_screen_preview)の引数 shape。純データ(サーバ・エンジン非依存)なので buildPackTools.test.ts からそのまま読める。
// キーはエンジン側 src/core/mcp/ApplicationMcpTooling.cpp の McpDefine の第 2 引数と一致させる(足し忘れると zod が黙って捨てる)。
import { z } from "zod";

export const LOADING_STYLES = ["gauge", "keyart", "minimal", "custom"] as const;

export const UNOPAK_INSPECT_SHAPE: Record<string, z.ZodTypeAny> = {
  path: z.string().min(1).describe("game.unopak のパス、またはビルド出力フォルダ(その中の game.unopak を見る)。"),
  exe: z.string().optional().describe("ゲームの exe(ゲームごとの秘密が埋まっている)。省略で pak と同じフォルダの *.exe。"),
  sniff: z.boolean().optional().describe("全エントリを復号して種類別(scene/mesh/texture/datadoc/audio/shader/jsonText/other)に集計する(既定 true)。"),
  verify: z.boolean().optional().describe("全 blob と TOC の認証を確かめる(既定 true)。"),
};

export const BUILD_VERIFY_OUTPUT_SHAPE: Record<string, z.ZodTypeAny> = {
  dir: z.string().min(1).describe("ビルド出力フォルダ(build_game / get_build_status の outputDir)。"),
  verifyBlobs: z.boolean().optional().describe("pak の全 blob を認証する(既定 true。false なら TOC まで)。"),
};

export const LOADING_SCREEN_GET_SHAPE: Record<string, z.ZodTypeAny> = {};

export const LOADING_SCREEN_SET_SHAPE: Record<string, z.ZodTypeAny> = {
  config: z.record(z.unknown()).describe("assets/loading.json の中身(style / images / accent / caption / tips / closeTransition ... は loading_screen_get の config と同じ形)。"),
  validateOnly: z.boolean().optional().describe("true で検証だけ(保存しない)。"),
};

export const LOADING_SCREEN_PREVIEW_SHAPE: Record<string, z.ZodTypeAny> = {
  style: z.enum(LOADING_STYLES).optional().describe("loading.json の style を一時的に上書きして描く。省略で loading.json のまま。"),
  durationMs: z.number().int().min(200).max(20000).optional().describe("疑似ロードの長さ ms(既定 3000)。"),
  intervalMs: z.number().int().min(0).max(200).optional().describe("描画の間隔 ms(既定 16 = 60fps。0 = 待たずに描く)。"),
  width: z.number().int().min(320).max(3840).optional().describe("画像の幅(既定 1280)。"),
  height: z.number().int().min(180).max(2160).optional().describe("画像の高さ(既定 720)。"),
  config: z.record(z.unknown()).optional().describe("保存せずにこの設定で描く(loading.json と同じ形)。"),
};

export type BuildPackDef = {
  method: string;
  title: string;
  description: string;
  shape: Record<string, z.ZodTypeAny>;
  readOnly: boolean;
  keywords: string;
};

export const BUILD_PACK_DEFS: Record<string, BuildPackDef> = {
  dx12_unopak_inspect: {
    method: "unopak_inspect", title: ".unopak の検査", shape: UNOPAK_INSPECT_SHAPE, readOnly: true,
    description:
      ".unopak を検査して {entryCount, blobCount, 種類別の件数と大きさ(kinds)、dedupSavedBytes / dedupRatio(重複除去で減った量)、"
      + "compressionRatio(圧縮率。小さいほど縮んでいる)、integrityOk(全 blob と TOC の認証)、jsonTextEntries(中身が JSON の文字列のエントリ数。配布では 0 であるべき)} を返す。"
      + "配布物が正しく作れているかの確認用。読み取りだけ。",
    keywords: "unopak pak inspect 検査 パック 配布 整合性 重複除去 圧縮 integrity verify",
  },
  dx12_build_verify_output: {
    method: "build_verify_output", title: "ビルド出力の検査", shape: BUILD_VERIFY_OUTPUT_SHAPE, readOnly: true,
    description:
      "ビルド出力フォルダを検査して {ok, issues[{severity, code, path, message}], files[], secretMatchesPak, pakVerified, ...} を返す。"
      + "想定外のファイル(.bat・許可リスト外の DLL・settings.json・input_bindings.json・旧形式の game.pak)、exe / game.unopak / D3D12 / licenses の有無、"
      + "exe の秘密で pak が開けるか(別のゲームの exe でないか)を確かめる。読み取りだけ。",
    keywords: "build verify output 配布 検査 ビルド出力 unexpected files dll exe pak secret licenses",
  },
  dx12_loading_screen_get: {
    method: "loading_screen_get", title: "ロード画面の設定を読む", shape: LOADING_SCREEN_GET_SHAPE, readOnly: true,
    description: "assets/loading.json を読んで検証した結果 {exists, valid, errors, warnings, style, config} を返す。無ければ既定(gauge)。",
    keywords: "loading screen get ロード画面 設定 loading.json style gauge keyart minimal custom",
  },
  dx12_loading_screen_set: {
    method: "loading_screen_set", title: "ロード画面の設定を書く", shape: LOADING_SCREEN_SET_SHAPE, readOnly: false,
    description:
      "assets/loading.json を検証して書く({saved, errors, warnings, config})。範囲外の値は丸めて warnings に出し、致命的な誤りは書かずに errors で返す。"
      + "validateOnly:true で検証だけ。見た目は dx12_loading_screen_preview で確かめる。",
    keywords: "loading screen set ロード画面 設定 保存 loading.json 検証 validate",
  },
  dx12_loading_screen_preview: {
    method: "loading_screen_preview", title: "ロード画面のプレビュー", shape: LOADING_SCREEN_PREVIEW_SHAPE, readOnly: true,
    description:
      "窓を出さずにロード画面を疑似ロードで描いて、画像(PNG のパス)と描画間隔の統計 {images[{path, tMs, progress}], dir, renderIntervals{p50Ms, p99Ms, maxMs, passesA1}} を返す。"
      + "画像は一時フォルダに出る(読んだら消してよい)。保存はしない。",
    keywords: "loading screen preview ロード画面 プレビュー 画像 png 描画間隔 スタイル",
  },
};

export const BUILD_PACK_TOOLS = Object.keys(BUILD_PACK_DEFS);
