import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { login } from '../e2e/task-auth';

async function readExecutionCount(page: Page): Promise<number> {
  const panel = page.getByRole('region', {
    name: 'Панель управления эмулятором',
  });
  await expect(panel).toBeVisible();
  const stat = panel
    .locator('.ant-statistic')
    .filter({ hasText: 'Исполнения (emulator-db)' });
  const text = (await stat.locator('.ant-statistic-content-value').innerText())
    .replace(/\s+/g, '')
    .trim();
  const count = Number(text);
  expect(Number.isInteger(count)).toBe(true);
  return count;
}

async function applyEmulatorScenario(
  page: Page,
  scenario: 'REJECT_OPERATION' | 'DROP_RESPONSE',
) {
  const panel = page.getByRole('region', {
    name: 'Панель управления эмулятором',
  });
  await expect(panel).toBeVisible();
  await expect(async () => {
    const select = panel.locator('.ant-select');
    if (!(await select.textContent())?.includes(scenario)) {
      await select.evaluate((element) =>
        element.scrollIntoView({ block: 'center', inline: 'nearest' }),
      );
      await select.click();
      await page
        .locator('.ant-select-dropdown:visible .ant-select-item-option')
        .filter({ hasText: scenario })
        .click();
    }
    await expect(select).toContainText(scenario);
  }).toPass({ timeout: 10_000 });
  await panel.getByRole('button', { name: 'Применить сценарий' }).click();
  await expect(
    panel.getByText(new RegExp(`Сценарий ${scenario} применён`)),
  ).toBeVisible();
}

async function createAndOpenTask(page: Page, title: string) {
  await page.getByLabel('Название', { exact: true }).fill(title);
  await page
    .getByLabel('Описание', { exact: true })
    .fill(`Full-stack E2E ${title}`);
  await page.getByRole('button', { name: 'Создать задание' }).click();
  await expect(
    page.getByText('Задание создано.', { exact: true }),
  ).toBeVisible();
  await page.getByLabel('Поиск по названию').fill(title);
  await page.getByRole('button', { name: 'Применить фильтры' }).click();
  await page.getByRole('button', { name: title }).click();
}

async function logout(page: Page) {
  await page.getByRole('button', { name: 'Выйти' }).click();
  await expect(page.getByLabel('Логин')).toBeVisible({ timeout: 10_000 });
}

test('F09 full-stack E2E: E01 NORMAL, E02 REJECT_OPERATION, and E03 DROP_RESPONSE with live Worker', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const apiBase = `http://127.0.0.1:${process.env.SI_E2E_API_PORT ?? '13080'}`;
  const emulatorBase = `http://127.0.0.1:${process.env.SI_E2E_EMULATOR_PORT ?? '13081'}`;
  for (const healthUrl of [
    `${apiBase}/api/health/ready`,
    `${emulatorBase}/health/ready`,
  ]) {
    await expect
      .poll(
        async () => {
          try {
            return (await request.get(healthUrl)).status();
          } catch {
            return 0;
          }
        },
        { timeout: 15_000 },
      )
      .toBe(200);
  }

  // Read baseline execution counter as operator
  await login(page, 'operator1');
  const baseCount = await readExecutionCount(page);
  await logout(page);

  // E01: NORMAL happy path through API -> Worker -> Emulator -> Inbox -> UI
  await login(page, 'initiator1');
  const titleE01 = `F09-E01-NORMAL-${randomUUID()}`;
  await createAndOpenTask(page, titleE01);
  await expect(page.getByText('Исполнение: Выполнено')).toBeVisible({
    timeout: 20_000,
  });
  await page.getByRole('button', { name: 'Обновить доставку' }).click();
  await expect(page.getByText(/Задание создано ·/)).toBeVisible();
  await expect(page.getByText(/ID исполнения:/)).toBeVisible();
  await page.getByRole('button', { name: 'Закрыть карточку' }).click();
  await logout(page);

  await login(page, 'operator1');
  await expect
    .poll(() => readExecutionCount(page), { timeout: 10_000 })
    .toBe(baseCount + 1);

  // E02: REJECT_OPERATION via operator D08 panel -> UI shows Отклонено, counter +0
  await applyEmulatorScenario(page, 'REJECT_OPERATION');
  await logout(page);

  await login(page, 'initiator1');
  const titleE02 = `F09-E02-REJECT-${randomUUID()}`;
  await createAndOpenTask(page, titleE02);
  await expect(
    page.getByText('Исполнение: Отклонено внешней системой'),
  ).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Закрыть карточку' }).click();
  await logout(page);

  await login(page, 'operator1');
  await expect
    .poll(() => readExecutionCount(page), { timeout: 10_000 })
    .toBe(baseCount + 1);

  // E03: DROP_RESPONSE via operator D08 panel -> Worker retry -> UI Выполнено, counter +1 (no double execution)
  await applyEmulatorScenario(page, 'DROP_RESPONSE');
  await logout(page);

  await login(page, 'initiator1');
  const titleE03 = `F09-E03-DROP-${randomUUID()}`;
  await createAndOpenTask(page, titleE03);
  await expect(page.getByText('Исполнение: Выполнено')).toBeVisible({
    timeout: 25_000,
  });
  await expect(page.getByText('Доставка: Доставлено')).toBeVisible({
    timeout: 25_000,
  });
  await page.getByRole('button', { name: 'Закрыть карточку' }).click();
  await logout(page);

  await login(page, 'operator1');
  await expect
    .poll(() => readExecutionCount(page), { timeout: 10_000 })
    .toBe(baseCount + 2);
});

test('D02 registry excludes delivered tasks until the real Worker and Inbox confirm execution', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await login(page, 'operator1');
  const { csrfToken } = (await (
    await page.request.get('/api/auth/me')
  ).json()) as { csrfToken: string };
  const scenario = await page.request.post('/api/operator/emulator/scenarios', {
    headers: {
      Origin: new URL(page.url()).origin,
      'X-CSRF-Token': csrfToken,
    },
    data: { mode: 'DELAYED_EVENT', count: 1, delayMs: 12000 },
  });
  expect(scenario.ok()).toBe(true);
  await logout(page);

  await login(page, 'initiator1');
  const title = `D02-Delivered-${randomUUID()}`;
  await createAndOpenTask(page, title);
  await expect(
    page.getByText('Доставка: Доставлено', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('Исполнение: Не подтверждено', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Закрыть карточку' }).click();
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
  expect((await (await response).json()).total).toBe(0);
  await expect(
    page.getByText('По выбранным фильтрам заданий не найдено.'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: title })).toBeVisible({
    timeout: 25000,
  });
  await page.getByRole('button', { name: title }).click();
  await expect(
    page.getByText('Исполнение: Выполнено', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/ID исполнения:/)).toBeVisible();
});
