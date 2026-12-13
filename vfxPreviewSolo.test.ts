/**
 * BUG-39（DN1）: dx12_vfx_preview の測定で、
 *   (1) 退避は VFX の粒だけ（放出器が床・メッシュ・子を抱えていれば動かさない）、
 *   (2) ほかの放出器は solo で止め、終われば必ず戻す、
 *   (3) カメラは手前の遮蔽物を避ける、
 *   (4) undoDepth とシーンは不変（rollback）。
 * 偽エンジン（rate の状態を持つ）だけ。実行: node vfxPreviewSolo.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { PNG } from "pngjs";
import { McpStdio, payload, startFakeEngine } from "./jev/testHarness.ts";

let passed = 0;
const pass = (label: string) => { passed++; console.log(`  OK  ${label}`); };
const err = (code: number, message: string) => Object.assign(new Error(message), { code });
const png = (() => { const p = new PNG({ width: 8, height: 8 }); p.data.fill(60); return PNG.sync.write(p); })();

type Ent = { id: number; name: string; mesh: boolean; rates: number[] };
const st = {
  ents: [] as Ent[], undoDepth: 3, open: false, pending: 0, pendNames: [] as string[],
  kids: [] as { id: number; parent: number }[], hitKid: false,
  moved: [] as any[], ratesAtShot: [] as Record<string, number[]>[], rays: 0, blockFirst: false, failAfter: -1, cams: [] as any[], saves: 0,
};
const fresh = (mesh: boolean) => {
  st.ents = [
    { id: 5, name: "Fire", mesh, rates: [30, 12] },
    { id: 6, name: "Torch", mesh: false, rates: [20] },
    { id: 7, name: "Fog", mesh: false, rates: [0, 8] },
  ];
  st.kids = [];
  st.undoDepth = 3; st.open = false; st.pending = 0; st.pendNames = []; st.moved = []; st.ratesAtShot = []; st.rays = 0; st.cams = []; st.saves = 0;
};
const find = (p: any) => st.ents.find((e) => (p.entity !== undefined ? e.id === p.entity : e.name === p.name));
const entityJson = (e: Ent) => ({
  entityId: e.id, name: e.name, transform: { position: [0, 0, 0] },
  ...(e.mesh ? { meshRenderer: { modelPath: "floor.glb" } } : {}),
  particleEmitter: { layers: e.rates.map((r) => ({ looping: true, lifetime: 1, rate: r })) },
});

function handler(method: string, p: any): any {
  switch (method) {
    case "get_entity": { const e = find(p); if (!e) throw err(1, "not found"); return entityJson(e); }
    case "get_hierarchy": {
      const e = st.ents.find((x) => x.id === p.root);
      if (!e) return { roots: [] };
      return { roots: [{ entityId: e.id, name: e.name, children: st.kids.filter((k) => k.parent === e.id).map((k) => ({ entityId: k.id, name: "Kid" })) }] };
    }
    case "list_entities": return { entities: st.ents.map((e) => ({ entityId: e.id, name: e.name })) };
    case "transaction_begin": if (st.open) throw err(3, "transaction already open"); st.open = true; st.pending = 0; st.pendNames = []; return { open: true };
    case "transaction_status": return { open: st.open, label: st.open ? "vfx_preview" : undefined, callNames: [...st.pendNames], humanEditsDuringTransaction: 0 };
    case "transaction_rollback": { const calls = st.pending; st.open = false; st.pending = 0; st.pendNames = []; return { rolledBack: true, calls }; }
    case "set_transform": st.moved.push(p); if (st.open) { st.pending++; st.pendNames.push("AI: set_transform"); } else st.undoDepth++; return { ok: true };
    case "set_component": {
      if (st.open) { st.pending++; st.pendNames.push("AI: set_component"); } else st.undoDepth++;
      const e = find(p);
      if (e && typeof p.layer === "number" && typeof p.data?.rate === "number") e.rates[p.layer] = p.data.rate;
      return { ok: true };
    }
    case "get_editor_camera": return { mode: "Editor", position: [1, 2, 3], yawDeg: 30, pitchDeg: -10 };
    case "set_editor_camera": st.cams.push(p); return { ok: true };
    case "step_frames": return { ok: true };
    case "raycast_precise": {
      st.rays++;
      if (st.hitKid) return { hits: [{ entityId: 50, name: "Kid", distance: 0.5 }] };
      if (st.blockFirst && st.rays === 1) return { hits: [{ entityId: 99, name: "Wall", distance: 0.5 }] };
      return { hits: [] };
    }
    case "screenshot_final": {
      if (st.failAfter >= 0 && st.ratesAtShot.length >= st.failAfter) throw err(9, "engine error: screenshot failed");
      st.ratesAtShot.push(Object.fromEntries(st.ents.map((e) => [e.name, [...e.rates]])));
      fs.writeFileSync(p.path, png); return { path: p.path };
    }
    case "save_scene": st.saves++; return { saved: true };
    default: return undefined;
  }
}

const engine = await startFakeEngine(handler);
const mcp = new McpStdio({ enginePort: engine.port, jevUrl: "http://127.0.0.1:9/none", key: "" });
await mcp.init();
const seq = (n: number) => engine.received.slice(n).map((x) => x.method);
const orig = () => ({ Fire: [30, 12], Torch: [20], Fog: [0, 8] });

try {
  console.log("[1] 放出器が床（メッシュ）を抱えている → 動かさずに VFX の粒だけ止める");
  {
    fresh(true);
    const n = engine.received.length, depth = st.undoDepth;
    const out = payload(await mcp.call("dx12_vfx_preview", { name: "Fire", frames: 2, seconds: 0.2 }, 60000));
    assert.equal(st.moved.length, 0, "床ごと退避しない（set_transform を撃たない）");
    // 基準画（最初の 1 枚）: 自分の rate も他の放出器の rate も 0
    const base = st.ratesAtShot[0];
    assert.deepEqual(base.Fire, [0, 0], "基準画では放出器の粒だけ止める");
    assert.deepEqual(base.Torch, [0], "ほかの放出器は solo で止める");
    assert.deepEqual(base.Fog, [0, 0], "rate 0 のレイヤーもそのまま 0（0 を控えて戻す対象にしない）");
    // 撮影画: 自分は戻っていて、ほかは止まったまま
    const last = st.ratesAtShot.at(-1)!;
    assert.deepEqual(last.Fire, [30, 12], "撮影のときは自分の放出が戻っている");
    assert.deepEqual(last.Torch, [0], "測定の間はほかの放出器を止め続ける");
    assert.deepEqual(Object.fromEntries(st.ents.map((e) => [e.name, e.rates])), orig(), "終われば全部元の rate");
    assert.equal(st.undoDepth, depth, "undoDepth 不変");
    assert.equal(st.open, false);
    assert.equal(seq(n).at(-1), "transaction_rollback");
    assert.ok(out.notes?.some((x: string) => /ほかの放出器/.test(x)), `solo の note: ${JSON.stringify(out.notes)}`);
    assert.equal(st.saves, 0);
    pass("床ごと退避しない・基準画は粒だけ止める・ほかは solo・終われば元の rate・undoDepth 不変");
  }

  console.log("[2] VFX だけのエンティティは従来どおり退避（ほかは solo）");
  {
    fresh(false);
    payload(await mcp.call("dx12_vfx_preview", { name: "Fire", frames: 2, seconds: 0.2 }, 60000));
    assert.ok(st.moved.some((m) => m.position?.[1] === 5000), "VFX だけなら遠くへ退けて測る");
    assert.equal(st.moved.at(-1).position[1], 0, "戻す");
    assert.deepEqual(st.ratesAtShot[0].Torch, [0]);
    assert.deepEqual(Object.fromEntries(st.ents.map((e) => [e.name, e.rates])), orig());
    pass("退避は VFX のエンティティだけ。solo は同じ");
  }

  console.log("[3] 失敗しても止めた rate を戻す");
  {
    fresh(true);
    st.failAfter = 1;   // 基準画は撮れて、その次（solo で止めた後）で失敗する
    const r = await mcp.call("dx12_vfx_preview", { name: "Fire", frames: 2, seconds: 0.2 }, 60000);
    st.failAfter = -1;
    assert.equal(r.result.isError, true);
    assert.deepEqual(Object.fromEntries(st.ents.map((e) => [e.name, e.rates])), orig(), "エラーで終わっても rate は元のまま");
    assert.equal(st.open, false);
    pass("エラー終了でも rate は元のまま・トランザクションは閉じる");
  }

  console.log("[4] カメラは手前の遮蔽物を避ける");
  {
    fresh(true);
    st.blockFirst = true;
    const out = payload(await mcp.call("dx12_vfx_preview", { name: "Fire", frames: 2, seconds: 0.2, distance: 3 }, 60000));
    st.blockFirst = false;
    const first = st.cams.find((c) => c.position && c.target);
    const plain = [0 + 3 * 0.75, 0 + 3 * 0.45, 0 + 3 * 0.75];
    assert.ok(first.position.some((v: number, i: number) => Math.abs(v - plain[i]) > 0.3), `カメラが回っている: ${JSON.stringify(first.position)}`);
    assert.ok(Math.abs(Math.hypot(first.position[0], first.position[2]) - Math.hypot(plain[0], plain[2])) < 0.01, "水平距離は保つ");
    assert.ok(out.notes?.some((x: string) => /避けた/.test(x)), `note: ${JSON.stringify(out.notes)}`);
    pass("手前に別のエンティティがあれば yaw を回して避ける（note つき）");
  }

  console.log("[5] 放出器が子（床・丸太）を持つ → 動かさず、子は遮蔽物に数えない");
  {
    fresh(false);   // 自身は meshRenderer なし。子だけが居る
    st.kids = [{ id: 50, parent: 5 }];
    st.blockFirst = true;   // 最初の光線は id 99 の Wall に当たる（子ではない）
    const out = payload(await mcp.call("dx12_vfx_preview", { name: "Fire", frames: 2, seconds: 0.2, distance: 3 }, 60000));
    st.blockFirst = false;
    assert.equal(st.moved.length, 0, "子を連れて +5000 へ退避しない");
    assert.deepEqual(st.ratesAtShot[0].Fire, [0, 0], "基準画は粒だけ止める");
    assert.deepEqual(Object.fromEntries(st.ents.map((e) => [e.name, e.rates])), orig());
    assert.ok(out.notes, "notes あり");
    // 遮蔽の無視集合: 光線が子（id 50）に当たっても遮られたとみなさない
    fresh(false);
    st.kids = [{ id: 50, parent: 5 }];
    st.hitKid = true;
    const out2 = payload(await mcp.call("dx12_vfx_preview", { name: "Fire", frames: 2, seconds: 0.2, distance: 3 }, 60000));
    st.hitKid = false;
    assert.ok(!(out2.notes ?? []).some((x: string) => /避けた/.test(x)), `子はカメラを避ける対象ではない: ${JSON.stringify(out2.notes)}`);
    pass("子を持つ放出器は退避せず、子は遮蔽物に数えない");
  }
} finally { mcp.kill(); engine.server.close(); }

console.log(`\nOK: vfx_preview の BUG-39 ${passed} 項目すべて通過`);
process.exit(0);
