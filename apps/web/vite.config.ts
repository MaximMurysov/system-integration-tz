import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const apiProxy = () => ({
  '/api': { target: process.env.WEB_API_TARGET ?? 'http://127.0.0.1:3000' },
});

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: Number(process.env.WEB_PORT ?? 15173),
    strictPort: true,
    proxy: apiProxy(),
  },
  preview: { host: '127.0.0.1', strictPort: true, proxy: apiProxy() },
  test: {
    environment: 'jsdom',
    environmentOptions: { jsdom: { url: 'http://status.test/' } },
    setupFiles: ['src/app/test-setup.ts'],
    maxWorkers: 2,
  },
});
