import { createServer } from 'node:net';
import { once } from 'node:events';
import { chromium } from '@playwright/test';
import { createEmulator } from '../../apps/emulator/dist/app';
import { testCompose, testServiceEnv } from './fixtures';

it('shows database availability and recovery in the administrative page', async () => {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  const port = address.port;
  await new Promise<void>((resolve, reject) =>
    probe.close((error) => (error ? reject(error) : resolve())),
  );
  const emulator = await createEmulator({
    ...testServiceEnv('emulator'),
    EMULATOR_DEMO_ENABLED: 'true',
    EMULATOR_ADMIN_SECRET: 'test-control-secret-at-least-32-bytes',
    EMULATOR_ADMIN_ORIGIN: `http://127.0.0.1:${port}`,
  });
  await emulator.app.listen(port, '127.0.0.1');
  const browser = await chromium.launch();
  let stopped = false;
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${port}/admin`);
    await page.locator('#secret').fill('test-control-secret-at-least-32-bytes');
    await page.waitForFunction(
      () =>
        document
          .querySelector('#availability')
          ?.textContent?.includes('Доступен'),
      null,
      { timeout: 5000 },
    );
    testCompose('stop', 'emulator');
    stopped = true;
    await page.locator('#refresh').click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('#availability')
          ?.textContent?.includes('Недоступен'),
      null,
      { timeout: 8000 },
    );
    testCompose('up', 'emulator');
    stopped = false;
    await page.locator('#refresh').click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('#availability')
          ?.textContent?.includes('Доступен'),
      null,
      { timeout: 8000 },
    );
  } finally {
    if (stopped) testCompose('up', 'emulator');
    await browser.close();
    await emulator.app.close();
  }
});
