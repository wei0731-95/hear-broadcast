/**
 * 乘客端的信任資料（public/data/trust.json，公開、隨 PWA 離線快取）：
 *   每個車站的 Ed25519 公鑰，以及一段日期範圍內每天的雜湊鏈錨點。
 * 由 scripts/make-trust.ts 產生（npm run trust）；錨點用完前要重新產生並部署。
 */
import { z } from 'zod';
import { fromHex } from './sha256.ts';
import { SLOT_MS, TOKEN_BYTES, type AnchorSource } from './tokens.ts';

export const trustFileSchema = z.object({
  version: z.literal(1),
  slotSeconds: z.literal(SLOT_MS / 1000),
  stations: z.array(
    z.object({
      stationId: z.number().int().min(0).max(255),
      /** Ed25519 公鑰（hex） */
      publicKey: z.string().regex(/^[0-9a-f]{64}$/),
      /** anchors 第一個錨點的日編號（UTC，從 1970-01-01 起算） */
      firstDay: z.number().int().min(0),
      /** 每天 8 bytes 的錨點依序串接（hex） */
      anchors: z.string().regex(/^([0-9a-f]{16})*$/),
    }),
  ),
});
export type TrustFile = z.infer<typeof trustFileSchema>;

export class TrustStore implements AnchorSource {
  private readonly map = new Map<number, { publicKey: Uint8Array; firstDay: number; anchors: Uint8Array }>();

  constructor(file: TrustFile) {
    for (const s of file.stations)
      this.map.set(s.stationId, {
        publicKey: fromHex(s.publicKey),
        firstDay: s.firstDay,
        anchors: fromHex(s.anchors),
      });
  }

  anchor(stationId: number, day: number): Uint8Array | null {
    const s = this.map.get(stationId);
    if (!s) return null;
    const i = day - s.firstDay;
    if (i < 0 || (i + 1) * TOKEN_BYTES > s.anchors.length) return null;
    return s.anchors.subarray(i * TOKEN_BYTES, (i + 1) * TOKEN_BYTES);
  }

  publicKey(stationId: number): Uint8Array | null {
    return this.map.get(stationId)?.publicKey ?? null;
  }

  /** 錨點涵蓋到哪一天（UTC 日編號；沒有這個車站時為 null） */
  lastDay(stationId: number): number | null {
    const s = this.map.get(stationId);
    return s ? s.firstDay + s.anchors.length / TOKEN_BYTES - 1 : null;
  }
}

/** 空的信任資料（trust.json 讀取失敗時使用：所有廣播都無法驗證） */
export const EMPTY_TRUST = new TrustStore({ version: 1, slotSeconds: SLOT_MS / 1000, stations: [] });
