import { createHmac, randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { login, logout, seedTask } from './task-auth';

function signReconcileRead(secret: string, operationId: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const path = `/api/operations/${operationId.toLowerCase()}`;
  const signature = createHmac('sha256', secret)
    .update(`${timestamp}.GET.${path}`)
    .digest('hex');
  return {
    'X-Reconciliation-Timestamp': timestamp,
    'X-Reconciliation-Signature': `sha256=${signature}`,
  };
}

test('operator reconciles lost external result against live emulator in Chromium (F07)', async ({
  page,
  request,
}) => {
  const emulatorBase = `http://127.0.0.1:${process.env.SI_E2E_EMULATOR_PORT ?? '13081'}`;
  const reconciliationSecret = process.env.SI_E2E_RECONCILIATION_SECRET ?? '';
  expect(reconciliationSecret.length).toBeGreaterThanOrEqual(32);

  await expect
    .poll(
      async () => {
        try {
          const res = await request.get(`${emulatorBase}/health/ready`);
          return res.status();
        } catch {
          return 0;
        }
      },
      { timeout: 15_000 },
    )
    .toBe(200);

  await login(page, 'initiator1');

  const title = `Reconcile-E2E-${randomUUID()}`;
  const description = 'Потерян callback внешней системы';
  await page.getByLabel('Название', { exact: true }).fill(title);
  await page.getByLabel('Описание', { exact: true }).fill(description);
  await page.getByRole('button', { name: 'Создать задание' }).click();
  await expect(
    page.getByText('Задание создано.', { exact: true }),
  ).toBeVisible();

  await page.getByLabel('Поиск по названию').fill(title);
  await page.getByRole('button', { name: 'Применить фильтры' }).click();
  await page.getByRole('button', { name: title }).click();

  const opText = await page.getByText(/^Операция: /).textContent();
  const operationId = opText?.replace('Операция: ', '').trim() ?? '';
  expect(operationId).toMatch(/^[0-9a-f-]{36}$/i);

  // Execute in emulator directly without webhook callback delivery
  const emulatorRes = await request.post(`${emulatorBase}/api/operations`, {
    data: {
      operationId,
      attemptId: randomUUID(),
      payload: { title, description },
    },
  });
  expect(emulatorRes.status()).toBe(202);

  // Wait deterministically until emulator finishes execution in emulator-db
  await expect
    .poll(
      async () => {
        const res = await request.get(
          `${emulatorBase}/api/operations/${operationId}`,
          { headers: signReconcileRead(reconciliationSecret, operationId) },
        );
        if (res.status() !== 200) return '';
        const body = (await res.json()) as { state?: string };
        return body.state ?? '';
      },
      { timeout: 15_000 },
    )
    .toBe('SUCCEEDED');

  await logout(page);
  await login(page, 'operator1');

  await page.getByLabel('Поиск по названию').fill(title);
  await page.getByRole('button', { name: 'Применить фильтры' }).click();
  await page.getByRole('button', { name: title }).click();

  await expect(page.getByText('Карточка задания')).toBeVisible();
  await expect(page.getByText('Исполнение: Не подтверждено')).toBeVisible();

  await page
    .getByLabel('Комментарий к сверке')
    .fill('Ручная сверка после потери callback');
  await page
    .getByRole('button', { name: 'Сверить с внешней системой' })
    .click();

  await expect(
    page.getByText(
      /Восстановлен итоговый результат \(Выполнено во внешней системе\)/,
    ),
  ).toBeVisible();
  await expect(page.getByText('Исполнение: Выполнено')).toBeVisible();
  await expect(page.getByText(/Потерян итоговый результат/)).toBeVisible();
});

test('operator sees completed reconciliation after closing the original tab', async ({
  page,
  browser,
}, testInfo) => {
  const title = `Batch-E2E-${randomUUID()}`;
  await login(page, 'initiator1');
  await seedTask(page, title);
  await logout(page);
  await login(page, 'operator1');
  const create = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/operator/reconciliation/run' &&
      response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Сверить неподтверждённые' }).click();
  expect((await create).status()).toBe(202);
  const origin = new URL(page.url()).origin;
  await page.close();

  const context = await browser.newContext({ baseURL: origin });
  try {
    const reopened = await context.newPage();
    await login(reopened, 'operator1');
    await expect(
      reopened.getByText('Сверка завершена', { exact: true }),
    ).toBeVisible();
    await expect(reopened.getByText(/Проверено: [1-9]/)).toBeVisible();
    for (const width of [1440, 390]) {
      await reopened.setViewportSize({ width, height: 900 });
      await expect
        .poll(() =>
          reopened.evaluate(() => document.documentElement.scrollWidth),
        )
        .toBeLessThanOrEqual(width);
      await reopened
        .getByText('Сверка завершена', { exact: true })
        .scrollIntoViewIfNeeded();
      await reopened.screenshot({
        path: testInfo.outputPath(`reconciliation-${width}.png`),
      });
    }
  } finally {
    await context.close();
  }
});
