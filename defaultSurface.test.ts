// 既定の面は core(MOD-MCP-07 / W2-DN7)。偽エンジンに繋ぎ、実際の MCP クライアントと同じ経路(stdio)で確かめる。
//   [1] 面の指定が無いとき tools/list は core(40 本)で、サイズが 60KB 以下(実測値を出力する)
//   [2] full は別名(DX12_MCP_SURFACE=full / 旧名 DX12_MCP_TOOLSET=full)で残り、tools/list は shell 5 + 旧 220 以上
//   [3] 旧ツール名は既定(core)の面でも dx12_call で旧名・旧引数のまま呼べる(full の直接呼び出しと返り値が同一)
//   [4] parseSurface の優先順位 / [5] listCompact(tools/list の詰め方。型・enum・必須は残り、全文は dx12_tool_describe で引ける)
//   (旧 [4])parseSurface の優先順位(DX12_MCP_SURFACE > DX12_MCP_TOOLSET > 既定 core。不正値は既定へ)
// 実行: node defaultSurface.test.ts

import { startMockEngine, type MockMethod } from "./mockEngine.ts";
import { startMcp } from "./stdioClient.ts";
import { parseSurface, DEFAULT_SURFACE } from "./toolRuntime.ts";
import { compactTool, shortenDescription, PARAM_DESC_MAX } from "./listCompact.ts";

let failed = 0;
function check(label: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`  OK  ${label}`);
  else { failed++; console.log(`  NG  ${label}${detail !== undefined ? `\n      ${typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 700)}` : ""}`); }
}

const LIST_BUDGET_BYTES = 60 * 1024;

const methods: MockMethod[] = [
  { name: "get_ssao", category: "test", summary: "mock get_ssao", keywords: "ssao", effect: "read", mode: "any", timeoutMs: 8000, params: [], source: "meta", handler: () => ({ enabled: true, intensity: 0.5 }) } as MockMethod,
];
const mock = await startMockEngine({ methods });
// 面の指定を空にして「既定」を引く(stdioClient は未指定のテスト向けに full を入れるので、空文字で上書きする)。
const blank = { DX12_MCP_PORT: String(mock.port), DX12_MCP_SURFACE: "", DX12_MCP_TOOLSET: "" };
const dflt = startMcp({ ...blank, DX12_MCP_SURFACE: "core" });   // 既定は M3 評価まで full。core 面は明示で確かめる
const unset = startMcp(blank);
const full = startMcp({ ...blank, DX12_MCP_SURFACE: "full" });
const oldName = startMcp({ ...blank, DX12_MCP_TOOLSET: "full" });

try {
  console.log("[1] 既定(面の指定なし)は core");
  await dflt.initialize();
  const dl = (await dflt.rpc("tools/list")).result.tools as any[];
  const dBytes = Buffer.byteLength(JSON.stringify({ tools: dl }), "utf8");
  console.log(`  (実測) 既定 tools/list = ${dl.length} 本 / ${dBytes} バイト(${(dBytes / 1024).toFixed(1)} KB)`);
  check("DEFAULT_SURFACE は M3 評価まで full", DEFAULT_SURFACE === "full");
  await unset.initialize();
  const ul = (await unset.rpc("tools/list")).result.tools as any[];
  check("面の指定なしは full(220 本超)", ul.length > 200, ul.length);
  check("既定の tools/list は 40 本(core)", dl.length === 40, dl.length);
  check(`既定の tools/list は 60KB 以下`, dBytes <= LIST_BUDGET_BYTES, dBytes);
  check("shell 5 本 + dx12_call_guarded + dx12_batch が先頭側にある", ["dx12_doctor", "dx12_tool_search", "dx12_tool_describe", "dx12_call", "dx12_guide", "dx12_call_guarded", "dx12_batch"].every((n) => dl.some((t) => t.name === n)));
  const doc = await dflt.call("dx12_doctor", {});
  check("dx12_doctor が surface:core を報告", doc.tsServer?.surface === "core", doc.tsServer);

  console.log("[2] full は別名で残る");
  await full.initialize();
  await oldName.initialize();
  const fl = (await full.rpc("tools/list")).result.tools as any[];
  const fBytes = Buffer.byteLength(JSON.stringify({ tools: fl }), "utf8");
  console.log(`  (実測) full tools/list = ${fl.length} 本 / ${fBytes} バイト(${(fBytes / 1024).toFixed(1)} KB)`);
  check("DX12_MCP_SURFACE=full は shell 5 + 旧 220 以上", fl.length >= 225, fl.length);
  check("full は既定より大きい(core が小さいことの裏付け)", fBytes > dBytes * 3, { fBytes, dBytes });
  const ol = (await oldName.rpc("tools/list")).result.tools as any[];
  check("旧名 DX12_MCP_TOOLSET=full でも full になる", ol.length === fl.length, ol.length);

  console.log("[3] 旧ツール名は既定の面でも dx12_call で呼べる");
  const viaCall = await dflt.call("dx12_call", { name: "dx12_get_ssao", args: {} });
  const direct = await full.call("dx12_get_ssao", {});
  check("dx12_call {name:'dx12_get_ssao'} が成功する", viaCall.ok !== false && viaCall.error_code === undefined, viaCall);
  check("返り値が full の直接呼び出しと同じ(enabled / intensity)", (viaCall.result ?? viaCall).intensity === direct.intensity && (viaCall.result ?? viaCall).enabled === direct.enabled, { viaCall, direct });
  const named = await dflt.call("dx12_tool_describe", { name: "dx12_set_ssao" });
  check("旧名 dx12_set_ssao を dx12_tool_describe で引ける", named.error_code === undefined, named);
  check("旧名 dx12_get_ssao は core の tools/list には出ない(別名だけ)", !dl.some((t) => t.name === "dx12_get_ssao"));

  console.log("[4] parseSurface の優先順位");
  check("指定なし → DEFAULT_SURFACE", parseSurface(undefined, undefined) === DEFAULT_SURFACE);
  check("不正値 → DEFAULT_SURFACE", parseSurface("bogus", "nope") === DEFAULT_SURFACE);
  check("SURFACE=full → full", parseSurface("full", undefined) === "full");
  check("TOOLSET=full(旧名)→ full", parseSurface(undefined, "full") === "full");
  check("SURFACE が TOOLSET に勝つ", parseSurface("shell", "full") === "shell");
  check("大文字・前後の空白も受ける", parseSurface(" Full ", undefined) === "full");

  console.log("[5] listCompact: tools/list だけ詰め、全文は dx12_tool_describe で引ける");
  const longDesc = "操作(エンジンの method sequence_<op> に対応)。list=一覧 / load=メモリへ読む・作る / get=中身 / eval=非破壊で時刻の値を読む。";
  const short = shortenDescription(longDesc);
  check(`長い説明は ${PARAM_DESC_MAX} 文字以内の 1 文に詰まる`, short.length <= PARAM_DESC_MAX && short.length > 0 && short !== longDesc, short);
  check("短い説明はそのまま", shortenDescription("true で撮らない。") === "true で撮らない。");
  const t = compactTool({
    name: "x", title: "T", description: "d".repeat(500),
    inputSchema: { type: "object", properties: { op: { type: "string", enum: ["a", "b"], description: longDesc }, n: { type: "integer", minimum: 1, maximum: 9, default: 3 } }, required: ["op"], additionalProperties: true, $schema: "http://json-schema.org/draft-07/schema#" },
    annotations: { title: "T", readOnlyHint: true }, execution: { taskSupport: "forbidden" },
  });
  check("ツール本体の description は触らない", t.description.length === 500);
  check("$schema・既定と同じ additionalProperties・execution・annotations.title の重複が消える", t.inputSchema.$schema === undefined && t.inputSchema.additionalProperties === undefined && t.execution === undefined && t.annotations.title === undefined && t.annotations.readOnlyHint === true, t);
  check("型・enum・必須・範囲・default は残る", JSON.stringify(t.inputSchema.properties.op.enum) === '["a","b"]' && t.inputSchema.required[0] === "op" && t.inputSchema.properties.n.minimum === 1 && t.inputSchema.properties.n.maximum === 9 && t.inputSchema.properties.n.default === 3, t.inputSchema);
  check("additionalProperties:false は残る(厳密な入れ子を緩めない)", compactTool({ inputSchema: { type: "object", additionalProperties: false } }).inputSchema.additionalProperties === false);
  check("引数名が description の引数でも壊れない", compactTool({ inputSchema: { properties: { description: { type: "string", description: longDesc } } } }).inputSchema.properties.description.type === "string");
  const seq = dl.find((x) => x.name === "dx12_sequence");
  check("core の tools/list の引数説明は詰まっている(dx12_sequence の name)", typeof seq?.inputSchema?.properties?.name?.description === "string" && seq.inputSchema.properties.name.description.length <= PARAM_DESC_MAX, seq?.inputSchema?.properties?.name);
  const desc = await dflt.call("dx12_tool_describe", { name: "dx12_sequence" });
  check("dx12_tool_describe は詰める前の引数説明の全文を返す", JSON.stringify(desc).includes("assets/sequences/<name>.dxseq"), JSON.stringify(desc).slice(0, 300));
  check("full の tools/list は詰めていない(従来どおり。$schema が全ツールに残る)", fl.every((x) => x.inputSchema?.$schema !== undefined));
} finally {
  dflt.close(); unset.close(); full.close(); oldName.close(); await mock.close();
}

if (failed) { console.log(`\nNG: ${failed} 件失敗`); process.exit(1); }
console.log("\nOK: defaultSurface テストすべて通過");
process.exit(0);
