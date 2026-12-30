import { test, expect, type Locator, type Page } from '@playwright/test';
import { GridPage } from '../pages/GridPage';
import { BOMPage } from '../pages/BOMPage';
import { swipeToEnd } from '../utils/touch';

const MIN_TOUCH_TARGET_PX = 44;

/** Items are placed here first: the library panel is collapsed on small screens. */
const DESKTOP_VIEWPORT = { width: 1280, height: 800 };

const VIEWPORTS = [
  { name: 'small phone', width: 360, height: 740 },
  { name: 'phone', width: 390, height: 844 },
  { name: 'phone landscape', width: 844, height: 390 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'tablet landscape', width: 1024, height: 768 },
];

async function expectWithinWidth(page: Page, locator: Locator): Promise<void> {
  const box = (await locator.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
}

for (const { name, width, height } of VIEWPORTS) {
  test.describe(`${name} (${width}x${height})`, () => {
    test.use({ viewport: DESKTOP_VIEWPORT, hasTouch: true, isMobile: true });

    test.beforeEach(async ({ page }) => {
      await page.addInitScript(() => {
        localStorage.setItem('gridfinity-walkthrough-seen', 'true');
        localStorage.removeItem('gridfinity-bom-extras');
      });
      await page.goto('/');
    });

    test('every navigation control is on screen', async ({ page }) => {
      await page.setViewportSize({ width, height });
      const nav = page.locator('.app-nav');
      const controls = nav.locator('a, button, select');
      await expect(nav.getByRole('button', { name: 'Sign out' })).toBeAttached();
      for (const control of await controls.all()) await expectWithinWidth(page, control);
    });

    test('BOM fits the width, does not overlap, and swipes to the end', async ({ page }) => {
      const grid = new GridPage(page);
      const bom = new BOMPage(page);
      await grid.waitForGridReady();
      await grid.placeFirstLibraryItem();
      await bom.goToBOM();
      await bom.addFirstExtra();
      await page.setViewportSize({ width, height });

      const main = page.locator('.order-summary-main');
      const panel = page.locator('.order-summary-panel');
      const mainBox = (await main.boundingBox())!;
      const panelBox = (await panel.boundingBox())!;
      const sideBySide = mainBox.x + mainBox.width <= panelBox.x;
      const stacked = mainBox.y + mainBox.height <= panelBox.y;
      expect(sideBySide || stacked).toBe(true);

      // Table bodies clip, so check each cell against the section, not the page's scroll width.
      const sectionBox = (await page.locator('.bom-section').first().boundingBox())!;
      for (const cell of await page.locator('.order-bom-table td:not(:empty)').all()) {
        const box = (await cell.boundingBox())!;
        expect(box.x + box.width).toBeLessThanOrEqual(sectionBox.x + sectionBox.width);
      }

      for (const label of ['Decrease quantity', 'Increase quantity', /from extras$/]) {
        const box = (await page.getByRole('button', { name: label }).boundingBox())!;
        expect(box.width).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_PX);
        expect(box.height).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_PX);
      }

      await swipeToEnd(page);
      const lowest = stacked ? page.getByRole('button', { name: 'Save & Exit' }) : page.locator('.order-capacity');
      await expect(lowest).toBeInViewport({ ratio: 1 });
    });
  });
}
