import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';

export async function login(page: Page, name: string) {
  await page.goto('/');
  await page.getByLabel('Логин').fill(name);
  await page.getByLabel('Пароль').fill('demo-password');
  await page.getByRole('button', { name: 'Войти' }).click();
  await expect(
    page.getByText(
      name + ' · ' + (name === 'operator1' ? 'OPERATOR' : 'INITIATOR'),
    ),
  ).toBeVisible();
}
export async function logout(page: Page) {
  await page.getByRole('button', { name: 'Выйти' }).click();
  await expect(page.getByRole('button', { name: 'Войти' })).toBeVisible();
}

export async function seedTask(page: Page, title: string) {
  const session = await (await page.request.get('/api/auth/me')).json();
  const response = await page.request.post('/api/tasks', {
    headers: {
      Origin: new URL(page.url()).origin,
      'X-CSRF-Token': session.csrfToken,
      'Idempotency-Key': crypto.randomUUID(),
    },
    data: { title, description: 'Содержимое' },
  });
  expect(response.status()).toBe(201);
  return (await response.json()).id as string;
}
