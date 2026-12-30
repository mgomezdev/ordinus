import { test, expect, type Page, type Route } from '@playwright/test';
import { SavedConfigsPage } from '../pages/SavedConfigsPage';
import type { ApiLayout } from '@gridfinity/shared';

function makeLayout(overrides: Partial<ApiLayout> = {}): ApiLayout {
  return {
    id: 1,
    userId: 1,
    name: 'My Layout',
    description: null,
    isPublic: false,
    gridX: 4,
    gridY: 4,
    gridResolution: 2,
    thumbnailUrl: null,
    widthMm: 168,
    depthMm: 168,
    spacerHorizontal: 'none',
    spacerVertical: 'none',
    updatedAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

const MOCK_LAYOUT_DETAIL = {
  ...makeLayout(),
  placedItems: [],
  refImagePlacements: [],
};

/**
 * Skip the walkthrough overlay which blocks clicks on first visit.
 * Must be called before page.goto() via addInitScript.
 */
async function skipWalkthrough(page: Page): Promise<void> {
  await page.addInitScript(() => {
    localStorage.setItem('gridfinity-walkthrough-seen', 'true');
  });
}

async function setupLayoutsMock(page: Page, layouts: ApiLayout[]): Promise<void> {
  await page.route('**/api/v1/layouts', async (route: Route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ data: layouts }),
      });
    } else {
      await route.continue();
    }
  });
}

/**
 * Navigate to the workspace, then click the nav tab.
 * Clicking the nav tab uses client-side navigation so React state is preserved.
 */
async function gotoConfigs(page: Page): Promise<void> {
  await page.goto('/');
  const savedConfigsTab = page.locator('.nav-tab', { hasText: 'Saved Configs' });
  await savedConfigsTab.waitFor({ state: 'visible', timeout: 10000 });
  await savedConfigsTab.click();
  await page.waitForURL('**/configs');
}

// ── Tests ──

test('saved configs page is reachable directly with the admin session', async ({ page }) => {
  await skipWalkthrough(page);
  await setupLayoutsMock(page, []);

  await page.goto('/configs');
  await expect(page).toHaveURL(/\/configs$/);
  await expect(page.locator('.nav-tab', { hasText: 'Saved Configs' })).toBeVisible();
});

test('shows list of saved layouts', async ({ page }) => {
  await skipWalkthrough(page);
  await setupLayoutsMock(page, [
    makeLayout({ id: 1, name: 'Layout One' }),
    makeLayout({ id: 2, name: 'Layout Two' }),
  ]);

  const configs = new SavedConfigsPage(page);
  await gotoConfigs(page);
  await configs.waitForLoaded();

  await expect(configs.cards).toHaveCount(2);
  await expect(configs.card('Layout One')).toBeVisible();
  await expect(configs.card('Layout Two')).toBeVisible();
});

test('shows empty state when no layouts exist', async ({ page }) => {
  await skipWalkthrough(page);
  await setupLayoutsMock(page, []);

  const configs = new SavedConfigsPage(page);
  await gotoConfigs(page);
  await configs.waitForLoaded();

  await expect(configs.emptyState).toBeVisible();
  await expect(configs.emptyState).toContainText('No saved layouts');
});

test('edit button loads layout into workspace and navigates to /', async ({ page }) => {
  await skipWalkthrough(page);
  await setupLayoutsMock(page, [makeLayout({ id: 1, name: 'My Layout' })]);

  // Mock the detail fetch for the edit/load flow
  await page.route('**/api/v1/layouts/1', async (route: Route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ data: MOCK_LAYOUT_DETAIL }),
      });
    } else {
      await route.continue();
    }
  });

  const configs = new SavedConfigsPage(page);
  await gotoConfigs(page);
  await configs.waitForLoaded();

  await configs.editButton('My Layout').click();

  // Should navigate back to workspace
  await expect(page).toHaveURL('/');
  // Layout name appears in breadcrumb
  await expect(page.locator('.canvas-breadcrumb-current')).toContainText('My Layout');
});

test('delete button requires confirmation then removes card', async ({ page }) => {
  await skipWalkthrough(page);
  await setupLayoutsMock(page, [makeLayout({ id: 1, name: 'To Delete' })]);

  await page.route('**/api/v1/layouts/1', async (route: Route) => {
    if (route.request().method() === 'DELETE') {
      await route.fulfill({ status: 204 });
    } else {
      await route.continue();
    }
  });

  const configs = new SavedConfigsPage(page);
  await gotoConfigs(page);
  await configs.waitForLoaded();

  // First click shows "Confirm" button, not immediate deletion
  await configs.deleteButton('To Delete').click();
  await expect(configs.confirmDeleteButton('To Delete')).toBeVisible();

  // Override the GET /layouts to return empty list after deletion
  await page.route('**/api/v1/layouts', async (route: Route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data: [] }),
    });
  });
  await configs.confirmDeleteButton('To Delete').click();

  await expect(configs.emptyState).toBeVisible({ timeout: 5000 });
});

test('duplicate button clones layout and shows new card', async ({ page }) => {
  await skipWalkthrough(page);
  let cloned = false;
  await page.route('**/api/v1/layouts', async (route: Route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        data: cloned
          ? [makeLayout({ id: 1, name: 'Original' }), makeLayout({ id: 2, name: 'Copy of Original' })]
          : [makeLayout({ id: 1, name: 'Original' })],
      }),
    });
  });

  await page.route('**/api/v1/layouts/1/clone', async (route: Route) => {
    cloned = true;
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({ data: makeLayout({ id: 2, name: 'Copy of Original' }) }),
    });
  });

  const configs = new SavedConfigsPage(page);
  await gotoConfigs(page);
  await configs.waitForLoaded();

  await configs.duplicateButton('Original').click();

  await expect(configs.card('Copy of Original')).toBeVisible({ timeout: 5000 });
});

test.describe('with more saved layouts than fit on screen', () => {
  const LAYOUT_COUNT = 24;
  const lastLayoutName = `Drawer ${LAYOUT_COUNT}`;

  async function openManyConfigs(page: Page): Promise<SavedConfigsPage> {
    await skipWalkthrough(page);
    await setupLayoutsMock(
      page,
      Array.from({ length: LAYOUT_COUNT }, (_, i) => makeLayout({ id: i + 1, name: `Drawer ${i + 1}` })),
    );
    const configs = new SavedConfigsPage(page);
    await configs.goto();
    await expect(configs.cards).toHaveCount(LAYOUT_COUNT);
    return configs;
  }

  test('mouse wheel scrolls to the last card', async ({ page }) => {
    const configs = await openManyConfigs(page);
    const lastCard = configs.card(lastLayoutName);
    await expect(lastCard).not.toBeInViewport();

    // Near the window edge: the whole page width must scroll, not only the centred column.
    await page.mouse.move(5, 400);
    await page.mouse.wheel(0, 20000);

    await expect(lastCard).toBeInViewport({ ratio: 1 });
  });

  test('desktop width shows several cards per row', async ({ page }) => {
    const configs = await openManyConfigs(page);
    expect(await configs.cardsInFirstRow()).toBeGreaterThanOrEqual(4);
  });

  test('phone width shows one card per row without sideways overflow', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const configs = await openManyConfigs(page);

    expect(await configs.cardsInFirstRow()).toBe(1);
    const box = await configs.cards.first().boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  });
});
