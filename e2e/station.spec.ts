// 站務端：廣播頁與模板管理都只列四種語言、不顯示「待校對」；廣播頁不顯示防偽說明。
import { expect, test } from '@playwright/test';

test('站務端：預覽只列四種字幕語言，不顯示待校對與防偽說明', async ({ page }) => {
  await page.goto('/#/station');
  const preview = page.getByRole('table', { name: '字幕預覽' });
  await expect(preview.getByRole('rowheader')).toHaveText(['中文', 'English', '日本語', '한국어']);
  await expect(preview).toContainText('列車');
  await expect(page.getByText('待校對')).toHaveCount(0);
  await expect(page.getByTestId('auth-note')).toHaveCount(0);
});

test('模板管理：只列四種語言，不顯示待校對', async ({ page }) => {
  await page.goto('/#/admin');
  const edit = page.getByRole('button', { name: '編輯' }).first();
  await expect(edit).toBeVisible();
  await expect(page.getByText('待校對')).toHaveCount(0);
  await edit.click();
  for (const label of ['中文', 'English', '日本語', '한국어'])
    await expect(page.getByRole('textbox', { name: `${label}文字` })).toBeVisible();
  await expect(page.getByRole('textbox', { name: /台語|客語/ })).toHaveCount(0);
  await expect(page.getByText('待校對')).toHaveCount(0);
  // 台語、客語不在介面上，匯出前的驗證也不會因為它們擋下來
  await expect(page.getByText('個驗證問題')).toHaveCount(0);
});
