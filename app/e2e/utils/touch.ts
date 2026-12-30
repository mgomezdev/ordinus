import type { Page } from '@playwright/test';

const SWIPE_STEPS = 20;
const SWIPE_COUNT = 30;

/** Drags a finger up the page repeatedly, as raw touch events, until well past the end of a long page. */
export async function swipeToEnd(page: Page): Promise<void> {
  const { width, height } = page.viewportSize()!;
  const x = width / 2;
  const from = height * 0.75;
  const to = height * 0.35;
  const cdp = await page.context().newCDPSession(page);

  for (let swipe = 0; swipe < SWIPE_COUNT; swipe++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: from }] });
    for (let step = 1; step <= SWIPE_STEPS; step++) {
      const y = from + ((to - from) * step) / SWIPE_STEPS;
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
}
