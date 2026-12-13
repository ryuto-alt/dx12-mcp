// W1-NB7: mcp_feature_coverage の雛形と、W1 で足した MCP method の TS 側(例・searchHints・E_OUT_OF_RANGE の形)の検査。エンジン不要・決定論。
// 実行: node mcpCoverage.test.ts
//  - 新しい method(manifest.snapshot.json にあって mcpCoverage.baseline.json に無いもの)に例か searchHints(日本語・英語)が無ければ赤。
//  - ベースラインは減らす方向にだけ動く(解消済みの項目が残っていても赤)。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
process.env.DX12_MCP_PORT = "1";
process.env.DX12_MCP_SURFACE ??= "full";   // 既定は core(MOD-MCP-07)。このテストは full 面を前提にする
process.env.DX12_MCP_CONNECT_BACKOFF_MS = "0";
await import("./toolset/all.ts");
const { buildCatalog } = await import("./catalog.ts");
const { TOOL_REGISTRY } = await import("./toolRuntime.ts");
const { loadSnapshot } = await import("./manifest.ts");
const { SEARCH_HINTS, SEARCH_HINTS_EN } = await import("./searchHints.ts");
const { computeCoverageGaps, judgeAgainstBaseline } = await import("./mcpCoverage.ts");
const { outOfRangeDetailsKind, ERROR_CODES } = await import("./errors.ts");
const { SearchIndex } = await import("./search.ts");

let failed = 0;
function check(label: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`  OK  ${label}`);
  else { failed++; console.log(`  NG  ${label}${detail !== undefined ? `\n      ${JSON.stringify(detail).slice(0, 600)}` : ""}`); }
}

const manifest = loadSnapshot()!;
check("manifest.snapshot.json を読めた", !!manifest && manifest.methods.size > 200, manifest?.methods.size);
const catalog = buildCatalog(TOOL_REGISTRY, manifest);
const gaps = computeCoverageGaps(manifest, catalog.docs as any, SEARCH_HINTS, SEARCH_HINTS_EN);
const baseline = JSON.parse(fs.readFileSync(path.join(here, "mcpCoverage.baseline.json"), "utf8")) as { noExample: string[]; noHints: string[] };
const existing = new Set(manifest.methods.keys());

console.log("[1] 全 method にカタログの項目がある");
check("カタログに出てこない method が無い", gaps.noDoc.length === 0, gaps.noDoc);

console.log("[2] 新しい method は例と searchHints(日本語・英語)が要る(ベースライン方式)");
for (const [kind, list, base] of [["例が無い", gaps.noExample, baseline.noExample], ["searchHints(日英)が無い", gaps.noHints, baseline.noHints]] as const) {
  const v = judgeAgainstBaseline(kind, list, base, existing);
  check(`${kind}: ベースライン外の method が無い(足したなら catalog.ts の EXTRA_EXAMPLES / searchHints.ts に足す)`, v.newGaps.length === 0, v.newGaps);
  check(`${kind}: ベースラインに解消済み・消えた method が残っていない(mcpCoverage.baseline.json から消す)`, v.staleBaseline.length === 0, v.staleBaseline);
}

console.log("[3] 雛形が本当に赤にする(合成: 例も searchHints も無い新 method)");
{
  const fake = { name: "zz_new_method", category: "render", summary: "合成", effect: "read" } as any;
  const m2: any = { ...manifest, methods: new Map([...manifest.methods, ["zz_new_method", fake]]) };
  const cat2 = buildCatalog(TOOL_REGISTRY, m2);
  const g2 = computeCoverageGaps(m2, cat2.docs as any, SEARCH_HINTS, SEARCH_HINTS_EN);
  const ex = new Set(existing).add("zz_new_method");
  check("例が無い新 method は赤になる", judgeAgainstBaseline("x", g2.noExample, baseline.noExample, ex).newGaps.join() === "x: zz_new_method", g2.noExample.slice(-3));
  check("searchHints が無い新 method は赤になる", judgeAgainstBaseline("x", g2.noHints, baseline.noHints, ex).newGaps.join() === "x: zz_new_method", g2.noHints.slice(-3));
  const g3 = computeCoverageGaps(m2, [...(cat2.docs as any[]).map((d) => d.method === "zz_new_method" ? { ...d, examples: [{ args: {} }] } : d)], { ...SEARCH_HINTS, zz_new_method: "新しい" }, { ...SEARCH_HINTS_EN, zz_new_method: "new" });
  check("例と日英の searchHints を足せば緑に戻る", !g3.noExample.includes("zz_new_method") && !g3.noHints.includes("zz_new_method"));
  const g4 = computeCoverageGaps(m2, cat2.docs as any, { ...SEARCH_HINTS, zz_new_method: "新しい" }, SEARCH_HINTS_EN);
  check("日本語だけでは足りない(英語の searchHints も要る)", g4.noHints.includes("zz_new_method"));
}

console.log("[4] W1 の method に例・searchHints があり、例の引数がマニフェストの引数名に収まる");
const W1_METHODS = ["vfx_place", "vfx_seek", "vfx_stats", "freeze_time", "frame_step", "get_quality_preset", "set_quality_preset", "new_scene", "screenshot", "screenshot_final"];
const docOf = (n: string) => (catalog.docs as any[]).find((d) => d.method === n);
// W2-NB-A1: エンジン側(W2-A13)が足した画像の縮小の引数。manifest.snapshot.json の作り直しは 14 日目に統合役がまとめて行う
// (メインの決定 7)ので、それまでは「スナップショットに無くても例に書いてよい」引数として許す。作り直したら下の表を空にする
// (作り直し後も表に残っていて、実在する引数があれば下の [4b] が赤にする)。
const SNAPSHOT_PENDING: Record<string, string[]> = {
  // W2 の最終の統合でスナップショットを作り直したので空(screenshot / screenshot_final の引数はスナップショットに入った)
};
for (const n of W1_METHODS) {
  const d = docOf(n);
  const names = new Set<string>([...(manifest.methods.get(n)?.params ?? []).map((p: any) => p.name), ...(SNAPSHOT_PENDING[n] ?? [])]);
  const badKeys = (d?.examples ?? []).flatMap((e: any) => Object.keys(e.args ?? {}).filter((k) => !names.has(k)));
  check(`${n}: 例が 1 件以上・引数名がマニフェストに実在・searchHints(日英)あり`,
    (d?.examples?.length ?? 0) >= 1 && badKeys.length === 0 && !!SEARCH_HINTS[n] && !!SEARCH_HINTS_EN[n], { n, badKeys, ex: d?.examples?.length });
}
{
  const stale = Object.entries(SNAPSHOT_PENDING).flatMap(([n, ks]) => ks.filter((k) => manifest.methods.get(n)?.params.some((p: any) => p.name === k)).map((k) => `${n}.${k}`));
  check("[4b] SNAPSHOT_PENDING にスナップショットへ入った引数が残っていない(作り直したら表から消す)", stale.length === 0, stale);
  const ie = docOf("image_encode");
  check("image_encode(W2-A13)の例が 1 件以上・searchHints(日英)あり(スナップショットに入る前でも)",
    (!ie || ie.examples.length >= 1) && !!SEARCH_HINTS.image_encode && !!SEARCH_HINTS_EN.image_encode);
}
check("new_scene の例が profile:classic を示す", docOf("new_scene")?.examples?.some((e: any) => e.args?.profile === "classic"));
check("set_quality_preset の例の注記が『C1 時点』のまま古くなっていない", !JSON.stringify(docOf("set_quality_preset")?.examples).includes("C1 時点"));
{
  const ex = docOf("vfx_place")?.examples ?? [];
  check("vfx_place は preset と asset を同時に渡す例を持たない(排他)", ex.every((e: any) => !(e.args?.preset && e.args?.asset)));
  const seek = docOf("vfx_seek")?.examples?.[0]?.args;
  const tp = manifest.methods.get("vfx_seek")?.params.find((p: any) => p.name === "t");
  check("vfx_seek の例の t がマニフェストの範囲内", typeof seek?.t === "number" && seek.t >= Number(tp?.min) && seek.t <= Number(tp?.max), { seek, tp });
}
const idx = new SearchIndex(catalog);
for (const [q, want] of [["焚き火 エフェクト 置く", "vfx_place"], ["place vfx effect campfire", "vfx_place"], ["VFX 時刻 固定 決定論", "vfx_seek"], ["freeze time deterministic", "freeze_time"], ["コマ送り", "frame_step"], ["unofx stats live particles vram", "vfx_stats"]] as const) {
  const hits = idx.search(q, { limit: 8 }).hits.map((h: any) => h.name);
  check(`tool_search「${q}」が ${want} を上位 8 件に出す`, hits.some((n: string) => n === want || n === "dx12_" + want), hits);
}
check("dx12_vfx_apply(旧レシピ)から vfx_place へ誘導する(next)", (docOf("vfx_apply") ?? (catalog.docs as any[]).find((d) => d.id === "dx12_vfx_apply"))?.next?.some((x: any) => x.tool === "dx12_vfx_place"));

console.log("[4c] W2-NB-B4: TAA v2 / TAAU / UI 効果音 / 起動音 / 起動画面の method に例・searchHints(日英)があり、例の引数がエンジンのソースの引数表に収まる");
{
  // マニフェストの作り直し(統合役)の前でも守れるよう、スナップショットではなく C++ の McpDefine の引数表を読む。
  const { EXTRA_EXAMPLES } = await import("./catalog.ts");
  const mcpDir = path.join(here, "..", "..", "src", "core", "mcp");
  const src = fs.readdirSync(mcpDir).filter((f) => f.endsWith(".cpp")).map((f) => fs.readFileSync(path.join(mcpDir, f), "utf8")).join("\n");
  const paramNames = (m: string): Set<string> | null => {
    const re = new RegExp(`McpDefine\\(\\s*"${m}"\\s*,\\s*((?:"(?:[^"\\\\]|\\\\.)*"\\s*)+)`);
    const hit = re.exec(src);
    if (!hit) return null;
    const spec = [...hit[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1]).join("");
    return new Set(spec.split(",").map((s) => s.split(":")[0].trim()).filter(Boolean));
  };
  const NB_B4 = ["get_taa_v2", "set_taa_v2", "get_reactive_stats", "get_taau_stats", "set_upscaler", "get_upscaler",
    "get_editor_sfx", "set_editor_sfx", "editor_sfx_play", "editor_sfx_log",
    "get_startup_sound_mode", "set_startup_sound_mode", "get_splash_style", "set_splash_style", "vfx_place", "vfx_stats"];
  for (const m of NB_B4) {
    const ex = (EXTRA_EXAMPLES as any)["dx12_" + m] ?? docOf(m)?.examples ?? [];
    const names = paramNames(m);
    const bad = names ? ex.flatMap((e: any) => Object.keys(e.args ?? {}).filter((k) => !names.has(k))) : ["(エンジンのソースに McpDefine が無い)"];
    check(`${m}: 例が 1 件以上・引数名がエンジンの引数表に実在・searchHints(日英)あり`,
      ex.length >= 1 && bad.length === 0 && !!SEARCH_HINTS[m] && !!SEARCH_HINTS_EN[m], { m, bad, ex: ex.length });
  }
  const setTaa = (EXTRA_EXAMPLES as any)["dx12_set_taa_v2"] as { args: Record<string, unknown> }[];
  check("set_taa_v2 の例が quality:1(v2 を有効にする入口)を示す", setTaa.some((e) => e.args.quality === 1));
  check("set_upscaler の例が mode:taau を示す(エンジンの mode 一覧に taau がある)", (EXTRA_EXAMPLES as any)["dx12_set_upscaler"].some((e: any) => e.args.mode === "taau") && /m == "taau"/.test(src));
  // 検索はマニフェストにある method だけ(taa_v2 / taau_stats などはスナップショットの作り直しの後に引ける)
  for (const [q, want] of [["アップスケーラ 切り替え taau", "set_upscaler"], ["upscaler switch taau dlss", "set_upscaler"],
    ["起動音を消す", "set_startup_sound_mode"], ["UI 効果音 判定 ログ", "editor_sfx_log"]] as const) {
    const hits = idx.search(q, { limit: 8 }).hits.map((h: any) => h.name);
    check(`tool_search「${q}」が ${want} を上位 8 件に出す`, hits.some((n: string) => n === want || n === "dx12_" + want), hits);
  }
}

console.log("[4d] W2-NB-C2: C / CF の method に例・searchHints(日英)があり、例の引数がエンジンの引数表(ApplicationMcpManifestData.inc)に実在する");
{
  const { EXTRA_EXAMPLES } = await import("./catalog.ts");
  const inc = fs.readFileSync(path.join(here, "..", "..", "src", "core", "mcp", "ApplicationMcpManifestData.inc"), "utf8");
  // `o.push_back({"<method>", ...` から次の push_back までの P("名前", ...) を引数表として読む
  const paramsOf = (m: string): Set<string> | null => {
    const i = inc.indexOf(`o.push_back({"${m}",`);
    if (i < 0) return null;
    const j = inc.indexOf("o.push_back({\"", i + 10);
    const body = inc.slice(i, j < 0 ? undefined : j);
    return new Set([...body.matchAll(/\bP\("(\w+)"/g)].map((x) => x[1]));
  };
  const NB_C2 = ["get_contact_shadow", "set_contact_shadow", "get_dxr", "set_dxr", "get_volumetric_fog", "set_volumetric_fog",
    "get_shadow_csm", "set_shadow_csm", "get_shadow_stats", "get_vram_budget", "get_frame_latency", "set_frame_latency", "get_rt_stats", "perf_stats"];
  for (const m of NB_C2) {
    const ex = (EXTRA_EXAMPLES as any)["dx12_" + m] ?? [];
    const names = paramsOf(m);
    const bad = names ? ex.flatMap((e: any) => Object.keys(e.args ?? {}).filter((k) => !names.has(k))) : ["(エンジンの引数表に method が無い)"];
    check(`${m}: 例が 1 件以上・引数名がエンジンの引数表に実在・searchHints(日英)あり`,
      ex.length >= 1 && bad.length === 0 && !!SEARCH_HINTS[m] && !!SEARCH_HINTS_EN[m], { m, bad, ex: ex.length });
  }
  const ex = (name: string) => ((EXTRA_EXAMPLES as any)["dx12_" + name] ?? []) as { args: Record<string, unknown> }[];
  check("set_contact_shadow の例が mode:1(波面方式)を示す", ex("set_contact_shadow").some((e) => e.args.mode === 1));
  check("set_volumetric_fog の例が version:2 と dropletDiameterUm を示す", ex("set_volumetric_fog").some((e) => e.args.version === 2 && e.args.dropletDiameterUm !== undefined));
  check("set_dxr の例が shadowDenoiseV2 を示す", ex("set_dxr").some((e) => e.args.shadowDenoiseV2 === true));
  check("set_frame_latency の例が n:2 と reset を示す", ex("set_frame_latency").some((e) => e.args.n === 2) && ex("set_frame_latency").some((e) => e.args.reset === true));
  check("set_component の例が sunDisk を示す", ex("set_component").some((e) => e.args.component === "sunDisk"));
  for (const [q, want] of [["VRAM 予算 圧力", "get_vram_budget"], ["vram budget pressure", "get_vram_budget"],
    ["フレーム遅延 入力遅延", "set_frame_latency"], ["BLAS コンパクション", "get_rt_stats"]] as const) {
    const hits = idx.search(q, { limit: 8 }).hits.map((h: any) => h.name);
    // マニフェストのスナップショットの作り直しの前は引けないので、スナップショットにある method だけ検査する
    check(`tool_search「${q}」(スナップショットに ${want} があれば上位 8 件に出る)`, !manifest.methods.has(want) || hits.some((n: string) => n === want || n === "dx12_" + want), hits);
  }
}

console.log("[5] E_OUT_OF_RANGE の details の形(エンジンの 3 つの出どころ)");
check("範囲外(数値): {param,value,range:{min,max}}", outOfRangeDetailsKind({ param: "microShadowK", value: 5, range: { min: 0, max: 2 } }) === "range");
check("範囲外(片側だけの range)も range", outOfRangeDetailsKind({ param: "x", value: -1, range: { min: 0 } }) === "range");
check("添字: {field,value,max}(layer:7 / max:2)", outOfRangeDetailsKind({ field: "layer", value: 7, max: 2 }) === "index");
check("添字: 余計なキーがあれば不正", outOfRangeDetailsKind({ field: "layer", value: 7, max: 2, extra: 1 }) === null);
check("長さ: {param,length,range:{min,max}}(editor_notify)", outOfRangeDetailsKind({ param: "message", length: 401, range: { min: 1, max: 400 } }) === "length");
check("知らない形は null", outOfRangeDetailsKind({ foo: 1 }) === null && outOfRangeDetailsKind(null) === null && outOfRangeDetailsKind([1]) === null);
check("コード表の説明が details の形へ案内する", ERROR_CODES.E_OUT_OF_RANGE.meaning.includes("OUT_OF_RANGE_DETAILS"));

console.log(failed ? `\n${failed} 件失敗` : "\nすべて成功");
process.exit(failed ? 1 : 0);
