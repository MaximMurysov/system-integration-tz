import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

async function holdCookieLock(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((acquired) => {
        void navigator.locks.request(
          'system-integration-auth-cookie',
          () =>
            new Promise<void>((release) => {
              window.addEventListener(
                'release-test-cookie-lock',
                () => release(),
                { once: true },
              );
              acquired();
            }),
        );
      }),
  );
  return () =>
    page.evaluate(() => {
      window.dispatchEvent(new Event('release-test-cookie-lock'));
    });
}

function pendingCookieChanges(page: Page) {
  return page.evaluate(
    async () =>
      (await navigator.locks.query()).pending?.filter(
        ({ name }) => name === 'system-integration-auth-cookie',
      ).length ?? 0,
  );
}

test.beforeEach(async ({ request }) => {
  await expect
    .poll(async () =>
      (await request.get('/api/health/ready', { timeout: 2_000 })).status(),
    )
    .toBe(200);
});

test('switches demo accounts through the real API and preserves diagnostics', async ({
  page,
}) => {
  await page.goto('/');
  const login = async (name: string) => {
    await page.getByLabel('Логин').fill(name);
    await page.getByLabel('Пароль').fill('demo-password');
    await page.getByRole('button', { name: 'Войти' }).click();
  };
  const logout = async () => {
    await page.getByRole('button', { name: 'Выйти' }).click();
    await expect(page.getByRole('button', { name: 'Войти' })).toBeVisible();
  };
  const initiator = page.getByRole('heading', { name: 'Кабинет инициатора' });
  const operator = page.getByRole('heading', { name: 'Кабинет оператора' });

  await login('initiator1');
  await expect(initiator).toBeVisible();
  await expect(page.getByText('initiator1 · INITIATOR')).toBeVisible();
  await page.reload();
  await expect(page.getByText('initiator1 · INITIATOR')).toBeVisible();
  await logout();

  await login('initiator2');
  await expect(page.getByText('initiator2 · INITIATOR')).toBeVisible();
  await expect(page.getByText('initiator1 · INITIATOR')).toHaveCount(0);
  await logout();

  await login('operator1');
  await expect(operator).toBeVisible();
  await expect(page.getByText('operator1 · OPERATOR')).toBeVisible();
  await expect(initiator).toHaveCount(0);
  await logout();

  await expect(page.getByText('API доступен')).toBeVisible();
  await expect(page.getByText('PostgreSQL подключён')).toBeVisible();
});

test('queues sign-ins across two tabs and keeps the second login cookie', async ({
  page,
  context,
}) => {
  const other = await context.newPage();
  const submit = (tab: Page) =>
    tab.getByRole('button', { name: 'Войти' }).click();
  const loginResponse = (tab: Page) =>
    tab.waitForResponse(
      (response) =>
        response.url().endsWith('/api/auth/login') &&
        response.request().method() === 'POST',
    );
  for (const [tab, name] of [
    [page, 'initiator1'],
    [other, 'operator1'],
  ] as const) {
    await tab.goto('/');
    await tab.getByLabel('Логин').fill(name);
    await tab.getByLabel('Пароль').fill('demo-password');
  }
  const release = await holdCookieLock(page);
  let logins: Promise<number[]> | undefined;
  try {
    await submit(page);
    await expect.poll(() => pendingCookieChanges(page)).toBe(1);
    await submit(other);
    await expect.poll(() => pendingCookieChanges(page)).toBe(2);
    logins = Promise.all([loginResponse(page), loginResponse(other)]).then(
      (responses) => responses.map((response) => response.status()),
    );
  } finally {
    await release();
  }
  expect(await logins).toEqual([200, 200]);
  await expect(other.getByText('operator1 · OPERATOR')).toBeVisible();
  const session = await context.request.get('/api/auth/me');
  expect(session.ok()).toBe(true);
  expect(await session.json()).toMatchObject({ user: { login: 'operator1' } });
});

test('a queued logout from a stale tab preserves the newer session', async ({
  page,
  context,
  baseURL,
}) => {
  if (!baseURL) throw new Error('Missing browser origin');
  const signIn = (login: string) =>
    context.request.post('/api/auth/login', {
      headers: { Origin: baseURL },
      data: { login, password: 'demo-password' },
    });
  expect((await signIn('initiator1')).status()).toBe(200);
  const stale = await context.newPage();
  await page.goto('/');
  await stale.goto('/');
  await expect(stale.getByText('initiator1 · INITIATOR')).toBeVisible();
  let logoutRequests = 0;
  stale.on('request', (request) => {
    if (request.url().endsWith('/api/auth/logout')) logoutRequests += 1;
  });
  const release = await holdCookieLock(page);
  try {
    await stale.getByRole('button', { name: 'Выйти' }).click();
    await expect.poll(() => pendingCookieChanges(page)).toBe(1);
    expect((await signIn('operator1')).status()).toBe(200);
  } finally {
    await release();
  }

  await expect(stale.getByText('operator1 · OPERATOR')).toBeVisible();
  expect(logoutRequests).toBe(0);
  const session = await context.request.get('/api/auth/me');
  expect(session.ok()).toBe(true);
  expect(await session.json()).toMatchObject({ user: { login: 'operator1' } });
});

for (const change of ['logout', 'rotation'] as const) {
  test(`signs in again after losing the committed ${change} response`, async ({
    page,
    context,
    baseURL,
  }) => {
    if (!baseURL) throw new Error('Missing browser origin');
    const credentials = { login: 'initiator1', password: 'demo-password' };
    const original = await context.request.post('/api/auth/login', {
      headers: { Origin: baseURL },
      data: credentials,
    });
    expect(original.status()).toBe(200);
    const sessionCookie = async () =>
      (await context.cookies(baseURL + '/api/auth/me')).find(
        (cookie) => cookie.name === 'si_session',
      )?.value;
    const stale = await sessionCookie();
    expect(stale).toBeTruthy();
    await page.goto('/');

    const path = change === 'logout' ? '/api/auth/logout' : '/api/auth/login';
    let committedStatus: number | undefined;
    await page.route(
      '**' + path,
      async (route) => {
        const request = route.request();
        const headers = await request.allHeaders();
        // Relay outside the browser cookie jar and drop the committed response.
        const committed = await fetch(request.url(), {
          method: request.method(),
          headers,
          body: request.postData(),
        });
        committedStatus = committed.status;
        await route.abort('failed');
      },
      { times: 1 },
    );
    if (change === 'logout') {
      await page.getByRole('button', { name: 'Выйти' }).click();
    } else {
      await page.evaluate(
        async ({ path, credentials }) => {
          await fetch(path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(credentials),
          }).catch(() => undefined);
        },
        { path, credentials },
      );
    }
    await expect
      .poll(() => committedStatus)
      .toBe(change === 'logout' ? 204 : 200);
    expect(await sessionCookie()).toBe(stale);
    expect((await context.request.get('/api/auth/me')).status()).toBe(401);

    await page.reload();
    await page.getByLabel('Логин').fill('operator1');
    await page.getByLabel('Пароль').fill('demo-password');
    await page.getByRole('button', { name: 'Войти' }).click();
    await expect(page.getByText('operator1 · OPERATOR')).toBeVisible();
    expect(await sessionCookie()).not.toBe(stale);
    await page.reload();
    await expect(page.getByText('operator1 · OPERATOR')).toBeVisible();
  });
}
