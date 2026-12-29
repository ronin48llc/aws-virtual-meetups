'use strict';

const fs = require('fs');
const path = require('path');
const { test, expect } = require('@playwright/test');
const { installMocks } = require('../support/mocks');
const { seedAuth } = require('../support/auth');
const { scheduledEvent } = require('../fixtures/events');

test.describe('Event detail + registration', () => {
  test('an anonymous visitor is prompted to sign in to register', async ({ page }) => {
    await installMocks(page, { byId: { [scheduledEvent.eventId]: scheduledEvent } });
    await page.goto('/#/events/' + scheduledEvent.eventId);

    await expect(page.locator('#event-detail-card h1')).toHaveText(scheduledEvent.title);
    await expect(page.getByRole('button', { name: 'Sign In to Register' })).toBeVisible();
  });

  test('an authenticated attendee can register and sees a confirmation', async ({ page }) => {
    await installMocks(page, { byId: { [scheduledEvent.eventId]: scheduledEvent } });
    await seedAuth(page, { role: 'attendee', email: 'attendee@example.com' });
    await page.goto('/#/events/' + scheduledEvent.eventId);

    const register = page.getByRole('button', { name: 'Register for this Event' });
    await expect(register).toBeVisible();
    await register.click();

    await expect(page.locator('#signup-message')).toContainText('Registered');
  });
});

test.describe('Watching a recording', () => {
  const VIDEO = 'https://media.test.local/recording.webm'; // 40 seconds
  const evt = { ...scheduledEvent, eventId: 'evt-recorded', status: 'ended', hlsPlaybackUrl: VIDEO };
  const vtt = (...lines) => `WEBVTT\n\n${lines.map((text, i) => `00:00:${i + 1}0.000 --> 00:00:${i + 1}8.000\n${text}`).join('\n\n')}\n`;
  const CAPTIONS = {
    original: vtt('Welcome, everyone.', 'Tags like <b> stay as text.'),
    es: vtt('Bienvenidos a todos.', 'Hasta luego.'),
  };

  const watch = async (page, { hash = '', captions = CAPTIONS } = {}) => {
    await installMocks(page, { byId: { [evt.eventId]: evt } });
    const file = fs.readFileSync(path.join(__dirname, '../fixtures/recording.webm'));
    await page.route(VIDEO, (route) => {
      const from = Number(/bytes=(\d+)/.exec(route.request().headers().range || 'bytes=0')[1]);
      return route.fulfill({
        status: 206,
        contentType: 'video/webm',
        headers: { 'accept-ranges': 'bytes', 'content-range': `bytes ${from}-${file.length - 1}/${file.length}` },
        body: file.subarray(from),
      });
    });
    await page.route('**/events/*/captions/*', (route) => {
      const body = captions[route.request().url().split('/').pop()];
      return body ? route.fulfill({ contentType: 'text/vtt', body }) : route.fulfill({ status: 404, body: '' });
    });
    await page.goto(`/#/events/${evt.eventId}${hash}`);
    await page.waitForFunction(() => document.getElementById('recording-player')?.readyState >= 2);
  };
  const time = (page) => page.evaluate(() => document.getElementById('recording-player').currentTime);
  const showing = (page) => page.evaluate(() =>
    Array.from(document.getElementById('recording-player').textTracks, (t) => [t.label, t.mode]));
  const lines = (page) => page.locator('#transcript li');

  test('the transcript lists every line, and a line jumps to its moment', async ({ page }) => {
    await watch(page);
    await expect(lines(page)).toHaveText([/0:10\s*Welcome, everyone\./, /0:20\s*Tags like <b> stay as text\./]);
    expect(await showing(page)).toEqual([['Original', 'hidden']]);

    await page.getByRole('button', { name: /Tags like/ }).click();
    await expect.poll(() => time(page)).toBeGreaterThanOrEqual(20);
    await expect(page.locator('#transcript [aria-current]')).toContainText('Tags like');
  });

  test('choosing a language changes the captions and the transcript', async ({ page }) => {
    await watch(page);
    const menu = page.getByLabel('Captions');
    await menu.selectOption('es');
    await expect(lines(page).first()).toContainText('Bienvenidos a todos.');
    expect(await showing(page)).toEqual([['Spanish', 'showing']]);

    await menu.selectOption('');
    expect(await showing(page)).toEqual([['Spanish', 'hidden']]);
  });

  test('a language that does not load leaves the last one in place', async ({ page }) => {
    await watch(page);
    const menu = page.getByLabel('Captions');
    await menu.selectOption('original');
    await menu.selectOption('fr');
    await expect(menu).toHaveValue('original');
    await expect(lines(page).first()).toContainText('Welcome, everyone.');
    expect(await showing(page)).toEqual([['Original', 'showing']]);
  });

  test('a recording without captions has no menu and no transcript', async ({ page }) => {
    await watch(page, { captions: {} });
    await expect(page.locator('#caption-selector-wrap')).toBeHidden();
    await expect(page.locator('#transcript')).toBeHidden();
  });

  test('a link can open the recording at a moment, and be copied from one', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await watch(page, { hash: '?t=25' });
    await expect.poll(() => time(page)).toBe(25);

    await page.getByRole('button', { name: 'Copy link to this moment' }).click();
    await expect(page.getByRole('button', { name: 'Copied link to 0:25' })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/\/#\/events\/evt-recorded\?t=25$/);
  });

  test('a link past the end starts from the beginning', async ({ page }) => {
    await watch(page, { hash: '?t=9999' });
    expect(await time(page)).toBe(0);
  });

  test('a screenshot saves the frame on screen', async ({ page }) => {
    await watch(page, { hash: '?t=25' });
    await expect.poll(() => time(page)).toBe(25);
    await page.waitForFunction(() => document.getElementById('recording-player').readyState >= 2);

    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Save screenshot' }).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe('screenshot-0-25.png');
    const png = fs.readFileSync(await file.path());
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([160, 90]);
  });
});
