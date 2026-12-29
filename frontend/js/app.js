/**
 * App Module — Client-Side Router & Application Shell
 *
 * Hash-based SPA router with page components for:
 *   /              — Home (landing page)
 *   /sessions      — Home, scrolled to the session list
 *   /host          — Home, scrolled to the hosting section
 *   /events/:id    — Event detail / landing page
 *   /events/:id/waiting — Waiting room
 *   /events/:id/live    — Live session
 *   /manage        — Manage events (authenticated)
 */

const App = (() => {
  const routes = [];
  let currentRoute = null;
  let appContainer = null;

  // Landing page sections with their own address. A plain "#sessions" link
  // can't work here because the hash is the route.
  const HOME_SECTIONS = { '/sessions': 'sessions', '/host': 'host' };

  // Where people who want to host get in touch. The second link opens a new
  // issue with the questions we'd ask anyway already in it.
  const GITHUB_URL = 'https://github.com/ronin48llc/aws-virtual-meetups';
  const HOST_REQUEST_URL = GITHUB_URL + '/issues/new?' + new URLSearchParams({
    title: 'Host a session',
    body: 'User group:\nTopic:\nSpeaker:\nDates that work:\n',
  });

  // --- Route definitions ---

  function defineRoutes() {
    route('/', HomePage);
    route('/sessions', HomePage);
    route('/host', HomePage);
    route('/events/:id', EventDetailPage);
    route('/events/:id/waiting', WaitingRoomPage);
    route('/events/:id/live', LiveSessionPage);
    route('/manage', ManageEventsPage);
    route('/profile', ProfilePage);
  }

  /**
   * Register a route pattern with a page component.
   * @param {string} pattern - URL pattern (supports :param)
   * @param {function} component - Page render function
   */
  function route(pattern, component) {
    const paramNames = [];
    const regexStr = pattern.replace(/:([^/]+)/g, (_, name) => {
      paramNames.push(name);
      return '([^/]+)';
    });
    routes.push({
      pattern,
      regex: new RegExp(`^${regexStr}$`),
      paramNames,
      component,
    });
  }

  /**
   * Match a path against registered routes.
   * @param {string} path
   * @returns {object|null} { component, params }
   */
  function matchRoute(path) {
    for (const r of routes) {
      const match = path.match(r.regex);
      if (match) {
        const params = {};
        r.paramNames.forEach((name, i) => {
          params[name] = match[i + 1];
        });
        return { component: r.component, params };
      }
    }
    return null;
  }

  /**
   * Navigate to a path (updates hash and renders).
   * @param {string} path
   */
  function navigate(path) {
    window.location.hash = '#' + path;
  }

  /**
   * Get the current path from the hash.
   * @returns {string}
   */
  function getCurrentPath() {
    const hash = window.location.hash.slice(1).split('?')[0] || '/';
    return hash.startsWith('/') ? hash : '/' + hash;
  }

  function isHomePath(path) {
    return path === '/' || Object.prototype.hasOwnProperty.call(HOME_SECTIONS, path);
  }

  /**
   * Scroll to the landing page section a path names, or to the top.
   * @param {string} path
   */
  function scrollToRoute(path) {
    const section = isHomePath(path) && document.getElementById(HOME_SECTIONS[path]);
    if (section) {
      section.scrollIntoView();
      // Keyboard and screen reader users continue from the section too.
      section.focus({ preventScroll: true });
    } else {
      window.scrollTo(0, 0);
    }
  }

  /**
   * Render the new route, or only scroll when moving within the landing page.
   */
  function handleRouteChange() {
    const path = getCurrentPath();
    if (isHomePath(path) && currentRoute && isHomePath(currentRoute.path)) {
      currentRoute.path = path;
    } else {
      render();
    }
    scrollToRoute(path);
  }

  /**
   * Render the current route.
   */
  function render() {
    const path = getCurrentPath();

    // Prompt before leaving a live session
    const wasOnLive = currentRoute && currentRoute.path && currentRoute.path.includes('/live');
    const goingToLive = path.includes('/live');

    // Clean up live session when navigating away
    if (typeof LiveSession !== 'undefined' && wasOnLive) {
      LiveSession.disconnect();
    }

    // Clean up anonymous viewer when navigating away
    if (typeof AnonymousViewer !== 'undefined' && wasOnLive) {
      AnonymousViewer.disconnect();
    }

    const matched = matchRoute(path);

    if (matched) {
      currentRoute = { path, ...matched };
      appContainer.innerHTML = matched.component(matched.params);
    } else {
      currentRoute = null;
      appContainer.innerHTML = NotFoundPage();
    }

    updateNavActiveState(path);
  }

  /**
   * Update navigation link active states.
   * @param {string} path
   */
  function updateNavActiveState(path) {
    document.querySelectorAll('.nav__link[data-route]').forEach((link) => {
      const route = link.getAttribute('data-route');
      // Section links share one page, so none of them is "the current page".
      link.classList.toggle('nav__link--active', !isHomePath(route) && path.startsWith(route));
    });

    // Update auth UI
    updateAuthUI();
  }

  function isOrganizer() {
    const user = Auth.isAuthenticated() && Auth.getCurrentUser();
    if (!user || !user.idToken) return false;
    try {
      const claims = JSON.parse(atob(user.idToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
      return claims['custom:role'] === 'organizer';
    } catch (e) {
      return false;
    }
  }

  /**
   * Update the auth section in the nav bar.
   */
  function updateAuthUI() {
    const authContainer = document.getElementById('nav-auth');
    if (!authContainer) return;

    // Show/hide Manage Events nav link based on role
    const manageLink = document.querySelector('[data-route="/manage"]');
    if (manageLink) {
      manageLink.hidden = !isOrganizer();
    }

    if (Auth.isAuthenticated()) {
      const user = Auth.getCurrentUser();
      authContainer.innerHTML = `
        <a href="#/profile" class="nav__link nav__user">${escapeHtml(user.displayName || user.email)}</a>
        <button class="nav__link" data-action="sign-out">Sign out</button>
      `;
    } else {
      authContainer.innerHTML = `
        <button class="nav__link" data-action="show-auth-modal" data-mode="signin">Sign in</button>
        <button class="btn btn--accent" data-action="show-auth-modal" data-mode="signup">Sign up</button>
      `;
    }
  }

  /**
   * Show the auth modal (sign-in or sign-up).
   * @param {string} mode - 'signin' or 'signup'
   */
  function showAuthModal(mode = 'signin') {
    const overlay = document.getElementById('auth-modal-overlay');
    if (!overlay) return;

    overlay.classList.add('modal-overlay--visible');
    renderAuthForm(mode);
  }

  /**
   * Hide the auth modal.
   */
  function hideAuthModal() {
    const overlay = document.getElementById('auth-modal-overlay');
    if (overlay) {
      overlay.classList.remove('modal-overlay--visible');
    }
  }

  /**
   * Render the auth form inside the modal.
   * @param {string} mode
   */
  function renderAuthForm(mode) {
    const modal = document.getElementById('auth-modal');
    if (!modal) return;

    if (mode === 'signup') {
      modal.innerHTML = `
        <h2 class="modal__title">Create an account</h2>
        <div class="modal__error message message--error" id="auth-error" role="alert"></div>
        <form id="auth-form" data-action="signup">
          <div class="form-group">
            <label for="auth-name">Display name</label>
            <input type="text" id="auth-name" class="form-input" placeholder="Your name" required>
          </div>
          <div class="form-group">
            <label for="auth-email">Email</label>
            <input type="email" id="auth-email" class="form-input" placeholder="you@example.com" required>
          </div>
          <div class="form-group">
            <label for="auth-password">Password</label>
            <input type="password" id="auth-password" class="form-input" placeholder="Min 8 characters" required minlength="8">
          </div>
          <div class="form-group">
            <label for="auth-password-confirm">Confirm password</label>
            <input type="password" id="auth-password-confirm" class="form-input" placeholder="Re-enter password" required minlength="8">
          </div>
          <button type="submit" class="btn btn--dark btn--block">Sign up</button>
        </form>
        <div class="modal__toggle">
          Already have an account? <button type="button" class="link" data-action="show-auth-modal" data-mode="signin">Sign in</button>
        </div>
        <div class="modal__toggle">
          <button type="button" class="link" data-action="hide-auth-modal">Cancel</button>
        </div>
      `;
    } else {
      modal.innerHTML = `
        <h2 class="modal__title">Sign in</h2>
        <div class="modal__error message message--error" id="auth-error" role="alert"></div>
        <form id="auth-form" data-action="signin">
          <div class="form-group">
            <label for="auth-email">Email</label>
            <input type="email" id="auth-email" class="form-input" placeholder="you@example.com" required>
          </div>
          <div class="form-group">
            <label for="auth-password">Password</label>
            <input type="password" id="auth-password" class="form-input" placeholder="Your password" required>
          </div>
          <button type="submit" class="btn btn--dark btn--block">Sign in</button>
        </form>
        <div class="modal__toggle">
          <button type="button" class="link" data-action="show-forgot-password">Forgot password?</button>
        </div>
        <div class="modal__toggle">
          Don't have an account? <button type="button" class="link" data-action="show-auth-modal" data-mode="signup">Sign up</button>
        </div>
        <div class="modal__toggle">
          <button type="button" class="link" data-action="hide-auth-modal">Cancel</button>
        </div>
      `;
    }
  }

  /**
   * Handle sign-in form submission.
   */
  async function handleSignIn(event) {
    event.preventDefault();
    const email = document.getElementById('auth-email').value;
    const password = document.getElementById('auth-password').value;
    const errorEl = document.getElementById('auth-error');

    try {
      await Auth.signIn(email, password);
      hideAuthModal();
      render();
    } catch (err) {
      if (errorEl) {
        errorEl.textContent = err.message || 'Sign in failed';
        errorEl.style.display = 'block';
      }
    }
  }

  /**
   * Handle sign-up form submission.
   */
  async function handleSignUp(event) {
    event.preventDefault();
    const name = document.getElementById('auth-name').value;
    const email = document.getElementById('auth-email').value;
    const password = document.getElementById('auth-password').value;
    const passwordConfirm = document.getElementById('auth-password-confirm').value;
    const errorEl = document.getElementById('auth-error');

    // Validate password confirmation
    if (password !== passwordConfirm) {
      if (errorEl) {
        errorEl.textContent = 'Passwords do not match';
        errorEl.style.display = 'block';
      }
      return;
    }

    try {
      await Auth.signUp(email, password, name);
      // Show confirmation message
      const modal = document.getElementById('auth-modal');
      if (modal) {
        modal.innerHTML = `
          <h2 class="modal__title">Check your email</h2>
          <p class="modal__intro">We sent a verification code to <strong>${escapeHtml(email)}</strong>. Enter it below to complete sign-up.</p>
          <div class="modal__error message message--error" id="auth-error" role="alert"></div>
          <form data-action="confirm-signup" data-email="${escapeHtml(email)}">
            <div class="form-group">
              <label for="auth-code">Verification code</label>
              <input type="text" id="auth-code" class="form-input" placeholder="123456" required>
            </div>
            <button type="submit" class="btn btn--dark btn--block">Verify</button>
          </form>
          <div class="modal__toggle">
            <button type="button" class="link" data-action="hide-auth-modal">Cancel</button>
          </div>
        `;
      }
    } catch (err) {
      if (errorEl) {
        errorEl.textContent = err.message || 'Sign up failed';
        errorEl.style.display = 'block';
      }
    }
  }

  /**
   * Handle confirmation code submission.
   */
  async function handleConfirm(event, email) {
    event.preventDefault();
    const code = document.getElementById('auth-code').value;
    const errorEl = document.getElementById('auth-error');

    try {
      await Auth.confirmSignUp(email, code);
      hideAuthModal();
      showAuthModal('signin');
    } catch (err) {
      if (errorEl) {
        errorEl.textContent = err.message || 'Verification failed';
        errorEl.style.display = 'block';
      }
    }
  }

  /**
   * Handle sign-out.
   */
  function handleSignOut() {
    Auth.signOut();
    navigate('/');
    render(); // already on the landing page, the route change won't re-render it
  }

  // --- Page Components ---

  function HomePage() {
    // Load sessions after render
    setTimeout(loadSessions, 0);

    return `
      <div class="landing">
        <section class="hero">
          <div class="hero__copy">
            <h1 class="hero__title">A user group you can attend from the couch</h1>
            <p class="hero__lead">Live sessions hosted by AWS user groups. Real demos, open questions, and no one scans your badge.</p>
            <div class="hero__actions">
              <a class="btn btn--dark" href="#/sessions">See the sessions</a>
              ${isOrganizer() ? '<a class="btn btn--accent" href="#/manage">Create event</a>' : ''}
            </div>
          </div>
          <div class="call" role="img" aria-label="A video call grid with one presenter and several attendees">
            <div class="call__stage">
              <span class="call__quote">“You get to share what you learned a week, not a month, later.”</span>
              <span class="call__source">From the re:Invent re:Cap session</span>
            </div>
            <div class="call__tile call__tile--orange"><svg aria-hidden="true" viewBox="0 0 80 60"><circle cx="40" cy="26" r="13" fill="#1B2533"></circle><path d="M14 60c0-14 12-19 26-19s26 5 26 19z" fill="#1B2533"></path></svg></div>
            <div class="call__tile call__tile--blue"><svg aria-hidden="true" viewBox="0 0 80 60"><path d="M24 44V26c0-20 32-20 32 0v18z" fill="#0B3F73"></path><circle cx="40" cy="28" r="11" fill="#F3F5F8"></circle><path d="M14 60c0-14 12-18 26-18s26 4 26 18z" fill="#0B3F73"></path></svg></div>
            <div class="call__tile call__tile--gray"><svg aria-hidden="true" viewBox="0 0 80 60"><path d="M24 60V30l-3-15 11 7h16l11-7-3 15v30z" fill="#4A5668"></path><circle cx="34" cy="34" r="2.6" fill="#ffffff"></circle><circle cx="46" cy="34" r="2.6" fill="#ffffff"></circle></svg></div>
          </div>
        </section>

        <section class="sessions" id="sessions" tabindex="-1" aria-labelledby="sessions-title">
          <div class="sessions__head">
            <h2 id="sessions-title">Sessions</h2>
            <p id="sessions-note" role="status">Loading sessions…</p>
          </div>
          <input type="search" class="sessions__search" id="session-search" placeholder="Search sessions" aria-label="Search sessions">
          <ul class="sessions__list" id="sessions-list"></ul>
          <button type="button" class="btn btn--dark sessions__more" id="sessions-load-more" hidden>Load more</button>
        </section>

        <section class="popular" id="popular" aria-labelledby="popular-title" hidden>
          <h2 id="popular-title">Popular sessions</h2>
          <ul class="popular__list" id="popular-list"></ul>
        </section>

        <section class="host" id="host" tabindex="-1" aria-labelledby="host-title">
          <h2 id="host-title">Bring your user group</h2>
          <div class="host__copy">
            <p>Registration, event pages, reminders, and the live room are already here: chat, Q&amp;A, raised hands, captions, and a recording afterward. Your group brings the speaker.</p>
            ${isOrganizer()
              ? '<a class="btn btn--dark" href="#/manage">Host a session</a>'
              : `<p>Find <a href="${GITHUB_URL}">our page on GitHub</a> and contact us there.</p>
            <a class="btn btn--dark" href="${escapeHtml(HOST_REQUEST_URL)}">Host a session</a>`}
          </div>
        </section>
      </div>
    `;
  }

  /**
   * Shorten an event description to a list-row summary: as many whole
   * sentences as fit, or a cut at a word when the first one is too long.
   * @param {string} text
   * @param {number} [max]
   * @returns {string}
   */
  function summarize(text, max = 200) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (clean.length <= max) return clean;

    // Descriptions often lose their line breaks ("...later.This edition"),
    // so a capital straight after a lowercase word and a stop ends one too.
    const sentenceEnd = /[.!?]+["'”’)]*(?=\s)|[a-z)][.!?](?=[A-Z])/g;
    let end = 0;
    for (const match of clean.matchAll(sentenceEnd)) {
      const stop = match.index + match[0].length;
      if (stop > max) break;
      end = stop;
    }
    if (end) return clean.slice(0, end);
    return clean.slice(0, clean.lastIndexOf(' ', max)).replace(/[\s,;:–-]+$/, '') + '…';
  }

  /**
   * Where an event sits in the session list: 'live', 'upcoming' or 'past'.
   * A scheduled event whose end time has gone by never ran, so it isn't
   * advertised as upcoming.
   */
  function sessionPhase(evt) {
    if (evt.status === 'live' || evt.status === 'staging') return 'live';
    if (evt.status !== 'scheduled') return 'past';
    return evt.scheduledEnd && new Date(evt.scheduledEnd) < new Date() ? 'past' : 'upcoming';
  }

  /**
   * Live sessions first, then the next one up, then past ones, newest first.
   */
  function sortSessions(events) {
    const rank = { live: 0, upcoming: 1, past: 2 };
    const time = (evt) => new Date(evt.scheduledStart || 0).getTime();
    return events.slice().sort((a, b) => {
      const phase = sessionPhase(a);
      return rank[phase] - rank[sessionPhase(b)] ||
        (phase === 'upcoming' ? time(a) - time(b) : time(b) - time(a));
    });
  }

  function sessionUrl(evt) {
    return '#/events/' + encodeURIComponent(evt.eventId || evt.id);
  }

  /**
   * "Thursday, 5:00 PM EST, 1h 30m", leaving out whatever isn't known.
   */
  function sessionTime(evt) {
    const parts = [];
    if (evt.scheduledStart) {
      parts.push(new Date(evt.scheduledStart).toLocaleString('en-US',
        { weekday: 'long', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }));
    }
    if (evt.durationMinutes) parts.push(formatDurationMinutes(evt.durationMinutes));
    return parts.join(', ');
  }

  function renderSession(evt, showYear) {
    const start = evt.scheduledStart ? new Date(evt.scheduledStart) : null;
    const phase = sessionPhase(evt);

    let date = 'TBD';
    if (start) {
      date = `<time datetime="${escapeHtml(evt.scheduledStart)}">` +
        escapeHtml(start.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })) +
        (showYear ? ` <span class="session__year">${start.getFullYear()}</span>` : '') +
        '</time>';
    }

    let status = '';
    if (phase === 'live') {
      status = `<p class="session__status session__status--live">${evt.status === 'live' ? 'Live now' : 'Starting soon'}</p>`;
    } else if (phase === 'upcoming') {
      status = '<p class="session__status">Upcoming</p>';
    }

    return `
      <li class="session">
        <span class="session__date">${date}</span>
        <div class="session__body">
          ${status}
          <h3 class="session__title"><a href="${sessionUrl(evt)}">${escapeHtml(evt.title || 'Untitled')}</a></h3>
          <p class="session__summary">${escapeHtml(summarize(evt.description))}</p>
          <p class="session__time">${escapeHtml(sessionTime(evt))}</p>
        </div>
      </li>`;
  }

  /**
   * The three sessions with the most sign-ups. Ties keep the API's order,
   * newest first.
   */
  function popularSessions(events) {
    return events.slice().sort((a, b) => (b.signupCount || 0) - (a.signupCount || 0)).slice(0, 3);
  }

  function renderPopularSession(evt) {
    const date = evt.scheduledStart
      ? new Date(evt.scheduledStart).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })
      : 'Date TBD';
    return `
      <li class="popular__item">
        <p class="popular__date">${escapeHtml(date)}</p>
        <h3 class="session__title"><a href="${sessionUrl(evt)}">${escapeHtml(evt.title || 'Untitled')}</a></h3>
        <p>${escapeHtml(summarize(evt.description, 140))}</p>
      </li>`;
  }

  function matchesSearch(evt, term) {
    return !term || `${evt.title || ''} ${evt.description || ''}`.toLowerCase().includes(term);
  }

  /**
   * Fill the landing page's session lists from GET /events. The endpoint is
   * paged, newest first, so "Load more" brings in older sessions. Search
   * covers the sessions loaded so far.
   */
  async function loadSessions() {
    const list = document.getElementById('sessions-list');
    const note = document.getElementById('sessions-note');
    const more = document.getElementById('sessions-load-more');
    const search = document.getElementById('session-search');
    const popular = document.getElementById('popular');
    if (!list) return;

    let events = [];
    let cursor = null;

    function renderLists() {
      const term = search.value.trim().toLowerCase();
      const found = events.filter((e) => matchesSearch(e, term));

      const years = new Set(events.filter((e) => e.scheduledStart).map((e) => new Date(e.scheduledStart).getFullYear()));
      years.add(new Date().getFullYear());
      list.innerHTML = sortSessions(found).map((e) => renderSession(e, years.size > 1)).join('');
      more.hidden = !cursor;

      popular.hidden = found.length === 0;
      document.getElementById('popular-list').innerHTML = popularSessions(found).map(renderPopularSession).join('');

      if (term && found.length === 0) {
        note.hidden = false;
        note.textContent = `No sessions match “${search.value.trim()}”.` + (cursor ? ' Load more to search older ones.' : '');
        return;
      }
      note.hidden = events.some((e) => sessionPhase(e) !== 'past');
      note.innerHTML = Auth.isAuthenticated()
        ? 'Nothing is on the calendar right now. Check back for the next one.'
        : 'Nothing is on the calendar right now. <button type="button" class="sessions__signup" data-action="show-auth-modal" data-mode="signup">Sign up</button> and check back for the next one.';
    }

    async function loadPage() {
      const query = cursor ? '?cursor=' + encodeURIComponent(cursor) : '';
      const res = await fetch((window.API_BASE_URL || '/api') + '/events' + query);
      if (!res.ok) throw new Error('Failed to load sessions');
      const data = await res.json();
      events = events.concat(data.events || []);
      cursor = data.nextCursor;
      renderLists();
    }

    more.addEventListener('click', async () => {
      more.disabled = true;
      more.textContent = 'Loading…';
      try {
        await loadPage();
      } catch (_err) {
        // The button stays, so the click can be repeated.
      }
      more.disabled = false;
      more.textContent = 'Load more';
    });

    try {
      await loadPage();
    } catch (_err) {
      note.textContent = 'The sessions didn’t load. Refresh the page to try again.';
      return;
    }
    search.addEventListener('input', renderLists);

    // The list just pushed the sections below it down the page.
    if (HOME_SECTIONS[getCurrentPath()]) scrollToRoute(getCurrentPath());
  }

  function EventDetailPage(params) {
    // Load event details after render
    setTimeout(function() { loadEventDetail(params.id); }, 0);

    return `
      <div class="event" id="event-detail-card">
        <section class="event__head"><p role="status">Loading event…</p></section>
      </div>
    `;
  }

  /**
   * "Wednesday, December 30, 2026, 5:00 PM EST"
   */
  function longDateTime(iso) {
    return new Date(iso).toLocaleString('en-US', {
      weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
      hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
    });
  }

  /**
   * When an event ends: only the time if it's the day it started.
   */
  function endTime(evt) {
    const end = new Date(evt.scheduledEnd);
    const sameDay = evt.scheduledStart && new Date(evt.scheduledStart).toDateString() === end.toDateString();
    return sameDay
      ? end.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })
      : longDateTime(evt.scheduledEnd);
  }

  /**
   * "3h 20m", or "4d 6h" from two days out.
   */
  function formatCountdown(seconds) {
    const hours = Math.floor(seconds / 3600);
    if (hours >= 48) return Math.floor(hours / 24) + 'd ' + (hours % 24) + 'h';
    return hours + 'h ' + Math.floor((seconds % 3600) / 60) + 'm';
  }

  function eventStatus(evt) {
    if (evt.status === 'cancelled') return '<p class="session__status">Cancelled</p>';
    const phase = sessionPhase(evt);
    if (phase === 'live') {
      return `<p class="session__status session__status--live">${evt.status === 'live' ? 'Live now' : 'Starting soon'}</p>`;
    }
    if (phase === 'upcoming') return '<p class="session__status">Upcoming</p>';
    return evt.status === 'scheduled' ? '' : '<p class="session__status">Ended</p>';
  }

  /**
   * A definition list. Rows whose value is empty are left out.
   */
  function renderPairs(rows, listClass, rowClass) {
    return `<dl class="${listClass}">` + rows.filter((row) => row[1]).map(([label, value]) =>
      `<div class="${rowClass}"><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`).join('') + '</dl>';
  }

  function renderFacts(rows) {
    return renderPairs(rows, 'facts', 'facts__row');
  }

  function renderEventStats(metrics) {
    const rows = [
      ['attendees', String(metrics.totalAttendees || 0)],
      ['questions asked', String(metrics.totalQuestions || 0)],
    ];
    if (typeof metrics.anonymousViewers === 'number') {
      rows.push(['anonymous viewers', String(metrics.anonymousViewers)]);
    }
    if (metrics.durationSeconds) {
      rows.push(['duration', formatDurationMinutes(Math.floor(metrics.durationSeconds / 60)) || '0m']);
    }
    return `
      <section class="event__section">
        <h2>Event stats</h2>
        ${renderPairs(rows, 'stats', 'stats__item')}
      </section>`;
  }

  function renderRegistration(eventId) {
    return `
      <section class="host" aria-labelledby="register-title">
        <h2 id="register-title">Register</h2>
        <div class="host__copy">
          ${Auth.isAuthenticated()
            ? `<div id="signup-message" class="message" role="status" style="display: none;"></div>
          <p>Signed in as ${escapeHtml(Auth.getCurrentUser().email || '')}</p>
          <button class="btn btn--dark" data-action="event-signup" data-event-id="${escapeHtml(eventId)}">Register for this event</button>`
            : `<p>Sign in to register for this event and receive updates.</p>
          <button class="btn btn--dark" data-action="show-auth-modal" data-mode="signin">Sign in to register</button>`}
        </div>
      </section>`;
  }

  function renderRecording(body) {
    return `<section class="event__section event__section--white"><h2>Recording</h2>${body}</section>`;
  }

  /**
   * The recording, for everyone, signed in or not. The caption menu stays
   * hidden until initCaptionSelector() finds that captions exist.
   */
  function renderPlayer() {
    const languages = CAPTION_LANGUAGES.map((lang) => `<option value="${lang.code}">${lang.label}</option>`).join('');
    return renderRecording(`
      <div class="player">
        <video id="recording-player" class="player__video" controls crossorigin="anonymous" playsinline></video>
        <div class="player__tools">
          <div id="caption-selector-wrap" class="player__captions" style="display: none;">
            <label for="caption-language-select">Captions</label>
            <select id="caption-language-select" class="room__select"><option value="">Off</option><option value="original">Original</option>${languages}</select>
          </div>
          <button class="btn btn--sm" data-action="save-screenshot">Save screenshot</button>
          <button class="btn btn--sm" data-action="copy-moment-link">Copy link to this moment</button>
        </div>
      </div>
      <div id="transcript" class="transcript" hidden>
        <h3 id="transcript-title">Transcript</h3>
        <ol id="transcript-lines" class="transcript__lines" tabindex="0" aria-labelledby="transcript-title"></ol>
      </div>`);
  }

  /**
   * The moment an event link points to, in seconds: #/events/<id>?t=90
   */
  function linkedMoment() {
    const seconds = parseInt(new URLSearchParams(window.location.hash.split('?')[1]).get('t'), 10);
    return seconds > 0 ? seconds : 0;
  }

  /** Seconds as 1:05 or 1:02:05. */
  function clockTime(seconds) {
    const s = Math.floor(seconds);
    const two = (n) => String(n).padStart(2, '0');
    const h = Math.floor(s / 3600);
    const m = Math.floor(s / 60) % 60;
    return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
  }

  /**
   * Save the frame on screen as a PNG.
   */
  function saveScreenshot() {
    const video = document.getElementById('recording-player');
    if (!video || !video.videoWidth || video.readyState < 2) return;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d').drawImage(video, 0, 0);
    const name = `screenshot-${clockTime(video.currentTime).replace(/:/g, '-')}.png`;
    canvas.toBlob((blob) => {
      if (!blob) return;
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    }, 'image/png');
  }

  function startPlayer(playbackUrl, eventId) {
    const video = document.getElementById('recording-player');
    if (video && window.Hls && Hls.isSupported()) {
      const hls = new Hls();
      hls.loadSource(playbackUrl);
      hls.attachMedia(video);
    } else if (video) {
      video.src = playbackUrl;
    }
    if (video) {
      const start = linkedMoment();
      video.addEventListener('loadedmetadata', () => {
        if (start > 0 && start < video.duration) video.currentTime = start;
      }, { once: true });
    }
    initCaptionSelector(video, eventId);
  }

  /**
   * Load event details from API and render the detail page.
   */
  async function loadEventDetail(eventId) {
    const container = document.getElementById('event-detail-card');
    if (!container) return;

    try {
      const res = await fetch((window.API_BASE_URL || '/api') + '/events/' + encodeURIComponent(eventId));
      if (!res.ok) throw new Error('Event not found');
      const evt = await res.json();

      const is = (state) => evt.displayMode === state || evt.status === state;
      const joinable = is('live') || is('staging');
      const over = is('ended') || is('cancelled');
      const playbackUrl = evt.hlsPlaybackUrl || evt.recordingUrl;
      const showPlayer = !joinable && is('ended') && evt.recordingStatus !== 'processing' && playbackUrl;

      let note = '';
      let recording = '';
      if (!joinable && is('ended')) {
        if (evt.recordingStatus === 'processing') {
          recording = renderRecording('<p>The recording is still processing. Check back in a few minutes.</p>');
        } else if (playbackUrl) {
          recording = renderPlayer();
        } else {
          note = '<p><strong>This event has ended. A recording may be available shortly.</strong></p>';
        }
      } else if (!joinable && is('cancelled')) {
        note = '<p><strong>This event was cancelled.</strong></p>';
      }

      container.innerHTML = `
        <section class="event__head">
          <div class="event__copy">
            ${eventStatus(evt)}
            <h1>${escapeHtml(evt.title || 'Untitled event')}</h1>
            <p class="event__description">${escapeHtml(evt.description || '')}</p>
            ${note}
            <div class="hero__actions">
              ${joinable ? `<a href="#/events/${escapeHtml(eventId)}/live" class="btn btn--dark">Join live session</a>` : ''}
              <button class="btn btn--outline" data-action="copy-share-link" data-share-url="${escapeHtml(window.location.origin + '/#/events/' + eventId)}">Share link</button>
            </div>
          </div>
          ${renderFacts([
            ['Starts', evt.scheduledStart ? longDateTime(evt.scheduledStart) : 'TBD'],
            ['Ends', evt.scheduledEnd && endTime(evt)],
            ['Duration', formatDurationMinutes(evt.durationMinutes)],
            ['Starts in', !joinable && !over && evt.countdown > 0 && formatCountdown(evt.countdown)],
          ])}
        </section>
        ${recording}
        ${evt.metrics ? renderEventStats(evt.metrics) : ''}
        ${over && !joinable ? '' : renderRegistration(eventId)}
      `;
      if (showPlayer) startPlayer(playbackUrl, eventId);
    } catch (err) {
      container.innerHTML = `
        <div class="notice">
          <h1>This event didn’t load</h1>
          <p>Failed to load event: ${escapeHtml(err.message)}</p>
          <a class="btn btn--dark" href="#/sessions">See the sessions</a>
        </div>`;
    }
  }

  // Supported caption languages for recorded playback.
  // Kept in sync with CAPTION_LANGUAGES in live-session.js (defined locally — app.js does not import from live-session).
  var CAPTION_LANGUAGES = [
    { code: 'en', label: 'English' },
    { code: 'es', label: 'Spanish' },
    { code: 'fr', label: 'French' },
    { code: 'de', label: 'German' },
    { code: 'pt', label: 'Portuguese' },
    { code: 'ja', label: 'Japanese' },
    { code: 'ko', label: 'Korean' },
    { code: 'zh', label: 'Chinese' }
  ];

  /**
   * Load a recording's captions, and list them as a transcript. The track
   * loads hidden, so the transcript is there with captions off. If a language
   * doesn't load, the one before it stays.
   */
  function initCaptionSelector(video, eventId) {
    const wrap = document.getElementById('caption-selector-wrap');
    const select = document.getElementById('caption-language-select');
    if (!video || !wrap || !select) return;

    const captionsBase = `${window.API_BASE_URL || '/api'}/events/${encodeURIComponent(eventId)}/captions/`;
    let current = null;
    let currentLang = '';
    let choice = ''; // the menu's last choice that worked

    function load(lang) {
      const el = document.createElement('track');
      el.kind = 'subtitles';
      if (lang !== 'original') el.srclang = lang;
      el.label = select.querySelector(`option[value="${lang}"]`).textContent;
      el.src = captionsBase + encodeURIComponent(lang);
      el.addEventListener('load', () => {
        // Another choice was made while this one was loading.
        if (select.value && select.value !== lang) { el.remove(); return; }
        if (current) current.remove();
        current = el;
        currentLang = lang;
        wrap.style.display = '';
        showCaptions();
        renderTranscript(el.track, video);
      });
      el.addEventListener('error', () => {
        el.remove();
        if (select.value === lang) select.value = choice;
      });
      video.appendChild(el);
      el.track.mode = 'hidden';
    }

    function showCaptions() {
      choice = select.value;
      current.track.mode = choice ? 'showing' : 'hidden';
    }

    select.addEventListener('change', () => {
      if (select.value && select.value !== currentLang) load(select.value);
      else showCaptions();
    });
    load('original');
  }

  /**
   * List a caption track's lines under the player. Each one jumps to its moment.
   */
  function renderTranscript(track, video) {
    const panel = document.getElementById('transcript');
    const list = document.getElementById('transcript-lines');
    const cues = Array.from(track.cues || []);
    if (!panel || !cues.length) return;

    list.innerHTML = cues.map((cue) => `
      <li><button class="transcript__line" data-action="seek-recording" data-time="${cue.startTime}">
        <span class="transcript__time">${clockTime(cue.startTime)}</span>
        <span>${escapeHtml(cue.text)}</span>
      </button></li>`).join('');
    panel.hidden = false;

    track.addEventListener('cuechange', () => {
      const line = list.children[cues.indexOf(track.activeCues[0])];
      const last = list.querySelector('[aria-current]');
      if (!line) return;
      if (last) last.removeAttribute('aria-current');
      line.firstElementChild.setAttribute('aria-current', 'true');
      // Follow along inside the list, without moving the page.
      if (!video.paused) {
        const above = Math.min(list.clientHeight / 3, list.clientHeight - line.offsetHeight);
        list.scrollTop = line.offsetTop - Math.max(0, above);
      }
    });
  }

  /**
   * Handle event sign-up form submission.
   */
  async function handleEventSignup(formEvent, eventId) {
    if (formEvent && formEvent.preventDefault) formEvent.preventDefault();

    var msgEl = document.getElementById('signup-message');
    var user = Auth.getCurrentUser();
    if (!user) {
      App.showAuthModal('signin');
      return;
    }

    try {
      var apiBase = window.API_BASE_URL || '/api';
      var token = Auth.getIdToken();

      var res = await fetch(apiBase + '/events/' + encodeURIComponent(eventId) + '/signup', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
        // Display name, not email: the sign-up's displayName is what the
        // organizer's attendee list and confirmation email greet them by.
        body: JSON.stringify({ displayName: user.displayName || (user.email || '').split('@')[0], email: user.email }),
      });

      if (res.ok || res.status === 201) {
        if (msgEl) {
          msgEl.style.display = 'block';
          msgEl.classList.remove('message--error');
          msgEl.textContent = 'Registered! You will receive updates about this event.';
        }
        // Hide the register button
        var btn = formEvent && formEvent.target;
        if (btn && btn.tagName === 'BUTTON') btn.style.display = 'none';
      } else {
        var errData = await res.json().catch(function() { return {}; });
        throw new Error(errData.message || 'Registration failed (' + res.status + ')');
      }
    } catch (err) {
      if (msgEl) {
        msgEl.style.display = 'block';
        msgEl.classList.add('message--error');
        msgEl.textContent = err.message || 'Registration failed. Please try again.';
      }
    }
  }

  /**
   * A page that is only a message, with at most one thing to do next.
   */
  function noticePage(title, body) {
    return `<div class="notice"><h1>${title}</h1>${body}</div>`;
  }

  function WaitingRoomPage(params) {
    return noticePage('Waiting room', `
      <p>Event: ${escapeHtml(params.id)}</p>
      <h2 id="countdown">--:--:--</h2>
      <p>The session will begin shortly. You'll be redirected automatically when the presenter starts.</p>
      <div class="message">
        <h3>Did you know?</h3>
        <p>AWS has over 400+ user groups worldwide, connecting cloud enthusiasts in local communities.</p>
      </div>`);
  }

  function LiveSessionPage(params) {
    // Auto-join the live session after render
    setTimeout(function() { joinLiveSession(params.id); }, 0);

    // Use the LiveSession module's renderPage if available
    if (Auth.isAuthenticated() && typeof LiveSession !== 'undefined') {
      return LiveSession.renderPage(params);
    }

    // Guests get a minimal container, which AnonymousViewer fills
    return `
      <div id="live-session-container" class="room">
        <div id="live-session-status" class="room__message">
          <p>Connecting to live session…</p>
        </div>
      </div>
    `;
  }

  /**
   * The event's title for the live room's header, or '' if it can't be read.
   */
  async function fetchEventTitle(eventId) {
    try {
      const res = await fetch((window.API_BASE_URL || '/api') + '/events/' + encodeURIComponent(eventId));
      return res.ok ? (await res.json()).title || '' : '';
    } catch (_err) {
      return '';
    }
  }

  function roomError(message, eventId) {
    return `<div class="room__message"><p>${escapeHtml(message)}</p>` +
      (eventId ? `<button class="btn btn--outline" data-action="navigate" data-path="/events/${escapeHtml(eventId)}">Back to event</button>` : '') +
      '</div>';
  }

  /**
   * Join a live session by calling the join API and initializing IVS.
   * If the user is not authenticated, routes to AnonymousViewer for view-only access.
   */
  async function joinLiveSession(eventId) {
    var statusEl = document.getElementById('live-session-status') || document.getElementById('stage-placeholder');
    var title = fetchEventTitle(eventId);

    if (!Auth.isAuthenticated()) {
      // Route unauthenticated users to anonymous live viewing
      if (typeof AnonymousViewer !== 'undefined' && typeof Fingerprint !== 'undefined') {
        var wsUrl = window.WS_BASE_URL || 'wss://ws.yourdomain.com';
        AnonymousViewer.initLive({ eventId: eventId, wsUrl: wsUrl, title: title });
      } else {
        if (statusEl) statusEl.innerHTML = roomError('Unable to load anonymous viewing module. Please reload the page.');
      }
      return;
    }
    title.then(function(text) {
      var titleEl = document.getElementById('live-session-title');
      if (titleEl && text) titleEl.textContent = text;
    });

    try {
      var apiBase = window.API_BASE_URL || '/api';
      var token = Auth.getIdToken();

      var res = await fetch(apiBase + '/events/' + encodeURIComponent(eventId) + '/join', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
      });

      if (!res.ok) {
        var errData = await res.json().catch(function() { return {}; });
        throw new Error(errData.message || 'Failed to join (' + res.status + ')');
      }

      var joinData = await res.json();

      // If event is in staging and user is not the presenter, show waiting screen
      if (joinData.status === 'waiting') {
        showWaitingScreen(eventId, statusEl);
        return;
      }

      // Determine event status from join response (presenter in staging gets tokens)
      var currentEventStatus = joinData.eventStatus || 'live';

      // Initialize LiveSession with tokens
      if (typeof LiveSession !== 'undefined' && joinData.stageToken) {
        var wsUrl = resolveWsBaseUrl();
        if (!wsUrl) {
          if (statusEl) {
            statusEl.innerHTML = roomError('Live session unavailable: WebSocket endpoint not configured.', eventId);
          }
          return;
        }
        LiveSession.init({
          eventId: eventId,
          participantToken: joinData.stageToken.token,
          chatToken: joinData.chatToken ? joinData.chatToken.token : null,
          role: joinData.role || 'attendee',
          userId: Auth.getCurrentUser().sub || '',
          email: Auth.getCurrentUser().email || '',
          eventStatus: currentEventStatus,
          wsUrl: wsUrl + '?token=' + encodeURIComponent(token) + '&eventId=' + encodeURIComponent(eventId) + '&userId=' + encodeURIComponent(Auth.getCurrentUser().sub || '') + '&role=' + encodeURIComponent(joinData.role || 'attendee') + '&displayName=' + encodeURIComponent(Auth.getCurrentUser().displayName || (Auth.getCurrentUser().email || '').split('@')[0]) + '&email=' + encodeURIComponent(Auth.getCurrentUser().email || ''),
        });
      } else if (statusEl) {
        statusEl.innerHTML = '<p>Connected to session as <strong>' + escapeHtml(joinData.role || 'attendee') + '</strong></p>' +
          '<p>IVS Web Broadcast SDK not loaded. Video streaming requires the SDK to be included.</p>';
      }
    } catch (err) {
      // "Event is not currently live" means the meeting simply hasn't
      // started (or already ended) — that's a waiting room, not an error.
      if (/not currently live/i.test(err.message || '')) {
        var handled = await showNotStartedOrEnded(eventId, statusEl);
        if (handled) return;
      }
      if (statusEl) {
        setRoomStatus('Not connected');
        statusEl.innerHTML = roomError('Failed to join session: ' + err.message, eventId);
      }
    }
  }

  /**
   * A join was rejected because the event isn't live. Look up its actual
   * status: scheduled → waiting room with auto-join; ended → ended notice.
   * @returns {boolean} true when a friendly state was rendered.
   */
  async function showNotStartedOrEnded(eventId, statusEl) {
    try {
      var apiBase = window.API_BASE_URL || '/api';
      var res = await fetch(apiBase + '/events/' + encodeURIComponent(eventId));
      if (!res.ok) return false;
      var evt = await res.json();

      if (evt.status === 'scheduled' || evt.status === 'staging') {
        showWaitingScreen(eventId, statusEl, {
          notStarted: evt.status === 'scheduled',
          scheduledStart: evt.scheduledStart,
        });
        return true;
      }
      if (evt.status === 'ended' || evt.status === 'published' || evt.status === 'cancelled') {
        var container = statusEl || document.getElementById('live-session-status') || document.getElementById('stage-placeholder');
        if (container) {
          setRoomStatus('Ended');
          container.innerHTML = '<div class="room__message">' +
            '<h2>This meeting has ended</h2>' +
            '<p>If a recording is available, you can watch it from the event page.</p>' +
            '<button class="btn btn--accent" data-action="navigate" data-path="/events/' + escapeHtml(eventId) + '">Back to event</button>' +
          '</div>';
        }
        return true;
      }
      return false;
    } catch (e) {
      return false;
    }
  }

  /**
   * The label beside the title in the live room's header.
   */
  function setRoomStatus(text) {
    if (typeof LiveSession !== 'undefined') LiveSession.setStatus(text);
  }

  /**
   * Show a waiting screen for attendees before the session is joinable
   * (event still scheduled, or presenter in the green room).
   * Auto-polls every 5 seconds and joins the moment tokens are issued.
   * @param {Object} [opts] - { notStarted, scheduledStart }
   */
  function showWaitingScreen(eventId, statusEl, opts) {
    opts = opts || {};
    var container = statusEl || document.getElementById('live-session-status') || document.getElementById('stage-placeholder');
    if (container) {
      var heading = opts.notStarted ? 'This meeting hasn\'t started yet' : 'Starting soon...';
      var detail = opts.notStarted
        ? 'You\'ll join automatically as soon as the presenter starts the session.'
        : 'The presenter is setting up. The session will begin shortly.';
      var scheduleLine = '';
      if (opts.notStarted && opts.scheduledStart) {
        try {
          scheduleLine = '<p>Scheduled for ' + escapeHtml(longDateTime(opts.scheduledStart)) + '</p>';
        } catch (e) { /* unparseable date — omit */ }
      }
      setRoomStatus(opts.notStarted ? 'Upcoming' : 'Starting soon');
      container.innerHTML = '<div class="room__message">' +
        '<h2>' + heading + '</h2>' +
        '<p>' + detail + '</p>' +
        scheduleLine +
        '<p class="session__status session__status--live">Waiting for presenter</p>' +
      '</div>';
    }

    // Auto-poll every 5 seconds
    var pollInterval = setInterval(async function() {
      try {
        // Stop polling once the user navigates away and the waiting screen
        // is no longer in the document.
        if (container && !document.body.contains(container)) {
          clearInterval(pollInterval);
          return;
        }
        var apiBase = window.API_BASE_URL || '/api';
        var token = Auth.getIdToken();
        if (!token) {
          clearInterval(pollInterval);
          return;
        }

        var res = await fetch(apiBase + '/events/' + encodeURIComponent(eventId) + '/join', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + token,
          },
        });

        if (!res.ok) return;

        var joinData = await res.json();

        // Still waiting
        if (joinData.status === 'waiting') return;

        // Event is now live — stop polling and initialize session
        clearInterval(pollInterval);

        if (typeof LiveSession !== 'undefined' && joinData.stageToken) {
          var wsUrl = resolveWsBaseUrl();
          if (!wsUrl) {
            // The polling path is fire-and-forget; surface the misconfig in
            // the console (resolveWsBaseUrl already did) and bail this tick.
            return;
          }
          LiveSession.init({
            eventId: eventId,
            participantToken: joinData.stageToken.token,
            chatToken: joinData.chatToken ? joinData.chatToken.token : null,
            role: joinData.role || 'attendee',
            userId: Auth.getCurrentUser().sub || '',
            email: Auth.getCurrentUser().email || '',
            eventStatus: 'live',
            wsUrl: wsUrl + '?token=' + encodeURIComponent(token) + '&eventId=' + encodeURIComponent(eventId) + '&userId=' + encodeURIComponent(Auth.getCurrentUser().sub || '') + '&role=' + encodeURIComponent(joinData.role || 'attendee') + '&displayName=' + encodeURIComponent(Auth.getCurrentUser().displayName || (Auth.getCurrentUser().email || '').split('@')[0]) + '&email=' + encodeURIComponent(Auth.getCurrentUser().email || ''),
          });
        }
      } catch (err) {
        // Silently retry on next interval
      }
    }, 5000);
  }

  function ManageEventsPage() {
    if (!Auth.isAuthenticated()) {
      return noticePage('Manage events', `
        <p>You need to sign in to manage events.</p>
        <button class="btn btn--dark" data-action="show-auth-modal" data-mode="signin">Sign in</button>`);
    }

    // Check if user has organizer role
    var user = Auth.getCurrentUser();
    var token = user && user.idToken;
    var isOrganizer = false;
    if (token) {
      try {
        var payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
        isOrganizer = payload['custom:role'] === 'organizer';
      } catch (e) {}
    }

    if (!isOrganizer) {
      return noticePage('Manage events', `
        <p>Only organizers can manage events. To become one, <a href="${escapeHtml(HOST_REQUEST_URL)}">contact us on GitHub</a>.</p>
        <a href="#/" class="btn btn--dark">Go home</a>`);
    }

    // Use the ManageEvents module if available
    if (typeof ManageEvents !== 'undefined') {
      setTimeout(function() { ManageEvents.init(); }, 0);
      return ManageEvents.renderPage();
    }

    return noticePage('Manage events', '<p>Loading…</p>');
  }

  /**
   * Profile page component (Fix #5).
   */
  function ProfilePage() {
    if (!Auth.isAuthenticated()) {
      return noticePage('Profile', `
        <p>You need to sign in to view your profile.</p>
        <button class="btn btn--dark" data-action="show-auth-modal" data-mode="signin">Sign in</button>`);
    }

    var user = Auth.getCurrentUser();
    var email = user.email || '';
    var displayName = user.displayName || email;
    var role = 'attendee';
    var memberSince = '';

    if (user.idToken) {
      try {
        var payload = JSON.parse(atob(user.idToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
        role = payload['custom:role'] || 'attendee';
        if (payload.auth_time) {
          memberSince = new Date(payload.auth_time * 1000).toLocaleDateString();
        }
      } catch (e) {}
    }

    return `
      <div class="event__head">
        <div class="event__copy">
          <h1>Profile</h1>
          <a href="#/" class="btn btn--outline">Back to events</a>
        </div>
        ${renderFacts([
          ['Display name', displayName],
          ['Email', email],
          ['Role', role.charAt(0).toUpperCase() + role.slice(1)],
          ['Member since', memberSince],
        ])}
      </div>
    `;
  }

  /**
   * Show forgot password form (Fix #6).
   */
  function showForgotPassword() {
    var modal = document.getElementById('auth-modal');
    if (!modal) return;

    modal.innerHTML = `
      <h2 class="modal__title">Reset your password</h2>
      <div class="modal__error message message--error" id="auth-error" role="alert"></div>
      <p class="modal__intro">Enter your email and we'll send you a reset code.</p>
      <form id="auth-form" data-action="forgot-password">
        <div class="form-group">
          <label for="auth-email">Email</label>
          <input type="email" id="auth-email" class="form-input" placeholder="you@example.com" required>
        </div>
        <button type="submit" class="btn btn--dark btn--block">Send reset code</button>
      </form>
      <div class="modal__toggle">
        <button type="button" class="link" data-action="show-auth-modal" data-mode="signin">Back to sign in</button>
      </div>
      <div class="modal__toggle">
        <button type="button" class="link" data-action="hide-auth-modal">Cancel</button>
      </div>
    `;
  }

  /**
   * Handle forgot password form submission (Fix #6).
   */
  async function handleForgotPassword(event) {
    event.preventDefault();
    var email = document.getElementById('auth-email').value;
    var errorEl = document.getElementById('auth-error');

    try {
      await Auth.forgotPassword(email);
      // Show code + new password form
      var modal = document.getElementById('auth-modal');
      if (modal) {
        modal.innerHTML = `
          <h2 class="modal__title">Enter your reset code</h2>
          <div class="modal__error message message--error" id="auth-error" role="alert"></div>
          <p class="modal__intro">Check your email for the verification code.</p>
          <form data-action="reset-password" data-email="${escapeHtml(email)}">
            <div class="form-group">
              <label for="auth-code">Verification code</label>
              <input type="text" id="auth-code" class="form-input" placeholder="123456" required>
            </div>
            <div class="form-group">
              <label for="auth-new-password">New password</label>
              <input type="password" id="auth-new-password" class="form-input" placeholder="Min 8 characters" required minlength="8">
            </div>
            <button type="submit" class="btn btn--dark btn--block">Reset password</button>
          </form>
          <div class="modal__toggle">
            <button type="button" class="link" data-action="hide-auth-modal">Cancel</button>
          </div>
        `;
      }
    } catch (err) {
      if (errorEl) {
        errorEl.textContent = err.message || 'Failed to send reset code';
        errorEl.style.display = 'block';
      }
    }
  }

  /**
   * Handle reset password with code (Fix #6).
   */
  async function handleResetPassword(event, email) {
    event.preventDefault();
    var code = document.getElementById('auth-code').value;
    var newPassword = document.getElementById('auth-new-password').value;
    var errorEl = document.getElementById('auth-error');

    try {
      await Auth.confirmForgotPassword(email, code, newPassword);
      hideAuthModal();
      showAuthModal('signin');
    } catch (err) {
      if (errorEl) {
        errorEl.textContent = err.message || 'Password reset failed';
        errorEl.style.display = 'block';
      }
    }
  }

  function NotFoundPage() {
    return noticePage('404', `
      <p>Page not found.</p>
      <a href="#/" class="btn btn--dark">Go home</a>`);
  }

  // --- Utilities ---

  /**
   * Format duration in minutes as a human-readable string (e.g., "1h 30m").
   * @param {number} minutes - Duration in minutes.
   * @returns {string} Formatted duration string.
   */
  function formatDurationMinutes(minutes) {
    if (!minutes || minutes <= 0) return '';
    var h = Math.floor(minutes / 60);
    var m = minutes % 60;
    if (h > 0 && m > 0) return h + 'h ' + m + 'm';
    if (h > 0) return h + 'h';
    return m + 'm';
  }

  function escapeHtml(str) {
    // Escapes all five HTML/attr-significant chars so the result is safe to
    // interpolate into both element text and attribute contexts (incl.
    // single- or double-quoted data-* attributes).
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * Resolve the WebSocket base URL from runtime config.
   *
   * Issue #125: previously fell back to a hardcoded API Gateway
   * URL belonging to one specific deployment, which coupled
   * every SPA copy to that one deployment's endpoint.
   * window.WS_BASE_URL must be set by config.js (see PR #23
   * scaffolding) before live-session features work.
   *
   * @returns {string|null} The configured WS base URL, or null
   *                        if not configured (caller must bail).
   */
  function resolveWsBaseUrl() {
    if (typeof window !== 'undefined' && window.WS_BASE_URL) {
      return window.WS_BASE_URL;
    }
    console.error('App: WS_BASE_URL is not configured. Live sessions require window.WS_BASE_URL to be set in config.js.');
    return null;
  }

  // --- Delegated event handling ---
  //
  // Rendered HTML carries data-action attributes instead of inline on*
  // handlers so the CloudFront CSP can serve script-src without
  // 'unsafe-inline'. Handler arguments travel as data-* attributes.
  // Action names must stay unique across all modules — every module
  // installs its own document-level listener and ignores unknown actions.

  const CLICK_ACTIONS = {
    'sign-out': function() { handleSignOut(); },
    'show-auth-modal': function(el) { showAuthModal(el.dataset.mode || 'signin'); },
    'hide-auth-modal': function() { hideAuthModal(); },
    'show-forgot-password': function() { showForgotPassword(); },
    'event-signup': function(el, e) { handleEventSignup(e, el.dataset.eventId); },
    'navigate': function(el) { navigate(el.dataset.path); },
    'copy-share-link': function(el) {
      navigator.clipboard.writeText(el.dataset.shareUrl);
      el.textContent = 'Copied!';
    },
    'save-screenshot': saveScreenshot,
    'copy-moment-link': function(el) {
      const seconds = Math.floor(document.getElementById('recording-player').currentTime);
      navigator.clipboard.writeText(`${window.location.origin}/#${getCurrentPath()}?t=${seconds}`);
      el.textContent = `Copied link to ${clockTime(seconds)}`;
    },
    'seek-recording': function(el) {
      const video = document.getElementById('recording-player');
      video.currentTime = Number(el.dataset.time);
      video.play().catch(function() { /* the viewer can press play */ });
    },
  };

  const SUBMIT_ACTIONS = {
    'signin': handleSignIn,
    'signup': handleSignUp,
    'confirm-signup': function(e, form) { handleConfirm(e, form.dataset.email); },
    'forgot-password': handleForgotPassword,
    'reset-password': function(e, form) { handleResetPassword(e, form.dataset.email); },
  };

  function initDelegatedEvents() {
    document.addEventListener('click', function(e) {
      var el = e.target && e.target.closest ? e.target.closest('[data-action]') : null;
      if (!el) return;
      var handler = CLICK_ACTIONS[el.getAttribute('data-action')];
      if (!handler) return;
      e.preventDefault();
      handler(el, e);
    });

    document.addEventListener('submit', function(e) {
      var form = e.target;
      var handler = form && form.getAttribute && SUBMIT_ACTIONS[form.getAttribute('data-action')];
      if (handler) handler(e, form);
    });

    // Following a link to the section already in the address bar changes no
    // hash, so the browser fires nothing.
    document.addEventListener('click', function(e) {
      var link = e.target && e.target.closest ? e.target.closest('a[href^="#/"]') : null;
      if (link && link.getAttribute('href') === window.location.hash && isHomePath(getCurrentPath())) {
        scrollToRoute(getCurrentPath());
      }
    });
  }

  // --- Initialization ---

  function init() {
    appContainer = document.getElementById('app');
    if (!appContainer) {
      console.error('App: #app container not found');
      return;
    }

    defineRoutes();
    initDelegatedEvents();

    // Initialize auth
    Auth.init();

    // Listen for hash changes
    window.addEventListener('hashchange', handleRouteChange);

    // While in a live session, open the landing page links in a NEW TAB instead of
    // routing the current tab away — otherwise an accidental click drops the user
    // out of the webinar. The broader "warn before leaving" UX is tracked in #163.
    document.addEventListener('click', function(e) {
      var link = e.target && e.target.closest && e.target.closest('a.nav__link[data-route]');
      if (!link || !isHomePath(link.dataset.route)) return;
      if (getCurrentPath().includes('/live')) {
        e.preventDefault();
        window.open(link.href, '_blank', 'noopener');
      }
    });

    // Prompt before closing/refreshing the page while in a live session
    window.addEventListener('beforeunload', function(e) {
      var path = getCurrentPath();
      if (path.includes('/live')) {
        e.preventDefault();
        e.returnValue = 'You are in a live session. Are you sure you want to leave?';
        return e.returnValue;
      }
    });

    // Initial render
    render();

    // Listen for auth state changes
    Auth.onAuthStateChange(() => {
      updateAuthUI();
    });
  }

  // Public API
  return {
    init,
    navigate,
    render,
    showAuthModal,
    hideAuthModal,
    handleSignIn,
    handleSignUp,
    handleConfirm,
    handleSignOut,
    handleEventSignup,
    showForgotPassword,
    handleForgotPassword,
    handleResetPassword,
  };
})();

// Boot the app when DOM is ready
document.addEventListener('DOMContentLoaded', () => {
  App.init();
});
