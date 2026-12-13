// Git / GitHub の追加ツール(M-1): 履歴・差分・ステージ・退避・保存点・LFS・競合・PR・Issue・Actions・リリース。
// 旧 9 本(status / branches / commit / checkout / merge / merge_abort / push / pull / fetch)は git.ts。
//
// 登録の作法は qualityPreset.ts と同じ: legacy 面(旧 220 本のスナップショット)には出さず、どの面でも tools/list には出さない
// (長尾。dx12_tool_search → dx12_call で使う。guarded は dx12_call の承認ゲート(confirm / dx12_call_guarded)を通る)。
// ★典型の流れ・承認が要る操作の一覧は dx12_guide {topic:"git"}。まず dx12_git_status を読むこと。
// ★エンジンが古くて method を持たないときは E_ENGINE_TOO_OLD(g() が返す)。
import { z } from "zod";
import { errResult, server, type ToolResult } from "./core.ts";
import { ENHANCED, SURFACE, TOOL_REGISTRY, ERROR_BODY } from "../toolRuntime.ts";
import { unknownKeyIssues, bodyFromIssues } from "../validate.ts";
import { envelope } from "../errors.ts";
import { g, background, dryRun, READ, WRITE, DESTRUCTIVE } from "./git.ts";

type Shape = Record<string, z.ZodTypeAny>;

/** 名前 dx12_<method> のツールを登録する(長尾)。引数はそのままエンジンの method へ渡す。 */
function tool(method: string, title: string, desc: string, shape: Shape, ann: Record<string, boolean>, keywords = "") {
  if (!(ENHANCED && SURFACE !== "legacy")) return;
  const name = `dx12_${method}`;
  const declared = Object.keys(shape);
  const annotations = { openWorldHint: false, ...ann };
  const invoke = async (args: any): Promise<ToolResult> => {
    const issues = unknownKeyIssues(args ?? {}, declared);
    if (issues.length > 0) {
      const body = bodyFromIssues(name, args ?? {}, issues, declared);
      const res: ToolResult = { content: [{ type: "text", text: JSON.stringify(envelope(body)) }], isError: true };
      ERROR_BODY.set(res, body);
      return res;
    }
    try {
      const data = await g(method, args ?? {});
      return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: { result: (data ?? null) as any } };
    } catch (e: any) {
      return errResult(e);
    }
  };
  const registered = server.registerTool(
    name,
    { title, description: desc, inputSchema: z.object(shape).passthrough() as any, annotations: { title, ...annotations } },
    async (args: any) => invoke(args),
  );
  registered.disable();
  TOOL_REGISTRY.set(name, {
    name, title, description: desc, shape, annotations, tier: "core", core: false, coreDescription: desc,
    extraKeywords: keywords, invoke: (args: any) => invoke(args), listed: false, registered,
  });
}

const paths = z.union([z.string(), z.array(z.string())]).optional().describe("対象のパス(プロジェクトのフォルダからの相対。文字列か配列)。省略で全部。");
const number = (what: string) => z.number().int().min(1).describe(`${what}の番号`);

// ════════════════════════════════════════════════════════════════
//  状態・ブランチ(読み取り)
// ════════════════════════════════════════════════════════════════

tool("git_log", "コミット履歴",
  "コミット履歴を新しい順に返す: {commits[{hash,shortHash,subject,author,time,parents,refs}], hasMore}。path を渡すとそのファイルの履歴。skip で続きを読む。コミットの中身は dx12_git_diff {rev}、打ち消しは dx12_git_revert。",
  { limit: z.number().int().min(1).max(200).optional().describe("返す件数(既定 30)"), skip: z.number().int().min(0).optional().describe("先頭から読み飛ばす件数"), path: z.string().optional().describe("このファイルの履歴だけ(プロジェクトからの相対)") },
  READ);

tool("git_diff", "差分",
  "変更の中身を返す。path なし: 変更ファイル一覧 {files[{path,status}]}。path あり: シーン(.json)は意味差分(追加・削除・変更したエンティティと項目 = scene / summary)、テキストは unified diff(text)、画像・その他はサイズだけ。既定は作業ツリーと HEAD の差。staged:true でステージ済みの差、rev でそのコミットが入れた差(親との差)。コミットメッセージの案は dx12_git_commit_suggest。",
  { path: z.string().optional().describe("このファイルの差分(プロジェクトからの相対)。省略で一覧"), rev: z.string().optional().describe("コミット id。そのコミットが入れた差"), staged: z.boolean().optional().describe("true: ステージ済みの差"), maxLines: z.number().int().min(10).max(2000).optional().describe("テキスト差分の最大行数(既定 200)"), background },
  READ);

tool("git_commit_suggest", "コミットメッセージの案",
  "今の変更(シーンは中身まで読む)から、コミットメッセージの案を作る: {message}。そのまま dx12_git_commit に渡すか、直して使う。流れ: dx12_git_status → これ → dx12_git_commit {dryRun:true} → dx12_git_commit。",
  { background }, READ);

tool("git_conflict_forecast", "競合の予報",
  "リモートの変更と自分の変更が重なって競合しそうなファイルを、取り込む前に予報する: {available, remoteRef, files[{path,level(conflict|same-file),detail}], summary}。通信はしない(最後の dx12_git_fetch までの状態で見る)。dx12_git_pull の前に使う。",
  { background }, READ);

// ════════════════════════════════════════════════════════════════
//  ステージ・コミット・破棄
// ════════════════════════════════════════════════════════════════

tool("git_stage", "ステージ", "変更をステージする(git add)。paths 省略で全部。一部だけコミットしたいときに使い、dx12_git_commit {stagedOnly:true} と組にする。", { paths }, WRITE);
tool("git_unstage", "ステージ解除", "ステージを外す(作業ツリーの中身は変えない)。paths 省略で全部。", { paths }, WRITE);

tool("git_discard", "変更を破棄",
  "作業ツリーの変更を破棄する(元に戻す)。破棄する前の中身は <project>/.dx12/discarded/<日時>/ へ退避され、backupDir で返る。paths 省略は追跡中のファイルの変更すべて。未追跡(新規)ファイルの削除は includeUntracked:true のときだけ。★先に dryRun:true で対象を確かめる。承認が要る。",
  { paths, includeUntracked: z.boolean().optional().describe("true: 未追跡(新規)ファイルも消す"), allowLarge: z.boolean().optional().describe("true: 退避が 1GB を超えても続ける"), dryRun, background },
  DESTRUCTIVE);

tool("git_restore_file", "ファイルを過去の版へ",
  "ファイルを指定コミットの中身へ戻す(作業ツリーとステージだけ変える。コミットはしない。戻す前の中身は退避される)。sha は dx12_git_log の hash。dryRun:true で確かめられる。承認が要る。",
  { sha: z.string().describe("戻したい版のコミット id"), path: z.string().describe("戻すファイル(プロジェクトからの相対)"), dryRun },
  DESTRUCTIVE);

tool("git_revert", "コミットを打ち消す",
  "コミットを打ち消す新しいコミットを作る(git revert。履歴は書き換えない)。sha は dx12_git_log の hash。競合したら中止して元の状態へ戻す(途中の状態は残さない)。dryRun:true で変わるファイルを確かめられる。承認が要る。",
  { sha: z.string().describe("打ち消すコミットの id"), dryRun, background },
  DESTRUCTIVE);

// ════════════════════════════════════════════════════════════════
//  一時退避(stash)
// ════════════════════════════════════════════════════════════════

tool("git_stash_list", "退避の一覧", "一時退避(stash)の一覧: {stashes[{sha,ref,message,time,createdByEngine}]}。sha を dx12_git_stash_apply / dx12_git_stash_drop へ渡す。", {}, READ);
tool("git_stash_push", "変更を退避", "変更(未追跡を含む)を一時退避して作業ツリーをきれいにする。戻すのは dx12_git_stash_apply。ブランチ切り替えや pull の前の逃げ道(E_DIRTY_TREE の fix)。", { background }, WRITE);
tool("git_stash_apply", "退避を戻す", "退避した変更を作業ツリーへ戻す。成功したらその退避を消す(dropAfter:false で残せる)。競合すると退避は残る。dryRun:true で変わるファイルを確かめられる。承認が要る。",
  { sha: z.string().describe("退避の sha(dx12_git_stash_list)"), dropAfter: z.boolean().optional().describe("成功したら退避を消す(既定 true)"), dryRun, background },
  DESTRUCTIVE);
tool("git_stash_drop", "退避を消す", "退避を 1 件消す(戻せなくなる)。承認が要る。", { sha: z.string().describe("消す退避の sha") }, DESTRUCTIVE);

// ════════════════════════════════════════════════════════════════
//  ブランチ・マージ
// ════════════════════════════════════════════════════════════════

tool("git_branch_create", "ブランチ作成", "ブランチを作る(切り替えはしない。切り替えは dx12_git_checkout)。from 省略で今の HEAD から。",
  { name: z.string().describe("新しいブランチ名"), from: z.string().optional().describe("作成元(コミット id かブランチ名)") }, WRITE);
tool("git_branch_delete", "ブランチ削除", "ブランチを消す。今いるブランチは消せない。マージされていないブランチは force:true が要る(コミットが孤立する)。承認が要る。",
  { name: z.string().describe("消すブランチ名"), force: z.boolean().optional().describe("true: マージされていなくても消す") }, DESTRUCTIVE);

tool("git_scene_conflicts", "シーンの競合を読む",
  "マージ・pull で競合したシーンを項目ごとに読む: {scenes[{scene, conflicts[{index,type,entity,component,field,base,ours,theirs}]}], conflictedFiles[]}。ours = 自分の版、theirs = 取り込む側。解決は dx12_git_scene_resolve。シーン以外の競合ファイルは conflictedFiles を直して dx12_git_commit。",
  { background }, READ);
tool("git_scene_resolve", "シーンの競合を解決",
  "競合したシーンを解決する(書き込んで git add まで行う)。all:\"ours\"|\"theirs\" で全項目、または choices(dx12_git_scene_conflicts の conflicts と同じ並びの \"ours\"/\"theirs\" の配列)で項目ごと。解決後は dx12_git_commit でマージを完了する。承認が要る。",
  { scene: z.string().describe("競合しているシーン(dx12_git_scene_conflicts の scene)"), all: z.enum(["ours", "theirs"]).optional().describe("全項目をこちらの版に"), choices: z.array(z.enum(["ours", "theirs"])).optional().describe("項目ごとの選択") },
  DESTRUCTIVE);

// ════════════════════════════════════════════════════════════════
//  リモート(push / pull / fetch)
// ════════════════════════════════════════════════════════════════

tool("git_op_status", "Git 操作の進み具合",
  "Git / GitHub 操作の進み具合と結果: {running, opId, method, label, elapsedSec, progress(git の最新の進捗行), cancellable, guiOperation(エディタの Git 窓の操作が実行中), last(直近に終わった操作の結果。background の結果もここ)}。opId は background:true の応答に入っている。",
  { opId: z.string().optional().describe("知りたい操作の id。省略は実行中 / 直近の操作") }, READ);
tool("git_op_cancel", "Git 操作を止める", "実行中の MCP の Git / GitHub 操作を止める（push / pull / fetch などのネットワーク操作）。止めた操作は E_CANCELLED で終わる。止めた後は dx12_git_status で状態を確かめる。",
  { opId: z.string().optional().describe("止める操作の id。省略は実行中の操作") }, WRITE);

// ════════════════════════════════════════════════════════════════
//  保存点(checkpoint)・LFS
// ════════════════════════════════════════════════════════════════

tool("git_checkpoint_list", "保存点の一覧",
  "保存点(checkpoint)の一覧: {checkpoints[{ref,commit,reason,time}]}。破壊的な Git 操作の前に自動で作られる。ref を渡すと今の作業ツリーとの差(diff[{path,status}]。M=今と違う D=今は無い=戻すと復活 A=今にだけある)も返る。戻すのは dx12_git_checkpoint_restore。",
  { limit: z.number().int().min(1).max(200).optional().describe("返す件数(既定 20)"), branch: z.string().optional().describe("このブランチの保存点(既定は今のブランチ)"), ref: z.string().optional().describe("この保存点と今の作業ツリーの差も返す") },
  READ);
tool("git_checkpoint_create", "保存点を作る", "今の作業ツリーを保存点にする(ユーザーのブランチ・ステージ・作業ツリーには触れない)。破壊的な操作の前の保険。変更が無ければ作らない(unchanged:true)。",
  { reason: z.string().optional().describe("保存の理由(履歴に残る)") }, WRITE);
tool("git_checkpoint_restore", "保存点へ戻す",
  "保存点の内容へ作業ツリーを戻す(paths で一部のファイルだけも可)。戻す直前の状態も保存点として残る＝戻した操作を取り消せる。先に dryRun:true で何が変わるか確かめる。承認が要る。",
  { ref: z.string().describe("保存点の ref か commit(dx12_git_checkpoint_list)"), paths, dryRun, background },
  DESTRUCTIVE);

tool("git_lfs_status", "LFS の状態", "Git LFS の状態: {installed, repoUsesLfs, hooksInstalled, trackedPatterns[]}。E_LARGE_FILE の対処の前に読む。", {}, READ);
tool("git_lfs_track", "LFS で管理する", "Git LFS を有効にして、パターンを LFS 管理にする(.gitattributes へ追記。履歴は書き換えない)。patterns 省略で既定の対象(画像・モデル・音声など)。renormalize:true で今あるファイルも LFS へ載せ替える(作業ツリーを変えるので、保存点を作り、changedFiles などを返す)。patterns は *.png のような 1 語(改行・空白・制御文字は断る)。E_LARGE_FILE の fix。",
  { patterns: z.union([z.string(), z.array(z.string())]).optional().describe("パターン(\"*.png\" など)。省略で既定"), renormalize: z.boolean().optional().describe("true: 既にあるファイルも LFS へ載せ替える") }, WRITE);
tool("git_lfs_locks", "LFS ロックの一覧", "LFS のファイルロックの一覧: {available, reason, locks[{path,owner,lockedAt,mine}]}。ロックを使っていないリポジトリは available:false。", { background }, READ);
tool("git_lfs_lock", "ファイルをロック", "ファイルを LFS ロックする(他の人が同時に編集しないための予約)。他の人が持っているロックは取れない(E_LOCKED)。", { path: z.string().describe("ロックするファイル(プロジェクトからの相対)") }, WRITE);
tool("git_lfs_unlock", "ロックを解除", "LFS ロックを解除する。自分のロックだけ。他の人のロックを外す force:true は持ち主の作業を壊しうるので、人に確認してから。承認が要る。",
  { path: z.string().describe("解除するファイル(プロジェクトからの相対)"), force: z.boolean().optional().describe("true: 他の人のロックも外す") }, DESTRUCTIVE);

// ════════════════════════════════════════════════════════════════
//  GitHub(gh)。未ログイン・gh が無いときは E_GH_NOT_LOGGED_IN / E_GH_OLD(人に頼む fix)
//  ★GitHub への書き込み(作成・マージ・コメント・やり直し・リリース)は承認が要る。公開される・取り消せない。
// ════════════════════════════════════════════════════════════════

tool("gh_account", "GitHub アカウントとリポジトリ", "GitHub CLI のログイン状態とこのリポジトリの情報: {loggedIn, accounts[{host,login,active}], repo{nameWithOwner,defaultBranch,visibility,url}}。未ログインは loggedIn:false(ログインは人が Git 窓で行う。AI はトークンを扱わない)。", {}, READ);

tool("gh_pr_list", "PR の一覧", "プルリクエストの一覧: {prs[{number,title,author,state,isDraft,head,base,reviewDecision,ci,url}]}。詳細は dx12_gh_pr_view。",
  { filter: z.enum(["mine", "review", "all"]).optional().describe("mine: 自分が作った / review: レビュー依頼されている / all(既定)"), state: z.enum(["open", "closed", "merged", "all"]).optional().describe("状態(既定 open)"), limit: z.number().int().min(1).max(100).optional().describe("最大件数(既定 30)") }, READ);
tool("gh_pr_view", "PR の詳細", "プルリクエスト 1 件の詳細: 本文・変更ファイル・CI のチェック・レビュー・コメント。", { number: number("PR") }, READ);
tool("gh_pr_create", "PR を作る",
  "今のブランチを push してプルリクエストを作る(外向き・公開される。承認が要る)。title / body 省略は今のブランチのコミットから作った案を使う。先に dryRun:true で宛先(repo・base ← head)と案だけ確かめられる。返り値 {url, title, target}。",
  { title: z.string().optional().describe("PR の題(省略で案)"), body: z.string().optional().describe("本文(省略で案)"), base: z.string().optional().describe("取り込み先ブランチ(省略で既定ブランチ)"), draft: z.boolean().optional().describe("true: ドラフトで作る"), reviewers: z.union([z.string(), z.array(z.string())]).optional().describe("レビュワーの GitHub ユーザー名"), dryRun, background },
  DESTRUCTIVE);
tool("gh_pr_checkout", "PR を手元へ", "プルリクエストのブランチを手元へ持ってきて切り替える(gh pr checkout。作業ツリーが変わる。承認が要る)。dryRun:true で変わるファイルを確かめられる。",
  { number: number("PR"), dryRun, background }, DESTRUCTIVE);
tool("gh_pr_merge", "PR をマージ", "プルリクエストをマージする(外向き・取り消せない。承認が要る)。CI が通っているか dx12_gh_pr_view で確かめてから。リモートのブランチは消さない。",
  { number: number("PR"), method: z.enum(["merge", "squash", "rebase"]).optional().describe("マージの方法(既定 merge)") }, DESTRUCTIVE);
tool("gh_pr_comment", "PR へコメント", "プルリクエストへコメントを書く(公開される。承認が要る)。", { number: number("PR"), body: z.string().describe("コメント本文") }, DESTRUCTIVE);

tool("gh_issue_list", "Issue の一覧", "Issue の一覧: {issues[{number,title,author,state,labels,assignees,commentCount,url}]}。",
  { filter: z.enum(["open", "mine", "closed", "all"]).optional().describe("open(既定) / mine(自分に割り当て) / closed / all"), label: z.string().optional().describe("このラベルだけ"), limit: z.number().int().min(1).max(100).optional().describe("最大件数(既定 30)") }, READ);
tool("gh_issue_create", "Issue を作る", "Issue を作る(公開される。承認が要る)。返り値 {url}。",
  { title: z.string().describe("題"), body: z.string().optional().describe("本文"), labels: z.union([z.string(), z.array(z.string())]).optional().describe("ラベル") }, DESTRUCTIVE);
tool("gh_issue_comment", "Issue へコメント", "Issue へコメントを書く(公開される。承認が要る)。", { number: number("Issue"), body: z.string().describe("コメント本文") }, DESTRUCTIVE);
tool("gh_issue_close", "Issue を閉じる", "Issue を閉じる(承認が要る)。comment を付けられる。", { number: number("Issue"), comment: z.string().optional().describe("閉じるときのコメント") }, DESTRUCTIVE);

tool("gh_run_list", "Actions の実行一覧", "GitHub Actions の実行の一覧: {runs[{runId,workflow,status,conclusion,state,branch,sha,url}]}。失敗の原因は dx12_gh_run_log。",
  { branch: z.string().optional().describe("このブランチだけ"), limit: z.number().int().min(1).max(100).optional().describe("最大件数(既定 20)") }, READ);
tool("gh_run_log", "Actions のログ", "実行のジョブ一覧と、失敗したジョブのログの末尾: {jobs[{name,status,conclusion}], logTail}。",
  { runId: z.number().int().min(1).describe("run id(dx12_gh_run_list の runId)"), lines: z.number().int().min(10).max(500).optional().describe("ログの末尾の行数(既定 120)") }, READ);
tool("gh_run_rerun", "Actions をやり直す", "Actions の実行をやり直す(failedOnly:true で失敗したジョブだけ。GitHub 側で新しい実行が始まる。承認が要る)。",
  { runId: z.number().int().min(1).describe("run id"), failedOnly: z.boolean().optional().describe("true: 失敗したジョブだけ") }, DESTRUCTIVE);

tool("gh_release_list", "リリースの一覧", "リリースの一覧: {releases[{tag,name,isDraft,isPrerelease,isLatest,publishedAt,url}]}。",
  { limit: z.number().int().min(1).max(100).optional().describe("最大件数(既定 20)") }, READ);
tool("gh_release_create", "リリースを作る",
  "リリースを作る(公開される・取り消せない。承認が要る)。draft:true なら下書き。同名のタグがあれば作らない。対象のコミットがリモートに無いと E_NON_FAST_FORWARD(先に dx12_git_push)。assetDir を渡すとそのフォルダを zip にして添付する(プロジェクトの中か、ビルドの出力先の中のフォルダだけ。それ以外は断る)。結果と dryRun の assets に添付する対象のパス・ファイル数・合計サイズが載るので、承認の前に dryRun:true で確かめる。",
  { tag: z.string().describe("タグ名(例 v1.2.0)"), title: z.string().optional().describe("リリースの題(省略でタグ名)"), notes: z.string().optional().describe("リリースノート(省略で自動生成)"), target: z.string().optional().describe("対象のコミット(省略で今の HEAD)"), draft: z.boolean().optional().describe("true: 下書き"), prerelease: z.boolean().optional().describe("true: プレリリース"), assetDir: z.string().optional().describe("zip にして添付するフォルダの絶対パス(プロジェクトの中か、ビルドの出力先の中だけ)"), dryRun, background },
  DESTRUCTIVE);
