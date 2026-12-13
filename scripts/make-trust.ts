/**
 * 產生乘客端的信任資料 public/data/trust.json：每個車站的 Ed25519 公鑰與每天的雜湊鏈錨點。
 *   npm run trust                         → 預設 2026-12-01 起 762 天（到 2028-12-31）
 *   npm run trust -- 2027-01-01 365       → 指定起始日（UTC）與天數
 * 目前使用 src/auth/demoKeys.ts 的展示金鑰；正式上線改成讀取站務端保管的金鑰。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { demoSecrets } from '../src/auth/demoKeys.ts';
import { toHex } from '../src/auth/sha256.ts';
import { anchorFor } from '../src/auth/tokens.ts';
import type { TrustFile } from '../src/auth/trust.ts';
import type { StationsFile } from '../src/data/schema.ts';

const DAY_MS = 86_400_000;

export function makeTrust(stationIds: number[], firstDay: number, days: number): TrustFile {
  return {
    version: 1,
    slotSeconds: 30,
    stations: stationIds.map((stationId) => {
      const s = demoSecrets(stationId);
      let anchors = '';
      for (let d = firstDay; d < firstDay + days; d++) anchors += toHex(anchorFor(s.master, stationId, d));
      return { stationId, publicKey: toHex(s.publicKey), firstDay, anchors };
    }),
  };
}

if (process.argv[1]?.endsWith('make-trust.ts')) {
  const start = process.argv[2] ?? '2026-12-01';
  const days = Number(process.argv[3] ?? 762);
  const firstDay = Math.floor(Date.parse(`${start}T00:00:00Z`) / DAY_MS);
  if (!Number.isFinite(firstDay) || !(days > 0))
    throw new Error('用法：npm run trust -- <YYYY-MM-DD> <天數>');
  const stations = JSON.parse(readFileSync('public/data/stations.json', 'utf8')) as StationsFile;
  const trust = makeTrust(
    stations.stations.map((s) => s.stationId),
    firstDay,
    days,
  );
  writeFileSync('public/data/trust.json', JSON.stringify(trust, null, 2) + '\n');
  const last = new Date((firstDay + days - 1) * DAY_MS).toISOString().slice(0, 10);
  console.log(`已產生 public/data/trust.json：${stations.stations.length} 個車站，${start}～${last}`);
}
