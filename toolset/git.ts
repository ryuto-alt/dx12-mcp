// Git / GitHub
// index.ts から機械分割したモジュール(コードの移動のみ・挙動不変)だったものに、M-1(Git / GitHub の全操作)を足した。ツールの登録順は index.ts の import 順で決まる。
import { z } from "zod";
import { engine, reg, run } from "./core.ts";

// ════════════════════════════════════════════════════════════════
//  Git / GitHub — エディタの「Git」「GitHub」「Git チーム」窓と同じ操作を AI からも撃てるようにしたもの。
//  対象はプロジェクトフォルダの git リポジトリ。操作の本体はエンジンの src/project/ にあり、ここは薄い窓口。
//  ★まず dx12_git_status を読むこと。未コミットの変更やマージ中かどうかで次に撃てる操作が変わる。
//  ★典型の流れ・承認が要る操作の一覧は dx12_guide {topic:"git"}。
//  ★長い操作(push / pull / fetch / checkout / merge / commit / PR 作成 …)はエンジンの Git ワーカーで走り、終わると結果が返る。
//    background:true なら待たずに {started, opId} が返り、dx12_git_op_status で結果を読む。止めるのは dx12_git_op_cancel。
//  ★エンジンが古くてこれらの method を持たないときは E_ENGINE_TOO_OLD(「エンジンが古いため使えません」)で返す。
// ════════════════════════════════════════════════════════════════

/** Git / GitHub の追加ツール(M-1)が入る予定のエンジンの版(表示用。リリース時に確定する。判定には使わない = 版に頼らず method の有無で見る)。 */
export const GIT_MCP_MIN_ENGINE = "3.1.0";

/** エンジンへ撃つ。method をエンジンが持たない(古い)なら、打ち間違いではなく更新の案内にする。 */
export async function g(method: string, args: Record<string, unknown>): Promise<unknown> {
  try {
    return await engine.call(method, args);
  } catch (e: any) {
    if (e?.errName === "E_UNKNOWN_TOOL" || e?.code === 8 || /unknown method/i.test(String(e?.message ?? ""))) {
      const err: any = new Error(`このエンジンは新しい Git 機能に対応していません。Git 強化を含むビルド（v${GIT_MCP_MIN_ENGINE} 以降の予定）に更新してください: method '${method}' をエンジンが持たない`);
      err.errName = "E_ENGINE_TOO_OLD";
      err.errCause = "エンジンが古いか、Git / GitHub の MCP 強化を含まないビルド。名前の打ち間違いではない";
      err.errFix = [
        { tool: "dx12_doctor", args: {}, why: "エンジンの版とマニフェストを確認する" },
        { why: `Git 強化を含むエンジン(v${GIT_MCP_MIN_ENGINE} 以降の予定。版は未確定)へ更新、または最新をビルドして再起動する。MCP サーバ(Node)の再起動は要らない` },
      ];
      throw err;
    }
    throw e;
  }
}

export const READ = { readOnlyHint: true };
export const WRITE = {};
export const DESTRUCTIVE = { destructiveHint: true };

export const background = z.boolean().optional().describe("true: 待たずに {started, opId} を返す。進み具合と結果は dx12_git_op_status、止めるのは dx12_git_op_cancel。");
export const dryRun = z.boolean().optional().describe("true: 実行せず、何が変わるか(wouldChange[{path,status}] / sceneWouldReload)だけ返す。確認(承認)は要らない。");

// ════════════════════════════════════════════════════════════════
//  状態・ブランチ(読み取り)
// ════════════════════════════════════════════════════════════════

reg(
  "dx12_git_status",
  "Git 状態",
  "プロジェクトの git 状態を 1 回で返す: {branch, detached, upstream(無ければ null), ahead/behind(upstream が無い・数えられないときは null), remoteUrl, changedFiles[{path,status,staged}], mergeInProgress, repoState(none|merging|rebasing|cherry-picking|reverting), conflicts[], githubUser(10 分キャッシュ), lfs{installed,repoUsesLfs,hooksInstalled,trackedPatterns[]}, stashCount, checkpointCount, opRunning}。status は A=追加/未追跡 M=変更 D=削除 R=リネーム U=競合。★何かする前にこれを読む。changedFiles が空でないと dx12_git_merge は弾かれるし、repoState が none 以外の間は途中の操作を終えるまで他の操作を重ねないこと。ahead>0 ならプッシュ待ち、behind>0 ならプル待ち。lfs.repoUsesLfs=false で 100MB 以上のファイルがあるとコミットは E_LARGE_FILE で止まる。",
  {},
  READ,
  () => run(() => g("git_status", {})),
);

reg(
  "dx12_git_branches",
  "ブランチ一覧",
  "ローカルブランチの一覧と、今いるブランチを返す: {current, branches[{name,current}]}。dx12_git_checkout / dx12_git_merge へ渡す名前はここから取る（推測しない）。",
  {},
  READ,
  () => run(() => g("git_branches", {})),
);

// ════════════════════════════════════════════════════════════════
//  ステージ・コミット・破棄
// ════════════════════════════════════════════════════════════════

reg(
  "dx12_git_commit",
  "コミット",
  "変更をコミットする。既定は全部ステージしてコミット(git add -A && git commit)。stagedOnly:true ならステージ済みのものだけ。マージのコンフリクトを解消した後の『マージを終わらせるコミット』もこれ。★先に dryRun:true で、コミットされるファイルと 100MB 超の有無を確かめられる(承認は要らない)。★未解消のコンフリクトが残っていると E_SCENE_CONFLICT。user.name/email が未設定なら自動でこのリポジトリにだけ設定する。★LFS の対象外で 100MB 以上のファイルがあると何もステージせず E_LARGE_FILE(details.files に一覧。fix の dx12_git_lfs_track で LFS に載せる)。返り値 {succeeded, exitCode, output, branch, commit, changedFiles[], checkpoint, sceneReloaded, sceneGeneration}。message の案は dx12_git_commit_suggest。",
  {
    message: z.string().optional().describe("コミットメッセージ。何を変えたかが分かる 1 行以上(dryRun 以外は必須)。"),
    stagedOnly: z.boolean().optional().describe("true: ステージ済みのものだけコミットする(既定は全部ステージ)。"),
    dryRun: dryRun, background: background,
  },
  {},
  (a: Record<string, unknown>) => run(() => g("git_commit", a)),
);

// ════════════════════════════════════════════════════════════════
//  ブランチ・マージ
// ════════════════════════════════════════════════════════════════

reg(
  "dx12_git_checkout",
  "ブランチ切替/作成",
  "ブランチを切り替える。create:true なら新規作成して切り替える。★切り替えでプロジェクトの assets が入れ替わる（シーンや .hlsl が消える/増える）ことがある。返り値の changedFiles / sceneReloaded / sceneGeneration で分かる。エディタで開いているシーンが変わったときは自動で読み直される。dryRun:true で変わるファイルを確かめられる。Play 中は E_MODE_CONFLICT（fix の dx12_stop を撃ってから撃ち直す）。",
  {
    name: z.string().describe("ブランチ名。既存へ切り替えるなら dx12_git_branches の名前をそのまま渡す。"),
    create: z.boolean().optional().describe("true なら新規作成して切り替える（git checkout -b）。既定 false。"),
    dryRun: dryRun, background: background,
  },
  DESTRUCTIVE,
  (a: Record<string, unknown>) => run(() => g("git_checkout", a)),
);

reg(
  "dx12_git_merge",
  "ブランチをマージ",
  "name のブランチを『今いるブランチ』へ取り込む（エディタの Git 窓のマージと同じ）。既定は --no-ff＝どこから取り込んだかが履歴に残る。★未コミットの変更があると E_DIRTY_TREE（fix: dx12_git_stash_push / dx12_git_commit）。★コンフリクトすると succeeded:false・mergeInProgress:true・conflicts[] で返る（エラーにはしない）。シーンの競合は dx12_git_scene_conflicts → dx12_git_scene_resolve、他のファイルは直して dx12_git_commit で完了、やめるなら dx12_git_merge_abort。dryRun:true で取り込まれるファイルを確かめられる。返り値 {succeeded, exitCode, output, mergedFrom, into, mergeInProgress, conflicts[], changedFiles[], checkpoint, sceneReloaded, sceneGeneration}。",
  {
    name: z.string().describe("取り込み元のブランチ名（dx12_git_branches から取る）。今いるブランチは指定できない。"),
    noFastForward: z.boolean().optional().describe("true(既定): --no-ff でマージコミットを必ず作る。false: 早送りできるときは履歴を一直線にする。"),
    dryRun: dryRun, background: background,
  },
  DESTRUCTIVE,
  (a: Record<string, unknown>) => run(() => g("git_merge", a)),
);

reg(
  "dx12_git_merge_abort",
  "マージを中止",
  "進行中のマージを取り消して、始める前の作業ツリーへ戻す（git merge --abort）。コンフリクトを解消しきれないときの逃げ道。マージ中でなければ失敗する（dx12_git_status の mergeInProgress で確認）。マージで取り込んだ変更は捨てられ、開いているシーンが読み直されることがある。",
  {},
  DESTRUCTIVE,
  () => run(() => g("git_merge_abort", {})),
);

// ════════════════════════════════════════════════════════════════
//  リモート(push / pull / fetch)
// ════════════════════════════════════════════════════════════════

reg(
  "dx12_git_push",
  "プッシュ",
  "今のブランチをリモートへ送る（origin と今のブランチ名を明示して -u で送る。remote.*.push の設定に任せないので、保存点 refs/uno は送らない。force push は無い）。★【外向きの操作】＝押した内容は他人から見える場所へ出る。ユーザーが明示的に頼んでいないなら撃たないこと。ネットワーク操作なので Git ワーカーで走り、時間制限なし（止めるのは dx12_git_op_cancel）。background:true で待たずに opId を受け取れる。返り値 {succeeded, exitCode, output, branch, errorKind, pushed}。失敗は E_NON_FAST_FORWARD（先に dx12_git_pull）/ E_LARGE_FILE（dx12_git_lfs_track）/ E_AUTH（人にログインを頼む）/ E_NO_REMOTE などで、fix に次の一手が入る。",
  { background: background },
  DESTRUCTIVE,
  (a: Record<string, unknown>) => run(() => g("git_push", a)),
);

reg(
  "dx12_git_pull",
  "プル",
  "リモートの変更を取り込む（git pull）。コンフリクトすると dx12_git_merge と同じ形（conflicts[] と mergeInProgress:true）で返る。★取り込みでプロジェクトの assets が変わる。返り値の changedFiles / sceneReloaded で分かり、開いているシーンが変わったときは自動で読み直される（未保存の編集は実行前に保存される）。先に dryRun:true（最後の dx12_git_fetch までの状態との差）と dx12_git_conflict_forecast で見られる。Play 中は E_MODE_CONFLICT。別の Git 操作が実行中のときは E_GIT_BUSY。",
  { dryRun: dryRun, background: background },
  DESTRUCTIVE,
  (a: Record<string, unknown>) => run(() => g("git_pull", a)),
);

reg(
  "dx12_git_fetch",
  "フェッチ",
  "リモートの最新を取ってくるだけ（git fetch --all --prune）。作業ツリーは変えない（refs だけ更新するので write_file。guarded ではない）。取り込むかどうかは別途 dx12_git_pull / dx12_git_merge で判断する。ネットワーク操作なので Git ワーカーで走る（background:true で待たずに opId を受け取れる）。",
  { background: background },
  WRITE,
  (a: Record<string, unknown>) => run(() => g("git_fetch", a)),
);

