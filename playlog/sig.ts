// プレイ記録のエラー署名(docs/DEBUG_TOOLS_DESIGN.md §2.2)。
// エンジン側の src/core/playlog/PlaylogSig.h と【同じ式】。tests/data/playlog/sig_vectors.json を両方が読んで同じ値になることを確かめる。
// 式を変えたら vectors を作り直し、version を上げること(台帳の署名が全部変わる)。
//
// ★C++ はバイト列で走査する。ここも UTF-8 のバイト列(latin1 の 1 文字 = 1 バイトに写して)で走査する。
//   多バイト文字の各バイトは ASCII の語の一部にならないので、そのまま写る。

const isWord = (c: number) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95;
const isHex = (c: number) => (c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70);
const isDec = (c: number) => c >= 48 && c <= 57;

/** メッセージの正規化(数字・16 進・アドレス・引用文字列の中身を # に。空白は 1 つに畳む)。 */
export function normalizeMessage(msg: string): string {
  const b = Buffer.from(msg, "utf8");
  const n = b.length;
  const out: number[] = [];
  let i = 0;
  while (i < n) {
    const c = b[i];
    if (c === 0x27 || c === 0x22) {
      const close = b.indexOf(c, i + 1);
      if (close !== -1) { out.push(c, 0x23, c); i = close + 1; continue; }
      out.push(c); i++; continue;
    }
    if (isWord(c)) {
      let j = i;
      while (j < n && isWord(b[j])) j++;
      const len = j - i;
      let numeric = false;
      if (len >= 3 && b[i] === 0x30 && (b[i + 1] === 0x78 || b[i + 1] === 0x58)) {
        numeric = true;
        for (let k = i + 2; k < j; k++) if (!isHex(b[k])) { numeric = false; break; }
      }
      if (!numeric) {
        let allDec = true, allHex = true;
        for (let k = i; k < j; k++) { if (!isDec(b[k])) allDec = false; if (!isHex(b[k])) allHex = false; }
        numeric = allDec || (len >= 8 && allHex);
      }
      if (numeric) out.push(0x23);
      else for (let k = i; k < j; k++) out.push(b[k]);
      i = j;
      continue;
    }
    out.push(c); i++;
  }
  // 空白(スペース・タブ・改行・復帰)の畳み込み
  const res: number[] = [];
  let pending = false;
  for (const ch of out) {
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) { pending = true; continue; }
    if (pending && res.length > 0) res.push(0x20);
    pending = false;
    res.push(ch);
  }
  return Buffer.from(res).toString("utf8");
}

/** 署名の入力文字列(中間値。テストが見る)。script の '\' は '/' にする。 */
export function sigInput(k: string, script: string, line: number, msg: string): string {
  return `${k}|${script.replace(/\\/g, "/")}|${Math.trunc(line)}|${normalizeMessage(msg)}`;
}

/** FNV-1a 64bit(UTF-8 バイト列)。 */
export function fnv1a64(s: string): bigint {
  let h = 0xcbf29ce484222325n;
  for (const c of Buffer.from(s, "utf8")) {
    h ^= BigInt(c);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h;
}

/** 小文字 16 桁の 16 進。 */
export function hex16(v: bigint): string { return v.toString(16).padStart(16, "0"); }

export function makeSig(k: string, script: string, line: number, msg: string): string {
  return hex16(fnv1a64(sigInput(k, script, line, msg)));
}
