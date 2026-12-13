# Git / GitHub の使い方
> 状態を読む → 案を作る → dryRun → 実行 → 結果を読む。破壊的・外向きの操作は人の承認が要る。

エディタの Git 窓と同じ関数を呼ぶ。操作は同時に 1 本だけ(実行中は `E_GIT_BUSY`)。

## 典型の流れ(コミットして送る)
1. `dx12_git_status` … ブランチ・変更・`ahead/behind`・`stashCount`・`checkpointCount`・`mergeInProgress` を 1 回で読む。
2. `dx12_git_commit_suggest` … 変更(シーンは中身まで読む)からメッセージの案。そのまま使うか直す。
3. `dx12_git_commit {message, dryRun:true}` … 実行せずに `wouldChange[{path,status}]` と `wouldBeBlockedByLargeFile` を返す(承認は要らない)。
4. `dx12_git_commit {message}` … 承認を得てから撃つ。一部だけなら `dx12_git_stage {paths}` → `dx12_git_commit {stagedOnly:true}`。
5. `dx12_git_push` … 外向き。人が頼んだときだけ。`origin` と今のブランチ名を明示して送る(保存点 `refs/uno/*` は送らない。force push は無い)。

作業ツリーを変える操作(commit / checkout / merge / pull / revert / discard / restore / stash / PR checkout / 保存点の復元)の返り値は共通:
`{succeeded, output, changedFiles[{path,status}], checkpoint{ref,reason}|null, sceneReloaded, sceneGeneration}`。
開いているシーンのファイルが変わったときはエディタが自動で読み直し(`sceneReloaded:true`)、未保存の編集は操作の前に保存される。
`dryRun:true` を受けるもの: `git_commit` `git_pull` `git_merge` `git_checkout` `git_discard` `git_stash_apply` `git_revert` `git_restore_file` `git_checkpoint_restore` `gh_pr_checkout` `gh_pr_create` `gh_release_create`。

## 長い操作(push / pull / fetch / checkout / merge / PR 作成 / リリース作成)
エンジンの Git ワーカーで走る。メインスレッド(エディタの描画)は止まらず、完了したときに結果が返る。
- `background:true` … 待たずに `{started, opId}` を返す。進み具合と結果は `dx12_git_op_status {opId?}`(`progress` に git の進捗行、`last` に結果)。
- `dx12_git_op_cancel` … 実行中のネットワーク操作を止める(`E_CANCELLED`)。止めた後は `dx12_git_status`。
- Play 中は作業ツリーを変える操作を受け付けない(`E_MODE_CONFLICT`、`fix` の `dx12_stop` を撃ってから撃ち直す)。

## 競合
1. `dx12_git_conflict_forecast` … 取り込む前に、競合しそうなファイルを予報する(通信なし。先に `dx12_git_fetch`)。
2. `dx12_git_pull` / `dx12_git_merge` が競合すると、エラーにはならず `succeeded:false` `mergeInProgress:true` `conflicts[]` で返る。
3. シーンの競合は `dx12_git_scene_conflicts` で項目ごと(`ours` = 自分 / `theirs` = 取り込む側)に読み、`dx12_git_scene_resolve {scene, all:"ours"|"theirs"}` か `choices[]` で解決する(承認が要る)。
4. 全部直したら `dx12_git_commit` でマージを完了。やめるなら `dx12_git_merge_abort`。

## 戻す(保存点・退避)
- 破壊的な操作の前にエンジンが**保存点**を自動で作る(`checkpoint` に出る)。自分で作るなら `dx12_git_checkpoint_create {reason}`。
- `dx12_git_checkpoint_list {ref}` で保存点と今の差を読み、`dx12_git_checkpoint_restore {ref, dryRun:true}` → 承認 → 実行。戻す直前の状態も保存点に残る。
- 変更を一時避けるなら `dx12_git_stash_push` → 後で `dx12_git_stash_apply {sha}`(`dx12_git_stash_list` で sha)。
- 変更の破棄は `dx12_git_discard`(破棄前の中身は `.dx12/discarded/` に退避)。コミットを打ち消すのは `dx12_git_revert {sha}`(履歴は書き換えない)。

## LFS と大きいファイル
100MB 超は `dx12_git_lfs_track` で LFS に載せてから撃ち直す(`E_LARGE_FILE`)。ロックは `dx12_git_lfs_locks` → `dx12_git_lfs_lock`。

## PR・Issue・Actions・リリース(`dx12_gh_*`)
- 読み取り: `gh_account` `gh_pr_list` `gh_pr_view` `gh_issue_list` `gh_run_list` `gh_run_log` `gh_release_list`。CI が落ちたら `gh_run_list` → `gh_run_log {runId}`。
- PR を出す流れ: `dx12_git_commit` → `dx12_gh_pr_create {dryRun:true}`(宛先と案を確認)→ 承認 → `dx12_gh_pr_create`(今のブランチの push も行う)。
- 書き込み(`gh_pr_create` `gh_pr_merge` `gh_pr_comment` `gh_issue_create` `gh_issue_comment` `gh_issue_close` `gh_run_rerun` `gh_release_create`)は公開される・取り消せない。

## 承認が要る操作(guarded)
commit / checkout / merge / pull / push / discard / restore / revert / stash の戻し・消去 / 保存点の復元 / シーン競合の解決 / ブランチ削除 / LFS 解除と、書き込みの `gh_*` 8 種。手順は `dx12_guide {topic:"safety"}`。`git_fetch` / `git_stage` / `git_unstage` / `git_stash_push` / `git_checkpoint_create` / `git_lfs_track` / `git_lfs_lock` / `git_branch_create` は承認が要らない。

## 失敗の読み方(`error_code` と `fix`)
`fix` はそのまま撃ち直せる。人にしか直せないもの(ログイン・初期化・リモート設定)の `fix` は `dx12_editor_notify`。
- `E_DIRTY_TREE` → `git_stash_push` か `git_commit`。`E_NON_FAST_FORWARD` → `git_pull`(force push はしない)。`E_LARGE_FILE` → `git_lfs_track`。
- `E_SCENE_CONFLICT` → `git_scene_conflicts`(エディタの確認待ちなら人の選択待ち)。`E_MODE_CONFLICT`(Play 中)→ `dx12_stop`。
- `E_AUTH` / `E_GH_NOT_LOGGED_IN` / `E_GH_OLD` / `E_NO_REMOTE` / `E_NOT_REPO` → 人に頼む。`E_GIT_TIMEOUT` / `E_GIT_BUSY` → `git_status` / `git_op_status`。
- `E_LOCKED` → `git_lfs_locks`、持ち主に頼む。`E_ENGINE_TOO_OLD` → エンジンを更新。

## やらないこと
頼まれていない push・GitHub への書き込み・他の人の LFS ロックの解除はしない。人が編集中のシーン(`autosave.blockedByHumanEdits`)を commit / checkout で巻き込まない。
