'use strict';

const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;
const { screens } = require('../support/screens');

/**
 * Every screen, in every state a visitor can reach, on a desktop and on a
 * phone: readable (no serious or critical WCAG 2 A/AA violations) and never
 * wider than the window.
 */
const SIZES = {
  desktop: { width: 1280, height: 860 },
  phone: { width: 390, height: 844 },
};

for (const [size, viewport] of Object.entries(SIZES)) {
  test.describe(`Screens, ${size}`, () => {
    test.use({ viewport });

    for (const [name, open] of Object.entries(screens)) {
      test(name, async ({ page }) => {
        await open(page);

        const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
        const problems = results.violations
          .filter((v) => v.impact === 'serious' || v.impact === 'critical')
          .flatMap((v) => v.nodes.map((node) => `${v.id}: ${node.target.join(' ')}`));
        expect(problems).toEqual([]);

        const overflow = await page.evaluate(() =>
          document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect(overflow, 'pixels wider than the window').toBeLessThanOrEqual(0);
      });
    }
  });
}

test('attendee details are not cut off by the end of the list', async ({ page }) => {
  await screens['live, attendee details'](page);
  const card = await page.locator('#user-profile-popover').boundingBox();
  const list = await page.locator('#dashboard-content').boundingBox();
  expect(card.y).toBeGreaterThanOrEqual(list.y);
  expect(card.y + card.height).toBeLessThanOrEqual(list.y + list.height);
});

test('the time warning does not cover the countdown', async ({ page }) => {
  await screens['live, time running out'](page);
  const alert = await page.getByText('Event ending in 1 minute').boundingBox();
  const countdown = await page.locator('#countdown-timer').boundingBox();
  expect(alert.y + alert.height).toBeLessThanOrEqual(countdown.y);
});
