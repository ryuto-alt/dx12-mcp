// mcp_feature_coverage(DN2)のテスト。エンジン不要・決定論。実行: node scripts/feature_coverage.test.mjs
//  - 実リポジトリの今の状態が緑
//  - 偽のマニフェスト(例の無い method を足す)で赤 / 許可リストへ足しても baselineCount を超えて赤 / 解消済みを残しても赤
//  - ポストのフィールド: 名前表の読み取り、Lua bind の欠け(合成)で赤
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { computeRows, judge, loadInputs, parseFieldTable, readAllow, shrinkAllow, DEFAULT_ALLOW } from "./feature_coverage.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
let failed = 0;
function check(label, cond, detail) {
  if (cond) console.log(`  OK  ${label}`);
  else { failed++; console.log(`  NG  ${label}${detail !== undefined ? `\n      ${JSON.stringify(detail).slice(0, 600)}` : ""}`); }
}

const inputs = await loadInputs();
const allow = readAllow();
const rows = computeRows(inputs);

console.log("[1] 実リポジトリは緑");
const v = judge(rows, allow);
check("judge が緑", v.ok, v.errors.slice(0, 5));
check("allow.json の baselineCount が項目数と一致(減らしたら --update-baseline)", allow.baselineCount === v.allowedCount, [allow.baselineCount, v.allowedCount]);
check("method 行がマニフェストの全 method 分ある", rows.filter((r) => r.kind === "method").length === inputs.manifest.methods.size);
check("lua 列はポストの method だけ(他は n/a)", rows.filter((r) => r.kind === "method" && r.cols.lua !== "n/a").map((r) => r.name).sort().join() === "get_post_process,get_ssao,set_post_process,set_ssao");
check("Lua bind の問題が無い", inputs.lua.problems.length === 0, inputs.lua.problems);
check("名前表を読めた(post > 100 / ssao = 8)", inputs.lua.post.length > 100 && inputs.lua.ssao.length === 8, [inputs.lua.post.length, inputs.lua.ssao.length]);

console.log("[2] 名前表の読み取り");
{
  const t = "#define FOO(B, F)  \\\n  B(a) F(b) \\\n  F(c) // x\n#define BAR(B, F)\n";
  check("継続行を読む", parseFieldTable(t, "FOO").join() === "a,b,c");
  check("空の表は []", parseFieldTable(t, "BAR").length === 0);
  check("無い表は null", parseFieldTable(t, "BAZ") === null);
}

console.log("[3] 新しい欠けは赤(合成)");
{
  const fake = { name: "zz_new_method", category: "render", summary: "短い", effect: "read", params: [{ name: "x", type: "number" }] };
  const m2 = { ...inputs.manifest, methods: new Map([...inputs.manifest.methods, ["zz_new_method", fake]]) };
  const { buildCatalog } = await import("../catalog.ts");
  const { TOOL_REGISTRY } = await import("../toolRuntime.ts");
  const in2 = { ...inputs, manifest: m2, docs: buildCatalog(TOOL_REGISTRY, m2).docs };
  const r2 = computeRows(in2);
  const row = r2.find((r) => r.name === "zz_new_method");
  check("例・hints・desc の欠けが出る", row.missing.join() === "example,hints,desc", row?.missing);
  const v2 = judge(r2, allow);
  check("許可リストに無い新 method は赤", !v2.ok && v2.errors.some((e) => e.includes("zz_new_method:example")), v2.errors);
  // 許可リストへ足しても baselineCount を超えて赤
  const grown = { baselineCount: allow.baselineCount, allow: [...allow.allow, { name: "zz_new_method", missing: ["example", "hints", "desc"] }] };
  const v3 = judge(r2, grown);
  check("許可リストへ足すと baselineCount 超過で赤", !v3.ok && v3.errors.some((e) => e.includes("baselineCount")), v3.errors);
  // 解消済みの項目と入れ替えても赤(残った解消済みが赤)
  const dropped = allow.allow.slice(1);
  const swapped = { baselineCount: allow.baselineCount, allow: [...dropped, { name: "zz_new_method", missing: ["example"] }] };
  const v4 = judge(r2, swapped);
  check("入れ替えても赤(新しい欠けが残る)", !v4.ok);
  // 解消したのに許可リストに残る = 赤、--update-baseline 相当で緑へ
  const staleAllow = { baselineCount: allow.baselineCount + 1, allow: [...allow.allow, { name: "zz_gone", missing: ["example"] }] };
  const v5 = judge(rows, staleAllow);
  check("消えた項目が残っていれば赤", !v5.ok && v5.errors.some((e) => e.includes("zz_gone")), v5.errors);
  const shr = shrinkAllow(rows, staleAllow);
  check("shrinkAllow は解消済みを外し baselineCount を下げる(上げない)", judge(rows, shr).ok && shr.baselineCount === allow.baselineCount, shr.baselineCount);
  check("shrinkAllow は新しい欠けを足さない", !shrinkAllow(r2, allow).allow.some((a) => a.name === "zz_new_method"));
  // 例・hints・desc を足せば緑に戻る
  const good = { ...fake, summary: "二十字以上の十分に長い説明文を書いた新しいメソッドです。", params: [{ name: "x", type: "number", desc: "説明" }], examples: [{ args: { x: 1 } }] };
  const m3 = { ...inputs.manifest, methods: new Map([...inputs.manifest.methods, ["zz_new_method", good]]) };
  const in3 = { ...inputs, manifest: m3, docs: buildCatalog(TOOL_REGISTRY, m3).docs, hintsJa: { ...inputs.hintsJa, zz_new_method: "新しい" }, hintsEn: { ...inputs.hintsEn, zz_new_method: "new" } };
  check("全部足せば緑", judge(computeRows(in3), allow).ok);
}

console.log("[4] ポストのフィールド / Lua bind");
{
  const lua2 = { ...inputs.lua, problems: ["bind/Post.cpp に post.names が無い"] };
  const r = computeRows({ ...inputs, lua: lua2 });
  check("bind が欠ければ ポストの method と全フィールドの lua が赤", r.filter((x) => x.missing.includes("lua")).length === inputs.lua.post.length + inputs.lua.ssao.length + 4, r.filter((x) => x.missing.includes("lua")).length);
  check("赤になる", !judge(r, allow).ok);
  const lua3 = { ...inputs.lua, post: [...inputs.lua.post, "zzNewField"] };
  const r3 = computeRows({ ...inputs, lua: lua3 });
  check("名前表だけに足したフィールドは mcp が赤", r3.find((x) => x.name === "post.zzNewField")?.missing.join() === "mcp");
  const lua4 = { ...inputs.lua, post: inputs.lua.post.filter((f) => f !== "bloom") };
  const r4 = computeRows({ ...inputs, lua: lua4 });
  check("MCP の引数にあって名前表に無いフィールドは lua が赤", r4.find((x) => x.name === "post.bloom")?.missing.join() === "lua");
}

console.log("[5] CLI(--check の終了コード。偽のマニフェストを実ファイルで渡す)");
{
  const run = (extra) => spawnSync(process.execPath, [path.join(here, "feature_coverage.mjs"), "--check", ...extra], { encoding: "utf8" });
  const ok = run([]);
  check("--check は今の状態で 0", ok.status === 0, ok.stderr);
  const snap = JSON.parse(fs.readFileSync(path.join(here, "..", "manifest.snapshot.json"), "utf8"));
  snap.methods.push({ name: "zz_fake_method", category: "render", summary: "例の無い偽のメソッド", effect: "read", params: [], examples: [] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fc_test_"));
  try {
    const f = path.join(dir, "manifest.json");
    fs.writeFileSync(f, JSON.stringify(snap));
    const bad = run(["--manifest", f]);
    check("例の無いメソッドを足した偽のマニフェストで 1", bad.status === 1 && bad.stderr.includes("zz_fake_method"), [bad.status, bad.stderr.slice(0, 200)]);
    // 許可リストへ足しても baselineCount を超えて赤
    const a = JSON.parse(fs.readFileSync(DEFAULT_ALLOW, "utf8"));
    a.allow.push({ name: "zz_fake_method", missing: ["example", "hints"] });
    const af = path.join(dir, "allow.json");
    fs.writeFileSync(af, JSON.stringify(a));
    const bad2 = run(["--manifest", f, "--allow", af]);
    check("許可リストへ足しても baselineCount 超過で 1", bad2.status === 1 && bad2.stderr.includes("baselineCount"), [bad2.status, bad2.stderr.slice(0, 300)]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

console.log(failed ? `\n${failed} 件失敗` : "\nすべて成功");
process.exit(failed ? 1 : 0);
