// dx12_lua_test: プロジェクトの Lua ユニットテスト(<project>/tests/**/*.test.lua)をヘッドレスで走らせる合成ツール。
//
// 実体は `DX12Engine.exe --lua-test <project> [pattern] --out <json>`(窓も GPU も作らない別プロセス。起動中のエディタには触らない)。
//   テストは 1 件ごとに Play 開始と同じ順序で Lua を作り直して走る。書き方は docs/SCRIPTING.md「Lua のテスト」。
//   終了コード 0 = 全部通った / 1 = 失敗あり / 2 = 実行できなかった(テスト 0 件を含む)。
//
// 登録の作法は luaStep.ts と同じ:
//   ・legacy 面(旧 220 本のスナップショット)には出さない
//   ・どの面でも tools/list には出さない長尾(M0 の総バイト数の上限のため)。dx12_tool_search で探して dx12_call で使う
// 承認: プロジェクトの Lua はエンジンのサンドボックス(io / os 無し)の中で走り、プロジェクトは書き換えない(読むだけ)ので guarded にはしない。
// 長い実行: timeoutSec(既定 120・最大 600)で打ち切る。それ以上かかるなら pattern で分けるか、dx12_job_start の external でこのコマンドを走らせる。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { z } from "zod";
import { errResult, server, type ToolResult } from "./core.ts";
import { ENHANCED, SURFACE, TOOL_REGISTRY, ERROR_BODY } from "../toolRuntime.ts";
import { unknownKeyIssues, bodyFromIssues } from "../validate.ts";
import { envelope } from "../errors.ts";
import { locateBuild } from "../fleet/instance.ts";

export const LUA_TEST_TOOLS = ["dx12_lua_test"];

const DEFAULT_TIMEOUT_SEC = 120;
const MAX_TIMEOUT_SEC = 600;
const DEFAULT_TEST_TIMEOUT_SEC = 60;

const SHAPE: Record<string, z.ZodTypeAny> = {
  project: z.string().min(1).describe("プロジェクトのフォルダ(<project>/tests/**/*.test.lua を実行)。"),
  pattern: z.string().optional().describe("テスト名の絞り込み(部分一致・* 可・大文字小文字無視)。省略 = 全部。"),
  timeoutSec: z.number().int().min(1).max(MAX_TIMEOUT_SEC).optional().describe(`打ち切り秒(既定 ${DEFAULT_TIMEOUT_SEC}、最大 ${MAX_TIMEOUT_SEC})。`),
  verbose: z.boolean().optional().describe("true で通ったテストも cases に入れる。"),
  testTimeoutSec: z.number().int().min(1).max(MAX_TIMEOUT_SEC).optional().describe(`テスト 1 件の締め切り秒(既定 ${DEFAULT_TEST_TIMEOUT_SEC})。超えたテストは失敗にして次へ進む。`),
};

const DESCRIPTION =
  "Lua のユニットテスト(tests/*.test.lua)をヘッドレスで実行(別プロセス。エディタには触らない)。書き方は docs/SCRIPTING.md「Lua のテスト」。"
  + "返り値 {ok, exitCode, total, passed, failed, cases(失敗のみ), passedNames, errors}。";

const ENGINE_EXE_NAME = "DX12Engine.exe";

/** 実行する exe を決める。環境変数 DX12_LUA_TEST_EXE か locateBuild だけ(引数では指定させない)。ファイル名が DX12Engine.exe でなければ使わない。 */
export function resolveEngineExe(env: NodeJS.ProcessEnv = process.env): string | null {
  const okName = (p: string) => path.basename(p).toLowerCase() === ENGINE_EXE_NAME.toLowerCase();
  if (env.DX12_LUA_TEST_EXE) {
    const c = env.DX12_LUA_TEST_EXE;
    // 環境変数で明示されたのに使えない = 黙って別の exe にしない
    return okName(c) && fs.existsSync(c) ? path.resolve(c) : null;
  }
  const { build } = locateBuild({ buildDir: env.DX12_FLEET_BUILD_DIR }, env);
  return build?.exe && okName(build.exe) ? build.exe : null;
}

/** project は .dx12proj があるフォルダ(またはその .dx12proj)に限る。違えば理由を返す。 */
export function projectProblem(project: string): string | null {
  let dir = path.resolve(project);
  try {
    const st = fs.statSync(dir);
    if (st.isFile()) {
      if (path.extname(dir).toLowerCase() !== ".dx12proj") return `プロジェクトのフォルダではない(.dx12proj が無い): ${dir}`;
      dir = path.dirname(dir);
    } else if (!st.isDirectory()) return `プロジェクトのフォルダが無い: ${dir}`;
  } catch { return `プロジェクトのフォルダが無い: ${dir}`; }
  const has = fs.readdirSync(dir).some((n) => n.toLowerCase().endsWith(".dx12proj"));
  return has ? null : `プロジェクトのフォルダではない(.dx12proj が無い): ${dir}`;
}

/** エンジンが異常終了(クラッシュ)した終了コードか。0/1/2 は --lua-test が返す正常な値。 */
export function isCrashExit(code: number | null): boolean {
  return code === null || (code !== 0 && code !== 1 && code !== 2);
}

/** taskkill を PID 指定で実行して終わるのを待つ(名前指定はしない)。 */
function killTree(pid: number | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (pid == null) return resolve();
    if (process.platform !== "win32") { try { process.kill(pid, "SIGKILL"); } catch { /* 既に死んでいる */ } return resolve(); }
    const k = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    k.once("error", () => resolve());
    k.once("exit", () => resolve());
  });
}

/** エンジンの --lua-test の JSON を、AI が読みやすい形に整える(失敗だけ全文・通ったものは名前だけ)。純関数。 */
export function shapeLuaTestResult(raw: any, exitCode: number | null, verbose: boolean): Record<string, unknown> {
  const cases: any[] = Array.isArray(raw?.cases) ? raw.cases : [];
  const failed = cases.filter((c) => !c.passed);
  const passed = cases.filter((c) => c.passed);
  const out: Record<string, unknown> = {
    ok: !!raw?.ok && exitCode === 0,
    exitCode,
    project: raw?.project,
    pattern: raw?.pattern ?? "",
    total: raw?.total ?? cases.length,
    passed: raw?.passed ?? passed.length,
    failed: raw?.failed ?? failed.length,
    durationMs: raw?.durationMs,
    files: raw?.files ?? [],
    errors: raw?.errors ?? [],
    cases: verbose ? cases : failed,
  };
  if (!verbose) out.passedNames = passed.map((c) => `${c.file} :: ${c.name}`);
  return out;
}

async function runLuaTest(a: any): Promise<Record<string, unknown>> {
  const exe = resolveEngineExe();
  if (!exe) {
    throw Object.assign(new Error("DX12Engine.exe が見つからない"), {
      errName: "E_FLEET_EXE_MISSING",
      hint: "環境変数 DX12_LUA_TEST_EXE(ファイル名は DX12Engine.exe) / DX12_FLEET_BUILD_DIR を設定する(リポジトリの build\\release に置いてもよい)",
    });
  }
  const problem = projectProblem(a.project);
  if (problem) {
    throw Object.assign(new Error(problem), { errName: "E_INVALID_PARAM", hint: "project に .dx12proj のあるフォルダを渡す" });
  }
  if (typeof a.pattern === "string" && a.pattern.startsWith("-")) {
    throw Object.assign(new Error(`pattern が - で始まっている: ${a.pattern}`), { errName: "E_INVALID_PARAM", hint: "オプションと取り違えるので、- で始まらない部分一致(例 \"*door\")にする" });
  }
  const project = path.resolve(a.project);
  const timeoutSec = a.timeoutSec ?? DEFAULT_TIMEOUT_SEC;
  const timeoutMs = timeoutSec * 1000;
  const outFile = path.join(os.tmpdir(), `dx12_lua_test_${process.pid}_${Date.now()}.json`);
  // エンジン側にも実時間の締め切りを渡す(全体は打ち切りより少し手前 = JSON をそこまでの結果で出させる)
  const args = ["--lua-test", project];
  if (a.pattern) args.push("--pattern", a.pattern);
  args.push("--test-timeout", String(a.testTimeoutSec ?? DEFAULT_TEST_TIMEOUT_SEC), "--total-timeout", String(Math.max(1, timeoutSec - 5)));
  args.push("--out", outFile);
  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(exe, args, { cwd: path.dirname(exe), stdio: "ignore", windowsHide: true, env: { ...process.env, DX12E_NO_SPLASH: "1" } });
      const timer = setTimeout(() => {
        // taskkill の完了を待ってから失敗を返す(終わる前に返すと、残った子が後で一時ファイルを書く)
        void killTree(child.pid).then(() => reject(Object.assign(new Error(`Lua テストが ${timeoutSec} 秒で終わらなかったので止めた`), {
          errName: "E_ENGINE_TIMEOUT", hint: "pattern で絞るか、timeoutSec を伸ばす(最大 600)。無限ループのテストが無いかも確認する",
        })));
      }, timeoutMs);
      child.once("error", (e) => { clearTimeout(timer); reject(e); });
      child.once("exit", (code) => { clearTimeout(timer); resolve(code); });
    });
    let raw: any = null;
    try { raw = JSON.parse(fs.readFileSync(outFile, "utf8")); } catch { /* 下で扱う */ }
    if (isCrashExit(exitCode)) {
      throw Object.assign(new Error(`エンジンが異常終了した(exitCode=${exitCode === null ? "なし" : "0x" + (exitCode >>> 0).toString(16).toUpperCase()})`), {
        errName: "E_INTERNAL", hint: "テストかエンジンのクラッシュ。pattern で絞って原因のテストを探す。dx12_get_log / クラッシュレポートも見る",
      });
    }
    if (!raw) {
      throw Object.assign(new Error(`--lua-test が結果を書かずに終わった(exit ${exitCode})`), {
        errName: "E_INTERNAL", hint: "DX12Engine.exe が --lua-test に対応した版か確認する(古いビルドは知らない引数なので普通に起動してしまう)",
      });
    }
    return shapeLuaTestResult(raw, exitCode, !!a.verbose);
  } finally {
    try { fs.rmSync(outFile, { force: true }); } catch { /* 無ければ良い */ }
  }
}

if (ENHANCED && SURFACE !== "legacy") {
  const name = "dx12_lua_test";
  const title = "Lua ユニットテスト";
  const declared = Object.keys(SHAPE);
  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const invoke = async (args: any): Promise<ToolResult> => {
    const issues = unknownKeyIssues(args ?? {}, declared);
    if (issues.length > 0) {
      const body = bodyFromIssues(name, args ?? {}, issues, declared);
      const res: ToolResult = { content: [{ type: "text", text: JSON.stringify(envelope(body)) }], isError: true };
      ERROR_BODY.set(res, body);
      return res;
    }
    try {
      const data = await runLuaTest(args ?? {});
      return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: { result: data as any } };
    } catch (e: any) {
      return errResult(e);
    }
  };
  // 長尾: どの面でも tools/list には出さない(full 面の総バイト数は M0 基準以下という toolSurface.test の約束を守る。基準は緩めない)。
  // dx12_tool_search で見つけ、dx12_call で呼ぶ(Git 系 43 本・dx12_visual と同じ扱い)。
  const hidden = true;
  const registered = server.registerTool(
    name,
    { title, description: DESCRIPTION, inputSchema: z.object(SHAPE).passthrough() as any, annotations: { title, ...annotations } },
    async (args: any) => invoke(args),
  );
  if (hidden) registered.disable();
  TOOL_REGISTRY.set(name, {
    name, title, description: DESCRIPTION, shape: SHAPE, annotations, tier: "core", core: false, coreDescription: DESCRIPTION,
    extraKeywords: "lua unit ユニットテスト expect lua-test test.lua", invoke: (args: any) => invoke(args), listed: !hidden, registered,
  });
}
