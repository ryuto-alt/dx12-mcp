// ツールモジュールの読み込み(= 登録)順。ここの並びが tools/list の並びになるので、入れ替えない。
// shell 5 本が先頭、続いて旧 220 本(index.ts から機械分割したモジュール群)。
import "./shell.ts";
import "./read.ts";
import "./edit.ts";
import "./undo.ts";
import "./spawn.ts";
import "./play.ts";
import "./imguiInput.ts";
import "./physics.ts";
import "./render.ts";
import "./sceneNaming.ts";
import "./testplay.ts";
import "./playtestStore.ts";
import "./blender.ts";
import "./materialAnim.ts";
import "./multiplayer.ts";
import "./assets.ts";
import "./composite.ts";
import "./capture.ts";
import "./uiAssets.ts";
import "./pick.ts";
import "./terrain.ts";
import "./vfx.ts";
import "./lighting.ts";
import "./sequence.ts";
import "./decals.ts";
import "./navmesh.ts";
import "./diag.ts";
import "./quality.ts";
import "./git.ts";
import "./jev.ts";
import "./perceive.ts";
import "./qualityGate.ts";
// Core の統合ツール(旧ツールの登録表を引くので、旧ツールの全モジュールより後ろ)と、マニフェストの expose:"core" による動的昇格。
import "./coreTools.ts";
// dx12_sequence(シーケンサー .dxseq の Core ツール。エンジンの sequence_* を op で束ねる。旧ツールを持たない)。core 面だけ tools/list に出る。
import "./sequenceCore.ts";
// DXR パストレーサー(地上真値レンダラ。Q1a)。legacy 面には出さない(旧 220 本のスナップショットを凍結したまま保つ)。full 面ではフリート / ジョブの手前(旧 220 本の直後)。
import "./pathTracer.ts";
// 仮想ジオメトリ(Nanite 風): dx12_vg_stats / dx12_set_virtual_geometry。legacy 面には出さない。full 面ではパストレーサーの次。
import "./virtualGeometry.ts";
// ビルド・パック・ロード画面(dx12_unopak_inspect / dx12_build_verify_output / dx12_loading_screen_*)。legacy 面には出さず、どの面でも tools/list には出さない長尾。
import "./buildPack.ts";
// 材質シェーディング設定(マルチスキャッタ): dx12_get_shading / dx12_set_shading。legacy 面には出さない。full 面では仮想ジオメトリの次。
import "./shading.ts";
// 品質プリセット(FU-E-40): dx12_get_quality_preset / dx12_set_quality_preset。legacy 面には出さず、どの面でも tools/list には出さない(長尾)。
import "./qualityPreset.ts";
// ヒエラルキーのフォルダ解除(dx12_ungroup_folder。作成は dx12_group_entities の folder 引数)。legacy 面には出さず、どの面でも tools/list には出さない(長尾)。
import "./folders.ts";
// Git / GitHub の追加ツール(M-1。履歴・差分・ステージ・退避・保存点・LFS・競合・PR・Issue・Actions・リリースの 43 本)。legacy 面には出さず、どの面でも tools/list には出さない(長尾)。
import "./gitOps.ts";
// Lua で仕掛けて N フレーム進めて読む合成ツール(dx12_lua_step)。eval_lua と同じく guarded。legacy 面には出さない。full 面では仮想ジオメトリの次。
import "./luaStep.ts";
// Lua のユニットテスト(dx12_lua_test。--lua-test の別プロセスを走らせて結果を整える)。legacy 面には出さない。full 面では lua_step の次。
import "./luaTest.ts";
// 書き換えられない正解(dx12_oracle。Q2): 金画像・性能予算・封印台帳。seal だけ guarded。legacy 面には出さない。full 面では lua_step の次。
import "./oracles.ts";
// Blender の配置をそのまま置く(dx12_blender_place)。legacy 面には出さない。full 面では oracle の次。
import "./blenderPlace.ts";
// 高品質 PBR 素材(Blender 経由): dx12_material_search / dx12_blender_material_apply / dx12_material_bake。legacy 面には出さない。full 面では blender_place の次。
import "./material.ts";
// フリート(専用エンジンの管理)。full 面では旧 220 本の後ろ(tools/list の末尾)。
import "./fleet.ts";
// ジョブ API(長い処理の非同期実行。docs/MCP_FLEET_DESIGN.md「ジョブ API」)。
import "./jobs.ts";
// エディタ操作(M7): dx12_editor_command / dx12_editor_state(core)+ dx12_editor_notify / dx12_editor_select(長尾)。
// エディタのコマンド表(メニュー・ショートカット・パレットと同じ)を名前で実行し、選択・窓・モーダルなどの状態を読む。中身は editorOps.ts。
import "./editorTools.ts";
// 宣言的シーン生成(M11): dx12_apply_scene_spec(core)+ dx12_scene_spec_export(長尾)。仕様 JSON を差分適用 → 自動検証 → 失敗は specPatch で返す。中身は ../sceneSpec/。
import "./sceneSpec.ts";
// 視覚回帰と性能ゲート(MCP-01): dx12_visual / dx12_perf_gate。legacy 面には出さない長尾ツール(tools/list には出さず dx12_call で使う)。
import "./visual.ts";
// 視覚レビュー(MCP-03b / DN1): dx12_shot_review。legacy 面には出さない長尾ツール(tools/list には出さず dx12_call で使う)。
import "./review.ts";
// プレイ記録(D2): dx12_playlog_list / digest / window / shot / issues / resolve / discard / bookmark / to_playtest。legacy 面には出さず、どの面でも tools/list には出さない長尾。中身は ../playlog/。
import "./playlog.ts";
// verify_scene(V3): dx12_verify_scene。静的検査(エンジンの verify_scene)+ 数フレームの Lua エラー + 到達性 + 見た目。legacy 面には出さず、どの面でも tools/list には出さない長尾。中身は ../verifySceneCore.ts。
import "./verifyScene.ts";
