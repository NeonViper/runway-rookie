import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests drive the real game in a real browser: the dev server is
 * started by this config, the pages are loaded over HTTP and every input is a
 * genuine keyboard or pointer event. Nothing in the bundle knows these tests
 * exist - the assertions are all on things a player can see.
 */

/** A port of its own so the suite never collides with a dev server at 5173. */
const PORT = 5199;

export default defineConfig({
  testDir: './e2e',
  timeout: 90_000,
  expect: { timeout: 20_000 },
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 1280, height: 800 },
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    command: `pnpm dev --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    // Reuse a server that is already up so a manual `pnpm dev` and the suite
    // can share one; otherwise start (and tear down) our own.
    reuseExistingServer: true,
    timeout: 60_000,
  },
});