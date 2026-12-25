# VFX(UnoFX)を置く・時刻を固定して撮る
> 焚き火・松明などの `.uvfx` は `dx12_vfx_place` で置き、`dx12_vfx_seek` で時刻を固定してから決定論で撮る。粒は静止画 1 枚では判断できない。

## 2 系統ある(混ぜない)
- **UnoFX(`.uvfx`)**: `dx12_vfx_place` / `dx12_vfx_seek` / `dx12_vfx_stats`。プリセットは `assets/engine/vfx2/presets/`。**新規はこちら**。
- **旧レシピ(複数レイヤーの放出器)**: `dx12_vfx_library` → `dx12_vfx_apply` → `dx12_vfx_preview`。UnoFX のプリセットはここの一覧に出ない。

## 置く(Editor モードのみ。Play 中は断られる → `dx12_stop`)
```
dx12_vfx_list {}                                                             # 使える名前・長さ・色・光・当たり・params の意味を 1 回で読む
dx12_vfx_place {preset:"p_campfire", position:[0,0,0]}                       # プリセット名(engine/vfx2/presets/ の名前)
dx12_vfx_place {asset:"engine/vfx2/presets/p_torch.uvfx", name:"Torch_1", position:[2,1.5,0]}
dx12_vfx_place {preset:"p_torch", parentName:"TorchPost_1", position:[0,1.2,0]}  # 親(parent=entityId / parentName)の下に置く
```
- `preset` と `asset` は排他。どちらか 1 つ。`parent` と `parentName` も排他。
- 返り値の `entityId` を控える(seek の対象指定に使う)。置いた操作は Undo 1 件(`AI: vfx_place`)。
- 粒子は次のフレームから出る。置いた直後に撮らない。

## プリセット(`engine/vfx2/presets/`)
| 名前 | 内容 |
|---|---|
| `p_campfire` | 焚き火(炎・煙・火の粉) |
| `p_torch` | 松明の炎 |
| `p_embers_drift` | 漂う火の粉 |
| `p_sparks` | 火花 |
- 一覧は `assets/engine/vfx2/presets/*.uvfx`(アセットブラウザの `.uvfx` もダブルクリックで置ける)。名前が合わないとエラーの `fix` に置ける場所が出る。
- 斬撃・魔法陣・爆発などの形のあるエフェクトも同じ `preset` で置ける。名前は `dx12_vfx_list`（`name` を渡すと params の値まで）。書式は `docs/VFX_LAYERS.md`。
- 置いたものは周りを照らす（`VfxComponent.lights`）。古いシーンのものは OFF のまま。
- 自作は `.uvfx` を assets 配下へ置いて `asset:` で渡す。中身の誤りは読み込み時に場所つきで出る。
- DN5 で `p_smoke_column`・`p_dust_motes`・`p_snow_blizzard`・`p_rain_heavy`・`p_fireflies`・`p_waterfall_mist`・`p_sparks_weld` が加わる（入ったらこの表へ足す）。`dx12_vfx_place` の `preset` は名前だけでよい。

## `.uvfx` の衝突・面（update / init のモジュール）
- `collision`（update の**最後に 1 個**）: 画面の深度で当たる。`restitution`(0..1) / `friction` / `thickness`(m) / `radiusScale` / `response`(`bounce`=跳ねる・`stop`=止まる・`kill`=消す) / `restSpeed` / `maxSteps`(1..4 の整数)。**画面に映っている面にだけ効く**。
- `plane`（update。`collision` の**前**に最大 4 枚）: 画面の外でも効く平面。`normal`（正規化される。この側が自由）と `d`（`n・p + d = 0`）。係数は `collision` から借りるので、`plane` だけでは置けない。
- `shape` の `kind:"depthSurface"`（init）: `size`＝放出体の箱の半寸法。画面に投影した矩形の中の深度の面から出す（雨のしぶき等）。
- 当たったかは `dx12_vfx_probe` の `flags`（bit0 静止・bit1 衝突済み）で読む。

## `.uvfx` の render の欄
- `sort`: `auto`(alpha は `viewDepth`・加算は `none`) / `viewDepth` / `viewDistance` / `oldestFirst` / `none`。`sortPriority`(0..15)。**加算に `sort` を付けても無駄**（順序が結果に出ない）。`dx12_vfx_stats` の `sortOverflow` が増えたら上限超え。
- `softMode`: `linear`(従来) / `contrast` / `sphere`(粒子を球とみなす厚み)。`softDistance`(m)・`softContrast`(0.1..16)。
- `resolution`: `full`(書かない既定) / `half` / `auto`、`velocity`: `{write, alphaMin}`（粒子の速度を TAA へ渡す）。**W2-D3 の統合後に有効**。それまでは未知のキーとして警告つきで無視される。

## ゲームの中で 1 回出す・当たりを受け取る(Lua。Play 中だけ)
```lua
fx:spawn{ asset="p_slash_arcane", x=p.x, y=p.y, z=p.z, yaw=90, onEvent=function(hit) log(hit.name, hit.x, hit.y, hit.z, hit.radius) end }
```
- 終わったら自動で消える。当たりの時刻と半径は `.uvfx` の `events`(`dx12_vfx_list` の `hits`)。ループするもの(炎)は `life=秒` を付ける。揺れ止めは `screen=false`。

## 時刻を固定して撮る
```
dx12_vfx_seek {t:1.5}                          # 全 VFX を 1.5 秒の状態へ決定論で移して止める(同じ t は同じ絵)
dx12_vfx_seek {t:2.0, entity:<entityId>}       # 1 つだけ(name:"名前" でも指せる)
dx12_vfx_seek {t:0, resume:true}               # 頭から再生を続ける(止めない)
dx12_screenshot_final {deterministic:true, path:"shots/fire_t1p5.png"}
```
- `t` は 0〜60 秒。固定ステップ(1/60s)で再シミュレーションして止まる。**撮るのは seek の後に 1 フレーム以上回してから**。
- `resume:false`(既定)は止めたまま。撮り終えたら `resume:true` で戻す。
- 対象が無ければ先に `dx12_vfx_place`。

## 出ているかの確認
```
dx12_vfx_stats {}      # gpuReady / gpuFailed / poolUsed / poolCapacity / instances / vramBytes / lastError / list
```
- `gpuFailed:true` なら `lastError` を読む(シェーダ `.cso` が無いビルドなど)。VFX の予算は品質プリセット(`dx12_get_quality_preset`)の VFX の行に従う。
- 画が出ない → `dx12_vfx_stats` の `instances` と、`dx12_vfx_seek` 後の撮影を確認。ゴールデンは seek で時刻を固定し、DLSS を切って撮る。

## 次に読む
`dx12_guide {topic:"sequence"}`(カメラワークと一緒に VFX を動かす)/ `dx12_guide {topic:"lighting"}`(炎の周りの絵作り)
