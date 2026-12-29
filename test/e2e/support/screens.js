'use strict';

const { installMocks, API_BASE, WS_BASE } = require('./mocks');
const { seedAuth } = require('./auth');
const { installSdkDoubles } = require('./sdkDoubles');
const { homeEvents, hoursFromNow, hoursAgo } = require('../fixtures/events');

/**
 * Every screen besides the home page, in the state a visitor would see it.
 * Each entry has a name and an open(page) that leaves the screen ready to
 * check. Used by specs/screens.spec.js.
 */

const DESCRIPTION = 'We went through the announcements that matter for contact centers and what they change for teams running Amazon Connect today.\n\nBring questions. There is time for them at the end.';

const event = (id, status, extra) => ({
  eventId: id,
  title: 'Amazon Connect: what re:Invent changed',
  description: DESCRIPTION,
  status,
  scheduledStart: status === 'scheduled' ? hoursFromNow(48) : hoursAgo(1),
  scheduledEnd: status === 'scheduled' ? hoursFromNow(49.5) : hoursFromNow(0.5),
  durationMinutes: 90,
  ...extra,
});

const CAPTIONS = `WEBVTT

00:00:01.000 --> 00:00:05.000
Welcome, everyone.

00:01:05.000 --> 00:01:12.000
The big change this year is how contact centers connect to the systems they already run.
`;

const metrics = { totalAttendees: 42, totalQuestions: 11, anonymousViewers: 17, durationSeconds: 5520 };

const EVENTS = {
  scheduled: event('evt-scheduled', 'scheduled', { countdown: 172800 }),
  live: event('evt-live', 'live'),
  ended: event('evt-ended', 'ended', { metrics, hlsPlaybackUrl: 'https://media.test.local/master.m3u8' }),
  processing: event('evt-processing', 'ended', { recordingStatus: 'processing' }),
  noRecording: event('evt-none', 'ended'),
  cancelled: event('evt-cancelled', 'cancelled'),
};
const byId = Object.fromEntries(Object.values(EVENTS).map((e) => [e.eventId, e]));

const SIGNUPS = [
  { email: 'maria.fernandez@example.com', displayName: 'Maria Fernandez', registeredAt: hoursAgo(90), attendedAt: hoursAgo(1) },
  { email: 'dev@example.com', displayName: 'Dev Patel', registeredAt: hoursAgo(50) },
  { email: 'sam@example.com', displayName: 'Sam Okafor', registeredAt: hoursAgo(1), attendedAt: hoursAgo(1), source: 'auto-join' },
];

/** Mocks for one screen. `role` is the signed-in user's role; none means signed out. */
async function setUp(page, { role, events = [], routes = {} } = {}) {
  await installMocks(page, { events, pageSize: 10, byId });
  await page.route('https://media.test.local/**', (route) => route.abort());
  await page.route(`${API_BASE}/events/*/captions/original`, (route) =>
    route.fulfill({ contentType: 'text/vtt', body: CAPTIONS }));
  await page.route(`${API_BASE}/events/*/signups`, (route) => route.fulfill({ json: { signups: SIGNUPS } }));
  for (const [path, response] of Object.entries(routes)) {
    await page.route(`${API_BASE}/events/*/${path}`, (route) => route.fulfill(response));
  }
  if (role) await seedAuth(page, { role, email: 'jordan.lee@example.com' });
}

const go = (page, path) => page.goto('/#' + path);

const eventPage = (evt, role) => async (page) => {
  await setUp(page, { role });
  await go(page, '/events/' + evt.eventId);
  await page.locator('#event-detail-card h1').waitFor();
};

const authModal = (mode, then) => async (page) => {
  await setUp(page);
  await go(page, '/profile');
  await page.locator(`#nav-auth [data-mode="${mode}"]`).click();
  await page.locator('#auth-email').waitFor();
  if (then) await then(page);
};

const manage = (then, events) => async (page) => {
  await setUp(page, {
    role: 'organizer',
    events: events || [EVENTS.live, EVENTS.scheduled, { ...EVENTS.ended, title: 'Lambda patterns that aged well' }],
  });
  await go(page, '/manage');
  await page.locator('#manage-events-list h3').first().waitFor();
  if (then) await then(page);
};

/** The live page, with the signaling socket under the test's control. */
const live = ({ role = 'attendee', eventStatus = 'live', messages = [], picker = false }, then) => async (page) => {
  await installSdkDoubles(page);
  await setUp(page, {
    role: role === 'presenter' ? 'organizer' : 'member',
    routes: { join: { json: { role, eventStatus, stageToken: { token: 'stage-token' } } } },
  });
  let ws;
  await page.routeWebSocket(`${WS_BASE}/**`, (socket) => { ws = socket; ws.onMessage(() => {}); });
  const connected = page.waitForEvent('console', (msg) => msg.text().includes('WebSocket connected'));
  await go(page, '/events/evt-live/live');
  await connected;
  if (role === 'presenter') {
    await page.locator('#device-picker-overlay').waitFor();
    if (!picker) await page.evaluate(() => document.getElementById('device-picker-overlay').remove());
  }
  await page.locator(role === 'presenter' ? '#presenter-dashboard' : '#attendee-controls').waitFor();
  for (const [type, data] of messages) ws.send(JSON.stringify({ type, data }));
  if (then) await then(page);
};

const CHAT = [
  ['GROUP_MESSAGE', { displayName: 'Patrick', senderRole: 'presenter', message: 'Welcome in. Slides are at https://example.com/slides' }],
  ['GROUP_MESSAGE', { displayName: 'Maria Fernandez', senderRole: 'attendee', message: 'Hello from Bogotá!' }],
  ['GROUP_MESSAGE', { displayName: 'Dev Patel', senderRole: 'attendee', message: 'Is the new flow designer available in every region?' }],
  ['TYPING', { userId: 'u9', displayName: 'Sam Okafor' }],
];

const ROOM = [
  ['ATTENDEE_LIST', { attendees: [
    { userId: 'u0', displayName: 'Jordan Lee', email: 'jordan.lee@example.com', role: 'presenter', connectionId: 'c0' },
    { userId: 'u1', displayName: 'Maria Fernandez', email: 'maria.fernandez@example.com', role: 'co-presenter', connectionId: 'c1' },
    { userId: 'u2', displayName: 'Dev Patel', email: 'dev@example.com', role: 'attendee', connectionId: 'c2' },
  ] }],
  ['ANON_LIST', { anonymous: [{ fingerprint: 'a1b2c3d4', label: 'Anon-a1b2c3', joinedAt: hoursAgo(1) }] }],
  ['QUESTION_QUEUE', {
    questions: [{ questionId: 'q1', text: 'Does this work with existing contact flows?', displayName: 'Dev Patel', submittedAt: hoursAgo(1) }],
    answered: [{ questionId: 'q0', text: 'Will this be recorded?', displayName: 'Sam Okafor', submittedAt: hoursAgo(1), answer: 'Yes, on the event page.' }],
  }],
  ['HANDS_LIST', { hands: [{ userId: 'u2', displayName: 'Dev Patel', timestamp: hoursAgo(1) }] }],
  ['BAN_LIST', { bans: [{ userId: 'user-77', reason: 'Spam', timestamp: hoursAgo(1) }] }],
];

const PINNED = ['QUESTION_PINNED', { questionId: 'q1', text: 'Does this work with existing contact flows?', displayName: 'Dev Patel', answer: 'Yes, without changes.' }];
const EXTENDED = ['DURATION_EXTENDED', { newScheduledEnd: hoursFromNow(1.5), additionalMinutes: 15 }];

const dashboardTab = (tab) => live({ role: 'presenter', messages: [...CHAT, ...ROOM] }, async (page) => {
  await page.locator(`#dashboard-tab-${tab}`).click();
  await page.locator(`#dashboard-panel-${tab}`).waitFor();
});

const guest = (joinResponse, then) => async (page) => {
  await installSdkDoubles(page);
  await setUp(page, { routes: { 'join-anonymous': joinResponse } });
  await page.routeWebSocket(`${WS_BASE}/**`, () => {});
  await go(page, '/events/evt-live/live');
  if (then) await then(page);
};
const GUEST_JOINED = { json: { sessionId: 's1', stageToken: 'stage-token' } };

const waiting = (id, joinResponse, text) => async (page) => {
  await setUp(page, { role: 'member', routes: { join: joinResponse } });
  await go(page, `/events/${id}/live`);
  await page.getByText(text).first().waitFor();
};
const NOT_LIVE = { status: 400, json: { message: 'Event is not currently live' } };

const screens = {
  'event, upcoming, signed out': eventPage(EVENTS.scheduled),
  'event, upcoming, registered': async (page) => {
    await eventPage(EVENTS.scheduled, 'member')(page);
    await page.locator('[data-action="event-signup"]').click();
    await page.getByText('Registered!').waitFor();
  },
  'event, live': eventPage(EVENTS.live, 'member'),
  'event, ended with recording': async (page) => {
    await eventPage(EVENTS.ended)(page);
    await page.locator('#transcript').getByText('Welcome, everyone.').waitFor();
  },
  'event, recording processing': eventPage(EVENTS.processing),
  'event, ended without recording': eventPage(EVENTS.noRecording),
  'event, cancelled': eventPage(EVENTS.cancelled),
  'event, not found': async (page) => {
    await setUp(page);
    await go(page, '/events/evt-nope');
    await page.getByText('Event not found').waitFor();
  },

  'sign in': authModal('signin'),
  'sign up': authModal('signup'),
  'verify email': authModal('signup', async (page) => {
    await page.evaluate(() => { Auth.signUp = async () => {}; });
    await page.locator('#auth-name').fill('Jordan Lee');
    await page.locator('#auth-email').fill('jordan.lee@example.com');
    await page.locator('#auth-password').fill('placeholder-1');
    await page.locator('#auth-password-confirm').fill('placeholder-1');
    await page.locator('#auth-form button[type="submit"]').click();
    await page.locator('#auth-code').waitFor();
  }),
  'forgot password': authModal('signin', async (page) => {
    await page.locator('[data-action="show-forgot-password"]').click();
    await page.locator('form[data-action="forgot-password"]').waitFor();
  }),
  'reset password': authModal('signin', async (page) => {
    await page.evaluate(() => { Auth.forgotPassword = async () => {}; });
    await page.locator('[data-action="show-forgot-password"]').click();
    await page.locator('#auth-email').fill('jordan.lee@example.com');
    await page.locator('#auth-form button[type="submit"]').click();
    await page.locator('#auth-new-password').waitFor();
  }),
  'sign in, failed': authModal('signin', async (page) => {
    await page.evaluate(() => { Auth.signIn = async () => { throw new Error('Incorrect username or password.'); }; });
    await page.locator('#auth-email').fill('jordan.lee@example.com');
    await page.locator('#auth-password').fill('placeholder-1');
    await page.locator('#auth-form button[type="submit"]').click();
    await page.locator('#auth-error').waitFor();
  }),

  'manage, signed out': async (page) => { await setUp(page); await go(page, '/manage'); await page.locator('#app h1').waitFor(); },
  'manage, not an organizer': async (page) => { await setUp(page, { role: 'member' }); await go(page, '/manage'); await page.locator('#app h1').waitFor(); },
  'manage, no events': manage(null, []),
  'manage, events': manage(),
  'manage, create form': manage((page) => page.locator('[data-action="show-create-form"]').click()),
  'manage, edit form': manage(async (page) => {
    await page.locator('[data-action="show-edit-form"]').click();
    await page.locator('#edit-event-title').waitFor();
  }),
  'manage, sign-ups': manage(async (page) => {
    await page.locator('[data-action="view-signups"]').first().click();
    await page.locator('#signups-panel table').waitFor();
  }),

  'profile': async (page) => { await setUp(page, { role: 'member' }); await go(page, '/profile'); await page.locator('#app h1').waitFor(); },
  'profile, signed out': async (page) => { await setUp(page); await go(page, '/profile'); await page.locator('#app h1').waitFor(); },
  'page not found': async (page) => { await setUp(page); await go(page, '/nope'); await page.locator('#app h1').waitFor(); },

  'waiting room': async (page) => { await setUp(page, { role: 'member' }); await go(page, '/events/evt-scheduled/waiting'); await page.locator('#countdown').waitFor(); },
  'live, not started': waiting('evt-scheduled', NOT_LIVE, 'started yet'),
  'live, starting soon': waiting('evt-live', { json: { status: 'waiting' } }, 'Starting soon'),
  'live, already ended': waiting('evt-ended', NOT_LIVE, 'This meeting has ended'),

  'live, attendee': live({ messages: [...CHAT, PINNED, EXTENDED] }, async (page) => {
    await page.locator('[data-action="toggle-question-form"]').click();
    await page.locator('#question-input').fill('Does this work with existing contact flows?');
    await page.locator('#question-form button[type="submit"]').click();
    await page.locator('#btn-hand-raise').click();
    await page.evaluate(() => LiveSession.displayCaption && LiveSession.displayCaption('and that is available today'));
  }),
  'live, presenter with attendees': dashboardTab('attendees'),
  'live, presenter with questions': dashboardTab('questions'),
  'live, presenter with hands': dashboardTab('hands'),
  'live, presenter with bans': dashboardTab('bans'),
  'live, attendee details': live({ role: 'presenter', messages: ROOM }, async (page) => {
    await page.locator('.registered-attendee-entry[data-user-id="u2"]').hover();
    await page.locator('#user-profile-popover').getByText('Dev Patel').waitFor();
  }),
  'live, time running out': live({ messages: [
    ['DURATION_EXTENDED', { newScheduledEnd: new Date(Date.now() + 50000).toISOString(), additionalMinutes: 15 }],
    ['FINAL_WARNING', { message: 'Event ending in 1 minute' }],
  ] }, (page) => page.getByText('Event ending in 1 minute').waitFor()),
  'live, green room': live({ role: 'presenter', eventStatus: 'staging' }, (page) => page.locator('#btn-go-live').waitFor()),
  'live, device picker': live({ role: 'presenter', picker: true }),
  'live, direct messages': live({ role: 'presenter', messages: [...ROOM, ['DIRECT_MESSAGE', { displayName: 'Dev Patel', message: 'Can I ask this one privately?' }]] },
    (page) => page.locator('#btn-chat-direct').click()),
  'live, just ended': live({ messages: [['EVENT_ENDED', { hlsPlaybackUrl: 'https://media.test.local/master.m3u8' }]] },
    (page) => page.getByText('This event has ended').waitFor()),

  'guest, live': guest(GUEST_JOINED, (page) => page.locator('#anon-registration-prompt').waitFor()),
  'guest, registering': guest(GUEST_JOINED, async (page) => {
    await page.locator('#anon-prompt-register-btn').click();
    await page.locator('#anon-reg-form').waitFor();
  }),
  'guest, not live yet': guest({ status: 400, json: { message: 'Event is not currently live', eventStatus: 'scheduled' } }, (page) => page.getByText(/not live yet/i).waitFor()),
  'guest, ended': guest({ status: 400, json: { message: 'Event is not currently live', eventStatus: 'ended' } }, (page) => page.getByText(/has ended/i).first().waitFor()),
  'guest, bad link': guest({ status: 404, json: { message: 'Event not found' } }, (page) => page.getByText(/link is invalid/i).waitFor()),
};

module.exports = { screens };
