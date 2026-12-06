import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { login, logout } from './task-auth';

async function assertNoHorizontalOverflow(page: Page) {
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow, `horizontal overflow at ${width}px`).toBeLessThanOrEqual(
      1,
    );
  }
}

test('F08 UI: operator emulator control panel, filters, timeline, polling toggle, and responsive layout', async ({
  page,
  request,
}) => {
  const emulatorBase = `http://127.0.0.1:${process.env.SI_E2E_EMULATOR_PORT ?? '13081'}`;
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
  await expect(
    page.getByText('Панель управления эмулятором (D08)'),
  ).toHaveCount(0);

  const title = `F08-UI-${randomUUID()}`;
  await page.getByLabel('Название', { exact: true }).fill(title);
  await page
    .getByLabel('Описание', { exact: true })
    .fill('Проверка единого таймлайна и адаптивности F08');
  await page.getByRole('button', { name: 'Создать задание' }).click();
  await expect(
    page.getByText('Задание создано.', { exact: true }),
  ).toBeVisible();

  await page.getByLabel('Поиск по названию').fill(title);
  await page.getByRole('button', { name: 'Применить фильтры' }).click();
  await page.getByRole('button', { name: title }).click();
  await expect(page.getByText('Хронология событий')).toBeVisible();
  await expect(page.getByText(/Задание создано ·/)).toBeVisible();
  await expect(
    page.getByText('Задание сохранено и ожидает доставки'),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Закрыть карточку' }).click();

  await assertNoHorizontalOverflow(page);
  await page.setViewportSize({ width: 1440, height: 900 });

  const pollingSwitch = page.getByRole('switch', { name: 'Автообновление' });
  await expect(pollingSwitch).toBeChecked();
  await pollingSwitch.click();
  await expect(pollingSwitch).not.toBeChecked();

  await logout(page);
  await login(page, 'operator1');

  const panel = page.getByRole('region', {
    name: 'Панель управления эмулятором',
  });
  await expect(panel).toBeVisible();
  await expect(panel.getByText('Операции (emulator-db)')).toBeVisible();
  await expect(panel.getByText('Исполнения (emulator-db)')).toBeVisible();
  await expect(panel.getByText('События (emulator-db)')).toBeVisible();

  // Select REJECT_OPERATION scenario via Ant Design Select
  const scenarioSelect = panel.locator('.ant-select');
  await scenarioSelect.evaluate((element) =>
    element.scrollIntoView({ block: 'center', inline: 'nearest' }),
  );
  await scenarioSelect.click();
  await page
    .locator('.ant-select-dropdown:visible .ant-select-item-option')
    .filter({ hasText: 'REJECT_OPERATION' })
    .click();
  await expect(panel.locator('.ant-select')).toContainText('REJECT_OPERATION');
  await panel.getByRole('button', { name: 'Применить сценарий' }).click();
  await expect(
    panel.getByText(/Сценарий REJECT_OPERATION применён/),
  ).toBeVisible();
  await expect(panel.getByText(/REJECT_OPERATION · осталось: 1/)).toBeVisible();

  await panel.getByRole('button', { name: 'Сбросить в NORMAL' }).click();
  await expect(panel.getByText(/Сценарий NORMAL применён/)).toBeVisible();

  // Filters & empty state + reset in OperatorIncidents
  const incidentSearch = page.getByLabel('Поиск по инцидентам');
  await incidentSearch.fill(`missing-${randomUUID()}`);
  await incidentSearch.press('Enter');
  await expect(
    page.getByText('По выбранным фильтрам инцидентов не найдено.'),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Сбросить фильтры очереди' }).click();

  await assertNoHorizontalOverflow(page);
});
