'use strict';

/**
 * Full event lifecycle across three personas against the REAL environment.
 *
 * Personas share ONE event as it moves scheduled → staging → live → ended,
 * so the steps are a single serial describe. Each `test` is a phase; within
 * a phase the personas act in the order a real event would unfold.
 *
 *   Presenter  — organizer: schedules, runs the green room, goes live,
 *                publishes A/V, moderates, extends, ends, reviews stats.
 *   Attendee   — signed-in member: discovers, RSVPs, waits, auto-joins,
 *                raises a hand, asks a question, chats, plays the recording.
 *   Anonymous  — no account: browses, watches live as a guest.
 *
 * Requirement mapping lives in ../COVERAGE.md.
 */

const { test, expect, chromium } = require('@playwright/test');
const { Actor } = require('../support/actors');
const { loadPersonas } = require('../support/personas');
const { API_URL, LIVE_HOLD_MS, RECORDING_WAIT_MS } = require('../support/env');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Shared across phases.
let browser;
let presenter, attendee, anon;
let personas;
const shared = { eventId: null, recordingUrl: null };

test.describe.configure({ mode: 'serial' });

test.describe('Event lifecycle — presenter / attendee / anonymous', () => {
  test.beforeAll(async () => {
    personas = loadPersonas();
    browser = await chromium.launch();
    // One context per persona = isolated cookies/localStorage, like three
    // real people on three machines.
    presenter = new Actor(await (await browser.newContext()).newPage(), 'presenter');
    attendee = new Actor(await (await browser.newContext()).newPage(), 'attendee');
    // A French browser: captions should reach this guest in French on their own.
    anon = new Actor(await (await browser.newContext({ locale: 'fr-FR' })).newPage(), 'anonymous');
  });

  test.afterAll(async () => {
    await browser.close();
  });

  // ---------------------------------------------------------------------
  // BEFORE THE EVENT
  // ---------------------------------------------------------------------

  test('presenter schedules an event', async () => {
    await presenter.signIn(personas.presenter.email, personas.presenter.password);
    expect(await presenter.isSignedIn()).toBe(true);

    // Create via the real UI (the create form is the surface under test).
    await presenter.goToManage();
    const p = presenter.page;
    await p.waitForFunction(() => document.querySelector('[data-action="show-create-form"]'));
    await p.click('[data-action="show-create-form"]');
    await p.waitForSelector('#event-title');
    await p.fill('#event-title', 'Live E2E — ' + new Date().toISOString());
    await p.fill('#event-description', 'Automated lifecycle verification.');
    // datetime-local: 2 minutes out so we can exercise the waiting room.
    const start = new Date(Date.now() + 2 * 60 * 1000);
    const local = new Date(start.getTime() - start.getTimezoneOffset() * 60000)
      .toISOString().slice(0, 16);
    await p.fill('#event-start-time', local);
    await p.fill('#event-duration', '30');
    await p.click('#form-submit-btn');

    // The new event should appear in the presenter's Manage list. Grab its
    // id from the API (the list is owner-scoped) to drive later phases.
    await sleep(2000);
    const mine = await presenter.api('GET', '/events');
    expect(mine.status).toBe(200);
    const list = Array.isArray(mine.body) ? mine.body : (mine.body.events || []);
    const created = list.find((e) => (e.title || '').startsWith('Live E2E —'));
    expect(created, 'created event should be listed').toBeTruthy();
    shared.eventId = created.eventId || created.id;
    console.log('[live-e2e] eventId=' + shared.eventId);
  });

  test('attendee discovers the event and RSVPs', async () => {
    await attendee.signIn(personas.attendee.email, personas.attendee.password);
    expect(await attendee.isSignedIn()).toBe(true);

    // Discovery: the public event page renders for a scheduled event.
    await attendee.goToEvent(shared.eventId);
    const a = attendee.page;
    await a.waitForSelector('[data-action="event-signup"]', { timeout: 15000 });

    // RSVP via the real button.
    await a.click('[data-action="event-signup"]');
    await a.waitForFunction(() => {
      const el = document.querySelector('#signup-message');
      return el && el.style.display !== 'none';
    }, { timeout: 15000 });

    // Confirm server-side: the attendee is now on the presenter's list.
    const signups = await presenter.api('GET', '/events/' + shared.eventId + '/signups');
    expect(signups.status).toBe(200);
    const emails = (signups.body.signups || []).map((s) => s.email);
    expect(emails).toContain(personas.attendee.email);

    // The public list counts the sign-up, which is what ranks the landing
    // page's popular sessions.
    const listed = await attendee.publicGet('/events');
    expect(listed.body.events.find((e) => e.eventId === shared.eventId).signupCount).toBe(1);
  });

  test('a member cannot make themselves an organizer', async () => {
    // Straight to Cognito with the member's own token, as an attacker would.
    // The role is what every API trusts to decide who can run events.
    const res = await attendee.page.evaluate(async () => {
      const r = await fetch('https://cognito-idp.us-east-1.amazonaws.com/', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-amz-json-1.1',
          'X-Amz-Target': 'AWSCognitoIdentityProviderService.UpdateUserAttributes',
        },
        body: JSON.stringify({
          AccessToken: Auth.getAccessToken(),
          UserAttributes: [{ Name: 'custom:role', Value: 'organizer' }],
        }),
      });
      return { status: r.status, body: await r.text() };
    });
    expect(res.body).toContain('NotAuthorizedException');
    expect(res.status).toBe(400);
  });

  test('anonymous visitor can browse the event page', async () => {
    await anon.goToEvent(shared.eventId);
    const an = anon.page;
    // A guest sees the event and a sign-in-to-register prompt (never a
    // one-click RSVP, and never another user's email).
    await an.waitForSelector('[data-action="show-auth-modal"]', { timeout: 15000 });
    const bodyText = await an.textContent('body');
    expect(bodyText).not.toContain(personas.attendee.email);
    expect(bodyText).not.toContain(personas.presenter.email);
  });

  // ---------------------------------------------------------------------
  // DURING THE EVENT
  // ---------------------------------------------------------------------

  test('attendee in the waiting room auto-joins when the presenter goes live', async () => {
    // Attendee opens the live URL before the event starts → waiting room.
    await attendee.goToLive(shared.eventId);
    await attendee.page.waitForFunction(() => {
      const t = document.body.textContent || '';
      return /hasn.t started|Waiting for presenter|Starting soon/i.test(t);
    }, { timeout: 20000 });

    // Presenter enters the green room (start), then goes live.
    let r = await presenter.api('POST', '/events/' + shared.eventId + '/start');
    expect(r.status).toBe(200);

    // Presenter opens the live page and publishes A/V (fake devices).
    await presenter.goToLive(shared.eventId);
    await sleep(6000);
    await presenter.page.evaluate(async () => {
      await LiveSession.toggleMic();
      await LiveSession.toggleWebcam();
    });
    await sleep(3000);
    const selfView = await presenter.page.evaluate(
      () => document.querySelectorAll('#stage-video-container video').length
    );
    expect(selfView, 'presenter should see own published video').toBeGreaterThan(0);

    const goLive = await presenter.api('POST', '/events/' + shared.eventId + '/go-live');
    expect(goLive.status, 'go-live should succeed: ' + goLive.text).toBe(200);

    // The waiting attendee should transition into the session automatically:
    // the 5s poll issues tokens once the event is live, then LiveSession
    // renders the live UI (which has a #btn-hand-raise control the waiting
    // room never has). Assert on that element, not just the absence of copy
    // — the poll cycle + stage connect can take a couple of cycles.
    await attendee.page.waitForSelector('#btn-hand-raise', { timeout: 45000 });
  });

  test('screen share composites with the webcam into the published stream', async () => {
    const p = presenter.page;
    // Webcam already on from go-live. Start screen share (headless chromium
    // auto-approves via --auto-select-desktop-capture-source).
    await p.evaluate(async () => { await LiveSession.toggleScreenShare(); });
    await sleep(3000);

    // Both sources live → the published video is the 1280x720 composite
    // canvas (screen full-frame + webcam PiP), NOT one source on top of the
    // other. The self-view plays the published track, so its dimensions
    // prove what attendees and the RECORDING receive.
    const mode = await p.evaluate(() => LiveSession.getPublishVideoMode());
    expect(mode).toBe('composite');
    // It must be the ONLY video there: a leftover camera preview on top of it
    // once hid the shared screen from the presenter.
    await p.waitForFunction(() => {
      const vids = Array.from(document.querySelectorAll('#stage-video-container video'));
      return vids.length === 1 && vids[0].videoWidth === 1280 && vids[0].videoHeight === 720;
    }, { timeout: 15000 });

    // The self-view is a labeled PROGRAM monitor (what attendees see).
    await p.waitForSelector('#program-badge', { timeout: 10000 });

    // Stop sharing → back to camera-only, publish still healthy.
    await p.evaluate(async () => { await LiveSession.toggleScreenShare(); });
    await sleep(2000);
    expect(await p.evaluate(() => LiveSession.getPublishVideoMode())).toBe('camera');
    expect(await p.evaluate(() =>
      document.querySelectorAll('#stage-video-container video').length
    )).toBeGreaterThan(0);
  });

  test('attendee selects Spanish and receives a translated live caption', async () => {
    // The attendee opts into Spanish captions. Beyond the local filter, this
    // sends the setCaptionLanguage WS action so the server records the lane
    // on the attendee's connection row; give the write a beat to persist.
    await attendee.page.evaluate(() => LiveSession.setCaptionLanguage('es'));
    await sleep(2000);

    // The presenter broadcasts an English caption line directly. Speech
    // CAPTURE stays out of scope (headless fake audio produces no Web
    // Speech transcript) — what's under test is everything downstream:
    // broadcast → per-lane Amazon Translate → targeted delivery.
    const original = 'Hello everyone, welcome to the session';
    await presenter.page.evaluate(
      (text) => LiveSession.broadcastCaptionToAttendees(text, 'en'),
      original
    );

    // The attendee's caption line renders non-empty AND differs from the
    // English sentence — proving the Spanish lane delivered a translation,
    // not the original feed (a Translate failure falls back to the original
    // text, which this assertion would catch). Generous timeout: real
    // Amazon Translate is in the loop.
    await attendee.page.waitForFunction(
      (orig) => {
        const el = document.getElementById('caption-text');
        const t = el ? (el.textContent || '').trim() : '';
        return t.length > 0 && t !== orig;
      },
      original,
      { timeout: 20000 }
    );
  });

  test('anonymous viewer watches the live session as a guest', async () => {
    await anon.goToLive(shared.eventId);
    // Anonymous live view initializes (fingerprint → join-anonymous →
    // stage subscribe). We assert it reaches a connected/among-viewers
    // state rather than the not-live screen.
    await anon.page.waitForFunction(() => {
      const t = document.body.textContent || '';
      return /Connecting to live|Anonymous|Live/i.test(t) || document.querySelector('video');
    }, { timeout: 30000 });

    // Presenter's dashboard should count an anonymous viewer.
    await sleep(4000);
    const anonCount = await presenter.page.evaluate(() => {
      const el = document.querySelector('#dashboard-anonymous-count');
      return el ? parseInt(el.textContent, 10) : 0;
    });
    expect(anonCount, 'presenter dashboard should show ≥1 anonymous viewer').toBeGreaterThanOrEqual(1);

    // Anonymous captions: the guest touches nothing. Their browser is set to
    // French, so the page asked for the fr lane when it connected. Together with the attendee's Spanish lane from the
    // earlier caption test — still registered on this same session — the
    // next broadcast fans out to TWO translated lanes at once.
    await anon.page.waitForSelector('#anon-caption-language-select', { timeout: 15000 });
    const placeholder = await anon.page.evaluate(() => {
      // Capture the pre-broadcast caption area text (muted placeholder) so
      // the wait below can't be satisfied by it.
      const el = document.getElementById('anon-caption-text');
      return el ? (el.textContent || '').trim() : '';
    });
    expect(await anon.page.locator('#anon-caption-language-select').inputValue()).toBe('fr');

    // The presenter broadcasts an English caption line directly — speech
    // capture stays out of scope here for the same reason as the attendee
    // Spanish test; the anon-specific path under test is broadcast →
    // fr-lane Translate → targeted delivery to an ANONYMOUS connection →
    // render in the guest caption area.
    const original = 'Good afternoon and thank you all for joining today';
    await presenter.page.evaluate(
      (text) => LiveSession.broadcastCaptionToAttendees(text, 'en'),
      original
    );

    // The guest's caption line renders non-empty, differs from the English
    // sentence (the French lane delivered a translation, not the original
    // feed) and differs from the placeholder. Generous timeout: real
    // Amazon Translate is in the loop.
    await anon.page.waitForFunction(
      ({ orig, ph }) => {
        const el = document.getElementById('anon-caption-text');
        const t = el ? (el.textContent || '').trim() : '';
        return t.length > 0 && t !== orig && t !== ph;
      },
      { orig: original, ph: placeholder },
      { timeout: 20000 }
    );
  });

  test('a guest who signs in can watch and chat, but not go on camera', async () => {
    const result = await attendee.page.evaluate(async (eventId) => {
      const post = async (path, body, headers) => {
        const r = await fetch(`${window.API_BASE_URL}/events/${eventId}/${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify(body),
        });
        return { status: r.status, body: await r.json() };
      };
      const fingerprint = await Fingerprint.generate();
      const guest = await post('join-anonymous', { fingerprint });
      return post('upgrade-session', { anonSessionId: guest.body.sessionId, fingerprint }, { Authorization: `Bearer ${Auth.getIdToken()}` });
    }, shared.eventId);
    expect(result.status).toBe(200);
    expect(result.body.capabilities).toEqual({ stage: ['SUBSCRIBE'], chat: ['SEND_MESSAGE'] });
  });

  test('attendee raises a hand and asks a question', async () => {
    const a = attendee.page;
    // Raise hand.
    await a.waitForSelector('#btn-hand-raise', { timeout: 15000 });
    await a.click('#btn-hand-raise');
    // Ask a question.
    await a.click('[data-action="toggle-question-form"]');
    await a.waitForSelector('#question-input');
    await a.fill('#question-input', 'Is this recording verified end to end?');
    await a.click('#question-form button[type="submit"]');

    // Presenter dashboard reflects the hand and the question.
    await sleep(4000);
    const counts = await presenter.page.evaluate(() => ({
      hands: parseInt((document.querySelector('#dashboard-count-hands') || {}).textContent || '0', 10),
      questions: parseInt((document.querySelector('#dashboard-count-questions') || {}).textContent || '0', 10),
    }));
    expect(counts.hands, 'hand should reach presenter').toBeGreaterThanOrEqual(1);
    expect(counts.questions, 'question should reach presenter').toBeGreaterThanOrEqual(1);
  });

  test('attendee group chat reaches the presenter', async () => {
    // Group chat rides the native IVS Chat room both personas joined — a
    // real cross-service round-trip (send via SDK → IVS → deliver to the
    // other participant's message listener), not our WebSocket.
    const marker = 'e2e-chat-' + Date.now();
    const a = attendee.page;
    await a.waitForSelector('#chat-input', { timeout: 15000 });
    await a.fill('#chat-input', marker);
    await a.locator('#chat-form').dispatchEvent('submit');

    // The presenter's chat pane should show the attendee's message.
    await presenter.page.waitForFunction(
      (m) => {
        const el = document.getElementById('chat-messages');
        return el && el.textContent.includes(m);
      },
      marker,
      { timeout: 20000 }
    );
  });

  test('promoting the attendee changes only their role, not everyone\'s', async () => {
    // Regression guard for two ROLE_CHANGED bugs: the handler read the wrong
    // field (role vs newRole) so promotion never applied, and it lacked a
    // self-target check so a broadcast role change could hit every recipient.
    const attendeeSub = await attendee.page.evaluate(
      () => JSON.parse(atob(Auth.getIdToken().split('.')[1])).sub
    );

    await presenter.page.evaluate(() => LiveSession.switchDashboardTab('attendees'));
    const promoteBtn = presenter.page.locator(
      `[data-action="promote-user"][data-user-id="${attendeeSub}"]`
    );
    await promoteBtn.waitFor({ timeout: 15000 });
    await promoteBtn.dispatchEvent('click');

    // The promoted attendee becomes co-presenter…
    await attendee.page.waitForFunction(
      () => LiveSession.getRole && LiveSession.getRole() === 'co-presenter',
      { timeout: 30000 }
    );
    // …and the presenter stays a presenter (the self-target guard prevents
    // a broadcast role change from affecting non-targeted recipients).
    const presenterRole = await presenter.page.evaluate(() => LiveSession.getRole());
    expect(presenterRole).toBe('presenter');
    // Co-presenter *publishing* is verified in the next test.
  });

  test('promoted co-presenter can actually publish audio and video', async () => {
    // The prior test left the attendee as co-presenter. Promotion delivers a
    // PUBLISH-capable IVS token to that user alone, so publishing now works
    // end-to-end: the split A/V controls render, the co-presenter sees a
    // self-view, AND the presenter (a separate IVS participant) subscribes to
    // the newly published stream. If the publish token were never minted or
    // never delivered, IVS would reject the publish and the presenter would
    // see no new stream.
    const a = attendee.page;

    // The A/V publish controls (#btn-mic lives in #publish-controls) render
    // for a co-presenter; a plain attendee never has this button.
    await a.waitForSelector('#btn-mic', { timeout: 30000 });

    // Let the promotion-triggered stage re-join (leave + rejoin with the
    // publish token) settle before capturing tracks.
    await sleep(4000);

    // Baseline: streams the presenter renders before the co-presenter
    // publishes. Nobody else is publishing (anon + attendee were subscribers).
    const beforeCount = await presenter.page.evaluate(
      () => document.querySelectorAll('#stage-video-container video').length
    );

    // Co-presenter turns on mic + webcam (fake devices). getUserMedia +
    // publish only reaches IVS if the token carries PUBLISH capability.
    await a.evaluate(async () => {
      await LiveSession.toggleMic();
      await LiveSession.toggleWebcam();
    });

    // The co-presenter captures their own webcam — their program view only
    // renders when getUserMedia + publish succeed.
    await a.waitForSelector('#stage-video-container video[data-program]', { timeout: 20000 });

    // The presenter subscribes to the co-presenter's new stream — a real IVS
    // round-trip that only happens when the publish token is accepted.
    await presenter.page.waitForFunction(
      (before) => document.querySelectorAll('#stage-video-container video').length > before,
      beforeCount,
      { timeout: 45000 }
    );

    // Both people are visible, side by side, for the presenter and the guest.
    // The presenter's role reaches the guest through the IVS token.
    for (const viewer of [presenter, anon]) {
      await viewer.page.waitForFunction(() => {
        const boxes = Array.from(document.querySelectorAll('.stage-tiles video'), (v) => v.getBoundingClientRect());
        const main = document.querySelector('.stage-tiles__presenter');
        const covered = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
        return boxes.length === 2 && !covered(boxes[0], boxes[1]) &&
          !!main && boxes.every((b) => b.width <= main.getBoundingClientRect().width);
      }, { timeout: 30000 });
    }
  });

  test('presenter bans then unbans the attendee', async () => {
    const attendeeSub = await attendee.page.evaluate(
      () => JSON.parse(atob(Auth.getIdToken().split('.')[1])).sub
    );

    // Ban from the attendee row (auto-accepts the confirm dialog via the
    // Actor's dialog handler). Server-side: a BAN#<sub> record appears.
    await presenter.page.evaluate(() => LiveSession.switchDashboardTab('attendees'));
    const banBtn = presenter.page.locator(
      `[data-action="ban-user"][data-user-id="${attendeeSub}"]`
    );
    await banBtn.waitFor({ timeout: 15000 });
    await banBtn.dispatchEvent('click');

    // The ban WS write and a Bans-tab listBans query race if fired back to
    // back (observed: listBans returned count 0 before the ban persisted).
    // Give the write a beat, then open the Bans tab (fires a fresh
    // listBans) and re-fire it each poll until the ban shows.
    await sleep(3000);
    await presenter.page.waitForFunction(
      (sub) => {
        LiveSession.switchDashboardTab('bans'); // re-query each poll
        const p = document.getElementById('dashboard-panel-bans');
        return p && p.textContent.includes(sub);
      },
      attendeeSub,
      { timeout: 15000, polling: 2000 }
    );

    // Unban — the ban record is removed and the row leaves the Bans list.
    const unbanBtn = presenter.page.locator(
      `[data-action="unban-user"][data-user-id="${attendeeSub}"]`
    );
    await unbanBtn.dispatchEvent('click');
    await presenter.page.waitForFunction(
      (sub) => {
        const p = document.getElementById('dashboard-panel-bans');
        return p && !p.textContent.includes(sub);
      },
      attendeeSub,
      { timeout: 15000 }
    );
  });

  test('presenter restricts questions, global-mutes audio, and sends a group announcement', async () => {
    const a = attendee.page;
    const attendeeSub = await a.evaluate(
      () => JSON.parse(atob(Auth.getIdToken().split('.')[1])).sub
    );

    // The ban's kick flow deleted the attendee's CONNECTION ROW but never
    // closed the socket (the kick path has no API Gateway DeleteConnection),
    // and the client ignores the USER_KICKED type it was sent (it only
    // handles KICKED) — so after unban the attendee is a broadcast zombie:
    // targeted sends to the old connectionId still land, but broadcast()
    // fans out via the EventConnections GSI where the row no longer exists,
    // and no client-side reconnect ever fires. The moderation flows below
    // need BOTH delivery paths, so the attendee rejoins the live page for a
    // clean connection row (this also drops the co-presenter grant, which
    // lived on the deleted row). Capture the dashboard's current connection
    // ids FIRST: the pre-ban row never got an ATTENDEE_LEFT, so it lingers
    // and the restrict click must target the FRESH row, not the dead one.
    // Row detection is ROLE-AGNOSTIC ([data-user-id] with any action): the
    // rejoined user comes back as co-presenter, whose row renders Demote
    // instead of the attendee-only moderation buttons.
    const connIdsForUser = (sub) => Array.from(document.querySelectorAll(
      '[data-user-id="' + sub + '"][data-connection-id]'
    )).map((b) => b.dataset.connectionId);
    const staleConnIds = await presenter.page.evaluate(connIdsForUser, attendeeSub);

    // Waits until the attendee's dashboard row carries a connectionId not
    // in `known`, and returns that id. PULL-based: the ATTENDEE_JOINED push
    // is unreliable across a rejoin — the OLD socket's $disconnect can
    // broadcast ATTENDEE_LEFT after the new join, and its handler removes
    // rows BY USERID, wiping the fresh entry — so each attempt re-requests
    // the authoritative list (getAttendeeList rebuilds from live connection
    // rows, where the old row is already gone).
    const waitForFreshAttendeeConn = async (known) => {
      for (let attempt = 0; attempt < 8; attempt++) {
        await presenter.page.evaluate(() => LiveSession.requestDashboardState());
        try {
          const handle = await presenter.page.waitForFunction(
            ({ sub, stale }) => {
              const btns = Array.from(document.querySelectorAll(
                '[data-user-id="' + sub + '"][data-connection-id]'
              ));
              return btns.map((b) => b.dataset.connectionId)
                .find((id) => stale.indexOf(id) === -1) || false;
            },
            { sub: attendeeSub, stale: known },
            { timeout: 5000, polling: 500 }
          );
          return await handle.jsonValue();
        } catch (e) { /* list not fresh yet — re-pull */ }
      }
      throw new Error('attendee never reappeared with a fresh connectionId');
    };

    // The co-presenter grant SURVIVES a rejoin (it is per-user, not
    // connection-row state), and demoting AFTER the rejoin churns the fresh
    // connection (the demote flow leaves/rejoins the stage, killing the
    // conn id this test just captured). So demote the ZOMBIE row FIRST —
    // targeted sends still reach zombie sockets, and the per-user demotion
    // persists — and only then reload, so the fresh page boots as a plain
    // attendee with one stable socket.
    await presenter.page.evaluate(() => LiveSession.switchDashboardTab('attendees'));
    await presenter.page.evaluate((sub) => {
      const btn = document.querySelector(
        '[data-action="demote-user"][data-user-id="' + sub + '"]'
      );
      if (btn) btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    }, attendeeSub);
    await sleep(2000);

    // goToLive is a SAME-HASH navigation here (the attendee is already on
    // the live URL), which does NOT reload an SPA page — reload() is what
    // actually boots a fresh client with a fresh WebSocket $connect.
    await attendee.goToLive(shared.eventId);
    await a.reload({ waitUntil: 'domcontentloaded' });
    await a.waitForSelector('#btn-hand-raise', { timeout: 45000 });
    const freshConnId = await waitForFreshAttendeeConn(staleConnIds);
    // The fresh row is attendee-role, so it renders the moderation buttons.
    await presenter.page.waitForSelector(
      `[data-action="restrict-user-questions"][data-connection-id="${freshConnId}"]`,
      { timeout: 30000 }
    );

    // (a) Restrict questions. The targeted QUESTIONS_RESTRICTED goes to the
    // attendee's connection only, and their handler's entire reaction is a
    // role="alert" notification — the form is NOT disabled, enforcement is
    // server-side — so assert the notification…
    await presenter.page.locator(
      `[data-action="restrict-user-questions"][data-connection-id="${freshConnId}"]`
    ).dispatchEvent('click');
    await a.waitForFunction(() =>
      Array.from(document.querySelectorAll('[role="alert"]')).some((n) =>
        /question submission has been restricted/i.test(n.textContent || '')),
      { timeout: 20000 }
    );

    // …then prove enforcement. Notifications self-remove after 5s; let the
    // ack expire first so the rejection below can't be satisfied by it.
    await a.waitForFunction(() =>
      !Array.from(document.querySelectorAll('[role="alert"]')).some((n) =>
        /question submission has been restricted/i.test(n.textContent || '')),
      { timeout: 15000 }
    );
    await a.click('[data-action="toggle-question-form"]');
    await a.waitForSelector('#question-input');
    await a.fill('#question-input', 'Should bounce — questions are restricted');
    await a.click('#question-form button[type="submit"]');
    // The server rejects the submit and answers the SENDER with another
    // QUESTIONS_RESTRICTED instead of queueing the question.
    await a.waitForFunction(() =>
      Array.from(document.querySelectorAll('[role="alert"]')).some((n) =>
        /question submission has been restricted/i.test(n.textContent || '')),
      { timeout: 20000 }
    );

    // (b) Global audio mute — a broadcast to ALL connections. The attendee
    // republished nothing after the rejoin, so their handler's stopMic() is
    // an invisible no-op (no #btn-mic without publish controls); what the
    // handler observably does on this client is the force-mute
    // notification, so assert THAT. The presenter's toggle flips only on
    // the server's echo (never optimistically), which proves the round trip
    // reached the presenter too.
    await presenter.page.locator('#btn-global-mute-audio').dispatchEvent('click');
    await a.waitForFunction(() =>
      Array.from(document.querySelectorAll('[role="alert"]')).some((n) =>
        /muted audio for all attendees/i.test(n.textContent || '')),
      { timeout: 20000 }
    );
    await presenter.page.waitForFunction(() => {
      const b = document.getElementById('btn-global-mute-audio');
      return b && b.textContent.indexOf('Unmute all audio') !== -1;
    }, { timeout: 15000 });

    // (c) Group announcement — sendGroupMessage (sender identity derived
    // server-side from the connection record; the body carries only the
    // text) broadcasts GROUP_MESSAGE to ALL, rendered in every chat pane
    // as '<name> (Announcement)'.
    // Assert on the PRESENTER's chat pane: same broadcast, same rendering
    // path, and the presenter page has zero connection churn (broadcast
    // delivery to the attendee is already proven by the GLOBAL_AUDIO_MUTE
    // notification in step (b)).
    const marker = 'e2e-announce-' + Date.now();
    await presenter.page.fill('#dashboard-broadcast-input', marker);
    await presenter.page.locator('#dashboard-broadcast-form').dispatchEvent('submit');
    await presenter.page.waitForFunction(
      (m) => {
        const el = document.getElementById('chat-messages');
        return !!el && el.textContent.indexOf(m) !== -1
          && el.textContent.indexOf('(Announcement)') !== -1;
      },
      marker,
      { timeout: 20000 }
    );

    // --- Restore state for the extend / end-session tests that follow ---

    // Lift the global mute (second toggle → enabled:false broadcast; wait
    // on the echo-synced button text again).
    await presenter.page.locator('#btn-global-mute-audio').dispatchEvent('click');
    await presenter.page.waitForFunction(() => {
      const b = document.getElementById('btn-global-mute-audio');
      return b && b.textContent.indexOf('Unmute all audio') === -1;
    }, { timeout: 15000 });

    // Re-enable questions. There is no unrestrict wire action — the
    // questionsRestricted flag lives on the attendee's connection row and
    // dies with it — so rejoin once more for a clean row, then prove
    // questions flow again: this submit must REACH the presenter's queue.
    await attendee.goToLive(shared.eventId);
    await a.reload({ waitUntil: 'domcontentloaded' }); // same-hash: reload boots the fresh client
    await a.waitForSelector('#btn-hand-raise', { timeout: 45000 });
    await waitForFreshAttendeeConn(staleConnIds.concat([freshConnId]));
    await sleep(2000);

    const qBefore = await presenter.page.evaluate(() =>
      parseInt((document.querySelector('#dashboard-count-questions') || {}).textContent || '0', 10)
    );
    await a.click('[data-action="toggle-question-form"]');
    await a.waitForSelector('#question-input');
    await a.fill('#question-input', 'Did the rejoin re-enable question submission?');
    await a.click('#question-form button[type="submit"]');
    await presenter.page.waitForFunction(
      (before) => {
        const el = document.querySelector('#dashboard-count-questions');
        return !!el && parseInt(el.textContent, 10) > before;
      },
      qBefore,
      { timeout: 20000 }
    );
  });

  test('presenter extends the event duration', async () => {
    const before = await presenter.publicGet('/events/' + shared.eventId);
    // The extend control sits in the presenter toolbar, which the published
    // self-view video overlaps in a headless viewport. A forced click lands
    // on whatever pixel is on top (the video), so it never reaches the
    // button. dispatchEvent delivers straight to the element and bubbles to
    // the document-level [data-action] delegation — exercising the real
    // handler → API → persisted scheduledEnd path without pixel geometry.
    await presenter.page.locator('[data-action="extend-duration"][data-minutes="15"]')
      .dispatchEvent('click');
    await sleep(3000);
    const after = await presenter.publicGet('/events/' + shared.eventId);
    // scheduledEnd moves later (both personas also get a DURATION_EXTENDED
    // notification, but the persisted end time is the durable check).
    expect(new Date(after.body.scheduledEnd).getTime())
      .toBeGreaterThan(new Date(before.body.scheduledEnd).getTime());
  });

  test('presenter holds live long enough for IVS to record, then ends the session', async () => {
    console.log(`[live-e2e] holding live ${Math.round(LIVE_HOLD_MS / 1000)}s for recording`);
    await sleep(LIVE_HOLD_MS);

    // End Session via the real button (same toolbar overlap → dispatchEvent).
    await presenter.page.locator('[data-action="end-session"]').dispatchEvent('click');

    // Presenter UI clears to the ended state (the stuck-"Ending…" fix).
    await presenter.page.waitForFunction(() => {
      const t = document.body.textContent || '';
      return /has ended|Thanks for joining/i.test(t);
    }, { timeout: 20000 });

    // Server-side: event is ended.
    await sleep(2000);
    const evt = await presenter.publicGet('/events/' + shared.eventId);
    expect(evt.body.status).toBe('ended');
  });

  // ---------------------------------------------------------------------
  // AFTER THE EVENT
  // ---------------------------------------------------------------------

  test('recording becomes available and plays back', async () => {
    // The event API returns recordingStatus 'processing' until IVS finishes
    // writing the manifest, then a verified recordingUrl.
    const deadline = Date.now() + RECORDING_WAIT_MS;
    let url = null;
    while (Date.now() < deadline) {
      const evt = await attendee.publicGet('/events/' + shared.eventId);
      if (evt.body && evt.body.recordingUrl) { url = evt.body.recordingUrl; break; }
      console.log('[live-e2e] recording ' + ((evt.body && evt.body.recordingStatus) || 'pending') + ' — waiting');
      await sleep(15000);
    }
    expect(url, 'recording URL should be exposed after processing').toBeTruthy();
    shared.recordingUrl = url;

    // The manifest is real, valid HLS, served over the recordings CDN.
    const manifest = await attendee.page.evaluate(async (u) => {
      const res = await fetch(u);
      return { status: res.status, text: await res.text() };
    }, url);
    expect(manifest.status).toBe(200);
    expect(manifest.text).toContain('#EXTM3U');

    // The event page shows a player (not the processing message).
    await attendee.goToEvent(shared.eventId);
    await attendee.page.waitForSelector('#recording-player, video', { timeout: 15000 });

    // Playback captions: the live caption broadcast persisted segment rows,
    // and the public captions endpoint serves them as WebVTT per language
    // (translating + caching to S3 on first request). Both the original
    // track and the Spanish lane must be real VTT.
    const vtts = await attendee.page.evaluate(async ({ api, id }) => {
      const get = async (lang) => {
        const res = await fetch(api + '/events/' + id + '/captions/' + lang);
        return { status: res.status, text: await res.text() };
      };
      return { original: await get('original'), es: await get('es') };
    }, { api: API_URL, id: shared.eventId });
    expect(vtts.original.status, 'original VTT: ' + vtts.original.text.slice(0, 120)).toBe(200);
    expect(vtts.original.text.startsWith('WEBVTT')).toBe(true);
    expect(vtts.es.status, 'es VTT: ' + vtts.es.text.slice(0, 120)).toBe(200);
    expect(vtts.es.text.startsWith('WEBVTT')).toBe(true);

    // And the player itself shows them: the site's CSP once blocked the
    // caption file while the fetches above passed.
    await attendee.page.locator('#transcript li').first().waitFor({ timeout: 15000 });
    await attendee.page.selectOption('#caption-language-select', 'es');
    await attendee.page.waitForFunction(() => {
      const [track] = document.getElementById('recording-player').textTracks;
      return track.label === 'Spanish' && track.mode === 'showing' && track.cues.length > 0;
    }, null, { timeout: 15000 });
  });

  test('presenter reviews sign-up stats and attendance', async () => {
    await presenter.goToManage();
    const p = presenter.page;
    await p.waitForSelector(`[data-action="view-signups"][data-event-id="${shared.eventId}"]`, { timeout: 15000 });
    // The live session tears down its body-appended device-picker overlay on
    // disconnect (navigating away from /live), so nothing lingers over Manage —
    // a normal click reaches the button.
    await p.locator(`[data-action="view-signups"][data-event-id="${shared.eventId}"]`)
      .click();

    // Stats strip renders with the show-rate metrics.
    await p.waitForFunction(() => {
      const t = document.body.textContent || '';
      return /RSVP show rate/i.test(t) && /Pre-registered/i.test(t);
    }, { timeout: 15000 });

    // The attendee RSVP'd AND joined → counts as attended. Verify from the
    // authoritative API rather than scraping the exact rendered number.
    const signups = await presenter.api('GET', '/events/' + shared.eventId + '/signups');
    const attendeeRecord = (signups.body.signups || []).find((s) => s.email === personas.attendee.email);
    expect(attendeeRecord, 'attendee should be on the list').toBeTruthy();
    expect(attendeeRecord.attendedAt, 'attendee who joined should be marked attended').toBeTruthy();

    // Engagement metrics: the stop path computed the summary, including the
    // count of DISTINCT anonymous fingerprints with a live session. The
    // anonymous persona watched the live session earlier in the suite, so
    // the persisted METRICS item must have caught it — a 0 or a missing
    // field here means the stop-time anon count regressed.
    const evt = await presenter.publicGet('/events/' + shared.eventId);
    expect(evt.status).toBe(200);
    const metrics = (evt.body && evt.body.metrics) || {};
    expect(typeof metrics.anonymousViewers, 'metrics.anonymousViewers should be a number').toBe('number');
    expect(metrics.anonymousViewers, 'anonymous persona watched live → counted at stop')
      .toBeGreaterThanOrEqual(1);
  });
});
