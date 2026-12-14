/**
 * buildPackTools.ts（ビルド・パック・ロード画面ツールの zod shape）の自己テスト。
 * 実行: node buildPackTools.test.ts（Node v24 型ストリップ・エンジン不要）
 */
import assert from "node:assert/strict";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import {
  BUILD_PACK_DEFS, BUILD_PACK_TOOLS, LOADING_STYLES, UNOPAK_INSPECT_SHAPE, BUILD_VERIFY_OUTPUT_SHAPE,
  LOADING_SCREEN_SET_SHAPE, LOADING_SCREEN_PREVIEW_SHAPE,
} from "./buildPackTools.ts";

let passed = 0;
const ok = (l: string) => { passed++; console.log(`  OK  ${l}`); };
const obj = (s: Record<string, z.ZodTypeAny>) => z.object(s).strict();

// 1. ツール一覧と名前
assert.deepEqual(BUILD_PACK_TOOLS, [
  "dx12_unopak_inspect", "dx12_build_verify_output", "dx12_loading_screen_get", "dx12_loading_screen_set", "dx12_loading_screen_preview",
]);
for (const n of BUILD_PACK_TOOLS) {
  assert.ok(n.startsWith("dx12_"));
  assert.ok(BUILD_PACK_DEFS[n].description.length > 20);
  assert.ok(BUILD_PACK_DEFS[n].method === n.replace(/^dx12_/, ""));
}
ok("5 本の名前・method 名(エンジン側と同名)");

// 2. unopak_inspect
assert.ok(obj(UNOPAK_INSPECT_SHAPE).safeParse({ path: "C:/x/game.unopak" }).success);
assert.ok(obj(UNOPAK_INSPECT_SHAPE).safeParse({ path: "C:/x", exe: "a.exe", sniff: false, verify: true }).success);
assert.ok(!obj(UNOPAK_INSPECT_SHAPE).safeParse({}).success);              // path 必須
assert.ok(!obj(UNOPAK_INSPECT_SHAPE).safeParse({ path: "" }).success);
assert.ok(!obj(UNOPAK_INSPECT_SHAPE).safeParse({ path: "a", extra: 1 }).success);   // 未知のキーは弾く(黙って捨てない)
ok("unopak_inspect: path 必須・未知キー拒否");

// 3. build_verify_output
assert.ok(obj(BUILD_VERIFY_OUTPUT_SHAPE).safeParse({ dir: "D:/out" }).success);
assert.ok(!obj(BUILD_VERIFY_OUTPUT_SHAPE).safeParse({ dir: "D:/out", verifyBlobs: "yes" }).success);
assert.ok(!obj(BUILD_VERIFY_OUTPUT_SHAPE).safeParse({}).success);
ok("build_verify_output: dir 必須・型");

// 4. loading_screen_set
assert.ok(obj(LOADING_SCREEN_SET_SHAPE).safeParse({ config: { style: "gauge" } }).success);
assert.ok(obj(LOADING_SCREEN_SET_SHAPE).safeParse({ config: {}, validateOnly: true }).success);
assert.ok(!obj(LOADING_SCREEN_SET_SHAPE).safeParse({ config: "gauge" }).success);   // オブジェクトだけ
assert.ok(!obj(LOADING_SCREEN_SET_SHAPE).safeParse({}).success);
ok("loading_screen_set: config はオブジェクト");

// 5. loading_screen_preview
const P = obj(LOADING_SCREEN_PREVIEW_SHAPE);
assert.ok(P.safeParse({}).success);
for (const s of LOADING_STYLES) assert.ok(P.safeParse({ style: s, durationMs: 3000, intervalMs: 16 }).success);
assert.ok(!P.safeParse({ style: "fancy" }).success);
assert.ok(!P.safeParse({ durationMs: 100 }).success);      // 下限 200
assert.ok(!P.safeParse({ durationMs: 30000 }).success);    // 上限 20000
assert.ok(!P.safeParse({ intervalMs: -1 }).success);
assert.ok(!P.safeParse({ width: 100 }).success);
assert.ok(!P.safeParse({ durationMs: 1.5 }).success);
ok("loading_screen_preview: style 列挙・範囲");

// 6. $ref 回帰: JSON Schema に $ref が出ない(同じ zod インスタンスの使い回し禁止)
for (const n of BUILD_PACK_TOOLS) {
  const js = JSON.stringify(zodToJsonSchema(z.object(BUILD_PACK_DEFS[n].shape)));
  assert.ok(!js.includes("$ref"), `${n} に $ref`);
}
ok("JSON Schema に $ref が出ない");

console.log(`\nbuildPackTools: ${passed} groups passed`);
