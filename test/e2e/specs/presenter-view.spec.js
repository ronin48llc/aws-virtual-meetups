'use strict';

const { test, expect } = require('@playwright/test');
const { installMocks, API_BASE, WS_BASE } = require('../support/mocks');
const { seedAuth } = require('../support/auth');
const { installSdkDoubles } = require('../support/sdkDoubles');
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

async function installSources(page) {
  await page.addInitScript(() => {
    const solid = (color, w, h) => {
      const canvas = Object.assign(document.createElement('canvas'), { width: w, height: h });
      const ctx = canvas.getContext('2d');
      const draw = () => { ctx.fillStyle = color; ctx.fillRect(0, 0, w, h); };
      draw();
      setInterval(draw, 50); // captureStream only emits frames when drawn to
      return canvas.captureStream(20);
    };
    const media = navigator.mediaDevices;
    const real = media.getUserMedia.bind(media);
    media.getUserMedia = async (c) => (c.video && !c.audio ? solid('rgb(0,200,0)', 640, 480) : real(c));
    media.getDisplayMedia = async () => solid('rgb(0,0,220)', 1920, 800);

    // Like the SDK: reports the local participant's streams, compared by identity.
    let count = 0;
    window.IVSBroadcastClient.LocalStageStream = function (track) { this.mediaStreamTrack = track; };
    window.IVSBroadcastClient.Stage = class {
      constructor(token, strategy) {
        Object.assign(this, { strategy, handlers: {}, streams: [], me: { id: 'me' + (++count), isLocal: true } });
        window.testStage = this;
      }
      on(name, fn) { (this.handlers[name] = this.handlers[name] || []).push(fn); }
      emit(name, ...args) { (this.handlers[name] || []).forEach((fn) => fn(...args)); }
      async join() { this.emit('STAGE_CONNECTION_STATE_CHANGED', 'connected'); this.refreshStrategy(); }
      leave() { this.emit('STAGE_PARTICIPANT_LEFT', this.me); }
      refreshStrategy() {
        const next = this.strategy.stageStreamsToPublish();
        const gone = this.streams.filter((s) => !next.includes(s));
        const added = next.filter((s) => !this.streams.includes(s));
        this.streams = next;
        if (gone.length) this.emit('STAGE_PARTICIPANT_STREAMS_REMOVED', this.me, gone);
        if (added.length) this.emit('STAGE_PARTICIPANT_STREAMS_ADDED', this.me, added);
      }
    };
  });
}

/** Colour the presenter sees at a point of the 1280x720 stage picture. */
async function seenAt(page, [x, y]) {
  const box = await page.locator('#stage-video-container').boundingBox();
  const scale = Math.min(box.width / 1280, box.height / 720);
  const shot = await page.screenshot({
    clip: {
      x: box.x + (box.width - 1280 * scale) / 2 + x * scale,
      y: box.y + (box.height - 720 * scale) / 2 + y * scale,
      width: 2, height: 2,
    },
  });
  return page.evaluate(async (b64) => {
    const image = await createImageBitmap(await (await fetch('data:image/png;base64,' + b64)).blob());
    const ctx = new OffscreenCanvas(2, 2).getContext('2d');
    ctx.drawImage(image, 0, 0);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    if (g > 120 && r < 90 && b < 90) return 'green';
    if (b > 120 && r < 90 && g < 90) return 'blue';
    return `rgb(${r},${g},${b})`;
  }, shot.toString('base64'));
}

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
