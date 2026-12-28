/**
 * Event Management Module — Organizer CRUD UI
 *
 * Provides the event management interface for authenticated organizers:
 * - Create, edit, delete events
 * - Event list showing organizer's events
 * - Start/stop event controls
 * - Sign-up list viewer
 *
 * Validates: Requirements 14.1, 14.2, 14.3, 18.1, 18.2, 18.3
 */

const ManageEvents = (() => {
  'use strict';

  // --- State ---
  let events = [];
  let currentEventId = null;
  let isLoading = false;

  // --- Configuration ---
  var API_BASE = window.API_BASE_URL || '/api';

  // --- Page Rendering ---

  /**
   * Render the manage events page.
   * Req 18.1: Require authentication before allowing Event management.
   * @returns {string} HTML string
   */
  function renderPage() {
    if (!Auth.isAuthenticated()) {
      return _renderUnauthenticated();
    }
    return _renderManagePage();
  }

  /**
   * Initialize the manage page after DOM insertion.
   * Loads the organizer's events from the API.
   */
  function init() {
    if (!Auth.isAuthenticated()) return;
    loadEvents();
  }

  // --- Event CRUD ---

  /**
   * Load all events for the current organizer.
   */
  async function loadEvents() {
    isLoading = true;
    _renderEventList();

    try {
      var response = await _apiRequest('GET', '/events?mine=true');
      events = response.events || response || [];
      isLoading = false;
      _renderEventList();
    } catch (err) {
      isLoading = false;
      events = [];
      _renderEventList(window.I18n.t('errors.event.loadFailed', { detail: err.message || window.I18n.t('errors.unknown') }));
    }
  }

  /**
   * Create a new event.
   * Req 14.1: Generate unique URL and store metadata.
   * Req 14.3: Reject if scheduled start time is in the past.
   * @param {Event} formEvent - Form submit event
   */
  async function createEvent(formEvent) {
    formEvent.preventDefault();

    var title = document.getElementById('event-title');
    var description = document.getElementById('event-description');
    var startTime = document.getElementById('event-start-time');

    if (!title || !description || !startTime) return;

    var titleVal = title.value.trim();
    var descVal = description.value.trim();
    var startVal = startTime.value;

    // Validate required fields
    if (!titleVal || !startVal) {
      _showFormError('Title and start time are required.');
      return;
    }

    // Req 14.3: Reject if start time is in the past
    var startDate = new Date(startVal);
    if (startDate <= new Date()) {
      _showFormError('Scheduled start time must be in the future.');
      return;
    }

    _setFormLoading(true);

    try {
      var payload = {
        title: titleVal,
        description: descVal,
        scheduledStart: startDate.toISOString()
      };

      // Include optional durationMinutes if provided
      var durationInput = document.getElementById('event-duration');
      if (durationInput && durationInput.value.trim() !== '') {
        var durationVal = parseInt(durationInput.value, 10);
        if (!isNaN(durationVal) && durationVal >= 1 && durationVal <= 480) {
          payload.durationMinutes = durationVal;
        }
      }

      await _apiRequest('POST', '/events', payload);
      _setFormLoading(false);
      _hideCreateForm();
      await loadEvents();
      _showNotification('Event created successfully.');
    } catch (err) {
      _setFormLoading(false);
      _showFormError(err.message || window.I18n.t('errors.event.createFailed'));
    }
  }

  /**
   * Edit an existing event.
   * Req 18.2: Update metadata and retain existing URL.
   * @param {Event} formEvent - Form submit event
   */
  async function editEvent(formEvent) {
    formEvent.preventDefault();

    if (!currentEventId) return;

    var title = document.getElementById('edit-event-title');
    var description = document.getElementById('edit-event-description');
    var startTime = document.getElementById('edit-event-start-time');

    if (!title || !startTime) return;

    var titleVal = title.value.trim();
    var descVal = description ? description.value.trim() : '';
    var startVal = startTime.value;

    if (!titleVal || !startVal) {
      _showFormError('Title and start time are required.');
      return;
    }

    _setFormLoading(true);

    try {
      var payload = {
        title: titleVal,
        description: descVal,
        scheduledStart: new Date(startVal).toISOString()
      };

      // Include optional durationMinutes if provided
      var editDurationInput = document.getElementById('edit-event-duration');
      if (editDurationInput && editDurationInput.value.trim() !== '') {
        var editDurationVal = parseInt(editDurationInput.value, 10);
        if (!isNaN(editDurationVal) && editDurationVal >= 1 && editDurationVal <= 480) {
          payload.durationMinutes = editDurationVal;
        }
      }

      await _apiRequest('PUT', '/events/' + currentEventId, payload);
      _setFormLoading(false);
      _hideEditForm();
      currentEventId = null;
      await loadEvents();
      _showNotification('Event updated successfully.');
    } catch (err) {
      _setFormLoading(false);
      _showFormError(err.message || window.I18n.t('errors.event.updateFailed'));
    }
  }

  /**
   * Delete an event.
   * Req 18.3: Remove from public listing and display cancellation notice.
   * @param {string} eventIdToDelete - Event ID to delete
   */
  async function deleteEvent(eventIdToDelete) {
    if (!eventIdToDelete) return;

    var confirmed = confirm('Are you sure you want to delete this event? This action cannot be undone.');
    if (!confirmed) return;

    try {
      await _apiRequest('DELETE', '/events/' + eventIdToDelete);
      await loadEvents();
      _showNotification('Event deleted.');
    } catch (err) {
      _showNotification(window.I18n.t('errors.event.deleteFailed', { detail: err.message || window.I18n.t('errors.unknown') }));
    }
  }

  // --- Start/Stop Event Controls ---

  /**
   * Start a live event session (enter Green Room).
   * @param {string} id - Event ID to start
   */
  async function startEvent(id) {
    if (!id) return;

    try {
      await _apiRequest('POST', '/events/' + id + '/start');
      _showNotification('Entering Green Room. Set up your devices before going live.');
      // Redirect presenter to the live session page (green room)
      window.location.hash = '#/events/' + id + '/live';
    } catch (err) {
      _showNotification(window.I18n.t('errors.event.startFailed', { detail: err.message || window.I18n.t('errors.unknown') }));
    }
  }

  /**
   * Stop/end a live event session.
   * @param {string} id - Event ID to stop
   */
  async function stopEvent(id) {
    if (!id) return;

    var confirmed = confirm('Are you sure you want to end this event? This will disconnect all attendees.');
    if (!confirmed) return;

    try {
      await _apiRequest('POST', '/events/' + id + '/stop');
      await loadEvents();
      _showNotification('Event ended.');
    } catch (err) {
      _showNotification(window.I18n.t('errors.event.stopFailed', { detail: err.message || window.I18n.t('errors.unknown') }));
    }
  }

  // --- Sign-Up List Viewer ---

  /**
   * View the sign-up list for an event.
   * @param {string} id - Event ID
   */
  async function viewSignups(id) {
    if (!id) return;

    var container = document.getElementById('signups-panel');
    if (!container) return;

    container.style.display = 'block';
    container.innerHTML = '<p>Loading sign-ups…</p>';

    try {
      // Page through the whole list — stats need every record, and the
      // endpoint caps pages (its count is per-page by design, see #56).
      var signups = [];
      var cursor = null;
      do {
        var path = '/events/' + id + '/signups' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : '');
        var response = await _apiRequest('GET', path);
        signups = signups.concat(response.signups || []);
        cursor = response.nextCursor || null;
      } while (cursor);
      _renderSignupList(container, signups, id);
      container.scrollIntoView();
    } catch (err) {
      container.innerHTML = '<p class="message message--error">' + _escapeHtml(window.I18n.t('errors.event.signupsLoadFailed', { detail: err.message || window.I18n.t('errors.unknown') })) + '</p>';
    }
  }

  /**
   * Close the sign-up list panel.
   */
  function closeSignups() {
    var container = document.getElementById('signups-panel');
    if (container) {
      container.style.display = 'none';
      container.innerHTML = '';
    }
  }

  // --- UI Form Controls ---

  /**
   * Show the create event form.
   */
  function showCreateForm() {
    var form = document.getElementById('create-event-form');
    if (form) {
      form.style.display = 'block';
    }
  }

  /**
   * Show the edit form for a specific event.
   * @param {string} id - Event ID to edit
   */
  function showEditForm(id) {
    var evt = events.find(function(e) { return e.eventId === id || e.id === id; });
    if (!evt) return;

    currentEventId = id;
    var container = document.getElementById('edit-event-form');
    if (!container) return;

    var startTimeLocal = '';
    if (evt.scheduledStart) {
      var d = new Date(evt.scheduledStart);
      // Convert UTC to local for datetime-local input (which has no timezone)
      var localISO = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
      startTimeLocal = localISO;
    }

    var durationVal = evt.durationMinutes || '';

    container.innerHTML = '<form data-action="edit-event">' +
      '<h2>Edit event</h2>' +
      '<div class="form-group">' +
        '<label for="edit-event-title">Title</label>' +
        '<input type="text" id="edit-event-title" class="form-input" value="' + _escapeAttr(evt.title || '') + '" required>' +
      '</div>' +
      '<div class="form-group">' +
        '<label for="edit-event-description">Description</label>' +
        '<textarea id="edit-event-description" class="form-input" rows="3">' + _escapeHtml(evt.description || '') + '</textarea>' +
      '</div>' +
      '<div class="form-group">' +
        '<label for="edit-event-start-time">Start time</label>' +
        '<input type="datetime-local" id="edit-event-start-time" class="form-input" value="' + startTimeLocal + '" required>' +
      '</div>' +
      '<div class="form-group">' +
        '<label for="edit-event-duration">Duration (minutes, optional)</label>' +
        '<input type="number" id="edit-event-duration" class="form-input" placeholder="e.g. 60" min="1" max="480" value="' + _escapeAttr(String(durationVal)) + '">' +
      '</div>' +
      '<div id="form-error" class="modal__error message message--error" role="alert"></div>' +
      '<div class="form-actions">' +
        '<button type="submit" class="btn btn--dark" id="form-submit-btn">Save changes</button>' +
        '<button type="button" class="btn btn--outline" data-action="hide-edit-form">Cancel</button>' +
      '</div>' +
    '</form>';

    container.style.display = 'block';
    container.scrollIntoView();
  }

  /**
   * Hide the edit form.
   */
  function hideEditForm() {
    var container = document.getElementById('edit-event-form');
    if (container) {
      container.style.display = 'none';
      container.innerHTML = '';
    }
    currentEventId = null;
  }

  // --- Private Rendering ---

  function _renderUnauthenticated() {
    return '<div class="notice">' +
      '<h1>Manage events</h1>' +
      '<p>You need to sign in to manage events.</p>' +
      '<button class="btn btn--dark" data-action="show-auth-modal" data-mode="signin">Sign in</button>' +
    '</div>';
  }

  function _renderManagePage() {
    return '<div class="manage">' +
        '<div class="manage__head">' +
          '<h1>Manage events</h1>' +
          '<button class="btn btn--dark" data-action="show-create-form">Create event</button>' +
        '</div>' +

        // Create event form (hidden by default)
        '<div id="create-event-form" class="manage__panel" style="display: none;">' +
          '<form data-action="create-event">' +
            '<h2>Create an event</h2>' +
            '<div class="form-group">' +
              '<label for="event-title">Title</label>' +
              '<input type="text" id="event-title" class="form-input" placeholder="Event title" required>' +
            '</div>' +
            '<div class="form-group">' +
              '<label for="event-description">Description</label>' +
              '<textarea id="event-description" class="form-input" rows="3" placeholder="Describe your event..."></textarea>' +
            '</div>' +
            '<div class="form-group">' +
              '<label for="event-start-time">Scheduled start time</label>' +
              '<input type="datetime-local" id="event-start-time" class="form-input" required>' +
            '</div>' +
            '<div class="form-group">' +
              '<label for="event-duration">Duration (minutes, optional)</label>' +
              '<input type="number" id="event-duration" class="form-input" placeholder="e.g. 60" min="1" max="480">' +
            '</div>' +
            '<div id="form-error" class="modal__error message message--error" role="alert"></div>' +
            '<div class="form-actions">' +
              '<button type="submit" class="btn btn--dark" id="form-submit-btn">Create event</button>' +
              '<button type="button" class="btn btn--outline" data-action="hide-create-form">Cancel</button>' +
            '</div>' +
          '</form>' +
        '</div>' +

        // Edit event form placeholder
        '<div id="edit-event-form" class="manage__panel" style="display: none;"></div>' +

        // Event list
        '<div id="manage-events-list"></div>' +

        // Sign-up list panel
        '<div id="signups-panel" class="manage__panel" style="display: none;"></div>' +
    '</div>';
  }

  function _renderEventList(errorMessage) {
    var container = document.getElementById('manage-events-list');
    if (!container) return;

    if (isLoading) {
      container.innerHTML = '<p>Loading your events…</p>';
      return;
    }

    if (errorMessage) {
      container.innerHTML = '<p class="message message--error">' + _escapeHtml(errorMessage) + '</p>';
      return;
    }

    if (!events || events.length === 0) {
      container.innerHTML = '<h3>No events yet</h3>' +
        '<p>Create your first event to get started.</p>';
      return;
    }

    var html = '<ul class="manage__list">';
    for (var i = 0; i < events.length; i++) {
      html += _renderEventRow(events[i]);
    }
    html += '</ul>';
    container.innerHTML = html;
  }

  var STATUS_LABELS = {
    live: 'Live now', staging: 'Starting soon', scheduled: 'Upcoming', ended: 'Ended', published: 'Published', cancelled: 'Cancelled',
  };

  function _renderEventRow(evt) {
    var id = evt.eventId || evt.id;
    var status = evt.status || 'scheduled';
    var onNow = status === 'live' || status === 'staging';
    var startIso = evt.scheduledStart || evt.scheduledStartTime;
    var start = startIso ? new Date(startIso) : null;
    var eventUrl = window.location.origin + '/#/events/' + id;

    function action(name, label, look) {
      return '<button class="btn btn--sm ' + look + '" data-action="' + name + '" data-event-id="' + _escapeAttr(id) + '">' + label + '</button>';
    }

    var viewLink = '<a href="#/events/' + _escapeAttr(id) + '" class="btn btn--sm btn--outline">View event</a>';
    var signups = action('view-signups', 'Sign-ups', 'btn--outline');

    var controls;
    if (status === 'scheduled') {
      controls = action('start-event', 'Enter green room', 'btn--dark') + viewLink +
        action('show-edit-form', 'Edit', 'btn--outline') + signups + action('delete-event', 'Delete', 'btn--danger');
    } else if (onNow) {
      controls = action('stop-event', 'End event', 'btn--danger') + viewLink + signups;
    } else {
      controls = viewLink + signups + action('delete-event', 'Delete', 'btn--danger');
    }

    return '<li class="session">' +
      '<span class="session__date">' + (start
        ? _escapeHtml(start.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })) +
          ' <span class="session__year">' + start.getFullYear() + '</span>'
        : 'TBD') + '</span>' +
      '<div class="session__body">' +
        '<p class="session__status' + (onNow ? ' session__status--live' : '') + '">' + _escapeHtml(STATUS_LABELS[status] || status) + '</p>' +
        '<h3 class="session__title">' + _escapeHtml(evt.title || 'Untitled event') + '</h3>' +
        '<p class="session__summary">' + _escapeHtml(evt.description || '') + '</p>' +
        (start ? '<p class="session__time">' + _escapeHtml(start.toLocaleString('en-US',
          { weekday: 'long', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })) + '</p>' : '') +
        '<p class="manage__url">URL: <a href="#/events/' + _escapeAttr(id) + '">' + _escapeHtml(eventUrl) + '</a></p>' +
        '<div class="manage__actions">' + controls + '</div>' +
      '</div>' +
    '</li>';
  }

  function _signupsHead(title) {
    return '<div class="manage__panel-head">' +
      '<h2>' + title + '</h2>' +
      '<button class="btn btn--sm btn--outline" data-action="close-signups">Close</button>' +
    '</div>';
  }

  function _renderSignupList(container, signups, eventIdForPanel) {
    if (!signups || signups.length === 0) {
      container.innerHTML = _signupsHead('Sign-ups') + '<p>No sign-ups yet for this event.</p>';
      return;
    }

    // Registration funnel: pre-event RSVPs vs walk-ins (source:auto-join),
    // and among RSVPs, who actually attended (attendedAt is stamped at
    // first join by the token generator).
    var rsvps = 0, walkIns = 0, rsvpsAttended = 0, attendedTotal = 0;
    for (var j = 0; j < signups.length; j++) {
      if (signups[j].source === 'auto-join') {
        walkIns++;
      } else {
        rsvps++;
        if (signups[j].attendedAt) rsvpsAttended++;
      }
      if (signups[j].attendedAt) attendedTotal++;
    }
    var showRate = rsvps > 0 ? Math.round((rsvpsAttended / rsvps) * 100) : null;

    function statCell(value, label) {
      return '<div class="stats__item"><dt>' + label + '</dt><dd>' + value + '</dd></div>';
    }

    var html = _signupsHead('Sign-ups (' + signups.length + ')') +
    '<dl class="stats">' +
      statCell(rsvps, 'Pre-registered') +
      statCell(walkIns, 'Walk-ins') +
      statCell(attendedTotal, 'Attended') +
      statCell(showRate === null ? '—' : showRate + '%', 'RSVP show rate') +
    '</dl>' +
    '<div class="table-scroll" tabindex="0" role="region" aria-label="Sign-up list"><table class="table">' +
      '<thead><tr><th>Email</th><th>Name</th><th>Signed up</th><th>Type</th><th>Attended</th></tr></thead><tbody>';

    for (var i = 0; i < signups.length; i++) {
      var s = signups[i];
      html += '<tr>' +
        '<td>' + _escapeHtml(s.email || '') + '</td>' +
        '<td>' + _escapeHtml(s.displayName || s.name || '-') + '</td>' +
        '<td>' + (s.registeredAt ? new Date(s.registeredAt).toLocaleString() : '-') + '</td>' +
        '<td>' + (s.source === 'auto-join' ? 'Walk-in' : 'RSVP') + '</td>' +
        '<td>' + (s.attendedAt ? new Date(s.attendedAt).toLocaleTimeString() : '—') + '</td>' +
      '</tr>';
    }

    html += '</tbody></table></div>';
    container.innerHTML = html;
  }

  // --- Private Helpers ---

  function _hideCreateForm() {
    var form = document.getElementById('create-event-form');
    if (form) {
      form.style.display = 'none';
      // Reset form fields
      var inputs = form.querySelectorAll('input, textarea');
      for (var i = 0; i < inputs.length; i++) {
        inputs[i].value = '';
      }
    }
  }

  function _hideEditForm() {
    hideEditForm();
  }

  function _showFormError(message) {
    var el = document.getElementById('form-error');
    if (el) {
      el.textContent = message;
      el.style.display = 'block';
    }
  }

  function _setFormLoading(loading) {
    var btn = document.getElementById('form-submit-btn');
    if (btn) {
      btn.disabled = loading;
      if (loading) {
        btn.setAttribute('data-original-text', btn.textContent);
        btn.textContent = 'Saving...';
      } else {
        var original = btn.getAttribute('data-original-text');
        if (original) btn.textContent = original;
      }
    }
  }

  function _showNotification(message) {
    // Use global notification if available, otherwise alert
    if (typeof showNotification === 'function') {
      showNotification(message);
    } else {
      var notif = document.getElementById('manage-notification');
      if (!notif) {
        notif = document.createElement('div');
        notif.id = 'manage-notification';
        notif.className = 'toast';
        notif.setAttribute('role', 'status');
        document.body.appendChild(notif);
      }
      notif.textContent = message;
      notif.style.display = 'block';
      setTimeout(function() {
        notif.style.display = 'none';
      }, 4000);
    }
  }

  /**
   * Make an authenticated API request.
   * @param {string} method - HTTP method
   * @param {string} path - API path
   * @param {object} [body] - Request body
   * @returns {Promise<object>} Response data
   */
  async function _apiRequest(method, path, body) {
    var token = Auth.getIdToken();
    if (!token) {
      throw new Error('Not authenticated. Please sign in.');
    }

    var options = {
      method: method,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + token
      }
    };

    if (body && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
      options.body = JSON.stringify(body);
    }

    var response = await fetch(API_BASE + path, options);

    if (!response.ok) {
      var errorData;
      try {
        errorData = await response.json();
      } catch (e) {
        errorData = {};
      }
      throw new Error(errorData.message || errorData.error || 'Request failed (' + response.status + ')');
    }

    // Handle 204 No Content
    if (response.status === 204) {
      return {};
    }

    return response.json();
  }

  function _escapeHtml(str) {
    var div = document.createElement('div');
    div.textContent = str || '';
    return div.innerHTML;
  }

  function _escapeAttr(str) {
    return (str || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // --- Delegated event handling ---
  //
  // Rendered HTML carries data-action attributes instead of inline on*
  // handlers so the CloudFront CSP can serve script-src without
  // 'unsafe-inline'. Action names must stay unique across all modules —
  // every module installs its own document-level listener and ignores
  // unknown actions.

  var CLICK_ACTIONS = {
    'show-create-form': function() { showCreateForm(); },
    'hide-create-form': function() { _hideCreateForm(); },
    'hide-edit-form': function() { hideEditForm(); },
    'show-edit-form': function(el) { showEditForm(el.dataset.eventId); },
    'start-event': function(el) { startEvent(el.dataset.eventId); },
    'stop-event': function(el) { stopEvent(el.dataset.eventId); },
    'view-signups': function(el) { viewSignups(el.dataset.eventId); },
    'delete-event': function(el) { deleteEvent(el.dataset.eventId); },
    'close-signups': function() { closeSignups(); },
  };

  var SUBMIT_ACTIONS = {
    'create-event': createEvent,
    'edit-event': editEvent,
  };

  if (typeof document !== 'undefined') {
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
  }

  // --- Public API ---
  return {
    renderPage: renderPage,
    init: init,
    loadEvents: loadEvents,
    createEvent: createEvent,
    editEvent: editEvent,
    deleteEvent: deleteEvent,
    startEvent: startEvent,
    stopEvent: stopEvent,
    viewSignups: viewSignups,
    closeSignups: closeSignups,
    showCreateForm: showCreateForm,
    showEditForm: showEditForm,
    hideEditForm: hideEditForm,
    hideCreateForm: _hideCreateForm
  };
})();
