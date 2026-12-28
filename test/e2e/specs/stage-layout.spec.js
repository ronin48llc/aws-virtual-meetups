'use strict';

const { test, expect } = require('@playwright/test');
const { installMocks, API_BASE, WS_BASE } = require('../support/mocks');
const { seedAuth } = require('../support/auth');
const { installSdkDoubles } = require('../support/sdkDoubles');
const { installSources, colorAt } = require('../support/stage');
const { liveEvent } = require('../fixtures/events');

/**
 * Several people on stage: everyone is visible, nobody covers anybody, and
 * the presenter gets the large spot. Blue is the presenter, red and green
 * are co-presenters.
 */
const COLORS = { blue: 'rgb(0,0,220)', red: 'rgb(220,0,0)', green: 'rgb(0,200,0)' };

async function open(page, role) {
  await installSdkDoubles(page);
  await installSources(page);
  await installMocks(page, { byId: { [liveEvent.eventId]: liveEvent } });
  const stageToken = role === 'guest' ? 'stage-token' : { token: 'stage-token' };
  await page.route(`${API_BASE}/events/*/join*`, (route) => route.fulfill({
    json: { role, eventStatus: 'live', status: 'live', sessionId: 'guest-session', stageToken },
  }));
  if (role !== 'guest') await seedAuth(page, { role: 'member' });
  await page.routeWebSocket(`${WS_BASE}/**`, () => {});
  await page.goto('/#/events/' + liveEvent.eventId + '/live');
  await page.waitForFunction(() => !!window.testStage);
  if (role === 'presenter') {
    await page.locator('#device-picker-overlay').waitFor();
    await page.evaluate(() => document.getElementById('device-picker-overlay').remove());
  }
}

const joins = (page, id, role, color) =>
  page.evaluate((args) => window.testStage.remoteJoins(...args), [id, role, COLORS[color]]);

/** The colour in the middle of each video as seen on screen, largest first, with its box. */
async function tiles(page) {
  const boxes = await page.locator('[id$="stage-video-container"] video').evaluateAll((els) =>
    els.map((el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }));
  boxes.sort((a, b) => b.w * b.h - a.w * a.h || a.x - b.x || a.y - b.y);
  for (const b of boxes) b.color = await colorAt(page, b.x + b.w / 2, b.y + b.h / 2);
  return boxes;
}
const colors = async (page) => (await tiles(page)).map((t) => t.color);
const overlap = (a, b) => a.x < b.x + b.w - 1 && b.x < a.x + a.w - 1 && a.y < b.y + b.h - 1 && b.y < a.y + a.h - 1;

test.describe('Several people on stage', () => {
  for (const role of ['attendee', 'guest']) {
    test(`a ${role} sees the presenter large and the co-presenter beside them`, async ({ page }) => {
      await open(page, role);
      await joins(page, 'co', 'co-presenter', 'red'); // joining first must not win the large spot
      await joins(page, 'host', 'presenter', 'blue');
      await expect.poll(() => colors(page)).toEqual(['blue', 'red']);
      const [host, co] = await tiles(page);
      expect(overlap(host, co)).toBe(false);
      expect(host.w).toBeGreaterThan(co.w * 2);

      await page.evaluate(() => window.testStage.remoteLeaves('co'));
      await expect.poll(() => colors(page)).toEqual(['blue']);
      expect((await tiles(page))[0].w).toBeGreaterThan(host.w);
    });

    test(`a ${role} keeps the picture when only someone's audio changes`, async ({ page }) => {
      await open(page, role);
      await joins(page, 'host', 'presenter', 'blue');
      await expect.poll(() => colors(page)).toEqual(['blue']);
      await page.evaluate(() => window.testStage.remoteSwapsAudio('host'));
      expect(await colors(page)).toEqual(['blue']);
    });
  }

  test('the presenter keeps their own view large when co-presenters turn cameras on', async ({ page }) => {
    await open(page, 'presenter');
    await page.evaluate(() => LiveSession.toggleScreenShare());
    await joins(page, 'co1', 'co-presenter', 'red');
    await joins(page, 'co2', 'co-presenter', 'green');
    await expect.poll(() => colors(page)).toEqual(['blue', 'red', 'green']);
    const [me, one, two] = await tiles(page);
    expect([overlap(me, one), overlap(me, two), overlap(one, two)]).toEqual([false, false, false]);
  });

  test('without the presenter on camera, co-presenters share the stage equally', async ({ page }) => {
    await open(page, 'attendee');
    await joins(page, 'co1', 'co-presenter', 'red');
    await joins(page, 'co2', 'co-presenter', 'green');
    await expect.poll(() => colors(page)).toEqual(['red', 'green']);
    const [one, two] = await tiles(page);
    expect(overlap(one, two)).toBe(false);
    expect(Math.abs(one.w - two.w)).toBeLessThan(2);
  });

  test('on a phone the co-presenter sits under the presenter', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, 'attendee');
    await joins(page, 'host', 'presenter', 'blue');
    await joins(page, 'co', 'co-presenter', 'red');
    await expect.poll(() => colors(page)).toEqual(['blue', 'red']);
    const [host, co] = await tiles(page);
    expect(co.y).toBeGreaterThanOrEqual(host.y + host.h - 1);
    expect(host.w).toBeGreaterThan(300);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
  });
});
