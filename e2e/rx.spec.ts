// 測試 8：E2E。把產生的 WAV 當作麥克風輸入，驗證乘客端字幕、緊急畫面與月台篩選。
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { renderTemplate } from '../src/data/render.ts';
import type { StationsFile, TemplatePack } from '../src/data/schema.ts';
import { E2E_MESSAGES } from '../scripts/make-e2e-wav.ts';

const pack = JSON.parse(readFileSync('public/data/template-pack.json', 'utf8')) as TemplatePack;
const station = (JSON.parse(readFileSync('public/data/stations.json', 'utf8')) as StationsFile).stations[0];
const text = (i: number, lang: 'zh' | 'en' = 'zh') => {
  const m = E2E_MESSAGES[i].msg;
  if (m.type !== 'template') throw new Error('expected template');
  return renderTemplate(
    pack.templates.find((t) => t.id === m.templateId)!,
    m,
    station,
    lang,
  );
};

const { generatedAt } = JSON.parse(readFileSync('e2e/fixtures/broadcast.json', 'utf8')) as {
  generatedAt: number;
};

test('乘客端：收到廣播、月台篩選、緊急畫面、防偽', async ({ page }) => {
  // 測試音檔的令牌依產生時間計算：把瀏覽器時鐘設成那個時間（時間照常往前走）
  await page.clock.setSystemTime(generatedAt);
  await page.goto('/#/rx');
  await page.getByTestId('start').click();

  // 第 1 則（第 1 月台，強訊號）顯示在看板
  await expect(page.getByTestId('board-text')).toHaveText(text(0), { timeout: 30_000 });
  await expect(page.getByTestId('band')).toContainText('19.5 kHz');
  // 月台判斷顯示在主畫面（不能藏在折疊的「進階」裡）；只看最近 20 秒，所以在第 1 則收到後檢查
  await expect(page.getByTestId('platform-status')).toBeVisible();
  await expect(page.getByTestId('platform-status')).toContainText('第 1 月台');

  // 緊急廣播：全螢幕紅色、可被螢幕閱讀器立即讀出
  const emg = page.getByTestId('emergency');
  await expect(emg).toBeVisible({ timeout: 60_000 });
  await expect(emg).toContainText(text(3));
  await expect(emg).toHaveAttribute('aria-live', 'assertive');
  // 數位簽章跟在緊急廣播後面，收齊後標示已驗證
  await expect(page.getByTestId('auth-status')).toContainText('已驗證', { timeout: 30_000 });

  // 偽造的廣播（沒有令牌）不顯示在看板，只在歷史紀錄標示「未驗證」並提示
  await expect(page.getByTestId('hidden-unverified')).toBeVisible();
  const forged = page.getByTestId('history-item').filter({ hasText: text(2) });
  await expect(forged).toHaveAttribute('data-shown', 'false');
  await expect(forged.getByTestId('unverified-badge')).toBeVisible();

  // 第 2 則（第 2 月台，弱訊號）有收到，但因月台判斷為第 1 月台而不顯示
  const items = page.getByTestId('history-item');
  await expect(items).toHaveCount(4);
  await expect(items.filter({ hasText: text(1) })).toHaveAttribute('data-shown', 'false');

  // 按「我知道了」才關閉
  await page.getByRole('button', { name: '我知道了' }).click();
  await expect(emg).toBeHidden();

  // 切換語言重新顯示
  await page.getByRole('button', { name: 'English' }).click();
  await expect(page.getByTestId('board-text')).toHaveText(text(3, 'en'));
});

test('乘客端：不提供台語、客語字幕，之前選台語的人改用中文', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('hb:rx', JSON.stringify({ lang: 'nan' })));
  await page.goto('/#/rx');
  const langs = page.getByRole('group', { name: '字幕語言' });
  await expect(langs.getByRole('button')).toHaveText(['中文', 'English', '日本語', '한국어']);
  await expect(langs.getByRole('button', { name: '中文' })).toHaveAttribute('aria-pressed', 'true');
});
