import { expect, test } from '@playwright/test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { login, logout, seedTask } from './task-auth';

test('creates, retries a committed request, restores after reload and isolates accounts', async ({
  page,
}) => {
  await login(page, 'initiator1');
  const title = 'E2E-' + crypto.randomUUID();
  const keys: (string | undefined)[] = [];
  let committedId: string | undefined;
  await page.route(
    '**/api/tasks',
    async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      keys.push(route.request().headers()['idempotency-key']);
      const committed = await route.fetch();
      expect(committed.status()).toBe(201);
      committedId = (await committed.json()).id;
      await route.abort('failed');
    },
    { times: 1 },
  );
  await page.getByLabel('Название', { exact: true }).fill(title);
  await page
    .getByLabel('Описание', { exact: true })
    .fill('Сохраняемый payload');
  await page.getByRole('button', { name: 'Создать задание' }).click();
  await expect(
    page.getByText(/Результат отправки не подтверждён/),
  ).toBeVisible();
  await page.reload();
  await expect(page.getByLabel('Название', { exact: true })).toHaveValue(title);
  const replay = page.waitForRequest(
    (request) =>
      request.url().endsWith('/api/tasks') && request.method() === 'POST',
  );
  await page.getByRole('button', { name: 'Повторить отправку' }).click();
  expect((await replay).headers()['idempotency-key']).toBe(keys[0]);
  await expect(
    page.getByText('Задание создано.', { exact: true }),
  ).toBeVisible();
  await page.getByLabel('Поиск по названию').fill(title);
  await page.getByRole('button', { name: 'Применить фильтры' }).click();
  await expect(
    page.getByRole('button', { name: title, exact: true }),
  ).toHaveCount(1);
  await page.getByRole('button', { name: title, exact: true }).click();
  await expect(
    page.getByText('ID: ' + committedId, { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('Доставка: Ожидает доставки', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('Исполнение: Не подтверждено', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('listitem').filter({ hasText: 'Задание создано ·' }),
  ).toHaveCount(1);
  await page.reload();
  await page.getByLabel('Поиск по названию').fill(title);
  await page.getByRole('button', { name: 'Применить фильтры' }).click();
  await expect(
    page.getByRole('button', { name: title, exact: true }),
  ).toHaveCount(1);
  await logout(page);
  await login(page, 'initiator2');
  await page.getByLabel('Поиск по названию').fill(title);
  await page.getByRole('button', { name: 'Применить фильтры' }).click();
  await expect(page.getByText('Заданий нет.', { exact: true })).toBeVisible();
  const secondSession = await (await page.request.get('/api/auth/me')).json();
  expect(
    (
      await page.request.get('/api/tasks/' + committedId, {
        headers: {
          'X-Expected-Session': secondSession.csrfToken,
          'X-Expected-Role': secondSession.user.role,
        },
      })
    ).status(),
  ).toBe(404);
  await logout(page);
  await login(page, 'operator1');
  await expect(
    page.getByRole('button', { name: 'Создать задание' }),
  ).toHaveCount(0);
  await page.getByLabel('Поиск по названию').fill(title);
  await page.getByRole('button', { name: 'Применить фильтры' }).click();
  await page.getByRole('button', { name: title, exact: true }).click();
  await expect(
    page.getByText('ID: ' + committedId, { exact: true }),
  ).toBeVisible();
});

test('searches the full normalized title after pasting decomposed Unicode', async ({
  page,
}) => {
  await login(page, 'initiator1');
  const prefix = 'literal%-\\_' + crypto.randomUUID().slice(0, 8) + '-';
  const pasted = prefix + 'e\u0301'.repeat(200 - prefix.length);
  const title = pasted.normalize('NFC');
  const partial = pasted.slice(0, 200).normalize('NFC') + ' prefix only';
  await seedTask(page, partial);
  const matchingId = await seedTask(page, title);
  const search = page.getByLabel('Поиск по названию');
  await search.click();
  await page.keyboard.insertText(pasted);
  const searched = page.waitForResponse((response) =>
    new URL(response.url()).searchParams.has('search'),
  );
  const apply = page.getByRole('button', { name: 'Применить фильтры' });
  await apply.click();
  const response = await searched;
  expect(new URL(response.url()).searchParams.get('search')).toBe(title);
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({
    total: 1,
    items: [{ id: matchingId }],
  });
  await expect(search).toHaveValue(pasted);
  await expect(
    page.getByRole('button', { name: title, exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: partial, exact: true }),
  ).toHaveCount(0);

  const rejected = pasted + 'z';
  await search.fill(rejected);
  await apply.click();
  await expect(
    page.getByText('Введите до 200 символов после нормализации.'),
  ).toBeVisible();
  await expect(search).toHaveValue(rejected);
  await expect(
    page.getByRole('button', { name: title, exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: partial, exact: true }),
  ).toHaveCount(0);
});

test('clears a search validation error when applying a corrected or empty filter', async ({
  page,
}) => {
  await login(page, 'initiator1');
  const title = 'Corrected search ' + crypto.randomUUID();
  const id = await seedTask(page, title);
  const search = page.getByLabel('Поиск по названию');
  const apply = page.getByRole('button', { name: 'Применить фильтры' });
  const error = page.getByText('Введите до 200 символов после нормализации.');
  async function applyInvalid() {
    await search.fill('x'.repeat(201));
    await apply.click();
    await expect(error).toBeVisible();
  }
  async function applyAndRead(value: string | null) {
    await search.fill(value ?? '');
    const result = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname === '/api/tasks' &&
        url.searchParams.get('search') === value
      );
    });
    await apply.click();
    return result;
  }
  await applyInvalid();
  const corrected = await applyAndRead(title);
  expect(corrected.status()).toBe(200);
  expect(await corrected.json()).toMatchObject({ total: 1, items: [{ id }] });
  await expect(error).toHaveCount(0);

  await applyInvalid();
  const cleared = await applyAndRead(null);
  expect(cleared.status()).toBe(200);
  await expect(error).toHaveCount(0);
});

test('preserves a pasted title line break in the field and created task', async ({
  page,
}) => {
  await login(page, 'initiator1');
  const title = page.getByLabel('Название', { exact: true });
  await title.click();
  await page.keyboard.insertText('A\r\nB');
  await page
    .getByLabel('Описание', { exact: true })
    .fill('Многострочное название');
  const submitted = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/tasks') &&
      response.request().method() === 'POST',
  );
  const pasted = await title.inputValue();
  await page.getByRole('button', { name: 'Создать задание' }).click();
  const response = await submitted;
  const body = { title: 'A\nB', description: 'Многострочное название' };
  expect(response.request().postDataJSON()).toEqual(body);
  expect(pasted).toBe(body.title);
  expect(response.status()).toBe(201);
  expect(await response.json()).toMatchObject(body);

  const search = page.getByLabel('Поиск по названию');
  await search.click();
  await page.keyboard.insertText(' A\r\nB ');
  const searched = page.waitForResponse((result) =>
    new URL(result.url()).searchParams.has('search'),
  );
  await page.getByRole('button', { name: 'Применить фильтры' }).click();
  const searchResponse = await searched;
  expect(new URL(searchResponse.url()).searchParams.get('search')).toBe(
    body.title,
  );
  expect(await searchResponse.json()).toMatchObject({
    total: 1,
    items: [body],
  });
});

test('preserves complete paste in both fields before NFC and validates the canonical payload', async ({
  page,
}) => {
  await login(page, 'initiator1');
  const title = page.getByLabel('Название', { exact: true });
  const description = page.getByLabel('Описание', { exact: true });
  const titleInput = 'e\u0301'.repeat(200);
  const descriptionInput = 'a\n' + 'e\u0301'.repeat(1998);
  await title.click();
  await page.keyboard.insertText(titleInput);
  await description.click();
  await page.keyboard.insertText(descriptionInput);
  await expect(title).toHaveValue(titleInput);
  await expect(description).toHaveValue(descriptionInput);

  const response = page.waitForResponse(
    (result) =>
      result.url().endsWith('/api/tasks') &&
      result.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Создать задание' }).click();
  const completed = await response;
  const payload = {
    title: 'é'.repeat(200),
    description: 'a\n' + 'é'.repeat(1998),
  };
  expect(completed.request().postDataJSON()).toEqual(payload);
  expect(completed.status()).toBe(201);
  expect(await completed.json()).toMatchObject(payload);
});

test('renders the task workspace on mobile without horizontal overflow', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, 'initiator1');
  await expect(
    page.getByRole('heading', { name: 'Реестр заданий' }),
  ).toBeVisible();
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({
      path: join(
        tmpdir(),
        'system-integration',
        'logs',
        `f02-workspace-${width}.png`,
      ),
    });
    const dimensions = await page.evaluate(() => ({
      width: window.innerWidth,
      scroll: document.documentElement.scrollWidth,
      overflowing: [...document.querySelectorAll('body *')]
        .filter(
          (element) =>
            element.getBoundingClientRect().right > window.innerWidth,
        )
        .map((element) => ({ tag: element.tagName, class: element.className }))
        .slice(0, 12),
    }));
    expect(dimensions, JSON.stringify(dimensions)).toMatchObject({
      width,
      scroll: width,
    });
  }
});
