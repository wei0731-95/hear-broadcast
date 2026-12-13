// 防偽：SHA-256、時間槽令牌、Ed25519 簽章、信任資料
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { makeTrust } from '../scripts/make-trust.ts';
import { demoSecrets } from '../src/auth/demoKeys.ts';
import { sha256, toHex } from '../src/auth/sha256.ts';
import { SignatureCollector, signMessage, verifySignature } from '../src/auth/signature.ts';
import { authenticate } from '../src/auth/station.ts';
import {
  SLOT_MS,
  SLOTS_PER_DAY,
  TOLERANCE_SLOTS,
  TokenVerifier,
  anchorFor,
  dayOfSlot,
  slotOf,
  tokenFor,
} from '../src/auth/tokens.ts';
import { TrustStore, trustFileSchema } from '../src/auth/trust.ts';
import { decodeMessage, decodePacket, encodeMessage, type Message } from '../src/modem/protocol.ts';

const secrets = demoSecrets(1);
const NOW = Date.parse('2027-03-15T08:00:10Z');
const day = dayOfSlot(slotOf(NOW));
// 測試前後一天的錨點（記憶體中產生，不讀檔）
const trust = new TrustStore(makeTrust([1, 2], day - 1, 3));
const msg: Message = {
  type: 'template',
  stationId: 1,
  platform: 0,
  seq: 5,
  packVersion: 1,
  templateId: 10,
  p1: 2,
  p2: 0,
};

describe('SHA-256', () => {
  it('與 Node 的實作結果相同（含補位邊界長度）', () => {
    for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 1000]) {
      const data = Uint8Array.from({ length: n }, (_, i) => (i * 31 + n) & 255);
      expect(toHex(sha256(data))).toBe(createHash('sha256').update(data).digest('hex'));
    }
  });
});

describe('時間槽令牌', () => {
  const v = () => new TokenVerifier(trust);

  it('當下的令牌驗證通過，並算出時間槽', () => {
    const r = v().verify(1, tokenFor(secrets.master, 1, NOW), NOW);
    expect(r).toEqual({ ok: true, slot: slotOf(NOW) });
  });

  it(`容許時鐘相差 ±${TOLERANCE_SLOTS} 個時間槽，超過就不通過（擋住重播舊錄音）`, () => {
    const token = tokenFor(secrets.master, 1, NOW);
    for (const d of [-TOLERANCE_SLOTS, TOLERANCE_SLOTS])
      expect(v().verify(1, token, NOW + d * SLOT_MS).ok).toBe(true);
    for (const d of [-TOLERANCE_SLOTS - 1, TOLERANCE_SLOTS + 1, 20])
      expect(v().verify(1, token, NOW + d * SLOT_MS)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('快取過的令牌過期後也不通過', () => {
    const verifier = v();
    const token = tokenFor(secrets.master, 1, NOW);
    expect(verifier.verify(1, token, NOW).ok).toBe(true);
    expect(verifier.verify(1, token, NOW + 10 * SLOT_MS).ok).toBe(false);
  });

  it('聽到現在的令牌，也做不出之後時間槽的令牌', () => {
    const token = tokenFor(secrets.master, 1, NOW);
    const later = NOW + (2 * TOLERANCE_SLOTS + 1) * SLOT_MS;
    expect(v().verify(1, token, later).ok).toBe(false);
    // 往下雜湊只會得到「更早」的時間槽
    expect(v().verify(1, tokenFor(secrets.master, 1, later), later).ok).toBe(true);
  });

  it('跨日：前一天最後的令牌在隔天凌晨仍在容許範圍內', () => {
    const midnight = (day + 1) * SLOTS_PER_DAY * SLOT_MS;
    const token = tokenFor(secrets.master, 1, midnight - 10_000);
    expect(v().verify(1, token, midnight + 40_000).ok).toBe(true);
  });

  it('隨機令牌、別的車站的令牌、沒有令牌都不通過', () => {
    expect(v().verify(1, Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8), NOW)).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(v().verify(2, tokenFor(secrets.master, 1, NOW), NOW)).toEqual({ ok: false, reason: 'invalid' });
    expect(v().verify(1, new Uint8Array(8), NOW)).toEqual({ ok: false, reason: 'missing' });
    expect(v().verify(9, tokenFor(secrets.master, 9, NOW), NOW)).toEqual({ ok: false, reason: 'no-anchor' });
    expect(v().verify(1, tokenFor(secrets.master, 1, NOW), NOW + 5 * 86_400_000)).toEqual({
      ok: false,
      reason: 'no-anchor',
    });
  });

  it('驗證一個令牌只需要幾毫秒（最多雜湊一天份 2880 次）', () => {
    const late = Date.parse('2027-03-15T23:59:50Z');
    const t0 = performance.now();
    expect(v().verify(1, tokenFor(secrets.master, 1, late), late).ok).toBe(true);
    expect(performance.now() - t0).toBeLessThan(200);
  });
});

describe('信任資料（public/data/trust.json）', () => {
  const file = trustFileSchema.parse(JSON.parse(readFileSync('public/data/trust.json', 'utf8')));
  const store = new TrustStore(file);

  it('公鑰與錨點符合展示金鑰，涵蓋到 2028-12-31', () => {
    const s = file.stations.find((x) => x.stationId === 1)!;
    expect(s.publicKey).toBe(toHex(secrets.publicKey));
    for (const d of [s.firstDay, day, store.lastDay(1)!])
      expect(toHex(store.anchor(1, d)!)).toBe(toHex(anchorFor(secrets.master, 1, d)));
    expect(new Date(store.lastDay(1)! * 86_400_000).toISOString().slice(0, 10)).toBe('2028-12-31');
  });

  it('每個車站都有信任資料', () => {
    const stations = JSON.parse(readFileSync('public/data/stations.json', 'utf8')) as {
      stations: { stationId: number }[];
    };
    for (const s of stations.stations) expect(store.publicKey(s.stationId)).not.toBeNull();
  });
});

describe('Ed25519 簽章', () => {
  it('簽章正確時通過；訊息被改、用錯公鑰都不通過', async () => {
    const payload = encodeMessage({ ...msg, token: tokenFor(secrets.master, 1, NOW) });
    const sig = await signMessage(secrets.signingKey, payload);
    expect(sig.length).toBe(64);
    expect(await verifySignature(secrets.publicKey, payload, sig)).toBe('verified');
    const tampered = payload.slice();
    tampered[7] ^= 1;
    expect(await verifySignature(secrets.publicKey, tampered, sig)).toBe('failed');
    const other = new Uint8Array(32).fill(7);
    expect(await verifySignature(other, payload, sig)).not.toBe('verified');
  });

  it('站務端送出的封包：令牌有效、兩個簽章片段可重組並驗證', async () => {
    const { payload, signatureFrames } = await authenticate(msg, secrets, NOW, true);
    const m = decodeMessage(payload);
    expect(new TokenVerifier(trust).verify(1, m.token!, NOW).ok).toBe(true);
    expect(signatureFrames).toHaveLength(2);
    const c = new SignatureCollector();
    // 順序不固定：先收到簽章片段、後收到訊息
    for (const f of signatureFrames.reverse()) {
      const p = decodePacket(f);
      if (p.type !== 'signature') throw new Error('expected signature');
      expect(c.addPart(p.stationId, p.seq, p.part, p.data, NOW)).toBeNull();
    }
    const done = c.addMessage(1, msg.seq, payload, NOW)!;
    expect(await verifySignature(secrets.publicKey, done.message, done.signature)).toBe('verified');
  });

  it('一般廣播只加令牌，不送簽章', async () => {
    const r = await authenticate({ ...msg, templateId: 3 }, secrets, NOW, false);
    expect(r.signatureFrames).toHaveLength(0);
    expect(r.payload.length).toBe(16);
  });
});
