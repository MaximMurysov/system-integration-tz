import { execFileSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { login, logout, seedTask } from './task-auth';

function privateCache(page: Page) {
  return page.evaluate(() => {
    type Fiber = {
      stateNode?: { current?: Fiber };
      child?: Fiber;
      sibling?: Fiber;
      memoizedProps?: {
        client?: { getQueriesData(filter: { queryKey: string[] }): unknown[] };
      };
    };
    const container = document.getElementById('root') as
      (HTMLElement & Record<string, Fiber>) | null;
    const reactRoot = Object.keys(container ?? {}).find((key) =>
      key.startsWith('__reactContainer$'),
    );
    const root = reactRoot && container?.[reactRoot]?.stateNode?.current;
    if (!root) throw new Error('Could not find the React root');
    // Inspect the mounted provider from Playwright without exposing app state through a runtime hook.
    const fibers = [root];
    for (const fiber of fibers) {
      const client = fiber.memoizedProps?.client;
      if (typeof client?.getQueriesData === 'function') {
        return client.getQueriesData({ queryKey: ['private'] });
      }
      if (fiber.child) fibers.push(fiber.child);
      if (fiber.sibling) fibers.push(fiber.sibling);
    }
    throw new Error('Could not find the query client');
  });
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

test('rejects reads for a stale cabinet while the other tab changes the shared session', async ({
  context,
  page,
}) => {
  const other = await context.newPage();
  const ownTitle = 'Own-' + crypto.randomUUID();
  const foreignTitle = 'Foreign-' + ownTitle;
  await login(other, 'initiator2');
  await seedTask(other, foreignTitle);
  await logout(other);
  await login(page, 'initiator1');
  const ownId = await seedTask(page, ownTitle);
  const search = page.getByLabel('Поиск по названию');
  const apply = page.getByRole('button', { name: 'Применить фильтры' });
  await search.fill(ownTitle);
  await apply.click();
  await expect(
    page.getByRole('button', { name: ownTitle, exact: true }),
  ).toBeVisible();
  expect(JSON.stringify(await privateCache(page))).toContain(ownTitle);
  await page.getByRole('switch', { name: 'Автообновление' }).click();
  await search.fill(foreignTitle);

  const oldRead = gate();
  const releaseOldRead = gate();
  const releaseMe = gate();
  await page.route('**/api/tasks/' + ownId, async (route) => {
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    oldRead.resolve();
    await releaseOldRead.promise;
    await route.fulfill({ response });
  });
  await page.route('**/api/auth/me', async (route) => {
    const response = await route.fetch();
    await releaseMe.promise;
    await route.fulfill({ response });
  });
  await page.getByRole('button', { name: ownTitle, exact: true }).click();
  try {
    await oldRead.promise;
    await other.goto('/');
    await logout(other);
    await login(other, 'operator1');
    await expect(page.getByText('initiator1 · INITIATOR')).toBeVisible();

    const mismatch = page.waitForResponse(
      (response) =>
        new URL(response.url()).searchParams.get('search') === foreignTitle,
    );
    await apply.click();
    const staleResponse = await mismatch;
    expect(staleResponse.status()).toBe(409);
    await expect(page.getByText(foreignTitle, { exact: true })).toHaveCount(0);
    await expect.poll(() => privateCache(page)).toEqual([]);

    releaseOldRead.resolve();
    releaseMe.resolve();
    await expect(page.getByText('operator1 · OPERATOR')).toBeVisible();
    await expect(
      page.getByRole('button', { name: foreignTitle, exact: true }),
    ).toBeVisible();
    await expect(page.getByText('ID: ' + ownId, { exact: true })).toHaveCount(
      0,
    );
    const cached = JSON.stringify(await privateCache(page));
    expect(cached).toContain(foreignTitle);
    expect(cached).not.toContain('"INITIATOR"');
  } finally {
    releaseOldRead.resolve();
    releaseMe.resolve();
  }
});

function setInitiatorRole(role: 'INITIATOR' | 'OPERATOR') {
  const project = process.env.SI_TEST_COMPOSE_PROJECT ?? '';
  if (
    process.env.SI_DATABASE_MODE !== 'test' ||
    !/^system-integration-test-[a-f0-9]{12}$/.test(project)
  ) {
    throw new Error('Expected an isolated Compose test project');
  }
  const docker = (args: string[]) =>
    execFileSync('docker', args, {
      encoding: 'utf8',
      timeout: 10_000,
    }).trim();
  const container = docker([
    'ps',
    '--filter',
    'label=com.docker.compose.project=' + project,
    '--filter',
    'label=com.docker.compose.service=main-test-db',
    '--format',
    '{{.ID}}',
  ]);
  if (!/^[a-f0-9]{12}$/.test(container))
    throw new Error('Expected one main test database container');
  expect(
    docker([
      'exec',
      container,
      'psql',
      '-U',
      'si_main_test',
      '-d',
      'si_main_test',
      '-qAtX',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      `UPDATE users SET role = '${role}' WHERE login = 'initiator1' RETURNING role`,
    ]),
  ).toBe(role);
}

test('isolates task reads and late errors when the database changes the role in place', async ({
  page,
}) => {
  const foreignTitle = 'Other owner ' + crypto.randomUUID();
  const ownTitle = 'Same session ' + crypto.randomUUID();
  await login(page, 'initiator2');
  await seedTask(page, foreignTitle);
  await logout(page);
  await login(page, 'initiator1');
  const ownId = await seedTask(page, ownTitle);
  const search = page.getByLabel('Поиск по названию');
  const apply = page.getByRole('button', { name: 'Применить фильтры' });
  await search.fill(ownTitle);
  await apply.click();
  const oldTask = page.getByRole('button', { name: ownTitle, exact: true });
  await expect(oldTask).toBeVisible();
  expect(JSON.stringify(await privateCache(page))).toContain(ownTitle);
  await page.getByRole('switch', { name: 'Автообновление' }).click();
  await search.fill(foreignTitle);

  const delayedDetail = gate();
  const releaseDetail = gate();
  const detailHandled = gate();
  const releaseMe = gate();
  let detailStatus: number | undefined;
  const taskPath = '/api/tasks/' + ownId;
  await page.route(
    (url) =>
      url.pathname === taskPath ||
      url.pathname === taskPath + '/history' ||
      url.pathname === taskPath + '/attempts',
    async (route) => {
      const response = await route.fetch();
      const detail = new URL(route.request().url()).pathname === taskPath;
      if (detail) {
        detailStatus = response.status();
        delayedDetail.resolve();
      }
      await releaseDetail.promise;
      try {
        await route.fulfill({ response });
      } finally {
        if (detail) detailHandled.resolve();
      }
    },
  );
  await page.route('**/api/auth/me', async (route) => {
    const response = await route.fetch();
    await releaseMe.promise;
    await route.fulfill({ response });
  });
  try {
    setInitiatorRole('OPERATOR');
    await oldTask.click();
    await delayedDetail.promise;
    await expect(page.getByText('initiator1 · INITIATOR')).toBeVisible();
    const mismatch = page.waitForResponse(
      (response) =>
        new URL(response.url()).searchParams.get('search') === foreignTitle,
    );
    await apply.click();
    expect((await mismatch).status()).toBe(409);
    expect(detailStatus).toBe(409);
    await expect(page.getByText(foreignTitle, { exact: true })).toHaveCount(0);
    await expect.poll(() => privateCache(page)).toEqual([]);

    releaseMe.resolve();
    await expect(page.getByText('initiator1 · OPERATOR')).toBeVisible();
    const task = page.getByRole('button', { name: foreignTitle, exact: true });
    await expect(task).toBeVisible();
    releaseDetail.resolve();
    await detailHandled.promise;
    await expect(task).toBeVisible();
    await expect(page.getByText('initiator1 · OPERATOR')).toBeVisible();
    const cached = JSON.stringify(await privateCache(page));
    expect(cached).toContain(foreignTitle);
    expect(cached).not.toContain('"INITIATOR"');
  } finally {
    releaseDetail.resolve();
    releaseMe.resolve();
    setInitiatorRole('INITIATOR');
  }
});
