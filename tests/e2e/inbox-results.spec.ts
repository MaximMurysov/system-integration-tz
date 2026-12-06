import { createHmac, randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { login, seedTask } from './task-auth';

function sign(raw: string, secret: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', secret)
    .update(`${timestamp}.`)
    .update(raw, 'utf8')
    .digest('hex');
  return {
    'Content-Type': 'application/json',
    'X-Event-Timestamp': timestamp,
    'X-Event-Signature': `sha256=${signature}`,
  };
}

test('displays confirmed SUCCEEDED and REJECTED inbox results and history in Chromium', async ({
  page,
  request,
}) => {
  const secret = process.env.SI_E2E_INBOX_SECRET ?? '';
  expect(secret.length).toBeGreaterThanOrEqual(32);
  const apiBase = `http://127.0.0.1:${process.env.SI_E2E_API_PORT ?? '13080'}`;

  await login(page, 'initiator1');
  const title = `Inbox-E2E-${randomUUID()}`;
  await page.getByLabel('Название', { exact: true }).fill(title);
  await page.getByLabel('Описание', { exact: true }).fill('Проверка Inbox');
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

  const acceptedRaw = JSON.stringify({
    eventId: randomUUID(),
    operationId,
    version: 1,
    status: 'ACCEPTED',
    occurredAt: new Date().toISOString(),
  });
  expect(
    (
      await request.post(`${apiBase}/api/inbox/events`, {
        headers: sign(acceptedRaw, secret),
        data: acceptedRaw,
      })
    ).status(),
  ).toBe(200);

  await page.getByRole('button', { name: 'Обновить доставку' }).click();
  await expect(
    page.getByText('Исполнение: Не подтверждено', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/Принято внешней системой/)).toBeVisible();

  const executionId = randomUUID();
  const succeededRaw = JSON.stringify({
    eventId: randomUUID(),
    operationId,
    version: 2,
    status: 'SUCCEEDED',
    occurredAt: new Date().toISOString(),
    result: { executionId },
  });
  expect(
    (
      await request.post(`${apiBase}/api/inbox/events`, {
        headers: sign(succeededRaw, secret),
        data: succeededRaw,
      })
    ).status(),
  ).toBe(200);

  await page.getByRole('button', { name: 'Обновить доставку' }).click();
  await expect(
    page.getByText('Исполнение: Выполнено', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(new RegExp(`ID исполнения: ${executionId}`)),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Закрыть карточку' }).click();
  const rejectTitle = `Inbox-Reject-${randomUUID()}`;
  await page.getByLabel('Название', { exact: true }).fill(rejectTitle);
  await page.getByLabel('Описание', { exact: true }).fill('Проверка отказа');
  await page.getByRole('button', { name: 'Создать задание' }).click();
  await expect(
    page.getByText('Задание создано.', { exact: true }),
  ).toBeVisible();

  await page.getByLabel('Поиск по названию').fill(rejectTitle);
  await page.getByRole('button', { name: 'Применить фильтры' }).click();
  await page.getByRole('button', { name: rejectTitle }).click();

  const rejectOpText = await page.getByText(/^Операция: /).textContent();
  const rejectOpId = rejectOpText?.replace('Операция: ', '').trim() ?? '';
  const rejectedRaw = JSON.stringify({
    eventId: randomUUID(),
    operationId: rejectOpId,
    version: 2,
    status: 'REJECTED',
    occurredAt: new Date().toISOString(),
    result: { code: 'REJECTED_BY_SCENARIO' },
  });
  expect(
    (
      await request.post(`${apiBase}/api/inbox/events`, {
        headers: sign(rejectedRaw, secret),
        data: rejectedRaw,
      })
    ).status(),
  ).toBe(200);

  await page.getByRole('button', { name: 'Обновить доставку' }).click();
  await expect(
    page.getByText('Исполнение: Отклонено внешней системой', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/Код: REJECTED_BY_SCENARIO/)).toBeVisible();

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(overflow).toBe(false);
  }
});

test('D02 confirmed execution filter excludes received tasks until a terminal result', async ({
  page,
  request,
}) => {
  const secret = process.env.SI_E2E_INBOX_SECRET ?? '';
  expect(secret.length).toBeGreaterThanOrEqual(32);
  const apiBase = `http://127.0.0.1:${process.env.SI_E2E_API_PORT ?? '13080'}`;
  const title = `D02-filter-${randomUUID()}`;
  await login(page, 'initiator1');
  const taskId = await seedTask(page, title);
  const { csrfToken } = (await (
    await page.request.get('/api/auth/me')
  ).json()) as { csrfToken: string };
  const detail = await page.request.get(`/api/tasks/${taskId}`, {
    headers: {
      'X-Expected-Session': csrfToken,
      'X-Expected-Role': 'INITIATOR',
    },
  });
  expect(detail.ok()).toBe(true);
  const { operationId } = (await detail.json()) as { operationId: string };

  async function sendEvent(event: Record<string, unknown>) {
    const raw = JSON.stringify({
      eventId: randomUUID(),
      operationId,
      occurredAt: new Date().toISOString(),
      ...event,
    });
    const response = await request.post(`${apiBase}/api/inbox/events`, {
      headers: sign(raw, secret),
      data: raw,
    });
    expect(response.status()).toBe(200);
  }

  const result = page.getByRole('button', { name: title });

  async function filteredTotal(total: number) {
    await page.reload();
    await page.getByLabel('Поиск по названию').fill(title);
    await page.getByRole('combobox', { name: 'Исполнение' }).click();
    await page
      .locator('.ant-select-dropdown:visible .ant-select-item-option')
      .filter({ hasText: /^Выполнено$/ })
      .click();
    const response = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/tasks' &&
        new URL(response.url()).searchParams.get('executionStatus') ===
          'SUCCEEDED' &&
        response.ok(),
    );
    await page.getByRole('button', { name: 'Применить фильтры' }).click();
    expect((await (await response).json()).total).toBe(total);
  }

  await filteredTotal(0);
  await expect(result).toHaveCount(0);
  await sendEvent({ version: 1, status: 'ACCEPTED' });
  await filteredTotal(0);
  await expect(result).toHaveCount(0);

  const executionId = randomUUID();
  await sendEvent({ version: 2, status: 'SUCCEEDED', result: { executionId } });
  await filteredTotal(1);
  await result.click();
  await expect(page.getByText(`ID исполнения: ${executionId}`)).toBeVisible();
});
