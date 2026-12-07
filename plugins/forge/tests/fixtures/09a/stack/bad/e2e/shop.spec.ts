import { test } from '@playwright/test';

test.only('the shop opens', async ({ page }) => {
  await page.goto('http://localhost:5000/');
  await page.waitForTimeout(1000);
  await page.goto('https://staging.shop.example.net/');
});
