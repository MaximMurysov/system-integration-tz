import { expect, test } from '@playwright/test';

test('shows the real API and PostgreSQL state through the web proxy', async ({
  page,
  request,
}) => {
  await expect
    .poll(async () =>
      (await request.get('/api/health/ready', { timeout: 2_000 })).status(),
    )
    .toBe(200);

  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  const readiness = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/health/ready',
  );
  await page.goto('/');
  const response = await readiness;
  expect(response.status()).toBe(200);
  expect(await response.json()).toEqual({ status: 'ready', database: 'up' });
  await expect(
    page.getByRole('heading', { name: 'System Integration' }),
  ).toBeVisible();
  await expect(page.getByText('API доступен')).toBeVisible();
  await expect(page.getByText('PostgreSQL подключён')).toBeVisible();

  const refreshed = page.waitForResponse(
    (result) => new URL(result.url()).pathname === '/api/health/ready',
  );
  await page.getByRole('button', { name: 'Проверить снова' }).click();
  expect((await refreshed).status()).toBe(200);
  expect(pageErrors).toEqual([]);
});
