// 測試開始前產生假麥克風用的 WAV
import { mkdirSync, writeFileSync } from 'node:fs';
import { makeE2eWav } from '../scripts/make-e2e-wav.ts';

export default async function globalSetup(): Promise<void> {
  mkdirSync('e2e/fixtures', { recursive: true });
  // 令牌依產生時間計算；E2E 會把瀏覽器時鐘設成這個時間（見 rx.spec.ts）
  const now = Date.now();
  writeFileSync('e2e/fixtures/broadcast.wav', await makeE2eWav(now));
  writeFileSync('e2e/fixtures/broadcast.json', JSON.stringify({ generatedAt: now }));
}
