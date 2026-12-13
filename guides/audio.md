# 音: エディタの効果音・起動音・起動画面（と音の観測）
> UI 効果音は `dx12_get_editor_sfx` / `dx12_set_editor_sfx`、鳴るかの判定は `dx12_editor_sfx_play {dryRun:true}` と `dx12_editor_sfx_log`。**テストでは実音を鳴らさない**。

## UI 効果音（editor バス）
```
dx12_get_editor_sfx {}                                   # mode / avSyncDelayMs / headless / gamePlaying / stats
dx12_set_editor_sfx {mode:"subtle"}                      # off | subtle(既定) | standard | detailed。即反映して保存
dx12_set_editor_sfx {avSyncDelayMs:25}                   # 絵と音のずれの補正(0〜60 ms)
dx12_editor_sfx_play {cue:"play.start", dryRun:true}     # 鳴らさず「今なら」の判定だけ返す
dx12_editor_sfx_log {since:0}                            # 判定のログ。次は返った lastSeq を since へ
```
- `cue` は 27 種（ID `play.start` か列挙子名）。不明なら引数エラー。
- 返りの `decision` = `{play, reason, gainDb, delayMs, pitchCents, slot, stolenSlot, rm}`。`play:false` のとき `reason` が理由。`rm` は Reduce Motion の別版かどうか。
- `--background` / `--headless` ではデバイスを開かず、判定とログだけが残る（`headless:true`・`submits` は 0）。**検証は `dryRun:true` と `editor_sfx_log` で行い、実音に頼らない**。
- editor バスは master の外にあり、`audio:setMasterVolume(0)` では黙らない。静かにしたいなら `mode:"off"`。
- `dryRun` を付けない `editor_sfx_play` は実際に鳴らす（人の PC では使わない）。

## 起動音と起動画面（次の起動から効く）
```
dx12_get_startup_sound_mode {}                  # full | always | off
dx12_set_startup_sound_mode {mode:"off"}        # 鳴らさない。デバイスも開かない
dx12_get_splash_style {}                        # 実効の値(--splash-style・UNO_SPLASH_STYLE が設定より優先)
dx12_set_splash_style {style:"standard"}        # rich(既定) | standard(従来の絵)
```
- どちらも `%APPDATA%` 側の `editor_state.json` に保存し、返りの `appliesFrom` が `next launch`。UI は W3 の設定窓。
- 起動画面の絵の確認は `--splash-preview`（PNG 連番）。実窓を AI が出さない。

## ゲーム内の音を観測する
```
dx12_audio_state {}      # バス・メーター・ボイス・リバーブ(数値だけ)
```
- Play 中のゲームの音量は `audio:setMasterVolume(0)` で 0 にしてから回す。バスの値は `audio_state` で確かめる。

## 次に読む
`dx12_guide {topic:"test"}`（テストの回し方）/ `dx12_guide {topic:"errors"}`（エラーコード）
