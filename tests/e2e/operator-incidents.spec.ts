import { createHmac, randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { login } from './task-auth';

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

test('operator incident queue, close without execution, and late confirmed result in Chromium', async ({
  page,
  request,
}) => {
  const secret = process.env.SI_E2E_INBOX_SECRET ?? '';
  expect(secret.length).toBeGreaterThanOrEqual(32);
  const apiBase = `http://127.0.0.1:${process.env.SI_E2E_API_PORT ?? '13080'}`;

  await login(page, 'initiator1');
  await expect(page.getByText('Очередь проблем')).toHaveCount(0);

  const title = `Incident-E2E-${randomUUID()}`;
  await page.getByLabel('Название', { exact: true }).fill(title);
  await page.getByLabel('Описание', { exact: true }).fill('Проверка инцидента');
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

  const v1a = JSON.stringify({
    eventId: randomUUID(),
    operationId,
    version: 1,
    status: 'ACCEPTED',
    occurredAt: new Date().toISOString(),
  });
  expect(
    (
      await request.post(`${apiBase}/api/inbox/events`, {
        headers: sign(v1a, secret),
        data: v1a,
      })
    ).status(),
  ).toBe(200);

  const v1b = JSON.stringify({
    eventId: randomUUID(),
    operationId,
    version: 1,
    status: 'ACCEPTED',
    occurredAt: new Date().toISOString(),
  });
  expect(
    (
      await request.post(`${apiBase}/api/inbox/events`, {
        headers: sign(v1b, secret),
        data: v1b,
      })
    ).status(),
  ).toBe(409);

  await page.getByRole('button', { name: 'Выйти' }).click();
  await login(page, 'operator1');

  const queue = page.getByRole('region', {
    name: 'Кабинет оператора: очередь проблем',
  });
  await expect(queue).toBeVisible();
  await queue.getByRole('button', { name: title }).click();

  await expect(page.getByText('Карточка инцидента')).toBeVisible();
  await expect(
    page.getByText('Исполнение: Не подтверждено', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('Инцидент: Открыт (требуется действие)', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/VERSION_CONFLICT · v1/)).toBeVisible();

  await page.getByRole('button', { name: 'Закрыть инцидент' }).click();
  await expect(
    page.getByText('Укажите причину закрытия (от 1 до 500 символов).'),
  ).toBeVisible();

  await page
    .getByLabel('Причина закрытия инцидента')
    .fill('Проверено оператором, ожидается сверка');
  await page.getByRole('button', { name: 'Закрыть инцидент' }).click();

  await expect(
    page.getByText(
      'Инцидент: Закрыт оператором (без подтверждения исполнения)',
      { exact: true },
    ),
  ).toBeVisible();
  await expect(
    page.getByText('Исполнение: Не подтверждено', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('Причина закрытия: Проверено оператором, ожидается сверка'),
  ).toBeVisible();

  const lateV2 = JSON.stringify({
    eventId: randomUUID(),
    operationId,
    version: 2,
    status: 'SUCCEEDED',
    occurredAt: new Date().toISOString(),
    result: { executionId: randomUUID() },
  });
  expect(
    (
      await request.post(`${apiBase}/api/inbox/events`, {
        headers: sign(lateV2, secret),
        data: lateV2,
      })
    ).status(),
  ).toBe(200);

  await page.getByRole('button', { name: 'Закрыть карточку' }).click();
  await queue.getByRole('button', { name: 'Обновить очередь' }).click();
  await page.getByLabel('Поиск по названию').fill(title);
  await page.getByRole('button', { name: 'Применить фильтры' }).click();
  await page.getByRole('button', { name: title }).click();

  await expect(
    page.getByText('Исполнение: Выполнено', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(
      'Инцидент: Закрыт оператором (без подтверждения исполнения)',
      { exact: true },
    ),
  ).toBeVisible();

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(overflow).toBe(false);
  }
});

test('operator performs manual retry and resolves incident on v2 SUCCEEDED in Chromium', async ({
  page,
  request,
}) => {
  const secret = process.env.SI_E2E_INBOX_SECRET ?? '';
  const operationId = process.env.SI_E2E_RETRY_OPERATION_ID ?? '';
  expect(secret.length).toBeGreaterThanOrEqual(32);
  expect(operationId).toMatch(/^[0-9a-f-]{36}$/i);
  const apiBase = `http://127.0.0.1:${process.env.SI_E2E_API_PORT ?? '13080'}`;

  await login(page, 'operator1');
  const queue = page.getByRole('region', {
    name: 'Кабинет оператора: очередь проблем',
  });
  await expect(queue).toBeVisible();
  await queue
    .getByRole('button', { name: 'E2E-Manual-Retry-Incident' })
    .click();

  await expect(page.getByText('Карточка инцидента')).toBeVisible();
  await expect(page.getByText(`Операция: ${operationId}`)).toBeVisible();
  await expect(
    page.getByText('Доставка: Доставка остановлена', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('Исполнение: Не подтверждено', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(/Попытка 1 \(Авто\) · PERMANENT_ERROR/),
  ).toBeVisible();

  const retryButton = page.getByRole('button', { name: 'Повторить доставку' });
  await expect(retryButton).toBeEnabled();
  await page
    .getByLabel('Комментарий к ручному retry')
    .fill('Повтор после проверки эмулятора');
  await retryButton.click();

  await expect(
    page.getByText('Доставка: Ожидает доставки', { exact: true }),
  ).toBeVisible();
  await expect(retryButton).toBeDisabled();
  await expect(page.getByText(`Операция: ${operationId}`)).toBeVisible();
  await expect(
    page.getByText(
      /Запрошен ручной retry .* Оператор: operator1 .* Повтор после проверки эмулятора/,
    ),
  ).toBeVisible();

  const v2Raw = JSON.stringify({
    eventId: randomUUID(),
    operationId,
    version: 2,
    status: 'SUCCEEDED',
    occurredAt: new Date().toISOString(),
    result: { executionId: randomUUID() },
  });
  expect(
    (
      await request.post(`${apiBase}/api/inbox/events`, {
        headers: sign(v2Raw, secret),
        data: v2Raw,
      })
    ).status(),
  ).toBe(200);

  await page.getByRole('button', { name: 'Закрыть карточку' }).click();
  await queue.getByRole('button', { name: 'Обновить очередь' }).click();
  await page.getByLabel('Поиск по названию').fill('E2E-Manual-Retry-Incident');
  await page.getByRole('button', { name: 'Применить фильтры' }).click();
  await page.getByRole('button', { name: 'E2E-Manual-Retry-Incident' }).click();

  await expect(
    page.getByText('Исполнение: Выполнено', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('Инцидент: Снят подтверждённым результатом', {
      exact: true,
    }),
  ).toBeVisible();
});
