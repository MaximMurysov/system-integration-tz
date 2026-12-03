import { defineConfig } from '@playwright/test';

if (process.env.SI_DATABASE_MODE !== 'test') {
  throw new Error(
    'Run Playwright through pnpm run test:e2e to use the isolated database',
  );
}
function port(value: string, name: string) {
  if (!/^[1-9]\d{0,4}$/.test(value) || Number(value) > 65535) {
    throw new Error(`Invalid ${name}`);
  }
  return Number(value);
}
const apiPort = port(process.env.SI_E2E_API_PORT ?? '13080', 'SI_E2E_API_PORT');
const webPort = port(process.env.SI_E2E_WEB_PORT ?? '15180', 'SI_E2E_WEB_PORT');
if (webPort === apiPort)
  throw new Error('The E2E API and web ports must differ');
const api = `http://127.0.0.1:${apiPort}`;
const web = new URL(`http://127.0.0.1:${webPort}`).origin;

const suite =
  process.env.SI_E2E_SUITE === 'fullstack' ? 'fullstack' : 'default';

export default defineConfig({
  testDir: suite === 'fullstack' ? './tests/e2e-fullstack' : './tests/e2e',
  workers: 1,
  use: { baseURL: web, browserName: 'chromium', trace: 'retain-on-failure' },
  webServer: {
    command: `node node_modules/vite/bin/vite.js preview --port ${webPort}`,
    cwd: './apps/web',
    url: web,
    env: { WEB_API_TARGET: api },
    reuseExistingServer: false,
  },
});
