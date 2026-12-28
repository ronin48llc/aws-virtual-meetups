'use strict';

const { test, expect } = require('@playwright/test');
const { installMocks, API_BASE, WS_BASE } = require('../support/mocks');
const { seedAuth } = require('../support/auth');
const { installSdkDoubles } = require('../support/sdkDoubles');
const { installSources, seenAt } = require('../support/stage');
const { liveEvent } = require('../fixtures/events');

/**
 * What the presenter SEES on their own stage. The compositor is real; the
 * camera is solid green, the shared screen solid blue and ultrawide, so the
 * rendered pixels say which video is on top and where.
 */

const GREEN = 'green';
const BLUE = 'blue';
const CENTER = [640, 360];
const CAMERA_CORNER = [1104, 614]; // middle of the picture-in-picture, in 1280x720 terms

const videos = (page) => page.locator('#stage-video-container video');
const toggle = (page, what) => page.evaluate((fn) => LiveSession[fn](), what);

test.describe('Presenter view', () => {
  test.beforeEach(async ({ page }) => {
    await installSdkDoubles(page);
    await installSources(page);
    await installMocks(page, { byId: { [liveEvent.eventId]: liveEvent } });
    await page.route(`${API_BASE}/events/*/join`, (route) => route.fulfill({
      json: { role: 'presenter', eventStatus: 'live', stageToken: { token: 'stage-token' } },
    }));
    await seedAuth(page, { role: 'organizer' });
    await page.routeWebSocket(`${WS_BASE}/**`, () => {});
    await page.goto('/#/events/' + liveEvent.eventId + '/live');
    await page.locator('#device-picker-overlay').waitFor();
    await page.evaluate(() => document.getElementById('device-picker-overlay').remove());
  });

  test('sharing with the camera on shows the screen, with the camera in the corner', async ({ page }) => {
    await toggle(page, 'toggleWebcam');
    await expect.poll(() => seenAt(page, CENTER)).toBe(GREEN);

    await toggle(page, 'toggleScreenShare');
    await expect.poll(() => seenAt(page, CENTER)).toBe(BLUE);
    await expect.poll(() => seenAt(page, CAMERA_CORNER)).toBe(GREEN);
    await expect(videos(page)).toHaveCount(1);
    await expect(page.locator('#program-badge')).toBeVisible();

    await toggle(page, 'toggleScreenShare');
    await expect.poll(() => seenAt(page, CENTER)).toBe(GREEN);
    await expect(videos(page)).toHaveCount(1);
  });

  test('turning the camera on during a share does not cover the screen', async ({ page }) => {
    await toggle(page, 'toggleScreenShare');
    await expect.poll(() => seenAt(page, CENTER)).toBe(BLUE);
    await toggle(page, 'toggleWebcam');
    await expect.poll(() => seenAt(page, CAMERA_CORNER)).toBe(GREEN);
    expect(await seenAt(page, CENTER)).toBe(BLUE);
    await expect(videos(page)).toHaveCount(1);
  });

  test('the camera preview covers for the published view while it is gone', async ({ page }) => {
    await toggle(page, 'toggleWebcam');
    await expect(page.locator('#program-badge')).toBeVisible();

    await page.evaluate(() => window.testStage.leave());
    await expect(page.locator('#video-local-preview')).toBeVisible();
    await expect(page.locator('#program-badge')).toHaveCount(0);
    await expect.poll(() => seenAt(page, CENTER)).toBe(GREEN);

    await toggle(page, 'toggleWebcam');
    await expect(videos(page)).toHaveCount(0);
  });
});
