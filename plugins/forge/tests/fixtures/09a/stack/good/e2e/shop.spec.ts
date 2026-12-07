import fs from 'node:fs';
import { test, expect } from '@playwright/test';

const run = JSON.parse(fs.readFileSync(process.env.DEV_RUN_FILE!, 'utf8'));

test('the shop opens', async ({ page }) => {
  await page.goto(run.baseUrl);
  await expect(page.getByRole('heading')).toBeVisible();
});
