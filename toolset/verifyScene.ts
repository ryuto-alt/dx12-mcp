// dx12_verify_scene: 「作ったシーンが壊れていないか」を 1 回で見る。作ったら最後にこれを撃つ。
// 静的な検査はエンジンの verify_scene（参照切れ / Lua の読み込み / 物理 / カメラ）。このツールが数フレーム回した Lua の実行時エラー、
// 到達性（player と goal を渡したとき）、見た目（visual:true のとき）を足して、pass / warn / fail ＋ fix で返す。本体は ../verifySceneCore.ts。
// 登録の作法は folders.ts と同じ: legacy 面には出さず、どの面でも tools/list には出さない（長尾。dx12_call / dx12_tool_search で使う）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import { z } from "zod";
import { engine, errResult, server, type ToolResult } from "./core.ts";
import { ENHANCED, SURFACE, TOOL_REGISTRY, ERROR_BODY } from "../toolRuntime.ts";
import { unknownKeyIssues, bodyFromIssues } from "../validate.ts";
import { envelope } from "../errors.ts";
import { MAX_FRAMES, runVerifyScene, type VerifyDeps } from "../verifySceneCore.ts";

export const VERIFY_SCENE_TOOLS = ["dx12_verify_scene"];

const DEF = {
  title: "シーンの検証",
  shape: {
    frames: z.number().int().min(0).max(MAX_FRAMES).optional()
      .describe("Lua の実行時エラーを見るために Play して進めるフレーム数(既定 30。0 で Play しない)。Editor のときは Play → 進める → Stop で元に戻す。"),
    player: z.string().optional().describe("到達性の開始エンティティ名。player と goal の両方を渡したときだけ dx12_check_reachable を撃つ。"),
    goal: z.string().optional().describe("到達性の目標エンティティ名。"),
    visual: z.boolean().optional().describe("true で最終画を撮り、真っ黒・真っ白・単色を検査する(重いのでオプトイン。既定 false)。"),
    maxListed: z.number().int().min(1).max(200).optional().describe("1 項目に並べる最大件数(既定 20)。"),
  } as Record<string, z.ZodTypeAny>,
  description:
    "作ったシーンが壊れていないかを 1 回で検査する。作ったら最後にこれを撃つこと。"
    + "参照切れ(メッシュ・スクリプト・プレハブ・音)/ Lua の読み込みと実行時エラー(frames フレーム回す)/ 物理(地面なし・初期位置の重なり・スケール 0)/ カメラ を"
    + "各項目 pass / warn / fail ＋ fix 案で返す。player と goal を渡すと到達性(dx12_check_reachable)、visual:true で真っ黒・真っ白の検査も足す。"
    + "返り値 {summary:{ok, fail, warn, pass, fixFirst:{id, message, fix}}, checks:[{id, status, message, fix, details}], mode, skipped[]}。"
    + "fail は fixFirst から直す。シーンは変えない(Play したときは Stop で元に戻す)。マテリアル・テクスチャの参照は dx12_validate_scene、配置の細かい検査は dx12_validate_layout、"
    + "見た目の仕上がりまで含めた合否は dx12_quality_gate。",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  keywords: "verify scene 検証 検査 壊れていない 作った後 最後 参照切れ lua 物理 地面 カメラ 到達性 真っ黒 チェック",
};

async function shotRgba() {
  const p = path.join(os.tmpdir(), `dx12_verify_${process.pid}_${Date.now()}.png`);
  try {
    const shot = await engine.call("screenshot", { path: p, source: "final" });
    const file: string = shot?.path ?? p;
    const png = PNG.sync.read(fs.readFileSync(file));
    return { width: png.width, height: png.height, data: png.data };
  } catch { return null; }
  finally { try { fs.rmSync(p, { force: true }); } catch { /* 撮れなかった */ } }
}

if (ENHANCED && SURFACE !== "legacy") {
  const name = "dx12_verify_scene";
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
      const deps: VerifyDeps = {
        call: (m, p) => engine.call(m, p ?? {}),
        callTool: async (n, a) => {
          const e = TOOL_REGISTRY.get(n);
          if (!e) return { ok: false, error: `${n} が登録されていない` };
          try {
            const r = await e.invoke(a);
            const text = r.content?.[r.content.length - 1] as any;
            return { ok: !r.isError, data: text?.text ? JSON.parse(text.text) : undefined };
          } catch (err: any) { return { ok: false, error: String(err?.message ?? err) }; }
        },
        screenshot: shotRgba,
      };
      const data = await runVerifyScene(deps, args ?? {});
      return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: { result: data as any } };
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
