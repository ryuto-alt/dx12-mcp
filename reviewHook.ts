// 自動のフック（DN1）: dx12_vfx_apply / dx12_apply_scene_spec / dx12_apply_lighting_preset の review:true。
// 適用の後に hero 1 視点・長辺 768px・時間の指標なしのミニレビューを付けて返す。レビューが失敗しても元のツールの結果は壊さない。
// 登録（ツールの追加）は toolset/review.ts。ここは登録の副作用を持たない（vfx.ts などから import しても tools/list の並びが動かない）。
import { engine, type ToolResult } from "./toolset/core.ts";
import { TOOL_PARAM_KEYS } from "./toolset/core.ts";
import { loadReviewLimits } from "./reviewRules.ts";
import { runShotReview, type ReviewInput } from "./shotReview.ts";

export const REVIEW_FLAG_DESC =
  "true で適用後に 1 視点の簡易レビューを付ける。";

export async function withMiniReview(result: ToolResult, target: ReviewInput["target"]): Promise<ToolResult> {
  if ((result as any).isError) return result;
  const lim = loadReviewLimits();
  let review: Record<string, unknown>;
  let image: { data: Buffer; mimeType: string } | undefined;
  try {
    const out = await runShotReview(engine, {
      target, preset: "hero", views: lim.capture.mini.views, temporalFrames: lim.capture.mini.temporalFrames,
      maxEdge: lim.capture.mini.maxEdge, returnImages: "sheet", autoFix: false,
    }, { paramKeys: (t) => TOOL_PARAM_KEYS.get(t) });
    const s = out.structured;
    review = {
      summary: s.summary, issues: s.issues, imageTokens: s.imageTokens, payloadBytes: s.payloadBytes,
      view: { name: s.views[0]?.name, camera: s.views[0]?.camera, metrics: s.views[0]?.metrics },
      next: "dx12_shot_review {target, preset} で 4 視点の本レビュー。issue.fix はそのまま dx12_call に渡せる",
    };
    image = out.images[0];
  } catch (e: any) {
    review = { error: String(e?.message ?? e).slice(0, 300) };
  }
  const content = [...result.content] as any[];
  // 最後の text が JSON の object なら review キーを足す（形を変えず、キーを 1 つ足すだけ）。そうでなければ別の text で足す。
  let merged = false;
  for (let i = content.length - 1; i >= 0 && !merged; i--) {
    if (content[i]?.type !== "text") continue;
    try {
      const j = JSON.parse(content[i].text);
      if (j && typeof j === "object" && !Array.isArray(j)) { content[i] = { ...content[i], text: JSON.stringify({ ...j, review }) }; merged = true; }
    } catch { /* 次へ */ }
    break;
  }
  if (!merged) content.push({ type: "text", text: JSON.stringify({ review }) });
  if (image) content.push({ type: "image", data: image.data.toString("base64"), mimeType: image.mimeType });
  const sc: any = (result as any).structuredContent;
  const structuredContent = sc && typeof sc === "object" && sc.result && typeof sc.result === "object" && !Array.isArray(sc.result)
    ? { ...sc, result: { ...sc.result, review } } : sc;
  return { ...result, content, ...(structuredContent !== undefined ? { structuredContent } : {}) } as ToolResult;
}
