// core 面(既定)の tools/list を小さくする(MOD-MCP-07 / W2-DN7)。
//   既定を full(約 420KB)から core に変えても、core の素のままでは 77KB あり、60KB の目標に収まらない。
//   tools/list の応答だけを次のように詰める(ツールの登録内容・dx12_tool_describe・dx12_call の検証は一切変えない):
//     ・SDK が付ける定型(`$schema`、既定値と同じ `additionalProperties:true`、title の重複、`execution:{taskSupport:"forbidden"}`)を外す
//     ・引数(inputSchema.properties.*)の description は先頭の 1 文に切り詰める(長い説明は dx12_tool_describe {name} で全文を引ける)
//   型・enum・必須・範囲(minimum / maximum / default)は残す。ツール本体の description(Core 用テンプレ)は触らない。
// 純関数 compactTool と、McpServer の tools/list ハンドラに挟む installCompactList を分ける(前者は単体で試せる)。

/** 引数 1 件の説明の上限(文字)。これを超える説明は先頭の 1 文、それでも超えるなら切り詰めて「…」を付ける。 */
export const PARAM_DESC_MAX = 36;

export function shortenDescription(text: string, max = PARAM_DESC_MAX): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  // 先頭の 1 文(全角の句点 / 半角の ". " / 改行まで)。先頭の "[op]" の接頭辞は残す。
  const m = /^(.*?[。]|.*?\.\s)/.exec(t);
  const first = (m?.[1] ?? t).trim();
  if (first.length >= 8 && first.length <= max) return first;
  return t.slice(0, max - 1).replace(/[\s,、(（]+$/, "") + "…";
}

function compactSchema(node: any): any {
  if (Array.isArray(node)) return node.map(compactSchema);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === "$schema") continue;
    if (k === "additionalProperties" && v === true) continue;
    if (k === "description" && typeof v === "string") { out[k] = shortenDescription(v); continue; }
    // properties の下は「引数名 → スキーマ」の表なので、引数名が description でも値を再帰で詰める
    if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([pk, pv]) => [pk, compactSchema(pv)]));
      continue;
    }
    out[k] = compactSchema(v);
  }
  return out;
}

export function compactTool<T extends Record<string, any>>(tool: T): T {
  const t: Record<string, any> = { ...tool };
  if (t.inputSchema) t.inputSchema = compactSchema(t.inputSchema);
  if (t.annotations && typeof t.annotations === "object") {
    const { title, ...rest } = t.annotations as Record<string, unknown>;
    if (title !== undefined && title !== t.title) rest.title = title;
    t.annotations = rest;
  }
  if (t.execution && (t.execution as any).taskSupport === "forbidden") delete t.execution;
  return t as T;
}

/**
 * McpServer(SDK)が登録した tools/list ハンドラを包んで、応答の各ツールを compactTool に通す。
 * SDK の内部表(_requestHandlers)を触るので、形が違えば何もしない(= 詰めないだけで動作は変わらない)。
 * ツールが 1 つも登録されていない段階ではハンドラが無いので、登録(toolset/all.ts)の後に呼ぶ。
 */
export function installCompactList(server: { server: unknown }): boolean {
  const inner: any = (server as any)?.server;
  const handlers: Map<string, (req: unknown, extra: unknown) => unknown> | undefined = inner?._requestHandlers;
  const orig = handlers?.get("tools/list");
  if (!handlers || typeof orig !== "function") return false;
  handlers.set("tools/list", async (req, extra) => {
    const res: any = await orig(req, extra);
    return res && Array.isArray(res.tools) ? { ...res, tools: res.tools.map((t: any) => compactTool(t)) } : res;
  });
  return true;
}
