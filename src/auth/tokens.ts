/**
 * 時間槽一次性令牌（雜湊鏈）：每則廣播多 8 bytes，手機收到就能立刻驗證。
 *
 * 把時間切成 30 秒的時間槽，每個車站每天一條雜湊鏈：
 *   x₀ = 當天種子（由站務端的秘密 master 產生）、xₙ₊₁ = H(xₙ)、錨點 = x_N（N = 一天的時間槽數 2880）
 *   第 j 個時間槽的令牌 = x_{N−1−j}，所以 H^{j+1}(令牌) = 錨點。
 * 錨點事先放在 public/data/trust.json（公開、隨 PWA 離線快取）；手機從令牌往下雜湊，對到錨點就代表令牌是真的，
 * 雜湊的次數同時說明了它屬於哪個時間槽。雜湊是單向的：聽到這個時間槽的令牌，也算不出下一個時間槽的令牌。
 *
 * 擋得住：偽造新的廣播、重播超過容許時間的舊錄音。
 * 擋不住（已知弱點）：攻擊者在現場聽到真廣播後，在同一段容許時間內換掉內容，送給沒收到真廣播的手機。
 * 緊急廣播因此另外加送 Ed25519 簽章（見 signature.ts）。
 */
import { sha256 } from './sha256.ts';

/** 時間槽長度 */
export const SLOT_MS = 30_000;
/** 一天的時間槽數（一條雜湊鏈的長度） */
export const SLOTS_PER_DAY = 86_400_000 / SLOT_MS;
/** 令牌長度 */
export const TOKEN_BYTES = 8;
/** 容許站務端與手機時鐘相差幾個時間槽（±90 秒）；同時也是錄音重播的有效期限 */
export const TOLERANCE_SLOTS = 3;

const enc = new TextEncoder();
const CHAIN_TAG = enc.encode('HB3-chain');
const SEED_TAG = enc.encode('HB3-seed');

/** 時間（ms）→ 時間槽編號（UTC，從 1970 年起算） */
export const slotOf = (ms: number): number => Math.floor(ms / SLOT_MS);
/** 時間槽 → 日編號 */
export const dayOfSlot = (slot: number): number => Math.floor(slot / SLOTS_PER_DAY);

const u32 = (v: number) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];

function concat(...parts: ArrayLike<number>[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** 雜湊鏈的一步（含車站與日期，不同車站、不同天的鏈互不相干） */
export function chainStep(stationId: number, day: number, x: Uint8Array): Uint8Array {
  return sha256(concat(CHAIN_TAG, [stationId], u32(day), x)).subarray(0, TOKEN_BYTES);
}

/** 某車站某天的種子（只有站務端算得出來） */
export function daySeed(master: Uint8Array, stationId: number, day: number): Uint8Array {
  return sha256(concat(SEED_TAG, master, [stationId], u32(day))).subarray(0, TOKEN_BYTES);
}

function iterate(stationId: number, day: number, x: Uint8Array, times: number): Uint8Array {
  for (let i = 0; i < times; i++) x = chainStep(stationId, day, x);
  return x;
}

/** 站務端：某個時間點要附加的令牌 */
export function tokenFor(master: Uint8Array, stationId: number, ms: number): Uint8Array {
  const slot = slotOf(ms);
  const day = dayOfSlot(slot);
  const j = slot - day * SLOTS_PER_DAY;
  return iterate(stationId, day, daySeed(master, stationId, day), SLOTS_PER_DAY - 1 - j);
}

/** 產生公開的錨點（scripts/make-trust.ts 用） */
export function anchorFor(master: Uint8Array, stationId: number, day: number): Uint8Array {
  return iterate(stationId, day, daySeed(master, stationId, day), SLOTS_PER_DAY);
}

/** 查錨點：沒有這個車站或這一天的資料時回傳 null */
export interface AnchorSource {
  anchor(stationId: number, day: number): Uint8Array | null;
}

export type TokenResult =
  | { ok: true; slot: number }
  /** missing = 封包沒有令牌；no-anchor = 信任資料沒有涵蓋這個車站或日期（資料過期或手機時間錯很多）；invalid = 令牌不對或已過期 */
  | { ok: false; reason: 'missing' | 'no-anchor' | 'invalid' };

const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

/** 乘客端：驗證令牌 */
export class TokenVerifier {
  /** 驗證過的令牌 → 時間槽（同一個時間槽的其他廣播、重送都不必再算一次） */
  private cache = new Map<string, number>();

  constructor(
    private readonly anchors: AnchorSource,
    private readonly tolerance = TOLERANCE_SLOTS,
  ) {}

  verify(stationId: number, token: Uint8Array, nowMs: number): TokenResult {
    if (token.length !== TOKEN_BYTES || token.every((b) => b === 0)) return { ok: false, reason: 'missing' };
    const now = slotOf(nowMs);
    const lo = now - this.tolerance;
    const hi = now + this.tolerance;
    const key = `${stationId}:${token.join(',')}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached >= lo && cached <= hi ? { ok: true, slot: cached } : invalid;

    let anyAnchor = false;
    for (let day = dayOfSlot(lo); day <= dayOfSlot(hi); day++) {
      const anchor = this.anchors.anchor(stationId, day);
      if (!anchor) continue;
      anyAnchor = true;
      const base = day * SLOTS_PER_DAY;
      const jmin = Math.max(lo - base, 0);
      const jmax = Math.min(hi - base, SLOTS_PER_DAY - 1);
      let x = token;
      for (let k = 1; k <= jmax + 1; k++) {
        x = chainStep(stationId, day, x);
        if (k - 1 >= jmin && equal(x, anchor)) {
          const slot = base + k - 1;
          if (this.cache.size > 256) this.cache.clear();
          this.cache.set(key, slot);
          return { ok: true, slot };
        }
      }
    }
    return anyAnchor ? invalid : { ok: false, reason: 'no-anchor' };
  }
}

const invalid: TokenResult = { ok: false, reason: 'invalid' };
