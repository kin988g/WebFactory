import { defineConfig, devices } from '@playwright/test';

const baseURL = 'http://127.0.0.1:8787';

export default defineConfig({
  testDir: './e2e',
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI ? 'line' : 'list',
  use: {
    baseURL,
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'mobile', use: { ...devices['Pixel 7'] } },
  ],
  webServer: {
    name: 'Wrangler preview',
    command: 'npm run preview -- --local --ip 127.0.0.1 --port 8787',
    url: baseURL,
    reuseExistingServer: false,
    env: { WRANGLER_SEND_METRICS: 'false' },
  },
});
