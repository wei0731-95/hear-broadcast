/**
 * 緊急廣播的 Ed25519 數位簽章（Web Crypto）。
 *
 * 非對稱簽章：手機上只有公鑰，就算程式碼與資料全部公開，沒有站務端的私鑰也簽不出來。
 * 簽章 64 bytes，拆成兩個封包跟在緊急廣播後面送出（約多 11 秒）；手機先立刻顯示緊急畫面，收齊簽章後再標示「已驗證」。
 */

const SIG_TAG = new TextEncoder().encode('HB3-sig');
export const SIGNATURE_BYTES = 64;
/** 簽章拆成幾個封包 */
export const SIGNATURE_PARTS = 2;
export const SIGNATURE_PART_BYTES = SIGNATURE_BYTES / SIGNATURE_PARTS;

/** 簽章的對象：固定前綴＋整個訊息封包（含令牌） */
const signedBytes = (message: Uint8Array) => {
  const out = new Uint8Array(SIG_TAG.length + message.length);
  out.set(SIG_TAG);
  out.set(message, SIG_TAG.length);
  return out;
};

const ED25519 = { name: 'Ed25519' } as const;

/** 站務端：用私鑰（PKCS#8）簽署訊息封包 */
export async function signMessage(privateKeyPkcs8: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('pkcs8', privateKeyPkcs8 as BufferSource, ED25519, false, [
    'sign',
  ]);
  return new Uint8Array(await crypto.subtle.sign(ED25519, key, signedBytes(message) as BufferSource));
}

export type SignatureCheck = 'verified' | 'failed' | 'unsupported';

/** 乘客端：用公鑰（32 bytes）驗證；瀏覽器不支援 Ed25519 時回傳 unsupported */
export async function verifySignature(
  publicKeyRaw: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): Promise<SignatureCheck> {
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey('raw', publicKeyRaw as BufferSource, ED25519, false, ['verify']);
  } catch {
    return 'unsupported';
  }
  try {
    const ok = await crypto.subtle.verify(
      ED25519,
      key,
      signature as BufferSource,
      signedBytes(message) as BufferSource,
    );
    return ok ? 'verified' : 'failed';
  } catch {
    return 'failed';
  }
}

/**
 * 收集同一則緊急廣播的訊息封包與簽章片段（以車站＋seq 對應），收齊時回傳。
 * 訊息與簽章到達的順序不固定：漏收第一次的訊息時，可能要等重送才湊齊。
 */
export class SignatureCollector {
  private items = new Map<string, { message?: Uint8Array; parts: (Uint8Array | undefined)[]; at: number }>();

  private entry(stationId: number, seq: number, now: number) {
    const k = `${stationId}/${seq}`;
    let e = this.items.get(k);
    if (!e) {
      // seq 會循環使用；太舊的項目丟掉
      for (const [key, v] of this.items) if (now - v.at > 120_000) this.items.delete(key);
      e = { parts: Array<Uint8Array | undefined>(SIGNATURE_PARTS).fill(undefined), at: now };
      this.items.set(k, e);
    }
    return e;
  }

  private complete(stationId: number, seq: number, e: ReturnType<SignatureCollector['entry']>) {
    if (!e.message || e.parts.some((p) => !p)) return null;
    const signature = new Uint8Array(SIGNATURE_BYTES);
    e.parts.forEach((p, i) => signature.set(p!, i * SIGNATURE_PART_BYTES));
    this.items.delete(`${stationId}/${seq}`);
    return { message: e.message, signature };
  }

  addMessage(stationId: number, seq: number, message: Uint8Array, now: number) {
    const e = this.entry(stationId, seq, now);
    e.message = message;
    return this.complete(stationId, seq, e);
  }

  addPart(stationId: number, seq: number, part: number, data: Uint8Array, now: number) {
    const e = this.entry(stationId, seq, now);
    e.parts[part] = data;
    return this.complete(stationId, seq, e);
  }
}
