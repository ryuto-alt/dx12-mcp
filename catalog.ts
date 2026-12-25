// ツールカタログ: 登録済みの TS ツール(旧 220 本 + shell)と、エンジンのマニフェストを 1 つの一覧にまとめる。
// dx12_tool_search / dx12_tool_describe / dx12_call の共通の土台。
//
//   - 旧ツール(dx12_xxx)は TS の zod スキーマ・説明が正。マニフェストに同名 method があれば
//     effect / timeout / category / mode などを足す。
//   - マニフェストにだけある method(TS ラッパ無し。新しくエンジンに足したもの)は kind:"method" として
//     そのまま載る。TS を再起動・再編集しなくても describe/call できる(再起動不要の核)。

import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import type { EffectName, Manifest, ManifestMethod, ManifestParam } from "./manifest.ts";
import { SEARCH_HINTS, SEARCH_HINTS_EN } from "./searchHints.ts";
import { CORE_DESCRIPTIONS, CORE_SET, replacedByMap, type Consolidated } from "./coreSpec.ts";

/** マニフェストの keywords と検索語表(searchHints.ts)を合わせた語のリスト。 */
const WS = /\s+/;
function keywordsFor(bare: string, mf: ManifestMethod | undefined): string[] {
  const words = [...(mf?.keywords ?? "").split(WS), ...(SEARCH_HINTS[bare] ?? "").split(WS),
    ...(SEARCH_HINTS_EN[bare] ?? "").split(WS)].filter(Boolean);
  return [...new Set(words)];
}

export type EffectClass = "read" | "write" | "runtime" | "guarded";

export type ParamDoc = {
  name: string; type: string; required: boolean; enum?: string[];
  min?: number; max?: number; default?: unknown; desc?: string;
};

export type ToolDoc = {
  /** 検索結果の name。旧ツールは dx12_xxx、TS ラッパの無いエンジン method は method 名。 */
  id: string;
  kind: "shell" | "tool" | "method";
  tier: "shell" | "core" | "legacy" | "engine";
  title: string;
  summary: string;
  description: string;
  category: string;
  effect: EffectName;
  effectClass: EffectClass;
  mode: string;
  /** 対応するエンジン method(あれば)。 */
  method?: string;
  /** Core 面(tools/list に直接載る主力)に入っているか。旧ツールのまま入るもの・統合ツール・dx12_batch。 */
  core: boolean;
  /** Core 用の説明テンプレ(あれば。旧ツールのまま入る Core は description(旧文)とは別に持つ)。 */
  coreDescription?: string;
  /** 統合ツールなら、振り分けの引数名と旧ツールへの対応。 */
  consolidated?: { param: string; routes: Record<string, string>; nested?: string };
  /** op でエンジンの method 群を束ねたツール(dx12_sequence)の op 表。op ごとの method・副作用・引数。 */
  opTable?: OpTable;
  /** この旧ツールを置き換える統合ツール(key はその統合ツールでの target/op/view/mode)。旧名の呼び方は変わらない。 */
  replacedBy?: { tool: string; key: string };
  /** 別名。dx12_ を外した名前 / マニフェストの aliases。 */
  aliases: string[];
  keywords: string[];
  params: ParamDoc[];
  timeoutMs?: number;
  idempotent?: boolean;
  deferred?: boolean;
  dryRun: "native" | "preview" | "static" | "none";
  /** ファイルを書く前に元の内容を退避する(エンジンの journal。rollback / journal_restore で戻せる)。 */
  journal?: boolean;
  next: { tool: string; when?: string }[];
  examples: { args: Record<string, unknown>; note?: string }[];
  /** TS だけで動く合成ツール(エンジンに同名 method が無い)。 */
  composite: boolean;
  destructive?: boolean;
  source: string;
};

/** op でエンジンの method 群を束ねたツールの op 表(旧ツールを持たない Core ツール。中身は sequenceOps.ts)。 */
export type OpTable = {
  /** 振り分けの引数名(op)。 */
  param: string;
  /** 別名を正準の op 名へ(dx12_call の meta.effect / dx12_tool_describe の target で使う)。 */
  normalize?: (raw: unknown) => string | null;
  ops: Record<string, { method: string; effect: EffectName; required: string[]; optional: string[]; dryRun: string; summary: string }>;
};

/** dx12_tool_describe / dx12_call が使う、登録済み TS ツールの実体。 */
export type ToolEntry = {
  name: string;
  title: string;
  description: string;
  shape: Record<string, z.ZodTypeAny>;
  annotations: Record<string, unknown>;
  tier: "shell" | "core" | "legacy";
  /** Core 面に入るか(旧ツールのまま入るものも true)。 */
  core?: boolean;
  /** Core 用の説明テンプレ(core 面の tools/list に出る文言)。 */
  coreDescription?: string;
  /** 統合ツールの振り分け表。 */
  consolidated?: Consolidated;
  /** op でエンジンの method 群を束ねたツールの op 表。 */
  opTable?: OpTable;
  /** 使い方の例(検索結果・dx12_tool_describe に出る)。エンジンのマニフェストに例があればそちらが優先。 */
  examples?: { args: Record<string, unknown>; note?: string }[];
  /** 検索語(統合ツールなど、searchHints.ts に無い新ツール用)。 */
  extraKeywords?: string;
  /** マニフェストの expose:"core" から実行中に登録した動的ツール(エンジンから method が消えたら外す)。 */
  dynamic?: boolean;
  /** SDK が zod 検証した後に呼ばれる本体と同じもの(未知キー検査を含む)。 */
  invoke: (args: any) => Promise<any>;
  /** tools/list に出すか(shell モードで旧ツールを隠すときに false)。 */
  listed: boolean;
};

// ── 副作用の分類(TS 側の補助。エンジンのマニフェストに同名 method があればそちらが優先) ───────────
export const GUARDED_NAMES = new Set([
  "dx12_eval_lua", "dx12_delete_asset", "dx12_build_game", "dx12_net_launch_test_client",
  // Git / GitHub（M-1）: git_fetch は取得するだけで作業ツリーを変えない＝write_file（guarded から外した）
  "dx12_git_checkout", "dx12_git_merge", "dx12_git_merge_abort", "dx12_git_commit",
  "dx12_git_push", "dx12_git_pull",
  "dx12_git_discard", "dx12_git_restore_file", "dx12_git_revert", "dx12_git_stash_apply", "dx12_git_stash_drop",
  "dx12_git_checkpoint_restore", "dx12_git_scene_resolve", "dx12_git_branch_delete", "dx12_git_lfs_unlock",
  "dx12_gh_pr_create", "dx12_gh_pr_checkout", "dx12_gh_pr_merge", "dx12_gh_pr_comment",
  "dx12_gh_issue_create", "dx12_gh_issue_comment", "dx12_gh_issue_close", "dx12_gh_run_rerun", "dx12_gh_release_create",
]);
/**
 * エンジンの method ではないが、任意の Lua を走らせるので guarded と同じ扱いにする合成ツール(toolset/luaStep.ts)。
 * GUARDED_NAMES は「dx12_ + guarded な method」と 1 対 1(safety.test.ts / dx12_batch の判定が使う)なので、そこへは混ぜない。
 */
export const GUARDED_COMPOSITE_NAMES = new Set(["dx12_lua_step"]);
export function isGuardedToolName(name: string): boolean { return GUARDED_NAMES.has(name) || GUARDED_COMPOSITE_NAMES.has(name); }
const RUNTIME_NAMES = new Set([
  "dx12_play", "dx12_stop", "dx12_step_frames", "dx12_key_down", "dx12_key_up", "dx12_key_press",
  "dx12_mouse_move", "dx12_play_script", "dx12_autoplay", "dx12_record_playtest", "dx12_run_playtests",
  "dx12_measure_player", "dx12_benchmark", "dx12_quality_gate", "dx12_ui_click",
  "dx12_imgui_pointer", "dx12_imgui_key", "dx12_imgui_virtual_input",
  // M3 で見直し: 時間を進めて連写する/Play して流すツール(シーンのデータは変えないが実行状態に効く)。
  "dx12_vfx_preview", "dx12_sequence_preview",
  // フリート: プロセスの起動・停止・束縛の切替(シーンのデータは変えない。dx12_engine_list は readOnlyHint で read)。
  "dx12_engine_launch", "dx12_engine_stop", "dx12_engine_attach", "dx12_engine_refresh", "dx12_engine_use",
  // ジョブ: プロセス・エンジンを動かす / 止める(status・list・result・logs は readOnlyHint で read)。
  "dx12_job_start", "dx12_job_cancel",
  // 実行中の Git 操作を止める（ファイルは書かない）
  "dx12_git_op_cancel",
]);
const WRITE_FILE_NAMES = new Set([
  "dx12_create_lua_component", "dx12_create_shader", "dx12_import_asset", "dx12_move_asset",
  "dx12_save_scene", "dx12_scene_write", "dx12_blender_ensure", "dx12_blender_export",
  "dx12_blender_material", "dx12_blender_polish", "dx12_install_font", "dx12_decal_apply",
  "dx12_sequence_author", "dx12_record_playtest", "dx12_reload_assets", "dx12_brief", "dx12_jev_ask",
  // Git（M-1）: 履歴・ステージ・保存点・LFS など、プロジェクトのファイルや .git を書くだけで、シーンのデータも作業ツリーのファイルも変えない軽い書き込み
  "dx12_git_fetch", "dx12_git_stage", "dx12_git_unstage", "dx12_git_stash_push", "dx12_git_checkpoint_create",
  "dx12_git_lfs_track", "dx12_git_lfs_lock", "dx12_git_branch_create",
]);
// M3 で見直し: screenshot_from / focus_and_screenshot / camera_path はエディタカメラを動かして撮る(シーンのデータは書かない)ので
// write_scene(=Undo に積まれる)ではなく write_setting。
const WRITE_SETTING_RE = /^dx12_(set_(post_process|ssao|ssr|ssgi|taa|dxr|volumetric_fog|shadow_pcss|contact_shadow|occlusion|depth_prepass|normal_filter|render_scale|quality_preset|scene_settings|sun|editor_camera|shadow_csm|frame_latency)|apply_lighting_preset|look_apply|scene_env|screenshot_from|focus_and_screenshot|camera_path)$/;

/**
 * 「普段は read だが、引数によっては書く」ツール。dryRun で実行してよいかを引数つきで判定する。
 * validate_layout は fix:'safe'|'all' のとき自動修正でシーンを書き換える(dryRun で撃つと本当に直してしまう)。
 */
export const CONDITIONAL_WRITE: Record<string, (args: Record<string, unknown>) => boolean> = {
  dx12_validate_layout: (a) => a.fix === "safe" || a.fix === "all",
};

/**
 * 「普段は guarded ではないが、引数によっては guarded として扱うツール」。ゲート(dx12_call の confirm / dx12_call_guarded)の判定に引数つきで使う。
 * dx12_job_start {kind:"external"} は任意の外部プロセスを走らせる = eval_lua / build_game と同じ扱い。
 */
export const CONDITIONAL_GUARDED: Record<string, (args: Record<string, unknown>) => boolean> = {
  dx12_job_start: (a) => a.kind === "external",
  // 正解の封印(toolset/oracles.ts)は人の承認が要る。AI が自分で封印し直して改ざんを隠せないようにする。
  dx12_oracle: (a) => a.op === "seal",
  // tests/golden(リポジトリの基準)の approve は人の承認が要る(toolset/visual.ts)。
  dx12_visual: (a) => a.op === "approve" && a.suite === "golden",
  // 仕様に無いエンティティを消す適用(prune)は削除 = guarded。plan(mode:"plan" / dryRun)は誰でも撃てる。
  dx12_apply_scene_spec: (a) => a.prune === true && a.mode !== "plan" && a.dryRun !== true,
  // プレイ記録の破棄(toolset/playlog.ts)。resolve は discard が有効(既定)で dryRun でないとき、discard は dryRun でないとき = 生データを消す = guarded。
  dx12_playlog_resolve: (a) => a.discard !== false && a.dryRun !== true,
  dx12_playlog_discard: (a) => a.dryRun !== true,
};

export function effectClassOf(effect: EffectName): EffectClass {
  if (effect === "read") return "read";
  if (effect === "runtime") return "runtime";
  if (effect === "guarded") return "guarded";
  return "write";
}

/**
 * 旧ツールの「次に使うと良いツール」の補足(旧ツールの名前・引数・説明は変えず、dx12_tool_describe の next に足すだけ)。
 * dx12_select_entity は 1 体だけ選ぶ旧ツール。複数選択・名前パターン・追加/解除・全解除は M7 の dx12_editor_select(長尾)。
 */
const EXTRA_NEXT: Record<string, { tool: string; when?: string }[]> = {
  dx12_vfx_apply: [{ tool: "dx12_vfx_place", when: "UnoFX(.uvfx)のエフェクトを置くとき。決定論で撮るなら続けて dx12_vfx_seek。旧レシピ(複数レイヤーの放出器)ならこのツール" }],
  dx12_select_entity: [{ tool: "dx12_editor_select", when: "複数選択・名前のパターン(Wall*)・タグ・追加/解除・全解除・フォーカス(1 体だけならこのツールで足りる)" }],
};

/** エンジンのマニフェストに examples が無いツールに、TS 側で足す例(MCP の完了の条件: 例 1 件以上)。キーは dx12_ 付きのツール名。 */
export const EXTRA_EXAMPLES: Record<string, { args: Record<string, unknown>; note?: string }[]> = {
  dx12_screenshot: [{ args: { waitIblRebake: true, path: "shots/after_sunset.png" }, note: "物理大気の ON/OFF・時刻を変えた直後に撮るとき。IBL の焼き直しが終わるまで待つ(未了のときだけ決定論経路になり、待ちフレームが settleFrames に足される。定常状態では何も足さない)" },
    { args: { source: "final", format: "jpeg", maxEdge: "std" }, note: "ポスト後の最終画を JPEG(長辺 1568px)で軽く返す。source:\"final\" は dx12_screenshot_final と同じ経路。既定の source:\"scene\" はポスト前。JPEG / maxEdge / crop は deterministic や waitIblRebake と同時には使えない(source:\"final\" にする)" }],
  dx12_screenshot_final: [{ args: { waitIblRebake: true, path: "shots/after_sunset_final.png" }, note: "大気/時刻を変えた直後の最終画。焼き直し前の暗い絵を避ける。deterministic を付けなくても未了のときだけ待つ" },
    { args: { format: "jpeg", maxEdge: "std", quality: 85 }, note: "見るだけなら JPEG + 長辺 1568px が軽い(返りは image/jpeg。結果に mime / encodedW / encodedH / bytes / scale)。引数なしの旧の呼び出しは原寸 PNG のまま" },
    { args: { format: "jpeg", crop: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 }, maxEdge: "hi" }, note: "画面中央の 1/4 だけ切り出して細部を見る(crop は 0〜1 の比。切り出し → 縮小の順)" }],
  dx12_image_encode: [{ args: { in: ".dx12/shots/sheet.png", out: ".dx12/shots/sheet.jpg", format: "jpeg", maxEdge: "std" }, note: "ディスク上の PNG を JPEG に縮める(長辺 1568px。拡大はしない)。in / out は <project>/.dx12 か一時フォルダの中だけ。撮ってすぐ小さく返すなら screenshot_final に format:\"jpeg\", maxEdge:\"std\" を直接付ける" }],
  dx12_playlog_current: [{ args: {}, note: "記録中のセッション ID・フォルダ・負荷(stats)。記録は Play を押すと自動で始まる(.uno/playlogs/)" }],
  dx12_playlog_bookmark: [{ args: { note: "ここで扉が開かない", by: "ai" }, note: "Play 中だけ。スクショと周りの状態が付く。MCP からは dx12_playlog_bookmark(TS ツール)が同じことをする" }],
  dx12_playlog_list: [{ args: { status: "new", limit: 10 }, note: "エンジンが持つセッション一覧(MCP 側の dx12_playlog_list は台帳の件数も返す)" }],
  dx12_playlog_set_status: [{ args: { sessionId: "20261215-143012-main", status: "reviewing", note: "調査中", pinned: true }, note: "resolved / discarded はフォルダごと消える(pinned と記録中は拒否)。resolved は台帳の署名も resolved にしてから消す。普段は dx12_playlog_resolve を使う" }],
  dx12_unopak_inspect: [{ args: { path: "<outputDir>" }, note: "ビルド出力フォルダを渡すと中の game.unopak を検査(integrityOk と jsonTextEntries:0 を確かめる)" }],
  dx12_build_verify_output: [{ args: { dir: "<outputDir>" }, note: "build_game の outputDir を渡す。想定外のファイルと pak の秘密の一致を確かめる" }],
  dx12_loading_screen_get: [{ args: {}, note: "assets/loading.json の現在値と検証結果" }],
  dx12_loading_screen_set: [{ args: { config: { style: "gauge" }, validateOnly: true }, note: "保存せず検証だけ" }],
  dx12_loading_screen_preview: [{ args: { style: "keyart", durationMs: 2000, width: 1280, height: 720 }, note: "窓を出さずに疑似ロードの画像を撮る" }],
  // Git / GitHub(M-1。長尾。手順は dx12_guide git)
  dx12_git_log: [{ args: { limit: 5 }, note: "新しい順の履歴。path でそのファイルの履歴だけ" }],
  dx12_git_diff: [{ args: { path: "assets/scenes/main.json" }, note: "シーンは意味差分(追加・削除・変更したエンティティと項目)。path 省略で変更ファイル一覧" }],
  dx12_git_commit_suggest: [{ args: {}, note: "今の変更からメッセージの案を作る。そのまま dx12_git_commit に渡す" }],
  dx12_git_conflict_forecast: [{ args: {}, note: "取り込む前の競合の予報(先に dx12_git_fetch)" }],
  dx12_git_stage: [{ args: { paths: ["assets/scenes/main.json"] }, note: "一部だけコミットしたいとき。dx12_git_commit {stagedOnly:true} と組" }],
  dx12_git_unstage: [{ args: { paths: ["assets/scenes/main.json"] }, note: "ステージを外す(中身は変えない)" }],
  dx12_git_discard: [{ args: { dryRun: true }, note: "先に dryRun で破棄される対象を確かめる。破棄前の中身は .dx12/discarded/ に退避される" }],
  dx12_git_restore_file: [{ args: { sha: "HEAD~1", path: "assets/scenes/main.json", dryRun: true }, note: "1 ファイルを過去の版へ戻す。先に dryRun" }],
  dx12_git_revert: [{ args: { sha: "HEAD", dryRun: true }, note: "コミットを打ち消す新しいコミットを作る(履歴は書き換えない)。先に dryRun" }],
  dx12_git_stash_list: [{ args: {}, note: "退避の一覧(sha を stash_apply / stash_drop へ)" }],
  dx12_git_stash_push: [{ args: {}, note: "未追跡を含む変更を退避して作業ツリーをきれいにする(E_DIRTY_TREE の fix)" }],
  dx12_git_stash_apply: [{ args: { sha: "0000000000000000000000000000000000000000", dryRun: true }, note: "sha は dx12_git_stash_list から取る。先に dryRun" }],
  dx12_git_stash_drop: [{ args: { sha: "0000000000000000000000000000000000000000" }, note: "退避を 1 件消す(sha は dx12_git_stash_list から)" }],
  dx12_git_branch_create: [{ args: { name: "feature/my-work" }, note: "作るだけで切り替えない。切り替えは dx12_git_checkout" }],
  dx12_git_branch_delete: [{ args: { name: "feature/old-work" }, note: "今いるブランチは消せない。未マージは force:true が要る" }],
  dx12_git_scene_conflicts: [{ args: {}, note: "競合したシーンを項目ごとに読む(ours = 自分 / theirs = 取り込む側)" }],
  dx12_git_scene_resolve: [{ args: { scene: "assets/scenes/main.json", all: "ours" }, note: "競合を自分の版で解決する。項目ごとなら choices[]" }],
  dx12_git_op_status: [{ args: {}, note: "background:true で始めた操作の進み具合と結果(last)" }],
  dx12_git_op_cancel: [{ args: {}, note: "実行中のネットワーク操作を止める(E_CANCELLED)" }],
  dx12_git_checkpoint_list: [{ args: { limit: 5 }, note: "保存点の一覧。ref を渡すとその保存点と今との差も返る" }],
  dx12_git_checkpoint_create: [{ args: { reason: "一括生成の前" }, note: "大きな作業の前に保存点を作る" }],
  dx12_git_checkpoint_restore: [{ args: { ref: "refs/uno/checkpoints/0/main/0", dryRun: true }, note: "ref は dx12_git_checkpoint_list から。先に dryRun" }],
  dx12_git_lfs_status: [{ args: {}, note: "LFS の導入状態と管理中のパターン" }],
  dx12_git_lfs_track: [{ args: { renormalize: true }, note: "E_LARGE_FILE の fix。既定の対象拡張子を LFS 管理にする" }],
  dx12_git_lfs_locks: [{ args: {}, note: "LFS ロックの一覧(available:false は LFS 未使用)" }],
  dx12_git_lfs_lock: [{ args: { path: "assets/models/boss.blend" }, note: "マージできないファイルは編集前にロックする" }],
  dx12_git_lfs_unlock: [{ args: { path: "assets/models/boss.blend" }, note: "自分のロックを外す。他の人のロックを外す force:true は持ち主に確認してから" }],
  dx12_gh_account: [{ args: {}, note: "gh のログイン状態とリポジトリ情報(読み取り)" }],
  dx12_gh_pr_list: [{ args: { limit: 10 }, note: "PR の一覧(読み取り)" }],
  dx12_gh_pr_view: [{ args: { number: 1 }, note: "PR の詳細・CI・レビュー(読み取り)" }],
  dx12_gh_pr_create: [{ args: { dryRun: true }, note: "先に dryRun で宛先と題・本文の案を確かめる。外向き(人の承認)" }],
  dx12_gh_pr_checkout: [{ args: { number: 1, dryRun: true }, note: "PR のブランチを手元へ。先に dryRun" }],
  dx12_gh_pr_merge: [{ args: { number: 1, method: "squash" }, note: "外向き・取り消せない(人の承認)。CI は dx12_gh_pr_view で確かめる" }],
  dx12_gh_pr_comment: [{ args: { number: 1, body: "確認しました" }, note: "公開される(人の承認)" }],
  dx12_gh_issue_list: [{ args: { limit: 10 }, note: "Issue の一覧(読み取り)" }],
  dx12_gh_issue_create: [{ args: { title: "題", body: "本文" }, note: "公開される(人の承認)" }],
  dx12_gh_issue_comment: [{ args: { number: 1, body: "確認しました" }, note: "公開される(人の承認)" }],
  dx12_gh_issue_close: [{ args: { number: 1 }, note: "Issue を閉じる(人の承認)" }],
  dx12_gh_run_list: [{ args: { limit: 5 }, note: "Actions の実行一覧。失敗の原因は dx12_gh_run_log" }],
  dx12_gh_run_log: [{ args: { runId: 1 }, note: "実行の失敗したジョブのログ(runId は dx12_gh_run_list から)" }],
  dx12_gh_run_rerun: [{ args: { runId: 1, failedOnly: true }, note: "失敗したジョブだけ再実行(人の承認)" }],
  dx12_gh_release_list: [{ args: { limit: 5 }, note: "リリースの一覧(読み取り)" }],
  dx12_gh_release_create: [{ args: { tag: "v0.0.0", title: "題", draft: true }, note: "公開される(人の承認)。まず draft:true" }],
  dx12_get_device_caps: [{ args: {}, note: "GPU の機能(Agility・SM6.9・Enhanced Barriers・DXR・SER・OMM など)を読む。読み取り専用。経路は切り替わらない" }],
  dx12_get_upscaler: [{ args: {}, note: "mode と effective が違えばフォールバック中。理由は dlss.fallbackReason" }],
  dx12_verify_scene: [{ args: {}, note: "作ったら最後に 1 回。参照切れ・Lua(30 フレーム回す)・物理・カメラを pass/warn/fail + fix で返す。summary.fixFirst から直す" },
    { args: { player: "Player", goal: "Goal", visual: true }, note: "到達性と真っ黒・真っ白の検査も足す(重い)" }],
  dx12_ungroup_folder: [{ args: { folder: "Walls_R" }, note: "フォルダを 1 段解除。中身は 1 つ上へ出る(ワールド位置は不変・1 回の Undo)。フォルダは dx12_group_entities の folder 引数で作る" }],
  dx12_get_quality_preset: [{ args: {}, note: "現在のプリセット(自動なら auto、段と理由は結果の auto)。high/epic/cinematic は hasBudget:true で予算(目標 fps・p95/p99・VFX)付き。low/medium は hasBudget:false で予算なし。applied:false は C7 まで絵に未反映の意味" }],
  dx12_set_quality_preset: [{ args: { preset: "epic" }, note: "プリセット名は小文字。auto で GPU から自動選択。影・GI・反射・アップスケーラ・VFX 倍率へ反映する(C7。applied:true、Editor では Undo 1 回分)。DXR / DLSS が無い環境の縮退は結果の plan に出る。性能測定の前に合わせる" }],
  dx12_new_scene: [{ args: { profile: "classic" }, note: "profile は epic(既定。Epic のルック) | classic(従来の見た目)。ゴールデンや旧シーンと比べるときは classic を固定する" }],
  dx12_vfx_place: [
    { args: { preset: "p_campfire", position: [0, 0, 0] }, note: "UnoFX(.uvfx)のプリセットを置く。Editor 専用・Undo 1 件。旧レシピ版は dx12_vfx_apply" },
    { args: { asset: "engine/vfx2/presets/p_campfire.uvfx", position: [2, 0, 1], name: "Campfire_A" }, note: "assets 相対の .uvfx を指定して名前を付ける。preset と asset は排他" },
    { args: { preset: "p_sparks", position: [0, 0.5, 0], name: "Sparks_A" }, note: "プリセットは engine/vfx2/presets/ の名前(p_campfire / p_torch / p_embers_drift / p_sparks。DN5 で p_smoke_column / p_dust_motes / p_snow_blizzard / p_rain_heavy / p_fireflies / p_waterfall_mist / p_sparks_weld が加わる)。床に当たる・雨や雪を地面で止める粒は .uvfx の collision / plane / depthSurface(dx12_guide {topic:'vfx'})" },
  ],
  dx12_vfx_seek: [{ args: { t: 1.5 }, note: "全 VFX を t=1.5 秒へ決定論で移して止める(同じ t は同じ絵)。この後に deterministic の screenshot_final を撮る。resume:true で再生を続ける" }],
  dx12_freeze_time: [
    { args: {}, note: "引数なしは状態を読むだけ({frozen, renderPinned, simHeld, mode})" },
    { args: { frozen: true, pinRender: true }, note: "Play 中のシミュと描画の時間依存(TAA ジッタ・大気・粒子の dt)を止める。解除は frozen:false。撮影の前に止めると連続した絵が揃う" },
  ],
  dx12_frame_step: [{ args: { frames: 8 }, note: "止めたまま固定 dt で 8 フレーム進め、また止めてから応答する(凍結していなければ自動で凍結)。最大 600。静止した連続フレームを撮る用" }],
  dx12_vfx_list: [{ args: {}, note: "使える .uvfx の全部。duration(秒。0=終わりなし)・layers の色・lights・hits(当たりの時刻と半径)・screen(画面の揺れ・閃光など)と、shaders に p0〜p7 の意味" }, { args: { name: "p_campfire" }, note: "1 つだけ、params の値まで" }],
  dx12_vfx_stats: [{ args: {}, note: "プール使用量・放出数と生存数(数フレーム遅れ)・VRAM。gpuFailed:true なら lastError を読む。sorted / sortCapacity / sortOverflow は半透明のソート(上限を超えた分は sortOverflow に数える)。読み取り専用" }],
  dx12_editor_state: [{ args: { scope: "mode" }, note: "結果の autosave.blockedByHumanEdits が true なら人の未保存の変更あり。人に保存を依頼する(dx12_guide {topic:'autosave'})" }],
  // W2 で足した method(統合で feature_coverage の欠けを埋めた)
  dx12_get_shadow_csm: [{ args: {}, note: "CSM の静的キャッシュの設定と統計を読む。読み取り専用" }],
  dx12_set_shadow_csm: [{ args: { staticCacheMode: 1, staticCacheRes: 1024 }, note: "Epic の静的層を使う(epicDynamicCsm が有効なときだけ作られる)。2 は High の主の影。未指定のフィールドは現状維持" }],
  dx12_get_shadow_stats: [{ args: {}, note: "静的層の更新回数・描き直した画素数・無効化の理由を読む。静的層が無いときは active:false" }],
  // W2-NB-C2: C / CF の method(マニフェストの作り直しの前でも、ここで例を持つ)
  dx12_get_contact_shadow: [{ args: {}, note: "コンタクトシャドウの設定を読む。mode(0=従来のレイマーチ / 1=波面方式)と波面方式の欄も返る。読み取り専用" }],
  dx12_set_contact_shadow: [
    { args: { enabled: true, mode: 1, ssSamples: 60 }, note: "波面方式(LS-03)に切り替える。mode:0 が既定で絵は変わらない。RT 影(dx12_set_dxr shadowEnabled)と併用できる。未指定の欄は現状維持" },
    { args: { mode: 1, surfaceThickness: 0.005, shadowContrast: 4, ignoreEdgePixels: true }, note: "波面方式の見た目の調整。影の締まりは shadowContrast、薄い物の抜けは surfaceThickness" },
  ],
  dx12_get_dxr: [{ args: {}, note: "RT の対応と状態を読む(shadowActive / tlasReady / shadowDenoiseV2 など)。非対応 GPU では supported:false。読み取り専用" }],
  dx12_set_dxr: [
    { args: { shadowEnabled: true, shadowDenoise: true, shadowDenoiseV2: true }, note: "RT サン影をデノイザ V2(hitT を渡す .cso)で使う。V2 は shadowDenoise:true のときだけ意味を持つ。既定は false(V1)で、新規シーン(Epic のプロファイル)だけ true。非対応 GPU では applied:false が返る(撃ち直さない)" },
    { args: { shadowEnabled: true, shadowSunAngle: 0.53 }, note: "実際の太陽の大きさ(0.53 度)の半影で RT 影を出す。PCSS と併用するなら 0" },
  ],
  dx12_get_volumetric_fog: [{ args: {}, note: "ボリュメトリックフォグの設定を読む。v2(version:2)の欄(sliceCount・ambientMode・dropletDiameterUm など)も返る。読み取り専用" }],
  dx12_set_volumetric_fog: [
    { args: { enabled: true, version: 2, density: 0.02, dropletDiameterUm: 20 }, note: "体積光 v2 にして水滴の直径[µm]を決める(位相関数は 5..50 へクランプ。小さいほど後方散乱が弱く、大きいほど前方に強い)。version:1 が既定で絵は変わらない" },
    { args: { version: 2, ambientMode: 1, cloudShadow: true, varianceClip: true, stbnJitter: true }, note: "v2 の環境散乱を空の SH に、雲の影・分散クリップ・STBN のジッタを使う。反映後は dx12_get_volumetric_fog で読み返す" },
  ],
  dx12_get_vram_budget: [{ args: {}, note: "VRAM の予算と使用量(local / nonLocal)、pressure(85% 超 high / 95% 超 critical)、gpuUploadHeapBytes を読む。重い・落ちる前の確認に。読み取り専用" }],
  dx12_get_frame_latency: [{ args: {}, note: "waitable swapchain の最大フレーム遅延 N(1..3)と、待ち(wait)/ Present の統計(平均・最大のマイクロ秒)を読む。読み取り専用" }],
  dx12_set_frame_latency: [
    { args: { n: 2 }, note: "最大フレーム遅延を 2 にする(入力から表示までの遅延が減る。Epic と新規シーンの既定)。3 は DXGI の既定と同じ。保存はしない" },
    { args: { reset: true }, note: "待ち / Present の統計を 0 に戻す(N を変えた A/B を測り直す前に)" },
  ],
  dx12_get_rt_stats: [{ args: {}, note: "レイトレの加速構造のメモリ(blasBytes / tlasBytes)と、静的 BLAS のコンパクションの減った割合(compaction.savedPercent)を読む。RT が無いときは available:false。読み取り専用" }],
  dx12_perf_stats: [{ args: { window: 60 }, note: "直近 60 フレームの性能統計。W2 で barrierCalls / barriers(BarrierBatch の累計。2 点の差で 1 フレームあたり)と psoCache(hits / misses / hitRate / prewarm)が加わった" }],
  dx12_set_component: [{ args: { name: "Sun", component: "sunDisk", data: { angularDiameterDeg: 0.5357, linkPenumbra: true } }, note: "太陽(DirectionalLight)に見かけの大きさ(角直径 0.01..20 度)を付ける。V2 のシェーディングの鏡面と PCSS の半影が同じ角度になる。付けない太陽は従来どおり" }],
  dx12_vfx_probe: [{ args: { name: "Campfire_A", maxCount: 256 }, note: "dx12_vfx_seek の後に粒子の位置・速度・flags を読み戻す。ready:false なら数フレーム後にもう一度呼ぶ" }],
  dx12_get_editor_sfx: [{ args: {}, note: "UI 効果音のモード(off / subtle / standard / detailed)と avSyncDelayMs を読む" }],
  dx12_set_editor_sfx: [{ args: { mode: "subtle" }, note: "既定の控えめに戻す。off で鳴らさない。即反映して保存する" }],
  dx12_editor_sfx_play: [{ args: { cue: "play.start", dryRun: true }, note: "鳴らさずに「今なら」の判定だけ返す。--background / --headless ではデバイスを開かない" }],
  dx12_editor_sfx_log: [{ args: { since: 0 }, note: "判定のログを古い順に読む。次は返った最後の seq を since に渡す" }],
  dx12_get_splash_style: [{ args: {}, note: "起動画面の絵の質(rich / standard)の実効の値を読む" }],
  dx12_set_splash_style: [{ args: { style: "standard" }, note: "起動画面を従来の絵にする(次の起動から)。既定は rich" }],
  dx12_get_startup_sound_mode: [{ args: {}, note: "起動音のモード(full / always / off)を読む" }],
  dx12_set_startup_sound_mode: [{ args: { mode: "off" }, note: "起動音を鳴らさない(次の起動から。デバイスも開かない)" }],
  // v3.6.0 / v3.7.0: 統合で足した method の例(マニフェストの作り直しの前でも、ここで例を持つ)
  dx12_get_physical_camera: [{ args: { name: "Main Camera" }, note: "物理カメラの値と EV100・垂直画角を読む。読み取り専用" }],
  dx12_set_physical_camera: [{ args: { name: "Main Camera", enabled: true }, note: "物理カメラを有効にする。未指定の欄は現状維持。enabled:false(既定)は描画に影響しない" }],
  dx12_find_asset_users: [{ args: { path: "textures/brick.png" }, note: "assets からの相対パス。使っているシーン・プレハブ・マテリアルとエンティティ名を返す。削除や改名の前の影響確認に使う" }],
  dx12_list_unused_assets: [{ args: { limit: 100, includeMaybe: true }, note: "どこからも参照されていないアセットを種類別・大きい順に返す。読み取り専用" }],
  dx12_play_changes: [
    { args: { action: "list" }, note: "Stop のあとに残っている Play 中の変更の候補を読む" },
    { args: { action: "apply", indices: [0, 1] }, note: "選んだ変更を編集シーンへ反映する(Undo 1 回で戻せる)。dryRun:true で試せる" },
  ],
  dx12_physics_layers: [
    { args: { op: "get" }, note: "32 レイヤーの名前と衝突の表を読む" },
    { args: { op: "set", collide: [[3, 4, false]], dryRun: true }, note: "レイヤー 3 と 4 を当たらなくする。dryRun は保存しない" },
  ],
  dx12_physics_query: [
    { args: { op: "ray", origin: [0, 5, 0], direction: [0, -1, 0], maxDistance: 20 }, note: "レイを 1 本撃つ。mask / ignore で対象を絞れる" },
    { args: { op: "sphere", origin: [0, 1, 0], direction: [0, 0, 1], radius: 0.5, maxDistance: 5 }, note: "球を飛ばして最初の当たりを返す" },
  ],
  dx12_set_entity_layer: [{ args: { name: "Bullet", layer: "Projectile", dryRun: true }, note: "RigidBody / CharacterController のレイヤーを付け替える。Undo 可" }],
  dx12_game_state: [
    { args: { op: "get", path: "score" }, note: "game.state の値を読む(Play 中)" },
    { args: { op: "set", path: "score", value: 10 }, note: "game.state に値を書く" },
    { args: { op: "list_slots" }, note: "セーブスロットの一覧" },
  ],
  dx12_verify_scene: [{ args: {}, note: "シーンの静的な検査(参照切れなど)。読み取り専用" }],
  dx12_input_actions: [
    { args: { op: "list" }, note: "入力アクションの割り当てと軸の一覧を読む" },
    { args: { op: "set", action: "jump", bindings: ["KEY_SPACE", "PAD_A"], dryRun: true }, note: "キーとパッドを混ぜて割り当てる。dryRun は保存しない" },
  ],
  // W2-NB-B4: TAA v2 / TAAU(BD-B2・BD-B7)。マニフェストの作り直し(統合役)の前でも、ここで例を持つ
  dx12_get_taa_v2: [{ args: {}, note: "TAA v2 の設定(quality・reactive*・rcas*・taauScale ほか)を読む。quality:0 は従来の TAA のまま(1 命令も変えない)。読み取り専用" }],
  dx12_set_taa_v2: [
    { args: { quality: 1 }, note: "v2 を有効にする(履歴の中身が変わるので履歴を捨てる)。TAA が有効(dx12_set_taa enabled:true)で、速度プリパスが走るフレームから効く。反映は次のフレームから。Editor では Undo 1 件" },
    { args: { reactiveScale: 1.0, reactiveMax: 0.9, rcasSharpness: 0.2 }, note: "リアクティブマスク(粒子・半透明の履歴を弱める)と RCAS の強さ。rcasSharpness は 0 が最も強い。未指定の欄は現状維持" },
    { args: { vfxCoverage: true }, note: "UnoFX の粒子をリアクティブマスクへ重ねる(opt-in。既定 false = 従来の挙動)。セッション限りで保存せず、Undo の対象外" },
  ],
  dx12_get_reactive_stats: [{ args: {}, note: "リアクティブマスクの記録(recordedFrames・coverageDrawn・VRAM)と、v2 の履歴が動いているか(v2HistoryActive)。粒子の尾が残るときは quality:1 と reactiveEnabled を確かめる" }],
  dx12_get_taau_stats: [{ args: {}, note: "内蔵 TAAU の状態。requested(頼んだ)・active(計画が TAAU)・resolvedByTaau(直近が解けた)を見比べる。内部 / 表示解像度・mipBias・RCAS・GPU ms も出る" }],
  dx12_set_upscaler: [
    { args: { mode: "taau" }, note: "DLSS の無い PC 向けの内蔵 TAAU(内部解像度は dx12_set_taa_v2 の taauScale。反映は 1〜2 フレーム後に dx12_get_taau_stats と dx12_get_upscaler で確かめる)。mode は off | taa | dlss | taau" },
    { args: { mode: "dlss", quality: "quality" }, note: "DLSS のとき quality は dlaa | quality | balanced | performance。DLSS が使えないときは get_upscaler の fallbackReason" },
  ],
  dx12_get_viewport_prefs: [{ args: {}, note: "ビューポートの表示設定を読む。床グリッド {enabled, snapLinked, opacity} と selectionMarks(選択のトンボ)。変えるのは dx12_set_viewport_prefs(部分更新)。読み取り専用" }],
};

/** 統合ツールの代表の副作用(実際の呼び出しは、振り分け先の旧ツールの副作用で判定する)。 */
const CONSOLIDATED_EFFECT: Record<string, EffectName> = {
  dx12_get_render_settings: "read", dx12_set_render_settings: "write_setting", dx12_get_perf: "read",
  dx12_capture: "read", dx12_edit_terrain: "write_file", dx12_imgui: "runtime",
  // op で変わる(list/get/eval=read、load/scrub/play/stop=runtime、save/edit=write_file、autoplay=write_scene)。最も重い write_scene を代表にする。op ごとの値は opTable。
  dx12_sequence: "write_scene",
  // エディタ操作(M7)。command は op で変わる(list / describe = read、run = write_setting)ので代表は write_setting。op ごとの値は opTable。
  dx12_editor_command: "write_setting", dx12_editor_notify: "write_setting", dx12_editor_select: "write_setting", dx12_editor_modal: "write_setting",
  // 宣言的シーン生成(M11)。plan / 失敗時は何も書かない(または全体をロールバック)が、代表は write_scene。設定(lighting / look / scene / navmesh)も含む。
  dx12_apply_scene_spec: "write_scene", dx12_scene_spec_export: "read",
};

/** マニフェストに無い TS ツールの副作用を、名前と annotations から決める。 */
export function inferEffect(name: string, annotations: Record<string, unknown> | undefined): EffectName {
  if (CONSOLIDATED_EFFECT[name]) return CONSOLIDATED_EFFECT[name];
  if (isGuardedToolName(name)) return "guarded";
  if (RUNTIME_NAMES.has(name)) return "runtime";
  if (WRITE_FILE_NAMES.has(name)) return "write_file";
  if (WRITE_SETTING_RE.test(name)) return "write_setting";
  if (annotations?.readOnlyHint === true) return "read";
  return "write_scene";
}

// ── カテゴリ(マニフェストに category が無い/オフライン時の代役。規則 + 例外) ─────────────────────
const CATEGORY_RULES: [RegExp, string][] = [
  [/^(engine_)/, "fleet"], [/^(git_|gh_)/, "git"], [/^(net_)/, "net"], [/^(imgui_)/, "editor_ui"],
  [/^(terrain_|sculpt_)/, "terrain"], [/^(navmesh_|check_reachable|brain_state)/, "navmesh"],
  [/^(vfx_|.*particle_layer)/, "vfx"], [/^(look_|apply_lighting_preset|list_lights|set_sun)/, "lighting"],
  [/^(decal_)/, "decal"], [/^(sequence(_|$))/, "sequence"], [/^(blender_|model_brief|asset_gap)/, "blender"],
  [/^(jev_|brief$)/, "jev"], [/^(quality_gate|validate_|polish_audit|perceive)/, "quality"],
  [/^(screenshot|focus_and_screenshot|ui_screenshot|render_debug|camera_path|look_compare|view_texture|preview_model|pick|raycast_precise|project_world_to_screen|get_editor_camera|set_editor_camera)/, "capture"],
  [/^(ui_|install_font)/, "ui"], [/^(play|stop|step_frames|key_|mouse_move|get_play_session|record_playtest|run_playtests|autoplay|measure_player)/, "play"],
  [/^(undo|redo|transaction_|batch)/, "undo"], [/^(perf_stats|benchmark)/, "perf"],
  [/^(diagnose|ping|get_mode|get_log|get_script_errors|describe_)/, "diag"],
  [/^(list_assets|asset_info|import_asset|move_asset|delete_asset|reload_assets|read_texture)/, "asset"],
  [/^(create_lua_component|attach_lua_component|read_lua_component|get_lua_component_state|set_lua_property|reload_scripts|eval_lua|create_shader|read_shader|list_shader_templates)/, "lua"],
  [/^(get_|set_)(post_process|ssao|ssr|ssgi|taa|dxr|volumetric_fog|shadow_pcss|contact_shadow|occlusion|depth_prepass|normal_filter|render_scale|quality_preset|shadow_csm|shadow_stats|vram_budget|frame_latency|rt_stats)/, "render"],
  [/^(set_pbr|set_color|set_texture|material_apply|set_mesh_shader|set_sprite_shader)/, "material"],
  [/^(play_anim|get_anim_state|set_anim_param|audio_state)/, "anim"], [/^(get_physics_state|raycast|overlap_)/, "physics"],
  [/^(open_scene|new_scene|save_scene|list_scenes|scene_|organize_scene|get_scene_settings|set_scene_settings|open_project|build_game)/, "scene"],
];

export function categoryOf(name: string): string {
  const n = name.replace(/^dx12_/, "");
  for (const [re, cat] of CATEGORY_RULES) if (re.test(n)) return cat;
  return "entity";
}

// ── 説明文/スキーマの整形 ─────────────────────────────────────────────────────────────

/** 説明の先頭 1 文(検索結果の要約)。句点で切り、長すぎれば省略する。 */
export function firstSentence(desc: string, max = 140): string {
  const flat = desc.replace(/\s+/g, " ").trim();
  const m = /^(.{10,}?[。.!?！？])(?=\s|[^\x00-\x7f]|$)/.exec(flat);
  const s = m ? m[1] : flat;
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

function summarizeType(s: any): string {
  if (!s) return "any";
  if (s.enum) return "enum";
  if (Array.isArray(s.anyOf)) return s.anyOf.map(summarizeType).join("|");
  if (Array.isArray(s.oneOf)) return s.oneOf.map(summarizeType).join("|");
  if (s.type === "array") {
    const inner = summarizeType(s.items);
    if (s.minItems != null && s.minItems === s.maxItems) return `${inner}[${s.minItems}]`;
    return `${inner}[]`;
  }
  if (Array.isArray(s.type)) return s.type.join("|");
  return String(s.type ?? "any");
}

/** zod の shape から params を組む(SDK が tools/list に出すのと同じ JSON Schema を経由する)。 */
export function paramsFromShape(shape: Record<string, z.ZodTypeAny>): ParamDoc[] {
  let js: any;
  try {
    js = zodToJsonSchema(z.object(shape), { strictUnions: true, $refStrategy: "none" } as any);
  } catch {
    return Object.keys(shape).map((name) => ({ name, type: "any", required: false }));
  }
  const required = new Set<string>(js.required ?? []);
  const out: ParamDoc[] = [];
  for (const [name, p] of Object.entries<any>(js.properties ?? {})) {
    const d: ParamDoc = { name, type: summarizeType(p), required: required.has(name) };
    if (Array.isArray(p.enum)) d.enum = p.enum.map(String);
    else if (Array.isArray(p.anyOf)) {
      const lits = p.anyOf.filter((x: any) => Array.isArray(x.enum) || x.const !== undefined);
      if (lits.length === p.anyOf.length) d.enum = lits.flatMap((x: any) => (x.enum ?? [x.const]).map(String));
    }
    if (typeof p.minimum === "number") d.min = p.minimum;
    if (typeof p.maximum === "number") d.max = p.maximum;
    if (p.default !== undefined) d.default = p.default;
    if (typeof p.description === "string") d.desc = p.description;
    out.push(d);
  }
  return out;
}

function paramsFromManifest(ps: ManifestParam[] | undefined): ParamDoc[] {
  return (ps ?? []).map((p) => {
    const d: ParamDoc = { name: p.name, type: p.type, required: !!p.required };
    if (p.enum?.length) d.enum = p.enum;
    if (p.min != null) d.min = p.min;
    if (p.max != null) d.max = p.max;
    if (p.default !== undefined) d.default = p.default;
    if (p.desc) d.desc = p.desc;
    return d;
  });
}

/** 旧ツールの params にマニフェストの説明を補う(TS 側に説明が無い引数だけ)。 */
function mergeParams(tsParams: ParamDoc[], mf: ManifestMethod | undefined): ParamDoc[] {
  if (!mf?.params?.length) return tsParams;
  const byName = new Map(mf.params.map((p) => [p.name, p]));
  return tsParams.map((p) => {
    const m = byName.get(p.name);
    if (m?.desc && !p.desc) return { ...p, desc: m.desc };
    return p;
  });
}

// ── カタログ ────────────────────────────────────────────────────────────────────────

export class Catalog {
  docs: ToolDoc[] = [];
  private byId = new Map<string, ToolDoc>();
  private byAlias = new Map<string, ToolDoc>();

  constructor(docs: ToolDoc[]) {
    this.docs = docs;
    for (const d of docs) {
      this.byId.set(d.id.toLowerCase(), d);
      for (const a of d.aliases) if (!this.byAlias.has(a.toLowerCase())) this.byAlias.set(a.toLowerCase(), d);
      if (d.method && !this.byAlias.has(d.method.toLowerCase())) this.byAlias.set(d.method.toLowerCase(), d);
    }
  }

  /** 名前(旧ツール名 / dx12_ 無し / エンジン method 名 / 別名)から 1 件引く。大文字小文字は無視。 */
  resolve(name: string): ToolDoc | null {
    const n = String(name ?? "").trim().toLowerCase();
    if (!n) return null;
    return this.byId.get(n) ?? this.byId.get("dx12_" + n) ?? this.byAlias.get(n) ?? null;
  }

  get size() { return this.docs.length; }
  names(): string[] { return this.docs.map((d) => d.id); }
}

export function buildCatalog(
  registry: Map<string, ToolEntry>,
  manifest: Manifest | null,
): Catalog {
  const docs: ToolDoc[] = [];
  const claimed = new Set<string>();   // 旧ツールに対応済みのエンジン method 名
  const replaced = replacedByMap();

  for (const t of registry.values()) {
    const bare = t.name.replace(/^dx12_/, "");
    const mf = manifest?.methods.get(bare);
    const isShell = t.tier === "shell";
    // 対応するエンジン method: 同名 method があり、マニフェストの aliases に無関係な別ツールが居ない場合。
    const method = !isShell && mf ? bare : undefined;
    if (method) claimed.add(bare);
    const tsParams = paramsFromShape(t.shape);
    const effect: EffectName = isShell
      ? (t.name === "dx12_call" ? "write_scene" : t.name === "dx12_call_guarded" ? "guarded" : "read")
      : isGuardedToolName(t.name) ? "guarded" : (mf?.effect ?? inferEffect(t.name, t.annotations));   // guarded は TS 側の表でも守る(多層防御)
    const isCore = !isShell && (t.core === true || CORE_SET.has(t.name));
    const coreDescription = t.coreDescription ?? (isCore ? CORE_DESCRIPTIONS[t.name] : undefined);
    docs.push({
      id: t.name,
      kind: isShell ? "shell" : "tool",
      tier: t.tier,
      title: t.title,
      // Core は説明テンプレの先頭 1 文を要約にする(検索結果で最初に読まれる文)。旧ツールの説明文は description に残す。
      summary: firstSentence(coreDescription ?? t.description),
      description: t.description,
      core: isCore,
      ...(coreDescription ? { coreDescription } : {}),
      ...(t.consolidated ? { consolidated: { param: t.consolidated.param, routes: t.consolidated.routes, nested: t.consolidated.nested } } : {}),
      ...(t.opTable ? { opTable: t.opTable } : {}),
      ...(replaced.get(t.name) ? { replacedBy: replaced.get(t.name) } : {}),
      category: isShell ? "meta" : (mf?.category && mf.category !== "uncategorized" ? mf.category : categoryOf(t.name)),
      effect,
      effectClass: effectClassOf(effect),
      mode: mf?.mode ?? "any",
      method,
      aliases: [bare, ...(mf?.aliases ?? []).filter((a) => a !== t.name)],
      keywords: [...new Set([...keywordsFor(bare, mf), ...(t.extraKeywords ?? "").split(WS).filter(Boolean)])],
      params: mergeParams(tsParams, mf),
      timeoutMs: mf?.timeoutMs,
      idempotent: mf?.idempotent ?? (t.annotations?.idempotentHint === true ? true : undefined),
      deferred: mf?.deferred,
      dryRun: mf?.dryRun === "native" ? "native" : mf?.dryRun === "preview" || mf?.dryRun === "rollback" ? "preview" : "static",
      ...(mf?.journal ? { journal: true } : {}),
      next: [...(mf?.next ?? []), ...(EXTRA_NEXT[t.name] ?? [])],
      examples: mf?.examples?.length ? mf.examples : t.examples?.length ? t.examples : EXTRA_EXAMPLES[t.name] ?? [],
      composite: !isShell && !mf,
      destructive: t.annotations?.destructiveHint === true,
      source: mf ? `ts+${mf.source ?? "manifest"}` : "ts",
    });
  }

  // TS ラッパの無いエンジン method(新しく足したもの・ラッパ未作成のもの)。
  if (manifest) {
    for (const mf of manifest.methods.values()) {
      if (claimed.has(mf.name)) continue;
      if (registry.has("dx12_" + mf.name)) continue;
      docs.push({
        id: mf.name,
        kind: "method",
        tier: "engine",
        core: false,
        title: mf.name,
        summary: mf.summary || `エンジン method ${mf.name}`,
        description: mf.summary || "",
        category: mf.category || categoryOf(mf.name),
        effect: mf.effect,
        effectClass: effectClassOf(mf.effect),
        mode: mf.mode ?? "any",
        method: mf.name,
        aliases: [...(mf.aliases ?? []), "dx12_" + mf.name],
        keywords: keywordsFor(mf.name, mf),
        params: paramsFromManifest(mf.params),
        timeoutMs: mf.timeoutMs,
        idempotent: mf.idempotent,
        deferred: mf.deferred,
        dryRun: mf.dryRun === "native" ? "native" : mf.dryRun === "preview" || mf.dryRun === "rollback" ? "preview" : "static",   // rollback(V2)もエンジンが答える
        ...(mf.journal ? { journal: true } : {}),
        next: mf.next ?? [],
        examples: mf.examples?.length ? mf.examples : EXTRA_EXAMPLES["dx12_" + mf.name] ?? [],
        composite: false,
        source: mf.source ?? "manifest",
      });
    }
  }
  return new Catalog(docs);
}
