// dx12_shot_review: 視覚レビュー一式（MCP-03b / DN1）。被写体の bounds から 4 視点を決めて撮り、露出・色・コントラスト・時間の安定・対象の見え方を測って、
// issue（code / severity / view / evidence / fix）と、シート 1 枚（JPEG）+ 要約で返す。fix は dx12_call にそのまま渡せる。
// 中身は ../shotReview.ts（段取り）・../shotMetrics.ts（指標）・../reviewRules.ts（規則。閾値は reviewRules.limits.json）。
// 登録の作法: visual.ts と同じ長尾（どの面でも tools/list には出さず dx12_call / dx12_tool_search で使う。legacy 面には出さない）。
import { z } from "zod";
import { engine, errResult, TOOL_PARAM_KEYS, server, type ToolResult } from "./core.ts";
import { ENHANCED, SURFACE, TOOL_REGISTRY } from "../toolRuntime.ts";
import { unknownKeyIssues, bodyFromIssues } from "../validate.ts";
import { envelope } from "../errors.ts";
import { ERROR_BODY } from "../toolRuntime.ts";
import { runShotReview, type ReviewInput, type ReviewOutput } from "../shotReview.ts";
import { pathToFileURL } from "node:url";

export const REVIEW_TOOLS = ["dx12_shot_review"];

const SHAPE: Record<string, z.ZodTypeAny> = {
  target: z.union([
    z.number().int(), z.string(),
    z.object({ group: z.array(z.union([z.number().int(), z.string()])).min(1).max(16) }),
  ]).describe("見る対象。エンティティの id か名前、\"scene\"(シーン全体)、{group:[id か名前, ...]}(まとめて 1 つの被写体)。"),
  preset: z.enum(["hero", "overview", "detail", "turntable"]).optional().describe("視点の決め方(既定 hero)。hero=斜め前から被写体が画角の 4 割 / overview=俯角 60° / detail=hero を perceive に掛けて texture の低い領域へ寄る / turntable=45° ずつ 8 方向。"),
  views: z.number().int().min(1).max(8).optional().describe("視点の数(既定 4。turntable は 8、detail は 1+寄り 3 まで)。"),
  temporalFrames: z.number().int().min(0).max(8).optional().describe("時間の指標のための連写の枚数(既定 4。0 で省く。3 枚未満は測れない)。"),
  vfxSeek: z.number().optional().describe("VFX の被写体の時刻(秒)。vfx_seek で固定して撮る。"),
  compareTo: z.enum(["baseline", "pt"]).optional().describe("任意の比較。baseline=<project>/.dx12/review_baselines/<baselineId>/<視点名>.png との画素差 / pt=同 review_reference の画像との FLIP(tools/parity の venv があるときだけ)。無ければ skipped。"),
  baselineId: z.string().optional().describe("compareTo の基準の置き場の名前。"),
  detail: z.enum(["standard", "high"]).optional().describe("シートの大きさ。standard=1568x868(画像トークン約 1,700) / high=2576x1456。"),
  returnImages: z.enum(["sheet", "views", "none"]).optional().describe("返す画像。sheet=2x2 のシート 1 枚(既定) / views=各視点の縮小 JPEG / none=画像なし。原寸の PNG は structuredContent.views[].file と resource_link で渡す。"),
  autoFix: z.boolean().optional().describe("true で、blocking で『表示の設定だけ』(ポスト・TAA・露出)の fix を 1 トランザクションで当てて 1 回だけ撮り直す。シーンのエンティティは変えない。既定 false。"),
};

const DESCRIPTION =
  "視覚レビュー(MCP-03b)。対象に寄った複数の視点を決定論で撮り、露出(ΔEV・白飛び・黒つぶれ)・色(色かぶり・彩度)・局所コントラスト・時間の安定(ちらつき)・対象の見え方(視野に収まるか・大きさ・灯り)を数で測り、"
  + "issue {code, severity, view, evidence:{metric,value,limit}, fix:{tool,args}|null} を返す。画像はシート 1 枚(JPEG・約 1,700 トークン)で、原寸 PNG は file / resource_link。"
  + "閉じたループ: レビュー → issue.fix をそのまま dx12_call → もう一度レビューして issue が消えたか確かめる。"
  + "返り値 structuredContent = {views[{name,camera,metrics,file}], issues[], summary{blocking,major,minor}, payloadBytes, imageTokens}。"
  + "例: {target:\"Boss\"} / {target:\"scene\", preset:\"overview\"} / {target:\"FX_torch\", vfxSeek:1.2}。手順は dx12_guide {topic:\"visual_qa\"}。";

type Args = Record<string, any>;

/** 要約の text（機械が読める JSON。dx12_call は最後の text を result に入れるので、issue と fix がそのまま取れる）。指標の全量は structuredContent。 */
export function renderText(o: ReviewOutput): string {
  const s = o.structured;
  const head = `視覚レビュー: blocking ${s.summary.blocking} / major ${s.summary.major} / minor ${s.summary.minor}  視点 ${s.views.length}  画像トークン ${s.imageTokens}  ${s.payloadBytes} B`;
  return JSON.stringify({
    text: head,
    summary: s.summary,
    issues: s.issues,
    views: s.views.map((v) => ({ name: v.name, camera: v.camera, file: v.file, ...(v.compare ? { compare: v.compare } : {}) })),
    imageTokens: s.imageTokens, payloadBytes: s.payloadBytes,
    ...(s.autoFix ? { autoFix: s.autoFix } : {}), ...(s.notes ? { notes: s.notes } : {}),
    next: s.issues.some((i) => i.fix) ? "issue.fix の {tool, args} をそのまま dx12_call に渡し、もう一度 dx12_shot_review で issue が消えたか確かめる" : undefined,
  });
}

export function buildResult(o: ReviewOutput): ToolResult {
  const content: any[] = [];
  for (const im of o.images) content.push({ type: "image", data: im.data.toString("base64"), mimeType: im.mimeType });
  content.push({ type: "text", text: renderText(o) });
  // 原寸の各視点は resource_link（file://。ユーザー向け）。inline では返さない。
  for (const v of o.structured.views) {
    content.push({
      type: "resource_link", uri: pathToFileURL(v.file).href, name: v.name, mimeType: "image/png",
      annotations: { audience: ["user"] },
    });
  }
  return { content, structuredContent: o.structured as unknown as Record<string, unknown> };
}

export async function invokeShotReview(args: Args): Promise<ToolResult> {
  const declared = Object.keys(SHAPE);
  const issues = unknownKeyIssues(args ?? {}, declared);
  if (issues.length > 0) {
    const body = bodyFromIssues("dx12_shot_review", args ?? {}, issues, declared);
    const res: ToolResult = { content: [{ type: "text", text: JSON.stringify(envelope(body)) }], isError: true };
    ERROR_BODY.set(res, body);
    return res;
  }
  try {
    const out = await runShotReview(engine, args as ReviewInput, { paramKeys: (t) => TOOL_PARAM_KEYS.get(t) });
    return buildResult(out);
  } catch (e: any) {
    return errResult(e);
  }
}

if (ENHANCED && SURFACE !== "legacy") {
  const annotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
  const title = "視覚レビュー";
  const registered = server.registerTool(
    "dx12_shot_review",
    { title, description: DESCRIPTION, inputSchema: z.object(SHAPE).passthrough() as any, annotations: { title, ...annotations } },
    async (args: any) => invokeShotReview(args),
  );
  registered.disable();
  TOOL_REGISTRY.set("dx12_shot_review", {
    name: "dx12_shot_review", title, description: DESCRIPTION, shape: SHAPE, annotations, tier: "core", core: false, coreDescription: DESCRIPTION,
    extraKeywords: "shot review visual qa 視覚レビュー 見た目 露出 白飛び 黒つぶれ 色かぶり ちらつき 絵が変 スクショ 確認 品質 contact sheet シート fix autoFix",
    invoke: (args: any) => invokeShotReview(args), listed: false, registered,
  });
}
