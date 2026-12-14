// ビルド・パック・ロード画面のツール 5 本(定義は ../buildPackTools.ts)。エンジンの同名 method を呼ぶだけの薄い層。
//   dx12_unopak_inspect / dx12_build_verify_output / dx12_loading_screen_get / dx12_loading_screen_set / dx12_loading_screen_preview
// 登録の作法は virtualGeometry.ts と同じ: legacy 面(旧 220 本の凍結スナップショット)には出さず、どの面でも tools/list には出さない長尾(dx12_call で使う)。
import { z } from "zod";
import { engine, errResult, server, type ToolResult } from "./core.ts";
import { ENHANCED, SURFACE, TOOL_REGISTRY, ERROR_BODY } from "../toolRuntime.ts";
import { unknownKeyIssues, bodyFromIssues } from "../validate.ts";
import { envelope } from "../errors.ts";
import { BUILD_PACK_DEFS, BUILD_PACK_TOOLS } from "../buildPackTools.ts";

// docs/MCP.md との突き合わせ(schemaDrift.test.ts [docs])は server.registerTool を持つファイルの "dx12_…" リテラルを見る。
// 登録は BUILD_PACK_TOOLS のループなので、名前をここにも明示しておく。
export const BUILD_PACK_REGISTERED_NAMES = [
  "dx12_unopak_inspect", "dx12_build_verify_output", "dx12_loading_screen_get", "dx12_loading_screen_set", "dx12_loading_screen_preview",
] as const;

if (ENHANCED && SURFACE !== "legacy") {
  for (const name of BUILD_PACK_TOOLS) {
    const def = BUILD_PACK_DEFS[name];
    const declared = Object.keys(def.shape);
    const annotations = def.readOnly
      ? { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
      : { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
    const invoke = async (args: any): Promise<ToolResult> => {
      const issues = unknownKeyIssues(args ?? {}, declared);
      if (issues.length > 0) {
        const body = bodyFromIssues(name, args ?? {}, issues, declared);
        const res: ToolResult = { content: [{ type: "text", text: JSON.stringify(envelope(body)) }], isError: true };
        ERROR_BODY.set(res, body);
        return res;
      }
      try {
        // プレビューは描画に数秒かかる。長さぶんだけ待ちを伸ばす。
        const opts = name === "dx12_loading_screen_preview"
          ? { timeout: 60000 + Number(args?.durationMs ?? 3000) * 3 }
          : (name === "dx12_unopak_inspect" || name === "dx12_build_verify_output" ? { timeout: 300000 } : undefined);
        const data = await engine.call(def.method, args ?? {}, opts);
        return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: { result: (data ?? null) as any } };
      } catch (e: any) {
        return errResult(e);
      }
    };
    const registered = server.registerTool(
      name,
      { title: def.title, description: def.description, inputSchema: z.object(def.shape).passthrough() as any, annotations: { title: def.title, ...annotations } },
      async (args: any) => invoke(args),
    );
    registered.disable();   // 長尾: tools/list には出さない
    TOOL_REGISTRY.set(name, {
      name, title: def.title, description: def.description, shape: def.shape, annotations, tier: "core", core: false, coreDescription: def.description,
      extraKeywords: def.keywords, invoke: (args: any) => invoke(args), listed: false, registered,
    });
  }
}
