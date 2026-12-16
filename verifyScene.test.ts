// dx12_verify_scene の本体（verifySceneCore.ts）のテスト。偽エンジンだけを使う（実エンジン不要）。
//   各検査項目の pass / fail、summary の組み立て、Play の後始末、到達性・見た目のオプトイン、dryRun の対応表の語彙。
// 実行: node verifyScene.test.ts
import { classifyFrame, runVerifyScene, summarize, type VerifyDeps } from "./verifySceneCore.ts";

let failed = 0, total = 0;
function check(label: string, cond: boolean, detail?: unknown) {
  total++;
  if (cond) console.log(`  OK  ${label}`);
  else { failed++; console.log(`  NG  ${label}${detail !== undefined ? `\n      ${JSON.stringify(detail).slice(0, 600)}` : ""}`); }
}

const PASS_STATIC = {
  mode: "Editor",
  checks: [
    { id: "references", status: "pass", message: "ok" },
    { id: "lua_load", status: "pass", message: "ok" },
    { id: "physics", status: "pass", message: "ok" },
    { id: "camera", status: "pass", message: "ok" },
  ],
};

function fake(over: Partial<Record<string, (p: any) => any>> = {}) {
  const calls: string[] = [];
  const deps: VerifyDeps = {
    async call(method, params) {
      calls.push(method);
      if (over[method]) return over[method]!(params);
      if (method === "verify_scene") return PASS_STATIC;
      if (method === "get_mode") return { mode: "Editor" };
      if (method === "get_script_errors") return { count: 0, errors: [], asyncErrors: [], globalError: null };
      return {};
    },
  };
  return { deps, calls };
}

(async () => {
  // [1] 全部 pass
  {
    const { deps, calls } = fake();
    const r = await runVerifyScene(deps, {});
    check("全項目 pass なら summary.ok で fixFirst は null", r.summary.ok && r.summary.fail === 0 && r.summary.fixFirst === null, r.summary);
    check("静的 4 件 + lua_runtime", r.checks.length === 5 && r.checks.some((c) => c.id === "lua_runtime" && c.status === "pass"), r.checks.map((c) => c.id));
    check("Editor から始めたら play → step → stop で戻す", calls.join(",") === "verify_scene,get_mode,play,step_frames,get_script_errors,stop", calls);
    check("到達性と見た目は未実施として skipped に出る", r.skipped.includes("reachability") && r.skipped.includes("visual"), r.skipped);
  }
  // [2] 静的な fail が summary の先頭になる
  {
    const { deps } = fake({
      verify_scene: () => ({ mode: "Editor", checks: [
        { id: "references", status: "fail", message: "2 件の参照が見つからない", fix: "assets に置く" },
        { id: "lua_load", status: "pass", message: "ok" },
        { id: "physics", status: "warn", message: "重なり", fix: "離す" },
        { id: "camera", status: "pass", message: "ok" } ] }),
    });
    const r = await runVerifyScene(deps, { frames: 0 });
    check("fail が先に並び、summary は fail 1 / warn 1", r.checks[0].id === "references" && r.summary.fail === 1 && r.summary.warn === 1 && !r.summary.ok, r.summary);
    check("fixFirst は最初の fail", r.summary.fixFirst?.id === "references" && r.summary.fixFirst?.fix === "assets に置く", r.summary.fixFirst);
    check("frames:0 は Play しない", r.skipped.includes("lua_runtime") && !r.checks.some((c) => c.id === "lua_runtime"));
  }
  // [3] Lua の実行時エラー
  {
    const { deps } = fake({ get_script_errors: () => ({ count: 1, errors: [{ scriptPath: "scripts/a.lua", line: 7, message: "attempt to index nil" }], asyncErrors: [], globalError: null }) });
    const r = await runVerifyScene(deps, {});
    const c = r.checks.find((x) => x.id === "lua_runtime")!;
    check("Lua のエラーは fail で場所つき", c.status === "fail" && /scripts\/a\.lua:7/.test(c.message) && !!c.fix, c);
    check("summary に反映", !r.summary.ok && r.summary.fixFirst?.id === "lua_runtime", r.summary);
  }
  // [4] Play できないときは warn で、Stop しない。Playing 中はそのまま見て止めない
  {
    const { deps, calls } = fake({ play: () => { throw new Error("カメラが無い"); } });
    const r = await runVerifyScene(deps, {});
    const c = r.checks.find((x) => x.id === "lua_runtime")!;
    check("play 失敗は warn（検査自体は失敗させない）", c.status === "warn" && /カメラが無い/.test(c.message), c);
    check("play に失敗したら stop は撃たない", !calls.includes("stop"), calls);
    const f2 = fake({ get_mode: () => ({ mode: "Playing" }) });
    await runVerifyScene(f2.deps, {});
    check("既に Playing なら play も stop もしない", !f2.calls.includes("play") && !f2.calls.includes("stop"), f2.calls);
  }
  // [5] 到達性
  {
    const f = fake();
    f.deps.callTool = async () => ({ ok: true, data: { reachable: false, reason: "ジャンプ距離が足りない" } });
    const r = await runVerifyScene(f.deps, { frames: 0, player: "Player", goal: "Goal" });
    const c = r.checks.find((x) => x.id === "reachability")!;
    check("到達できなければ fail で理由つき", c.status === "fail" && /ジャンプ距離/.test(c.message), c);
    f.deps.callTool = async () => ({ ok: true, data: { reachable: true } });
    const r2 = await runVerifyScene(f.deps, { frames: 0, player: "Player", goal: "Goal" });
    check("到達できれば pass", r2.checks.find((x) => x.id === "reachability")?.status === "pass");
    const r3 = await runVerifyScene(f.deps, { frames: 0, player: "Player" });
    check("goal が無ければ未実施", r3.skipped.includes("reachability"));
  }
  // [6] 見た目
  {
    const mk = (v: number, noise = 0) => {
      const w = 32, h = 32, data = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i++) { const x = Math.max(0, Math.min(255, v + (i % 2 ? noise : -noise))); data.set([x, x, x, 255], i * 4); }
      return { width: w, height: h, data };
    };
    check("真っ黒は fail", classifyFrame(mk(0)).status === "fail");
    check("真っ白は fail", classifyFrame(mk(255)).status === "fail");
    check("単色は warn", classifyFrame(mk(120)).status === "warn");
    check("明暗があれば pass", classifyFrame(mk(120, 50)).status === "pass");
    const f = fake();
    f.deps.screenshot = async () => mk(0);
    const r = await runVerifyScene(f.deps, { frames: 0, visual: true });
    check("visual:true で撮って判定する", r.checks.find((x) => x.id === "visual")?.status === "fail");
    const r2 = await runVerifyScene(f.deps, { frames: 0 });
    check("visual 未指定なら撮らない", !r2.checks.some((x) => x.id === "visual"));
  }
  // [7] summarize
  {
    const s = summarize([{ id: "a", status: "warn", message: "w", fix: "f" }, { id: "b", status: "pass", message: "p" }]);
    check("warn だけなら ok で fixFirst は warn", s.ok && s.warn === 1 && s.fixFirst?.id === "a", s);
  }
  console.log(failed ? `\nNG: ${failed}/${total} 件失敗` : `\n全 ${total} 件 OK`);
  process.exit(failed ? 1 : 0);
})();
