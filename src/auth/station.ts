/**
 * 站務端：在「實際播出的那一刻」替訊息加上時間槽令牌；緊急廣播另外產生 Ed25519 簽章片段。
 * 令牌要用播出時間計算（廣播可能在佇列裡等了一陣子），所以由播放器在播放前呼叫。
 */
import {
  encodeMessage,
  encodeSignaturePart,
  SIGNATURE_PART_BYTES,
  SIGNATURE_PARTS,
  type Message,
} from '../modem/protocol.ts';
import type { StationSecrets } from './demoKeys.ts';
import { signMessage } from './signature.ts';
import { tokenFor } from './tokens.ts';

export interface AuthenticatedFrames {
  /** 加上令牌的訊息封包 */
  payload: Uint8Array;
  /** 緊急廣播的簽章片段封包（一般廣播為空） */
  signatureFrames: Uint8Array[];
}

export async function authenticate(
  msg: Message,
  secrets: StationSecrets,
  nowMs: number,
  withSignature: boolean,
): Promise<AuthenticatedFrames> {
  const payload = encodeMessage({ ...msg, token: tokenFor(secrets.master, msg.stationId, nowMs) });
  if (!withSignature) return { payload, signatureFrames: [] };
  const sig = await signMessage(secrets.signingKey, payload);
  const signatureFrames = Array.from({ length: SIGNATURE_PARTS }, (_, part) =>
    encodeSignaturePart({
      stationId: msg.stationId,
      seq: msg.seq,
      part,
      data: sig.subarray(part * SIGNATURE_PART_BYTES, (part + 1) * SIGNATURE_PART_BYTES),
    }),
  );
  return { payload, signatureFrames };
}
