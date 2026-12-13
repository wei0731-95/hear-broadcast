/**
 * ⚠ 展示用的固定金鑰：寫在公開的程式碼裡，任何人都拿得到，所以「不具真正的防偽效果」。
 * 只是讓比賽展示與測試可以直接運作。正式上線前必須：
 *   1. 為每個車站產生新的 master 與 Ed25519 金鑰對，私密部分只放在站務端（不可放進乘客端、不可進 git）；
 *   2. 用新的金鑰重新產生 public/data/trust.json（npm run trust）。
 * 乘客端只會用到 trust.json 裡的公開資料（錨點、公鑰），不會用到這個檔案。
 */
import { fromHex } from './sha256.ts';

export interface StationSecrets {
  /** 雜湊鏈的 master（32 bytes） */
  master: Uint8Array;
  /** Ed25519 私鑰（PKCS#8） */
  signingKey: Uint8Array;
  /** Ed25519 公鑰（32 bytes，放進 trust.json） */
  publicKey: Uint8Array;
}

const DEMO: StationSecrets = {
  master: fromHex('faf744364ccb3ac241e50cc0980f125a657e32d7c18dd0ca2ec8c98ee4541aba'),
  signingKey: fromHex(
    '302e020100300506032b6570042204205ff19b9e8a1785f8da88a85ef6cad569211055b9809e1612e8bafd36c2e87ab7',
  ),
  publicKey: fromHex('81bb9d3ba8591d3d0f3b2e2e5a5fa91e1952539361d8450349d1c69cadd02ece'),
};

/** 展示版所有車站共用同一組金鑰 */
export const demoSecrets = (_stationId: number): StationSecrets => DEMO;
