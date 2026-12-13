# 視覚レビュー（dx12_shot_review）で絵を数で見る
> 置いた・変えたあとの絵を、4 視点のシート 1 枚と数値で確認する。issue の `fix` をそのまま撃ち、もう一度レビューして消えたか確かめる（閉じたループ）。

## 使い方
```
dx12_call {name:"dx12_shot_review", args:{target:"Boss"}}                      # hero 4 視点（既定）
dx12_call {name:"dx12_shot_review", args:{target:"scene", preset:"overview"}}   # シート全体を俯瞰
dx12_call {name:"dx12_shot_review", args:{target:"FX_torch", vfxSeek:1.2}}      # VFX は時刻を固定して撮る
dx12_call {name:"dx12_shot_review", args:{target:{group:["A","B"]}, detail:"high"}}
```
- `target`: エンティティの id / 名前 / `"scene"` / `{group:[…]}`。`preset`: hero（斜め前・被写体が画角の 4 割）/ overview（俯角 60°）/ detail（hero で texture の低い領域へ寄る）/ turntable（45° × 8）。
- 返り値: 画像 = シート 1 枚（2×2 の JPEG。28px のパッチに揃えてあり約 1,700 トークン。`detail:"high"` で約 4,800）。本文 = `{summary, issues, views, imageTokens, payloadBytes}`。
  原寸の PNG は inline では返さない（各視点の `file` と `resource_link`）。細部は `returnImages:"views"`（縮小 JPEG）か、`dx12_screenshot_final {crop, maxEdge}`。
- 撮影は決定論（`step_frames` 8 + `screenshot_final {deterministic}`）。同じ入力は同じ結果になる。時間の指標は連写（`temporalFrames`、既定 4。0 で省く）。
- 呼ぶだけでカメラは動くが、終われば元のエディタカメラへ戻す。エディタのシーンは書き換えない（`autoFix` を付けたときだけ表示の設定を変える）。

## issue の読み方
各 issue は `{code, severity, view, evidence:{metric, value, limit}, fix:{tool,args}|null}`。severity は blocking / major / minor。**blocking を上から直す**。

| code | 見ているもの | 直し方（fix の宛先） |
|---|---|---|
| OVEREXPOSED / UNDEREXPOSED | 対数平均の輝度の ΔEV（中間灰 0.18 に対して） | `dx12_set_post_process`（露出。モードで `exposure` か `evComp`） |
| CLIPPED_HIGHLIGHTS | 白飛び率（max(R,G,B) ≥ 250） | `dx12_set_post_process`（露出を半段下げる） |
| CRUSHED_SHADOWS | 黒つぶれ率（線形輝度が極小） | 補助光が無ければ `dx12_apply_lighting_preset`（studio）。あるなら光を足す |
| COLOR_CAST | 中間調の a*・b* の平均 | 光の色（`dx12_set_sun {kelvin}`）か環境光。自動の fix は無い |
| OVERSATURATED | 彩度の p95 | `dx12_set_post_process`（saturation を下げる） |
| FLAT_LIGHTING | 局所コントラストと litFacing が両方低い | 主光源の向き・強さを変える。自動の fix は無い |
| TEMPORAL_SHIMMER | 連写の画素ごとの揺れ + 高域の符号反転 | `dx12_set_taa {enabled:true}` / `dx12_set_ssgi {feedback}`（時間蓄積） |
| TARGET_OFFSCREEN / TARGET_TOO_SMALL | perceive の fullyInView / projectedExtent | 被写体か `views` を見直す（カメラ側の問題。fix は無い） |
| VFX_LOW_COVERAGE | VFX が画面に出ている面積（時間で動くとき） | レシピの rate / scale。`vfxSeek` を付けると測らない |

## 閉じたループ
1. `dx12_shot_review {target}` → `issues` を読む。
2. `issue.fix` があれば `dx12_call {name: fix.tool, args: fix.args}`（数値を直すだけで、そのまま撃てる形）。
3. もう一度 `dx12_shot_review`。**issue が消えたこと**を確かめて終わる（消えなければ別の原因。`evidence` を見て別の手段へ）。
- `autoFix:true`: blocking で fix が「表示の設定だけ」（ポスト・TAA・露出）のものを 1 トランザクションで当て、1 回だけ撮り直す。Undo 1 回で戻る。ライティングのプリセットや SSGI は人の判断なので自動では当てない。シーンのエンティティは変えない。
- 適用した直後に確かめたいときは、`dx12_vfx_apply` / `dx12_apply_scene_spec` / `dx12_apply_lighting_preset` に `review:true`。hero 1 視点（長辺 768px・連写なし）のミニレビューが返り値に付く。

## 閾値
`reviewRules.limits.json` が出どころ（TS に数値は書かない）。メインのレビューで固定してあり、変えるときはメインの承認とファイルの `history`（日付・変えた閾値・理由）への追記が要る。VFX のちらつきの閾値は `tools/bench/vfx_shimmer.limits.json` をそのまま使う。

## 罠
- ΔEV は **LDR の絵**（トーンマップ後）から測る。ホラーの暗さは UNDEREXPOSED になりうる。意図どおりなら major を直さなくてよい（blocking だけ見る）。
- `compareTo:"pt"` は Cinematic と、tools/parity の venv があるときだけ（無ければ skipped）。基準画像は `<project>/.dx12/review_reference/<baselineId>/<視点名>.png`。`compareTo:"baseline"` は `.dx12/review_baselines/…`。
- 手前に別のエンティティがあると、カメラは yaw を ±15° ずつ最大 4 回ずらして避ける。避けきれなければ `camera.occluded:true`。
- `dx12_vfx_preview` も同じ遮蔽の回避を使い、測るとき他の放出器を止める（終われば戻す）。床ごと退避しない。
