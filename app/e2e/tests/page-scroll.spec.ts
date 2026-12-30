import { test, expect, type Locator, type Page } from '@playwright/test';

// Headless Chromium hides scrollbars by default; these tests are about the one the user drags.
test.use({
  launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] },
  viewport: { width: 1280, height: 500 },
});

const SCROLLBAR_INSET_PX = 5;
const LAYOUT_COUNT = 24;

interface ScrollCase {
  name: string;
  path: string;
  /** The lowest content on the page. */
  last: (page: Page) => Locator;
}

const SCROLL_CASES: ScrollCase[] = [
  { name: 'Saved Configs', path: '/configs', last: (page) => page.locator('.saved-config-card.new-config') },
  { name: 'BOM', path: '/order', last: (page) => page.locator('.order-capacity') },
];

async function openPage(page: Page, path: string): Promise<void> {
  await page.addInitScript(() => localStorage.setItem('gridfinity-walkthrough-seen', 'true'));
  await page.route('**/api/v1/layouts', (route) =>
    route.fulfill({
      json: {
        data: Array.from({ length: LAYOUT_COUNT }, (_, i) => ({
          id: i + 1, userId: 1, name: `Drawer ${i + 1}`, description: null, isPublic: false,
          gridX: 4, gridY: 4, gridResolution: 2, thumbnailUrl: null, widthMm: 168, depthMm: 168,
          spacerHorizontal: 'none', spacerVertical: 'none',
          updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z',
        })),
      },
    }),
  );
  await page.goto(path);
}

for (const { name, path, last } of SCROLL_CASES) {
  test.describe(`${name} page taller than the window`, () => {
    test.beforeEach(async ({ page }) => {
      await openPage(page, path);
      await expect(last(page)).toBeAttached();
      await expect(last(page)).not.toBeInViewport({ ratio: 1 });
    });

    test('dragging the scrollbar at the window edge reaches the end', async ({ page }) => {
      const main = (await page.locator('.app-main').boundingBox())!;
      const x = main.x + main.width - SCROLLBAR_INSET_PX;

      await page.mouse.move(x, main.y + 30);
      await page.mouse.down();
      await page.mouse.move(x, main.y + main.height, { steps: 10 });
      await page.mouse.up();

      await expect(last(page)).toBeInViewport({ ratio: 1 });
    });

    test('mouse wheel near the window edge reaches the end', async ({ page }) => {
      const main = (await page.locator('.app-main').boundingBox())!;
      await page.mouse.move(main.x + SCROLLBAR_INSET_PX, main.y + main.height / 2);
      await page.mouse.wheel(0, 20000);

      await expect(last(page)).toBeInViewport({ ratio: 1 });
    });
  });
}
