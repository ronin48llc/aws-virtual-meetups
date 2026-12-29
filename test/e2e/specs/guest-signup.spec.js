'use strict';

const { test, expect } = require('@playwright/test');
const { installMocks, API_BASE, WS_BASE } = require('../support/mocks');
const { makeJwt } = require('../support/auth');
const { installSdkDoubles } = require('../support/sdkDoubles');
const { liveEvent } = require('../fixtures/events');

/**
 * Someone watching without an account signs up partway through, and lands in
 * the full live room: chat, questions and hand raising, with nothing left over
 * from the watch-only page.
 */
const guest = '#anonymous-viewer-container';
const idToken = makeJwt({ sub: 'user-9', email: 'new@example.com', exp: Math.floor(Date.now() / 1000) + 3600 });

async function watchAsGuest(page, { upgradeStatus = 200 } = {}) {
  const seen = { upgrade: null, sockets: [], actions: [] };
  await installSdkDoubles(page);
  await installMocks(page, { byId: { [liveEvent.eventId]: liveEvent } });
  await page.route(`${API_BASE}/events/*/join-anonymous`, (route) => route.fulfill({
    json: { sessionId: 'guest-session', stageToken: 'guest-stage-token' },
  }));
  await page.route(`${API_BASE}/events/*/upgrade-session`, (route) => {
    seen.upgrade = { body: route.request().postDataJSON(), auth: route.request().headers().authorization };
    return route.fulfill({ status: upgradeStatus, json: { message: 'Invalid or expired anonymous session' } });
  });
  await page.route(`${API_BASE}/events/*/join`, (route) => route.fulfill({
    json: { role: 'attendee', eventStatus: 'live', stageToken: { token: 'stage-token' }, chatToken: { token: 'chat-token' } },
  }));
  await page.routeWebSocket(`${WS_BASE}/**`, (ws) => {
    seen.sockets.push(ws.url().includes('anonymous=true') ? 'guest' : 'member');
    ws.onMessage((raw) => seen.actions.push(JSON.parse(raw).action));
  });
  await page.goto('/#/events/' + liveEvent.eventId + '/live');
  await expect(page.locator(guest)).toBeVisible();
  await page.evaluate((token) => {
    /* global Auth */
    // A chat room that echoes what is sent, as the real one does. Set once the
    // page is up, because the page's own chat loader replaces window.IVSChat.
    window.IVSChat = {
      SendMessageRequest: function (content) { this.content = content; },
      ChatRoom: function () {
        const on = {};
        this.addListener = (name, fn) => { on[name] = fn; };
        this.connect = () => on.connect();
        this.disconnect = () => {};
        this.sendMessage = async (r) => on.message({ content: r.content, sender: { attributes: { displayName: 'New Person' } } });
      },
    };
    // Cognito is off the network here; signing in leaves what the real one does.
    Auth.signUp = async () => {};
    Auth.confirmSignUp = async () => {};
    Auth.signIn = async (email) => {
      localStorage.setItem('meetup_id_token', token);
      localStorage.setItem('meetup_access_token', token);
      localStorage.setItem('meetup_user', JSON.stringify({ email, displayName: 'New Person', sub: 'user-9', idToken: token, accessToken: token }));
    };
  }, idToken);
  return seen;
}

async function signUp(page) {
  // The button on the page, so the pop-up prompt is still open.
  await page.getByRole('button', { name: 'Register to participate' }).click();
  await page.locator('#anon-reg-name').fill('New Person');
  await page.locator('#anon-reg-email').fill('new@example.com');
  await page.locator('#anon-reg-password').fill('Passw0rd!');
  await page.locator('#anon-reg-password-confirm').fill('Passw0rd!');
  await page.locator('#anon-reg-submit-btn').click();
  await page.locator('#anon-reg-code').fill('123456');
  await page.locator('#anon-reg-verify-btn').click();
}

test.describe('A guest signs up during a live session', () => {
  test('they get chat, questions and hand raising without leaving', async ({ page }) => {
    const seen = await watchAsGuest(page);
    await signUp(page);

    await page.locator('#chat-input').fill('Hello from a new member');
    await page.locator('#chat-form button[type="submit"]').click();
    await expect(page.locator('#chat-messages')).toContainText('Hello from a new member');
    await page.locator('#btn-hand-raise').click();
    await expect.poll(() => seen.actions).toContain('raiseHand');
    await expect(page.locator('#btn-show-question-form')).toBeVisible();

    await expect(page.locator(guest)).toHaveCount(0);
    await expect(page.locator('#anon-registration-prompt, #anon-registration-overlay')).toHaveCount(0);
    expect(seen.upgrade.body.anonSessionId).toBe('guest-session');
    expect(seen.upgrade.auth).toBe(`Bearer ${idToken}`);
  });

  test('their guest connection is closed and stays closed', async ({ page }) => {
    const seen = await watchAsGuest(page);
    await signUp(page);
    await expect(page.locator('#btn-hand-raise')).toBeVisible();
    await expect.poll(() => seen.sockets).toEqual(['guest', 'member']);
    await page.waitForTimeout(1500); // a dropped connection retries after 1 second
    expect(seen.sockets).toEqual(['guest', 'member']);
  });

  test('they still get in when the guest session has expired', async ({ page }) => {
    const seen = await watchAsGuest(page, { upgradeStatus: 400 });
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await signUp(page);
    await expect(page.locator('#chat-input')).toBeVisible();
    await expect(page.locator('#live-session-title')).toBeInViewport();
    expect(seen.upgrade).not.toBeNull();
  });
});
