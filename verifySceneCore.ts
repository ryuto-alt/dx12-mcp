// dx12_verify_scene の本体（エンジン非依存。呼び出し口を deps で受ける）。
//   静的な検査はエンジンの verify_scene（参照切れ / Lua の読み込み / 物理 / カメラ）。
//   ここで足すのは動かして分かるもの: 数フレーム回した Lua の実行時エラー、到達性（指定時だけ）、見た目（visual=true のときだけ）。
//   各項目 {id, status: pass|warn|fail, message, fix?, details?}。先頭に summary（fail 件数と、最初に直す 1 件）。

export type Status = "pass" | "warn" | "fail";
export interface CheckItem { id: string; status: Status; message: string; fix?: string; details?: unknown }
export interface Summary { ok: boolean; fail: number; warn: number; pass: number; fixFirst: { id: string; message: string; fix: string } | null }
export interface VerifyDeps {
  call(method: string, params?: Record<string, unknown>): Promise<any>;
  /** TS ツール（dx12_check_reachable）の呼び出し。無ければ到達性は未実施にする。 */
  callTool?(name: string, args: Record<string, unknown>): Promise<{ ok: boolean; data?: any; error?: string }>;
  /** 最終画の RGBA（無ければ visual は未実施）。 */
  screenshot?(): Promise<{ width: number; height: number; data: Uint8Array | Buffer } | null>;
}
export interface VerifyOptions {
  frames?: number;        // Lua の実行時エラーを見るために進めるフレーム数（既定 30。0 で実行時の検査を飛ばす）
  player?: string;        // 到達性: 開始のエンティティ名
  goal?: string;          // 到達性: 目標のエンティティ名
  visual?: boolean;       // 真っ黒・真っ白の検査（重いのでオプトイン）
  maxListed?: number;
}

export const DEFAULT_FRAMES = 30;
export const MAX_FRAMES = 600;

const rank = (s: Status) => (s === "fail" ? 0 : s === "warn" ? 1 : 2);

export function summarize(items: CheckItem[]): Summary {
  let fail = 0, warn = 0, pass = 0;
  for (const i of items) { if (i.status === "fail") fail++; else if (i.status === "warn") warn++; else pass++; }
  const first = items.find((i) => i.status === "fail") ?? items.find((i) => i.status === "warn");
  return { ok: fail === 0, fail, warn, pass, fixFirst: first ? { id: first.id, message: first.message, fix: first.fix ?? "" } : null };
}

/** フレームの平均輝度とばらつきから、真っ黒・真っ白・単色を判定する。 */
export function classifyFrame(img: { width: number; height: number; data: Uint8Array | Buffer }): CheckItem {
  const n = img.width * img.height;
  if (n <= 0 || img.data.length < n * 4) return { id: "visual", status: "warn", message: "画像を読めなかったため見た目は未確認" };
  let sum = 0, sum2 = 0, mn = 255, mx = 0;
  const step = Math.max(1, Math.floor(n / 20000));
  let cnt = 0;
  for (let p = 0; p < n; p += step) {
    const o = p * 4;
    const y = 0.2126 * img.data[o] + 0.7152 * img.data[o + 1] + 0.0722 * img.data[o + 2];
    sum += y; sum2 += y * y; cnt++;
    if (y < mn) mn = y;
    if (y > mx) mx = y;
  }
  const mean = sum / cnt;
  const sd = Math.sqrt(Math.max(0, sum2 / cnt - mean * mean));
  const details = { meanLuma: +mean.toFixed(2), stddev: +sd.toFixed(2), min: +mn.toFixed(1), max: +mx.toFixed(1) };
  if (mean < 4 && mx < 20)
    return { id: "visual", status: "fail", message: "画面がほぼ真っ黒", details, fix: "dx12_diagnose の render_health、ライト・露出・カメラの向きを確認する" };
  if (mean > 250 && mn > 235)
    return { id: "visual", status: "fail", message: "画面がほぼ真っ白", details, fix: "露出・ライトの強さ・ブルームを確認する（dx12_get_render_settings）" };
  if (sd < 1.0)
    return { id: "visual", status: "warn", message: "画面がほぼ単色（何も映っていない可能性）", details, fix: "カメラの向きと、メッシュが視錐台に入っているかを確認する" };
  return { id: "visual", status: "pass", message: "画面に明暗の差がある", details };
}

function scriptErrorItems(r: any): CheckItem {
  const errors: any[] = Array.isArray(r?.errors) ? r.errors : [];
  const asyncErrors: any[] = Array.isArray(r?.asyncErrors) ? r.asyncErrors : [];
  const globalError = r?.globalError ?? null;
  const total = errors.length + asyncErrors.length + (globalError ? 1 : 0);
  if (total === 0) return { id: "lua_runtime", status: "pass", message: "Lua のエラーなし" };
  const first = errors[0] ?? asyncErrors[0] ?? globalError;
  const where = first?.scriptPath ?? first?.file ?? "game.lua";
  return {
    id: "lua_runtime", status: "fail",
    message: `Lua のエラーが ${total} 件（最初: ${where}${first?.line ? `:${first.line}` : ""} ${String(first?.message ?? "").slice(0, 160)}）`,
    fix: "message の行を直して dx12_reload_scripts。全件は dx12_get_script_errors",
    details: { count: total, errors: errors.slice(0, 10), asyncErrors: asyncErrors.slice(0, 10), globalError },
  };
}

export async function runVerifyScene(deps: VerifyDeps, opts: VerifyOptions = {}): Promise<{ summary: Summary; checks: CheckItem[]; mode?: string; skipped: string[] }> {
  const items: CheckItem[] = [];
  const skipped: string[] = [];
  const stat = await deps.call("verify_scene", opts.maxListed ? { maxListed: opts.maxListed } : {});
  for (const c of stat?.checks ?? []) items.push(c as CheckItem);
  const mode: string | undefined = stat?.mode;

  // ---- 数フレーム回したときの Lua のエラー（読み込みと実行時）----
  const frames = Math.min(MAX_FRAMES, Math.max(0, Math.floor(opts.frames ?? DEFAULT_FRAMES)));
  if (frames > 0) {
    let started = false;
    try {
      const playing = (await deps.call("get_mode", {}))?.mode === "Playing";
      if (!playing) { await deps.call("play", {}); started = true; }
      await deps.call("step_frames", { frames });
      items.push(scriptErrorItems(await deps.call("get_script_errors", {})));
    } catch (e: any) {
      items.push({
        id: "lua_runtime", status: "warn", message: `Play して確かめられなかった: ${String(e?.message ?? e).slice(0, 200)}`,
        fix: "カメラが無い・読み込み中・Git 操作中などを直してから撃ち直す（dx12_get_mode）",
      });
    } finally {
      if (started) { try { await deps.call("stop", {}); } catch { /* 止められなくても結果は返す */ } }
    }
  } else skipped.push("lua_runtime");

  // ---- 到達性（プレイヤーと目標が指定されたときだけ）----
  if (opts.player && opts.goal) {
    if (!deps.callTool) { skipped.push("reachability"); }
    else {
      const r = await deps.callTool("dx12_check_reachable", { fromName: opts.player, toName: opts.goal });
      const d = r.data ?? {};
      if (r.ok && d.reachable === true) items.push({ id: "reachability", status: "pass", message: `${opts.player} から ${opts.goal} へ到達できる` });
      else items.push({
        id: "reachability", status: "fail",
        message: `${opts.player} から ${opts.goal} へ到達できない: ${String(d.reason ?? r.error ?? d.issues?.[0]?.reason ?? "経路なし").slice(0, 200)}`,
        fix: "dx12_navmesh_build と dx12_check_reachable で区間ごとの登り・隙間を見る", details: d.issues,
      });
    }
  } else skipped.push("reachability");

  // ---- 見た目（オプトイン）----
  if (opts.visual) {
    const img = deps.screenshot ? await deps.screenshot() : null;
    if (img) items.push(classifyFrame(img)); else items.push({ id: "visual", status: "warn", message: "最終画を撮れなかったため見た目は未確認" });
  } else skipped.push("visual");

  items.sort((a, b) => rank(a.status) - rank(b.status) || 0);   // Array.sort は安定。fail → warn → pass（同順位は元の並び）
  return { summary: summarize(items), checks: items, mode, skipped };
}
