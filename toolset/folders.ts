// ヒエラルキーのフォルダ解除: dx12_ungroup_folder。
// エンジン method は ungroup_folder（ApplicationMcpEntity.cpp。フォルダの作成は dx12_group_entities の folder 引数）。
// 登録の作法は qualityPreset.ts と同じ: legacy 面（旧 220 本のスナップショット）には出さず、どの面でも tools/list には出さない（長尾。dx12_call / dx12_tool_search で使う）。
import { z } from "zod";
import { engine, errResult, server, type ToolResult } from "./core.ts";
import { ENHANCED, SURFACE, TOOL_REGISTRY, ERROR_BODY } from "../toolRuntime.ts";
import { unknownKeyIssues, bodyFromIssues } from "../validate.ts";
import { envelope } from "../errors.ts";

export const FOLDER_TOOLS = ["dx12_ungroup_folder"];

const DEF = {
  title: "フォルダ解除",
  method: "ungroup_folder",
  shape: { folder: z.union([z.number().int(), z.string()]).describe("解除するフォルダ(id / guid / 名前)。") } as Record<string, z.ZodTypeAny>,
  description:
    "フォルダを解除する(1 段)。中身はフォルダの親(無ければルート)へ出て、フォルダは消える。ワールド位置は保つ。エディタと同じく 1 回の Undo。"
    + "dx12_list_entities / dx12_get_hierarchy の isFolder:true のものが対象。{name, count(出した中身の数)} を返す。フォルダの作成は dx12_group_entities の folder 引数。",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  keywords: "フォルダ解除 フォルダを外す グループ解除 中身を出す ungroup folder unwrap",
};

if (ENHANCED && SURFACE !== "legacy") {
  for (const name of FOLDER_TOOLS) {
    const declared = Object.keys(DEF.shape);
    const invoke = async (args: any): Promise<ToolResult> => {
      const issues = unknownKeyIssues(args ?? {}, declared);
      if (issues.length > 0) {
        const body = bodyFromIssues(name, args ?? {}, issues, declared);
        const res: ToolResult = { content: [{ type: "text", text: JSON.stringify(envelope(body)) }], isError: true };
        ERROR_BODY.set(res, body);
        return res;
      }
      try {
        const data = await engine.call(DEF.method, args ?? {});
        return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: { result: (data ?? null) as any } };
      } catch (e: any) {
        return errResult(e);
      }
    };
    const registered = server.registerTool(
      name,
      { title: DEF.title, description: DEF.description, inputSchema: z.object(DEF.shape).passthrough() as any, annotations: { title: DEF.title, ...DEF.annotations } },
      async (args: any) => invoke(args),
    );
    registered.disable();   // 長尾: tools/list には出さない
    TOOL_REGISTRY.set(name, {
      name, title: DEF.title, description: DEF.description, shape: DEF.shape, annotations: DEF.annotations, tier: "core", core: false, coreDescription: DEF.description,
      extraKeywords: DEF.keywords, invoke: (args: any) => invoke(args), listed: false, registered,
    });
  }
}
