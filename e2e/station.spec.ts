// 站務端廣播頁：預覽只列乘客看得到的四種語言，不顯示「待校對」與防偽說明。
import { expect, test } from '@playwright/test';

test('站務端：預覽只列四種字幕語言，不顯示待校對與防偽說明', async ({ page }) => {
  await page.goto('/#/station');
  const preview = page.getByRole('table', { name: '字幕預覽' });
  await expect(preview.getByRole('rowheader')).toHaveText(['中文', 'English', '日本語', '한국어']);
  await expect(preview).toContainText('列車');
  await expect(page.getByText('待校對')).toHaveCount(0);
  await expect(page.getByTestId('auth-note')).toHaveCount(0);
});
