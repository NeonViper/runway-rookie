import { expect, test, type Page } from '@playwright/test';

/**
 * The shipped game, driven the way a player drives it: real pages, real key and
 * pointer events, assertions only on things visible in the DOM - toasts, the
 * instructor transcript, the settings screen. No test hooks, no internals.
 *
 * The dev server is started by playwright.config.ts; these tests never touch
 * the production bundle, which the build itself smoke-tests.
 */

/** Collect everything the page logs as an error, for cleanliness assertions. */
function watchForErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console: ${msg.text()}`);
  });
  return errors;
}

/** Open the game and start a cold-and-dark free flight. */
async function startFreeFlight(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByRole('button', { name: 'FREE FLIGHT' }).click();
  // The session is up once the menu overlay is gone and the cockpit is showing.
  await expect(page.locator('#overlay')).toBeHidden();
}

test('the menu boots and its screens navigate', async ({ page }) => {
  const errors = watchForErrors(page);
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'TRAINING' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'FREE FLIGHT' })).toBeVisible();

  await page.getByRole('button', { name: 'SETTINGS' }).click();
  await expect(page.getByRole('heading', { name: 'Simulation and display' })).toBeVisible();
  // The new settings are part of the shipped screen, not just the code.
  await expect(page.locator('.setting', { hasText: 'Wind speed' })).toBeVisible();
  await expect(page.locator('.setting', { hasText: 'Mouse flying' })).toBeVisible();

  await page.getByRole('button', { name: 'BACK' }).click();
  await expect(page.getByRole('button', { name: 'TRAINING' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('free flight boots and stays clean', async ({ page }) => {
  const errors = watchForErrors(page);
  await startFreeFlight(page);
  await expect(page.locator('#viewport')).toBeVisible();
  // Give the scene a few seconds of real frames before judging it clean.
  await page.waitForTimeout(4000);
  expect(errors).toEqual([]);
});

test('the gear interlock refuses retraction on the ground, and says so twice', async ({ page }) => {
  const errors = watchForErrors(page);
  await startFreeFlight(page);

  // The aeroplane starts on its wheels with the gear down: pressing G asks for
  // the one thing the interlock exists to stop.
  await page.keyboard.press('KeyG');
  await expect(page.locator('#toast')).toContainText('Gear interlock');
  // ...and the refusal reaches the instructor panel, not just the toast.
  await expect(page.locator('.instructor__log [data-id="gear.interlock"]')).toBeVisible();

  // Mixture and carb heat answer their keys while we are here.
  await page.keyboard.press('BracketRight');
  await expect(page.locator('#toast')).toContainText('Mixture');
  await page.keyboard.press('KeyX');
  await expect(page.locator('#toast')).toContainText('Carburettor heat on');
  expect(errors).toEqual([]);
});

test('the engine catches with master, a little throttle and the starter', async ({ page }) => {
  const errors = watchForErrors(page);
  await startFreeFlight(page);

  // The real procedure, exactly as the docs and the first lesson teach it.
  await page.keyboard.press('KeyO'); // master
  await page.keyboard.down('ShiftLeft'); // a little throttle
  await page.keyboard.down('KeyM'); // hold the starter
  // The instructor says so when the engine catches; generous timeout because
  // game time can run slower than wall clock on a busy machine.
  await expect(page.locator('.instructor__log')).toContainText('ENGINE RUNNING', { timeout: 45_000 });
  await page.keyboard.up('KeyM');
  await page.keyboard.up('ShiftLeft');
  expect(errors).toEqual([]);
});

test('mouse flying works the throttle with the wheel', async ({ page }) => {
  const errors = watchForErrors(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'SETTINGS' }).click();
  await page.locator('.setting', { hasText: 'Mouse flying' }).locator('input[type="checkbox"]').check();
  await page.getByRole('button', { name: 'BACK' }).click();

  await startFreeFlight(page);
  const throttle = page.locator('[data-k="thr"]');
  await expect(throttle).toHaveText('0%');

  // The wheel is the power lever while mouse flying is on and the flight is up.
  // Raw mouse movement: the pointer just needs to be over the canvas; no
  // locator actionability dance required.
  await page.mouse.move(640, 400);
  await page.mouse.wheel(0, -600);
  await expect(throttle).not.toHaveText('0%');
  // Scrolling back down brings it home again.
  await page.mouse.wheel(0, 600);
  await expect(throttle).toHaveText('0%');
  expect(errors).toEqual([]);
});

test('settings survive a reload', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'SETTINGS' }).click();

  const shadows = page.locator('.setting', { hasText: 'Shadows' }).locator('input[type="checkbox"]');
  await expect(shadows).toBeChecked();
  await shadows.uncheck();

  await page.reload();
  await page.getByRole('button', { name: 'SETTINGS' }).click();
  await expect(page.locator('.setting', { hasText: 'Shadows' }).locator('input[type="checkbox"]')).not.toBeChecked();

  // And the wind choice is a setting like any other: change it, reload, keep it.
  const windSpeed = page.locator('.setting', { hasText: 'Wind speed' }).locator('input[type="range"]');
  await windSpeed.fill('9');
  await page.reload();
  await page.getByRole('button', { name: 'SETTINGS' }).click();
  await expect(page.locator('.setting', { hasText: 'Wind speed' }).locator('input[type="range"]')).toHaveValue('9');
});