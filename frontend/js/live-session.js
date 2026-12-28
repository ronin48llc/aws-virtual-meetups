/**
 * Live Session Module — IVS Real-Time Stage + Chat Integration
 *
 * Manages the live session experience for both presenters and attendees:
 * - IVS Web Broadcast SDK stage participation (publish/subscribe)
 * - Presenter controls: screen share, webcam, mic, device audio
 * - Attendee view: video player, hand raise, question submission
 * - IVS Chat SDK: group messaging, direct messaging
 * - Real-time captions with language selector
 * - Dark theme (Squid Ink background)
 *
 * IVS SDKs are loaded via CDN script tags in the HTML.
 * Validates: Requirements 1.1, 1.2, 1.3, 2.1, 2.2, 2.3, 3.1, 3.2, 3.3,
 *            4.1, 4.2, 4.3, 11.1, 11.2, 11.3
 */

const LiveSession = (() => {
  // --- State ---
  let stage = null;
  let stageStrategy = null;
  let localStreams = { screen: null, camera: null, mic: null, deviceAudio: null };
  let chatRoom = null;
  let websocket = null;
  let eventId = null;
  let participantToken = null;
  let chatToken = null;
  let chatRestricted = false;
  const CHAT_RESTRICTED_MESSAGE = 'Your chat participation has been restricted by the presenter.';
  let userRole = 'attendee'; // 'presenter' | 'co-presenter' | 'attendee'
  let hasSpeakPermission = false; // attendee granted mic (publish) without a role change
  let currentUserId = null;
  let currentUserEmail = null;
  let isHandRaised = false;
  // Presenter: the language they speak. Everyone else: the language they read,
  // or 'original' for untranslated.
  let captionLanguage = 'en';
  let isMicEnabled = false;
  let isCameraEnabled = false;
  let isScreenSharing = false;
  let isDeviceAudioEnabled = false;
  let scheduledEnd = null;
  let countdownInterval = null;
  let eventStatus = null;

  // --- My Questions State (Fix #1) ---
  let mySubmittedQuestions = [];

  // --- Notification Sound State (Fix #2) ---
  let unreadMessageCount = 0;
  let chatPanelFocused = true;

  // --- Typing Indicator State (Fix #3) ---
  let typingTimeout = null;
  let lastTypingSent = 0;

  // --- Presenter Dashboard State ---
  let dashboardAttendees = [];
  let dashboardAnonymousAttendees = [];
  let dashboardQuestions = [];
  let dashboardAnsweredQuestions = [];
  let dashboardHands = [];
  let dashboardBans = [];
  let dashboardActiveTab = 'attendees';
  let pinnedQuestion = null;
  // Event-wide moderation state — mirrors the server's metadata flags; updated
  // from the GLOBAL_AUDIO_MUTE / GLOBAL_VIDEO_MUTE broadcasts (server is the
  // source of truth, so the toggle buttons never drift from DynamoDB).
  let globalAudioMuteActive = false;
  let globalVideoMuteActive = false;

  // --- Constants ---
  const CAPTION_LANGUAGES = [
    { code: 'en', label: 'English' },
    { code: 'es', label: 'Spanish' },
    { code: 'fr', label: 'French' },
    { code: 'de', label: 'German' },
    { code: 'pt', label: 'Portuguese' },
    { code: 'ja', label: 'Japanese' },
    { code: 'ko', label: 'Korean' },
    { code: 'zh', label: 'Chinese' }
  ];


  // --- Notification Sound (Fix #2) ---
  function playNotificationSound() {
    try {
      var ctx = new (window.AudioContext || window.webkitAudioContext)();
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.frequency.value = 800;
      gain.gain.value = 0.1;
      osc.start();
      osc.stop(ctx.currentTime + 0.1);
    } catch(e) {}
  }

  // --- Device Selection State ---
  let selectedVideoDeviceId = null;
  let selectedAudioDeviceId = null;
  let selectedAudioOutputId = null;


  // --- Initialization ---

  /**
   * Initialize the live session for a given event.
   * @param {object} config - { eventId, participantToken, chatToken, role, wsUrl, eventStatus }
   */
  async function init(config) {
    eventId = config.eventId;
    participantToken = config.participantToken;
    chatToken = config.chatToken;
    chatRestricted = false;
    userRole = config.role || 'attendee';
    currentUserId = config.userId || '';
    currentUserEmail = config.email || '';
    eventStatus = config.eventStatus || 'live';

    renderUI();
    initCaptionLanguage();
    connectWebSocket(config.wsUrl);

    // Belt-and-suspenders: if WS is already open (reconnect scenario),
    // onopen won't fire again — request dashboard state after a short wait.
    if (userRole === 'presenter') {
      setTimeout(function() {
        if (websocket && websocket.readyState === WebSocket.OPEN) {
          requestDashboardState();
        }
      }, 2000);
      // Registration context for hover cards (RSVP vs walk-in, when they
      // registered). Owner-only endpoint, so presenters only.
      loadSignupInfo();
    }

    if (participantToken) {
      await joinStage();
      // Show device picker for presenters instead of auto-requesting
      if (userRole === 'presenter') {
        await showDevicePicker();
      }
    }
    if (chatToken) {
      await connectChat();
    }
  }

  /**
   * Presenters say which language they speak; everyone else starts in their
   * own language, sent to the server once the WebSocket opens.
   */
  function initCaptionLanguage() {
    var isPresenter = userRole === 'presenter';
    captionLanguage = isPresenter ? 'en' : CaptionLanguage.preferred();

    var select = document.getElementById('caption-language-select');
    if (!select) return;
    if (!isPresenter && !select.querySelector('[value="original"]')) {
      select.insertAdjacentHTML('afterbegin', '<option value="original">Original</option>');
    }
    select.value = captionLanguage;
    document.getElementById('caption-language-label').textContent =
      isPresenter ? 'Captions: the language you’re speaking' : 'Captions';
  }

  /**
   * Show a device picker modal for selecting camera and microphone.
   * Enumerates available devices and presents dropdowns for selection.
   */
  async function showDevicePicker() {
    try {
      // Request temporary permission to enumerate devices with labels
      var tempStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
      tempStream.getTracks().forEach(function(t) { t.stop(); });
    } catch (err) {
      // If permission denied, fall back to default devices
      await toggleMic();
      await toggleWebcam();
      return;
    }

    var devices = await navigator.mediaDevices.enumerateDevices();
    var videoDevices = devices.filter(function(d) { return d.kind === 'videoinput'; });
    var audioDevices = devices.filter(function(d) { return d.kind === 'audioinput'; });

    // Build the picker overlay
    var overlay = document.createElement('div');
    overlay.id = 'device-picker-overlay';
    overlay.className = 'modal-overlay modal-overlay--visible';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-label', 'Device selection');

    var modal = document.createElement('div');
    modal.className = 'modal';

    var title = document.createElement('h2');
    title.className = 'modal__title';
    title.textContent = 'Select devices';
    modal.appendChild(title);

    function addDeviceMenu(id, label, options) {
      var group = document.createElement('div');
      group.className = 'form-group';
      var labelEl = document.createElement('label');
      labelEl.textContent = label;
      labelEl.setAttribute('for', id);
      var select = document.createElement('select');
      select.id = id;
      select.className = 'form-input';
      options.forEach(function(d) {
        var opt = document.createElement('option');
        opt.value = d.deviceId;
        opt.textContent = d.label || (label + ' ' + (select.options.length + 1));
        select.appendChild(opt);
      });
      group.appendChild(labelEl);
      group.appendChild(select);
      modal.appendChild(group);
      return select;
    }

    var videoSelect = addDeviceMenu('device-picker-video', 'Camera', videoDevices);
    var audioSelect = addDeviceMenu('device-picker-audio', 'Microphone', audioDevices);
    var outputDevices = devices.filter(function(d) { return d.kind === 'audiooutput'; });
    var outputSelect = outputDevices.length > 0
      ? addDeviceMenu('device-picker-output', 'Speaker', outputDevices)
      : null;

    // Start button
    var startBtn = document.createElement('button');
    startBtn.textContent = 'Start';
    startBtn.className = 'btn btn--dark btn--block';
    startBtn.onclick = async function() {
      selectedVideoDeviceId = videoSelect.value || null;
      selectedAudioDeviceId = audioSelect.value || null;
      selectedAudioOutputId = outputSelect ? outputSelect.value || null : null;
      // Apply speaker selection to all audio elements
      if (selectedAudioOutputId) {
        try {
          var audioElements = document.querySelectorAll('audio');
          audioElements.forEach(function(el) {
            if (typeof el.setSinkId === 'function') {
              el.setSinkId(selectedAudioOutputId).catch(function() {});
            }
          });
        } catch (e) {
          // setSinkId not supported in all browsers
        }
      }
      overlay.remove();
      await toggleMic();
      await toggleWebcam();
    };
    modal.appendChild(startBtn);

    overlay.appendChild(modal);
    document.body.appendChild(overlay);
  }

  /**
   * Remove any live-session modals/overlays that were appended to document.body.
   * These live outside #app, so the router's innerHTML swap on navigation does
   * not clear them. Without explicit teardown the full-screen device picker
   * overlay lingers across hash navigation and intercepts pointer events on the
   * next page (e.g. End Session → Manage Events leaves "Sign-ups" unclickable).
   */
  function removeBodyOverlays() {
    ['device-picker-overlay'].forEach(function(id) {
      var el = document.getElementById(id);
      if (el) el.remove();
    });
  }

  // --- UI Rendering ---

  /**
   * Set the label beside the title: "Live", "Green room", "Ended".
   */
  function setStatus(text) {
    var el = document.getElementById('live-session-state');
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('session__status--live', text !== 'Ended' && text !== 'Upcoming');
  }


  /**
   * Render the full live session UI based on user role.
   * @returns {string} HTML string for the live session page
   */
  function renderPage(params) {
    eventId = params.id;
    return `
      <div id="live-session-container" class="room">
        <div class="room__bar">
          <span id="live-session-state" class="session__status session__status--live">Connecting</span>
          <h1 id="live-session-title" class="room__title">Event: ${escapeHtml(params.id)}</h1>
          <div id="countdown-timer" class="room__timer" style="display: none;" aria-live="polite" aria-label="Time remaining"></div>
          <div id="live-session-attendee-count"></div>
        </div>

        <div class="room__body">
          <!-- Main video area -->
          <div class="room__main">
            <div id="stage-video-container" class="room__stage">
              <div id="stage-placeholder" class="room__stage-note">Connecting to stage…</div>
            </div>

            <!-- Captions -->
            <div id="caption-area" class="panel">
              <div class="captions__head">
                <label for="caption-language-select" id="caption-language-label">Captions</label>
                <select id="caption-language-select" class="room__select" data-action="set-caption-language">
                  ${CAPTION_LANGUAGES.map(function(lang) { return '<option value="' + lang.code + '"' + (lang.code === 'en' ? ' selected' : '') + '>' + lang.label + '</option>'; }).join('')}
                </select>
              </div>
              <div id="caption-text" class="captions__text" aria-live="polite" aria-atomic="true"></div>
            </div>

            <!-- A/V Publish Controls (presenter, co-presenter, or a
                 speak-granted attendee — anyone with a PUBLISH token) -->
            <div id="publish-controls" class="panel" style="display: none;">
              <div class="panel__row">
                <button id="btn-screen-share" class="ctl" data-action="toggle-screen-share" aria-label="Toggle screen share">Screen share</button>
                <button id="btn-webcam" class="ctl" data-action="toggle-webcam" aria-label="Toggle webcam">Webcam</button>
                <button id="btn-mic" class="ctl" data-action="toggle-mic" aria-label="Toggle microphone">Mic</button>
                <button id="btn-device-audio" class="ctl" data-action="toggle-device-audio" aria-label="Toggle device audio">Device audio</button>
              </div>
            </div>

            <!-- Presenter Controls (owner-only: extend / end session) -->
            <div id="presenter-controls" class="panel" style="display: none;">
              <div class="panel__row">
                <span>Extend</span>
                <button class="ctl" data-action="extend-duration" data-minutes="15" aria-label="Extend event by 15 minutes">+15m</button>
                <button class="ctl" data-action="extend-duration" data-minutes="30" aria-label="Extend event by 30 minutes">+30m</button>
                <button class="ctl" data-action="extend-duration" data-minutes="60" aria-label="Extend event by 60 minutes">+60m</button>
                <button id="btn-end-session" class="ctl ctl--danger ctl--end" data-action="end-session" aria-label="End the session for everyone">End session</button>
              </div>
            </div>

            <!-- Presenter Dashboard Panel (visible only for presenters) -->
            <div id="presenter-dashboard" class="panel dashboard" style="display: none;">
              <div id="dashboard-moderation-bar" class="panel__row">
                <button id="btn-global-mute-audio" class="ctl" data-action="toggle-global-mute-audio" aria-label="Mute audio for all attendees">Mute all audio</button>
                <button id="btn-global-mute-video" class="ctl" data-action="toggle-global-mute-video" aria-label="Disable video for all attendees">Disable all video</button>
              </div>
              <form id="dashboard-broadcast-form" class="inline-form" data-action="send-group-broadcast">
                <input type="text" id="dashboard-broadcast-input" class="form-input" placeholder="Message all attendees…" required aria-label="Message all attendees">
                <button type="submit" class="ctl ctl--on">Send</button>
              </form>
              <div class="tabs">
                <button id="dashboard-tab-attendees" class="tab tab--on" data-action="switch-dashboard-tab" data-tab="attendees">Attendees <span id="dashboard-count-attendees" class="tab__count">0</span></button>
                <button id="dashboard-tab-questions" class="tab" data-action="switch-dashboard-tab" data-tab="questions">Questions <span id="dashboard-count-questions" class="tab__count">0</span></button>
                <button id="dashboard-tab-hands" class="tab" data-action="switch-dashboard-tab" data-tab="hands">Hands <span id="dashboard-count-hands" class="tab__count">0</span></button>
                <button id="dashboard-tab-bans" class="tab" data-action="switch-dashboard-tab" data-tab="bans">Bans <span id="dashboard-count-bans" class="tab__count">0</span></button>
              </div>
              <div id="dashboard-content" class="dashboard__content" tabindex="0" role="region" aria-label="Dashboard">
                <div id="dashboard-panel-attendees"></div>
                <div id="dashboard-panel-questions" style="display: none;"></div>
                <div id="dashboard-panel-hands" style="display: none;"></div>
                <div id="dashboard-panel-bans" style="display: none;"></div>
              </div>
            </div>

            <!-- Attendee Controls -->
            <div id="attendee-controls" class="panel" style="display: none;">
              <div class="panel__row">
                <button id="btn-hand-raise" class="ctl" data-action="toggle-hand-raise" aria-label="Raise or lower hand">Raise hand</button>
                <button id="btn-show-question-form" class="ctl" data-action="toggle-question-form">Ask a question</button>
              </div>
              <!-- Question submission form -->
              <div id="question-form-container" class="my-questions" style="display: none;">
                <form id="question-form" class="inline-form" data-action="submit-question">
                  <input type="text" id="question-input" class="form-input" placeholder="Type your question…" required aria-label="Question text">
                  <button type="submit" class="ctl ctl--on">Send</button>
                </form>
                <p id="question-confirmation" class="room__ok" role="status" style="display: none;">Question submitted</p>
              </div>
            </div>
          </div>

          <!-- Sidebar: Chat + Participants -->
          <div class="room__side">
            <!-- Chat Panel -->
            <div id="chat-panel" class="chat">
              <div class="chat__tabs">
                <button id="btn-chat-group" class="ctl ctl--sm ctl--on" data-action="switch-chat-tab" data-tab="group">Group</button>
                <button id="btn-chat-direct" class="ctl ctl--sm" data-action="switch-chat-tab" data-tab="direct">Direct</button>
              </div>
              <div id="dm-recipient-selector" class="chat__recipient" style="display: none;">
                <select id="dm-recipient" class="room__select" aria-label="Direct message recipient">
                  <option value="">Select recipient…</option>
                </select>
              </div>
              <div id="chat-messages" class="chat__messages" role="log" aria-live="polite" aria-label="Chat messages" tabindex="0"></div>
              <form id="chat-form" class="chat__form" data-action="send-chat-message">
                <div class="inline-form">
                  <input type="text" id="chat-input" class="form-input" placeholder="Type a message…" required aria-label="Chat message">
                  <button type="submit" class="ctl ctl--on">Send</button>
                </div>
              </form>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  /**
   * Render UI elements after page is in the DOM.
   */
  function renderUI() {
    var isPresenter = userRole === 'presenter';
    var isCoPresenter = userRole === 'co-presenter';
    setStatus('Live');
    // Anyone holding a PUBLISH token: the owner, a promoted co-presenter, or a
    // speak-granted attendee. This gates the A/V publish controls only — the
    // owner-only extend/end + dashboard stay presenter-gated below.
    var canPublish = isPresenter || isCoPresenter || hasSpeakPermission;

    if (isPresenter) {
      showElement('presenter-controls');
      showElement('presenter-dashboard');
      // Dashboard state is requested in connectWebSocket onopen — don't call here
      // as WS isn't connected yet when renderUI runs.

      // Show Green Room banner and Go Live button when in staging
      if (eventStatus === 'staging') {
        setStatus('Green room');
        showGreenRoomBanner();
      }
    } else {
      hideElement('presenter-controls');
      hideElement('presenter-dashboard');
    }

    // A/V publish controls (screen share / webcam / mic / device audio).
    if (canPublish) {
      showElement('publish-controls');
    } else {
      hideElement('publish-controls');
    }

    // Hand-raise / ask-question belong to attendees (including speak-granted
    // ones), never the presenter or a co-presenter running the session.
    if (isPresenter || isCoPresenter) {
      hideElement('attendee-controls');
    } else {
      showElement('attendee-controls');
    }

    // Attach typing indicator listener to chat input (Fix #3)
    var chatInput = document.getElementById('chat-input');
    if (chatInput) {
      chatInput.addEventListener('input', handleTypingInput);
    }

    // Initialize captions
    var captionEl = document.getElementById('caption-text');
    if (captionEl) {
      if (userRole === 'presenter') {
        setCaptionNote('Click "Start captions" to enable live transcription');
        // Add Start Captions button for presenter
        addCaptionControlButton();
      } else {
        setCaptionNote('Waiting for presenter to enable captions…');
      }
    }
  }

  /**
   * Show the Green Room banner with Go Live button for presenters in staging mode.
   */
  function showGreenRoomBanner() {
    var controlsEl = document.getElementById('presenter-controls');
    if (!controlsEl) return;

    var banner = document.createElement('div');
    banner.id = 'green-room-banner';
    banner.className = 'panel panel--accent';
    banner.innerHTML = '<div class="panel__row panel__row--spread">' +
      '<p>You\'re in the green room. Set up your devices, then go live when ready.</p>' +
      '<button id="btn-go-live" class="btn btn--dark" data-action="go-live">Go live</button></div>';

    controlsEl.parentNode.insertBefore(banner, controlsEl);
  }

  /**
   * Transition the event from staging to live.
   */
  async function goLive() {
    if (!eventId) return;

    var btn = document.getElementById('btn-go-live');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Going live…';
    }

    try {
      var apiBase = window.API_BASE_URL || '/api';
      var token = Auth.getIdToken();

      var res = await fetch(apiBase + '/events/' + encodeURIComponent(eventId) + '/go-live', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
      });

      if (!res.ok) {
        var errData = await res.json().catch(function() { return {}; });
        throw new Error(errData.message || 'Failed to go live (' + res.status + ')');
      }

      // Success — remove the green room banner
      eventStatus = 'live';
      setStatus('Live');
      var banner = document.getElementById('green-room-banner');
      if (banner) banner.remove();
    } catch (err) {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Go live';
      }
      showNotification('Failed to go live: ' + (err.message || 'Unknown error'));
    }
  }

  /**
   * Extend the live event's duration (presenter only).
   * Success feedback arrives via the DURATION_EXTENDED broadcast, which
   * updates the countdown and shows the notification for everyone.
   * @param {number} minutes - Additional minutes (15/30/60 from the UI).
   */
  async function extendDuration(minutes) {
    if (!eventId) return;

    try {
      var apiBase = window.API_BASE_URL || '/api';
      var token = Auth.getIdToken();

      var res = await fetch(apiBase + '/events/' + encodeURIComponent(eventId) + '/extend', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
        body: JSON.stringify({ additionalMinutes: minutes }),
      });

      if (!res.ok) {
        var errData = await res.json().catch(function() { return {}; });
        throw new Error(errData.message || 'Failed to extend (' + res.status + ')');
      }
    } catch (err) {
      showNotification('Failed to extend event: ' + (err.message || 'Unknown error'));
    }
  }

  /**
   * End the session for everyone (presenter only). The backend stops the
   * composition, tears down the stage, and broadcasts EVENT_ENDED — the
   * existing handler renders the ended state (with recording link when
   * available) for every participant including this presenter.
   */
  async function endSession() {
    if (!eventId) return;
    if (!confirm('End this session for everyone? Attendees will be disconnected and the recording will be finalized.')) return;

    var btn = document.getElementById('btn-end-session');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Ending…';
    }

    try {
      var apiBase = window.API_BASE_URL || '/api';
      var token = Auth.getIdToken();

      var res = await fetch(apiBase + '/events/' + encodeURIComponent(eventId) + '/stop', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
      });

      if (!res.ok) {
        var errData = await res.json().catch(function() { return {}; });
        throw new Error(errData.message || 'Failed to end session (' + res.status + ')');
      }
      // Render the ended state immediately — don't depend on the
      // EVENT_ENDED broadcast making it back to this connection (it also
      // arrives and re-renders idempotently when it does).
      handleEventEnded({});
    } catch (err) {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'End session';
      }
      showNotification('Failed to end session: ' + (err.message || 'Unknown error'));
    }
  }


  // --- IVS Stage (Web Broadcast SDK) ---

  /**
   * Join the IVS Real-Time stage using the participant token.
   * Uses the IVSBroadcastClient global loaded via CDN.
   */
  async function joinStage() {
    if (!window.IVSBroadcastClient) {
      console.error('LiveSession: IVS Web Broadcast SDK not loaded');
      setPlaceholder('IVS SDK not available. Please reload the page.');
      return;
    }

    try {
      const { Stage, LocalStageStream, SubscribeType, StageEvents, Strategy } = window.IVSBroadcastClient;

      stageStrategy = {
        // IVS Real-Time allows exactly ONE video + ONE audio stream per
        // participant. Video comes from the local COMPOSITOR: screen and
        // webcam are drawn onto a single canvas (screen full-frame, webcam
        // picture-in-picture) and the canvas track is published — so
        // attendees and the recording get both at once, and the published
        // track's identity never changes while any source is live.
        // Audio: mic and device audio are mixed into a single WebAudio
        // track when both are enabled.
        //
        // LocalStageStream wrappers are cached per track: the SDK diffs
        // published streams by identity, so returning a FRESH wrapper for
        // the same track on every strategy call defeats the diff (this is
        // why swapping to screen share previously never reached attendees
        // or the recording).
        stageStreamsToPublish: function() {
          const streams = [];
          const videoTrack = getPublishVideoTrack();
          const audioTrack = getPublishAudioTrack();
          if (videoTrack) streams.push(wrapStageStream(videoTrack, LocalStageStream));
          if (audioTrack) streams.push(wrapStageStream(audioTrack, LocalStageStream));
          return streams;
        },
        shouldPublishParticipant: function() {
          // Co-presenters receive PUBLISH-capable tokens on promotion; the
          // strategy must not veto what the token allows.
          return userRole === 'presenter' || userRole === 'co-presenter';
        },
        shouldSubscribeToParticipant: function() {
          return SubscribeType.AUDIO_VIDEO;
        }
      };

      stage = new Stage(participantToken, stageStrategy);

      stage.on(StageEvents.STAGE_CONNECTION_STATE_CHANGED, function(state) {
        if (state === 'connected') {
          setPlaceholder('');
        } else if (state === 'disconnected') {
          setPlaceholder('Disconnected from stage.');
        }
      });

      stage.on(StageEvents.STAGE_PARTICIPANT_JOINED, function(participant) {
        console.log('Participant joined:', participant.id);
      });

      stage.on(StageEvents.STAGE_PARTICIPANT_LEFT, function(participant) {
        removeParticipantVideo(participant.id);
      });

      stage.on(StageEvents.STAGE_PARTICIPANT_STREAMS_ADDED, function(participant, streams) {
        renderParticipantStreams(participant, streams);
      });

      stage.on(StageEvents.STAGE_PARTICIPANT_STREAMS_REMOVED, function(participant, streams) {
        // Remove ONLY the element whose stream kind was removed. Removing
        // both blindly broke the self-view: starting screen share swaps the
        // published AUDIO stream (mic → mic+device mix) while the video
        // stream (compositor canvas) keeps its identity — so the audio-only
        // removal must not tear down the video element, which would never
        // be recreated (the matching STREAMS_ADDED carries no video).
        streams.forEach(function(stream) {
          removeMediaElement(stream.mediaStreamTrack.kind + '-' + participant.id);
        });
      });

      await stage.join();
    } catch (err) {
      console.error('LiveSession: Failed to join stage', err);
      setPlaceholder('Failed to connect to the live stage. Please try again.');
    }
  }

  /**
   * Render participant streams into the video container.
   * Handles both local (presenter self-view) and remote participants.
   */
  function renderParticipantStreams(participant, streams) {
    const container = document.getElementById('stage-video-container');
    if (!container) return;

    streams.forEach(function(stream) {
      if (stream.mediaStreamTrack.kind === 'video') {
        let videoEl = document.getElementById('video-' + participant.id);
        if (!videoEl) {
          videoEl = document.createElement('video');
          videoEl.id = 'video-' + participant.id;
          videoEl.autoplay = true;
          videoEl.playsInline = true;
          // Mute local video to prevent echo
          if (participant.isLocal) {
            // One self-view at a time: a rejoin comes with a new participant
            // id, and the camera preview would cover this one.
            var previous = getProgramView();
            if (previous) previous.remove();
            removeLocalPreview();
            videoEl.dataset.program = '';
            videoEl.muted = true;
            // NOT mirrored: this element plays the PUBLISHED (composited)
            // track, i.e. the program feed. Mirroring would render shared
            // screen text backwards; program monitors show the true output.
            if (!document.getElementById('program-badge')) {
              var badge = document.createElement('div');
              badge.id = 'program-badge';
              badge.className = 'room__program';
              badge.textContent = 'Program: attendees see this';
              container.appendChild(badge);
            }
          }
          StageLayout.add(container, videoEl, participant.isLocal
            ? userRole === 'presenter'
            : !!participant.attributes && participant.attributes.role === 'presenter');
        }
        const mediaStream = new MediaStream([stream.mediaStreamTrack]);
        videoEl.srcObject = mediaStream;
      }
      if (stream.mediaStreamTrack.kind === 'audio' && !participant.isLocal) {
        // Only render audio for remote participants (avoid echo)
        let audioEl = document.getElementById('audio-' + participant.id);
        if (!audioEl) {
          audioEl = document.createElement('audio');
          audioEl.id = 'audio-' + participant.id;
          audioEl.autoplay = true;
          container.appendChild(audioEl);
          // Apply selected speaker output if available
          if (selectedAudioOutputId && typeof audioEl.setSinkId === 'function') {
            try { audioEl.setSinkId(selectedAudioOutputId); } catch (e) {}
          }
        }
        const mediaStream = new MediaStream([stream.mediaStreamTrack]);
        audioEl.srcObject = mediaStream;
      }
    });
  }

  /**
   * Remove a participant's video/audio elements.
   */
  function removeParticipantVideo(participantId) {
    removeMediaElement('video-' + participantId);
    removeMediaElement('audio-' + participantId);
  }

  /** The local participant's view of their own published stream, if it's up. */
  function getProgramView() {
    return document.querySelector('#stage-video-container video[data-program]');
  }

  /**
   * Remove a participant's video or audio element. When it was the program
   * view, its badge goes too and the camera preview takes over.
   */
  function removeMediaElement(id) {
    var el = document.getElementById(id);
    if (!el) return;
    var wasProgram = 'program' in el.dataset;
    el.remove();
    StageLayout.update(document.getElementById('stage-video-container'));
    if (!wasProgram) return;
    var badge = document.getElementById('program-badge');
    if (badge) badge.remove();
    if (localStreams.camera) renderLocalPreview();
  }

  // --- Presenter Controls ---

  /**
   * Toggle screen sharing.
   * Req 1.1: Capture selected screen/window and transmit to IVS channel.
   * Req 1.2: Stop transmitting within 2 seconds.
   * Req 1.3: Display error if permission denied.
   */
  async function toggleScreenShare() {
    if (isScreenSharing) {
      stopScreenShare();
      return;
    }
    try {
      var stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      localStreams.screen = stream.getVideoTracks()[0];
      // If display media includes audio, capture it
      var audioTrack = stream.getAudioTracks()[0];
      if (audioTrack && !localStreams.deviceAudio) {
        localStreams.deviceAudio = audioTrack;
      }
      isScreenSharing = true;
      updateControlButton('btn-screen-share', 'Stop sharing', true);
      refreshStagePublish();

      if (localStreams.camera) {
        showNotification('Screen + webcam are composited — attendees see your screen with your camera picture-in-picture.');
      }

      // Handle user stopping share via browser UI
      localStreams.screen.onended = function() {
        stopScreenShare();
      };
    } catch (err) {
      if (err.name === 'AbortError') {
        // User clicked "Cancel" in the picker — silent
      } else if (err.name === 'NotAllowedError') {
        showNotification('Screen sharing blocked. On macOS: System Settings → Privacy & Security → Screen Recording → enable your browser.');
      } else {
        showNotification('Screen sharing failed: ' + err.name + ' — ' + err.message);
      }
    }
  }

  function stopScreenShare() {
    if (localStreams.screen) {
      localStreams.screen.stop();
      localStreams.screen = null;
    }
    isScreenSharing = false;
    updateControlButton('btn-screen-share', 'Screen share', false);
    refreshStagePublish();
  }

  /**
   * Toggle webcam.
   * Req 2.1: Capture webcam feed and composite with screen share.
   * Req 2.2: Stop transmitting within 2 seconds.
   * Req 2.3: Display message if no camera available.
   */
  async function toggleWebcam() {
    if (isCameraEnabled) {
      stopWebcam();
      return;
    }
    try {
      var constraints = { video: selectedVideoDeviceId ? { deviceId: { exact: selectedVideoDeviceId } } : true };
      var stream = await navigator.mediaDevices.getUserMedia(constraints);
      localStreams.camera = stream.getVideoTracks()[0];
      isCameraEnabled = true;
      updateControlButton('btn-webcam', 'Stop webcam', true);
      refreshStagePublish();
      // Render local preview immediately
      renderLocalPreview();
    } catch (err) {
      if (err.name === 'NotFoundError') {
        showNotification('No camera detected. The session will continue without video.');
      } else if (err.name === 'NotAllowedError') {
        showNotification('Camera permission denied. Please allow access in browser settings.');
      } else {
        showNotification('Failed to access webcam: ' + err.message);
      }
    }
  }

  function stopWebcam() {
    if (localStreams.camera) {
      localStreams.camera.stop();
      localStreams.camera = null;
    }
    isCameraEnabled = false;
    updateControlButton('btn-webcam', 'Webcam', false);
    refreshStagePublish();
    removeLocalPreview();
  }

  /**
   * Toggle microphone.
   * Req 4.1: Capture presenter mic audio and transmit.
   * Req 4.3: Display error if mic unavailable.
   */
  async function toggleMic() {
    if (isMicEnabled) {
      stopMic();
      return;
    }
    try {
      var constraints = { audio: selectedAudioDeviceId ? { deviceId: { exact: selectedAudioDeviceId } } : true };
      var stream = await navigator.mediaDevices.getUserMedia(constraints);
      localStreams.mic = stream.getAudioTracks()[0];
      isMicEnabled = true;
      updateControlButton('btn-mic', 'Mute', true);
      refreshStagePublish();
    } catch (err) {
      if (err.name === 'NotAllowedError' || err.name === 'NotFoundError') {
        showNotification('Microphone is unavailable or permission denied. Cannot start session without a microphone.');
      } else {
        showNotification('Failed to access microphone: ' + err.message);
      }
    }
  }

  function stopMic() {
    if (localStreams.mic) {
      localStreams.mic.stop();
      localStreams.mic = null;
    }
    isMicEnabled = false;
    updateControlButton('btn-mic', 'Mic', false);
    refreshStagePublish();
  }

  /**
   * Toggle device audio (system audio capture).
   * Req 3.1: Capture system audio and mix into stream.
   * Req 3.2: Stop transmitting within 2 seconds.
   * Req 3.3: Notify if browser doesn't support system audio.
   */
  async function toggleDeviceAudio() {
    if (isDeviceAudioEnabled) {
      stopDeviceAudio();
      return;
    }
    try {
      // getDisplayMedia with audio: true captures system audio
      var stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      var audioTrack = stream.getAudioTracks()[0];
      // Stop the video track since we only need audio
      stream.getVideoTracks().forEach(function(t) { t.stop(); });

      if (!audioTrack) {
        showNotification('Device audio sharing is unavailable in this browser. Try Chrome or Edge on desktop.');
        return;
      }
      localStreams.deviceAudio = audioTrack;
      isDeviceAudioEnabled = true;
      updateControlButton('btn-device-audio', 'Stop device audio', true);
      refreshStagePublish();

      audioTrack.onended = function() {
        stopDeviceAudio();
      };
    } catch (err) {
      if (err.name === 'AbortError') {
        // User clicked "Cancel" — silent
      } else if (err.name === 'NotAllowedError') {
        showNotification('Device audio blocked. On macOS: System Settings → Privacy & Security → Screen Recording → enable your browser.');
      } else {
        showNotification('Device audio failed: ' + err.name + ' — ' + err.message);
      }
    }
  }

  function stopDeviceAudio() {
    if (localStreams.deviceAudio) {
      localStreams.deviceAudio.stop();
      localStreams.deviceAudio = null;
    }
    isDeviceAudioEnabled = false;
    updateControlButton('btn-device-audio', 'Device audio', false);
    refreshStagePublish();
  }

  /**
   * Show the camera until the published stream is up. Never alongside it:
   * both fill the stage, so the preview would hide a shared screen.
   */
  function renderLocalPreview() {
    var container = document.getElementById('stage-video-container');
    if (!container || getProgramView()) return;

    var videoEl = document.getElementById('video-local-preview');
    if (!videoEl) {
      videoEl = document.createElement('video');
      videoEl.id = 'video-local-preview';
      videoEl.autoplay = true;
      videoEl.playsInline = true;
      videoEl.muted = true;
      videoEl.style.transform = 'scaleX(-1)';
      StageLayout.add(container, videoEl, userRole === 'presenter');
    }

    if (localStreams.camera) {
      var mediaStream = new MediaStream([localStreams.camera]);
      videoEl.srcObject = mediaStream;
    }
  }

  /**
   * Remove local camera preview.
   */
  function removeLocalPreview() {
    var videoEl = document.getElementById('video-local-preview');
    if (videoEl) {
      videoEl.srcObject = null;
      videoEl.remove();
      StageLayout.update(document.getElementById('stage-video-container'));
    }
  }


  // --- Video compositor -------------------------------------------------
  // IVS allows ONE video stream per participant, so screen + webcam are
  // composited locally: screen full-frame (aspect-fit letterboxed — an
  // ultrawide monitor or unusual webcam ratio letterboxes instead of
  // stretching or cropping) with the webcam picture-in-picture bottom-right.
  // The canvas track is what gets published AND recorded, so the presenter's
  // self-view of it is a true PROGRAM monitor: exactly what attendees see.
  let compositor = null;
  const COMPOSITE_W = 1280;
  const COMPOSITE_H = 720;

  // LocalStageStream cache — the SDK diffs published streams by identity.
  var stageStreamCache = new Map();
  function wrapStageStream(track, LocalStageStreamCtor) {
    if (!stageStreamCache.has(track)) {
      stageStreamCache.set(track, new LocalStageStreamCtor(track));
    }
    return stageStreamCache.get(track);
  }

  function drawFitted(ctx, video, dx, dy, dw, dh) {
    var vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return;
    var scale = Math.min(dw / vw, dh / vh); // aspect-fit: letterbox, never crop
    var w = vw * scale, h = vh * scale;
    ctx.drawImage(video, dx + (dw - w) / 2, dy + (dh - h) / 2, w, h);
  }

  function hiddenVideoFor(track) {
    var v = document.createElement('video');
    v.autoplay = true;
    v.playsInline = true;
    v.muted = true;
    v.srcObject = new MediaStream([track]);
    if (v.play) { v.play().catch(function() {}); }
    return v;
  }

  function ensureCompositor() {
    if (compositor) return compositor;
    var canvas = document.createElement('canvas');
    canvas.width = COMPOSITE_W;
    canvas.height = COMPOSITE_H;
    if (!canvas.captureStream) return null; // very old browser — see fallback
    var ctx = canvas.getContext('2d');
    var stream = canvas.captureStream(30);
    compositor = {
      canvas: canvas, ctx: ctx, stream: stream,
      track: stream.getVideoTracks()[0],
      raf: null, screenVideo: null, cameraVideo: null,
      screenTrack: null, cameraTrack: null,
    };
    var render = function() {
      var c = compositor;
      if (!c) return;
      if (c.screenTrack !== localStreams.screen) {
        c.screenTrack = localStreams.screen;
        c.screenVideo = c.screenTrack ? hiddenVideoFor(c.screenTrack) : null;
      }
      if (c.cameraTrack !== localStreams.camera) {
        c.cameraTrack = localStreams.camera;
        c.cameraVideo = c.cameraTrack ? hiddenVideoFor(c.cameraTrack) : null;
      }
      c.ctx.fillStyle = '#000';
      c.ctx.fillRect(0, 0, COMPOSITE_W, COMPOSITE_H);
      if (c.screenVideo && c.cameraVideo) {
        drawFitted(c.ctx, c.screenVideo, 0, 0, COMPOSITE_W, COMPOSITE_H);
        var pipW = Math.round(COMPOSITE_W * 0.25);
        var pipH = Math.round(COMPOSITE_H * 0.25);
        var pipX = COMPOSITE_W - pipW - 16;
        var pipY = COMPOSITE_H - pipH - 16;
        c.ctx.fillStyle = 'rgba(0,0,0,0.65)';
        c.ctx.fillRect(pipX - 2, pipY - 2, pipW + 4, pipH + 4);
        drawFitted(c.ctx, c.cameraVideo, pipX, pipY, pipW, pipH);
      } else if (c.screenVideo) {
        drawFitted(c.ctx, c.screenVideo, 0, 0, COMPOSITE_W, COMPOSITE_H);
      } else if (c.cameraVideo) {
        drawFitted(c.ctx, c.cameraVideo, 0, 0, COMPOSITE_W, COMPOSITE_H);
      }
      c.raf = requestAnimationFrame(render);
    };
    compositor.raf = requestAnimationFrame(render);
    return compositor;
  }

  function teardownCompositor() {
    if (!compositor) return;
    if (compositor.raf) cancelAnimationFrame(compositor.raf);
    try { compositor.track.stop(); } catch (e) {}
    stageStreamCache.delete(compositor.track);
    compositor = null;
  }

  /**
   * The single video track to publish: the compositor canvas while any
   * video source is live; null when none. Fallback for browsers without
   * canvas.captureStream: screen over camera directly.
   */
  function getPublishVideoTrack() {
    if (!localStreams.screen && !localStreams.camera) {
      teardownCompositor();
      return null;
    }
    var c = ensureCompositor();
    if (!c) return localStreams.screen || localStreams.camera;
    return c.track;
  }

  /** What the published video currently contains — for UI/tests. */
  function getPublishVideoMode() {
    if (localStreams.screen && localStreams.camera) return 'composite';
    if (localStreams.screen) return 'screen';
    if (localStreams.camera) return 'camera';
    return 'none';
  }

  // WebAudio mixer state for combining mic + device audio into the single
  // audio stream IVS allows per participant.
  let audioMixer = null;

  /**
   * Pick the single audio track to publish. Mixes mic + device audio via
   * WebAudio when both are live; falls back to whichever exists (mic wins
   * if mixing is unavailable in this browser).
   * @returns {MediaStreamTrack|null}
   */
  function getPublishAudioTrack() {
    const mic = localStreams.mic;
    const device = localStreams.deviceAudio;
    if (mic && device) {
      return getMixedAudioTrack(mic, device);
    }
    teardownAudioMixer();
    return mic || device || null;
  }

  function getMixedAudioTrack(micTrack, deviceTrack) {
    if (audioMixer && audioMixer.micTrack === micTrack && audioMixer.deviceTrack === deviceTrack) {
      return audioMixer.destination.stream.getAudioTracks()[0];
    }
    teardownAudioMixer();
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const context = new AudioCtx();
      const destination = context.createMediaStreamDestination();
      context.createMediaStreamSource(new MediaStream([micTrack])).connect(destination);
      context.createMediaStreamSource(new MediaStream([deviceTrack])).connect(destination);
      audioMixer = { context: context, destination: destination, micTrack: micTrack, deviceTrack: deviceTrack };
      return destination.stream.getAudioTracks()[0];
    } catch (err) {
      console.warn('LiveSession: audio mixing unavailable, publishing mic only', err);
      return micTrack;
    }
  }

  function teardownAudioMixer() {
    if (audioMixer) {
      try { audioMixer.context.close(); } catch (e) {}
      audioMixer = null;
    }
  }

  /**
   * Refresh the stage publish state after local streams change.
   */
  function refreshStagePublish() {
    if (stage && stage.refreshStrategy) {
      stage.refreshStrategy();
    }
  }

  /**
   * Stop every local publishing track and reset its control button. Used when
   * a co-presenter is demoted or an attendee's speak permission is revoked —
   * their new token is SUBSCRIBE-only, so anything still capturing must stop.
   */
  function stopLocalPublishing() {
    if (isScreenSharing) stopScreenShare();
    if (isCameraEnabled) stopWebcam();
    if (isMicEnabled) stopMic();
    if (isDeviceAudioEnabled) stopDeviceAudio();
  }

  /**
   * Leave the current stage and rejoin with a freshly issued token. IVS bakes
   * capabilities (PUBLISH vs SUBSCRIBE) into the token, so the only way to
   * change what a participant may do mid-session is a clean re-join. Called
   * when a role/permission change delivers a new stage token to this user.
   *
   * @param {string} newToken - The replacement participant token.
   */
  async function applyStageToken(newToken) {
    if (!newToken || !window.IVSBroadcastClient) return;
    participantToken = newToken;
    if (stage) {
      try { stage.leave(); } catch (e) { /* already gone */ }
      stage = null;
      stageStrategy = null;
    }
    await joinStage();
  }


  // --- Attendee Controls ---

  /**
   * Toggle hand raise/lower.
   * Req 12.1: Display raised-hand indicator visible to presenter.
   * Req 12.2: Remove indicator when lowered.
   */
  let handRaiseDebounce = false;

  /**
   * Toggle hand raise/lower with debounce.
   * Req 12.1: Display raised-hand indicator visible to presenter.
   * Req 12.2: Remove indicator when lowered.
   */
  function toggleHandRaise() {
    if (handRaiseDebounce) return;
    handRaiseDebounce = true;
    setTimeout(function() { handRaiseDebounce = false; }, 2000);

    isHandRaised = !isHandRaised;
    var action = isHandRaised ? 'raiseHand' : 'lowerHand';
    // No identity in the payload: the server takes userId and display name
    // from the verified connection record, and the name is broadcast to
    // every participant, so the email must never travel here.
    sendWebSocketMessage(action, {});
    updateHandRaiseButton();
  }

  function updateHandRaiseButton() {
    var btn = document.getElementById('btn-hand-raise');
    if (!btn) return;
    btn.textContent = isHandRaised ? 'Lower hand' : 'Raise hand';
    btn.classList.toggle('ctl--on', isHandRaised);
  }

  /**
   * Toggle question form visibility.
   */
  function toggleQuestionForm() {
    var container = document.getElementById('question-form-container');
    if (!container) return;
    container.style.display = container.style.display === 'none' ? 'block' : 'none';
  }

  /**
   * Submit a question to the queue.
   * Req 13.1: Add question to queue in submission order.
   * Req 13.2: Confirm to attendee that question was queued.
   */
  function submitQuestion(event) {
    event.preventDefault();
    var input = document.getElementById('question-input');
    if (!input || !input.value.trim()) return;

    var questionText = input.value.trim();
    // Identity comes from the server-side connection record (see toggleHandRaise).
    sendWebSocketMessage('submitQuestion', { text: questionText });

    // Track in mySubmittedQuestions (Fix #1)
    mySubmittedQuestions.push({ text: questionText, status: 'queued', timestamp: new Date().toISOString() });
    renderMyQuestions();

    input.value = '';
    var confirmation = document.getElementById('question-confirmation');
    if (confirmation) {
      confirmation.style.display = 'block';
      setTimeout(function() {
        confirmation.style.display = 'none';
      }, 3000);
    }
  }

  /**
   * Render the "My Questions" section below the question form (Fix #1).
   */
  function renderMyQuestions() {
    var container = document.getElementById('my-questions-section');
    if (!container) {
      // Create the section if it doesn't exist
      var formContainer = document.getElementById('question-form-container');
      if (!formContainer) return;
      container = document.createElement('div');
      container.id = 'my-questions-section';
      container.className = 'my-questions';
      formContainer.parentNode.insertBefore(container, formContainer.nextSibling);
    }

    if (mySubmittedQuestions.length === 0) {
      container.style.display = 'none';
      return;
    }

    container.style.display = 'block';
    var html = '<h2 class="panel__heading">My questions</h2>';
    mySubmittedQuestions.forEach(function(q) {
      var statusLabel = q.status.charAt(0).toUpperCase() + q.status.slice(1);
      html += '<div class="entry">' + escapeHtml(q.text)
        + ' <span class="my-questions__status my-questions__status--' + q.status + '">(' + statusLabel + ')</span>';
      if (q.answer) {
        html += '<div class="room__ok">A: ' + escapeHtml(q.answer) + '</div>';
      }
      html += '</div>';
    });
    container.innerHTML = html;
  }

  // --- IVS Chat Integration ---

  /**
   * Connect to IVS Chat room.
   * Uses the ChatRoom class from the IVS Chat Messaging SDK.
   */
  async function connectChat() {
    if (!window.IVSChat) {
      console.error('LiveSession: IVS Chat SDK not loaded');
      return;
    }

    try {
      var ChatRoom = window.IVSChat.ChatRoom;
      var SendMessageRequest = window.IVSChat.SendMessageRequest;

      chatRoom = new ChatRoom({
        regionOrUrl: 'us-east-1',
        tokenProvider: function() {
          return Promise.resolve({
            token: chatToken,
            sessionExpirationTime: new Date(Date.now() + 60 * 60 * 1000),
            tokenExpirationTime: new Date(Date.now() + 60 * 60 * 1000)
          });
        }
      });

      // Store request class for use in sendChatMessage
      chatRoom._SendMessageRequest = SendMessageRequest;

      chatRoom.addListener('message', function(message) {
        var senderName = (message.sender && message.sender.attributes && message.sender.attributes.displayName) 
          ? message.sender.attributes.displayName 
          : (message.sender ? message.sender.userId : 'Unknown');
        appendChatMessage(senderName, message.content, 'group');
      });

      chatRoom.addListener('event', function(event) {
        if (event.eventName === 'DIRECT_MESSAGE') {
          var data = JSON.parse(event.attributes.data || '{}');
          appendChatMessage(data.senderId, data.text, 'direct');
        }
      });

      chatRoom.addListener('connect', function() {
        appendSystemMessage('Connected to chat');
      });

      chatRoom.addListener('disconnect', function() {
        appendSystemMessage('Disconnected from chat');
      });

      await chatRoom.connect();
    } catch (err) {
      console.error('LiveSession: Failed to connect to chat', err);
    }
  }

  /**
   * Send a chat message (group or direct).
   */
  function sendChatMessage(event) {
    event.preventDefault();
    var input = document.getElementById('chat-input');
    if (!input || !input.value.trim() || !chatRoom) return;

    var message = input.value.trim();
    var currentTab = getCurrentChatTab();

    if (currentTab === 'group') {
      if (chatRestricted) {
        showNotification(CHAT_RESTRICTED_MESSAGE);
        return;
      }
      var request = new chatRoom._SendMessageRequest(message);
      Promise.resolve(chatRoom.sendMessage(request)).catch(function(err) {
        console.warn('LiveSession: Chat message rejected', err);
        showNotification('Your message was not sent. The chat did not accept it.');
      });
    } else {
      // Direct message — presenter selects recipient from dropdown
      if (userRole === 'presenter') {
        var recipientSelect = document.getElementById('dm-recipient');
        var targetConnectionId = recipientSelect ? recipientSelect.value : '';
        if (!targetConnectionId) {
          showNotification('Please select a recipient for the direct message.');
          return;
        }
        // Send via WebSocket signaling (not IVS Chat) to target specific user
        sendWebSocketMessage('sendDirectMessage', { message: message, targetConnectionId: targetConnectionId });
        appendChatMessage('You (DM)', message, 'direct');
      } else {
        // Attendees send DMs to presenter via WebSocket
        sendWebSocketMessage('sendDirectMessage', { message: message });
        appendChatMessage('You (DM)', message, 'direct');
      }
    }

    input.value = '';
  }

  /**
   * Switch between group and direct chat tabs.
   */
  function switchChatTab(tab) {
    var groupBtn = document.getElementById('btn-chat-group');
    var directBtn = document.getElementById('btn-chat-direct');
    var recipientSelector = document.getElementById('dm-recipient-selector');

    if (groupBtn) groupBtn.classList.toggle('ctl--on', tab === 'group');
    if (directBtn) directBtn.classList.toggle('ctl--on', tab !== 'group');
    // Only presenters choose a recipient
    if (tab === 'group') {
      if (recipientSelector) recipientSelector.style.display = 'none';
    } else if (recipientSelector && userRole === 'presenter') {
      recipientSelector.style.display = 'block';
      updateDmRecipientList();
    }

    // Clear messages and show appropriate tab
    var messagesEl = document.getElementById('chat-messages');
    if (messagesEl) {
      messagesEl.setAttribute('data-tab', tab);
      // Filter messages by tab
      var messages = messagesEl.querySelectorAll('[data-msg-type]');
      for (var i = 0; i < messages.length; i++) {
        var msgType = messages[i].getAttribute('data-msg-type');
        messages[i].style.display = (tab === 'group' && msgType === 'group') || (tab === 'direct' && msgType === 'direct') ? '' : 'none';
      }
    }
  }

  function getCurrentChatTab() {
    var messagesEl = document.getElementById('chat-messages');
    return (messagesEl && messagesEl.getAttribute('data-tab')) || 'group';
  }

  /**
   * Update the DM recipient dropdown with current attendees.
   */
  function updateDmRecipientList() {
    var select = document.getElementById('dm-recipient');
    if (!select) return;

    var currentValue = select.value;
    select.innerHTML = '<option value="">Select recipient…</option>';

    dashboardAttendees.forEach(function(attendee) {
      if (attendee.role !== 'presenter') {
        var option = document.createElement('option');
        option.value = attendee.connectionId;
        option.textContent = (attendee.displayName || attendee.email || attendee.userId) + (attendee.email ? ' (' + attendee.email + ')' : '');
        select.appendChild(option);
      }
    });

    // Restore previous selection if still valid
    if (currentValue) select.value = currentValue;
  }

  /**
   * Linkify plain text — converts URLs to clickable links that open in a new tab.
   * Safely handles HTML entities already escaped.
   */
  function linkifyText(text) {
    var escaped = escapeHtml(text);
    return escaped.replace(/(https?:\/\/[^\s<>"']+)/g, function(url) {
      return '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + url + '</a>';
    });
  }

  /**
   * Append a chat message to the messages container.
   */
  function appendChatMessage(sender, text, type) {
    var messagesEl = document.getElementById('chat-messages');
    if (!messagesEl) return;

    var currentTab = getCurrentChatTab();
    var msgDiv = document.createElement('div');
    msgDiv.className = 'chat__message';
    msgDiv.setAttribute('data-msg-type', type);
    // Hide if not matching current tab
    if (type !== currentTab && currentTab !== 'all') {
      msgDiv.style.display = 'none';
    }
    var prefix = type === 'direct' ? '[DM] ' : '';
    // Autoscroll ONLY when the reader is already at (near) the bottom —
    // yanking the pane down while someone is scrolled up reading history is
    // the "distracting scrolling" complaint. Measured BEFORE the append.
    var nearBottom = (messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight) < 80;
    msgDiv.innerHTML = '<span class="chat__sender">' + prefix + escapeHtml(sender) + '</span>: ' + linkifyText(text);
    messagesEl.appendChild(msgDiv);
    // Use requestAnimationFrame so the DOM has updated before measuring scrollHeight
    requestAnimationFrame(function() {
      if (nearBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
    });

    // Notification sound for messages not from self (Fix #2)
    var isSelf = (sender === currentUserEmail || sender === currentUserId || sender === 'You (DM)');
    if (!isSelf) {
      playNotificationSound();
      // Show unread badge if document is hidden
      if (document.hidden) {
        unreadMessageCount++;
        showUnreadBadge();
      }
    }
  }

  /**
   * Append a system message to chat.
   */
  function appendSystemMessage(text) {
    var messagesEl = document.getElementById('chat-messages');
    if (!messagesEl) return;

    var msgDiv = document.createElement('div');
    msgDiv.className = 'chat__message chat__message--system';
    var nearBottom = (messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight) < 80;
    msgDiv.textContent = text;
    messagesEl.appendChild(msgDiv);
    if (nearBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  /**
   * Show/hide unread message badge on chat panel header (Fix #2).
   */
  function showUnreadBadge() {
    var chatPanel = document.getElementById('chat-panel');
    if (!chatPanel) return;
    var badge = document.getElementById('chat-unread-badge');
    if (!badge) {
      badge = document.createElement('span');
      badge.id = 'chat-unread-badge';
      badge.className = 'chat__unread';
      var header = chatPanel.querySelector('div');
      if (header) header.appendChild(badge);
    }
    badge.style.display = 'inline-block';
  }

  function hideUnreadBadge() {
    var badge = document.getElementById('chat-unread-badge');
    if (badge) badge.style.display = 'none';
    unreadMessageCount = 0;
  }

  // Clear unread badge when page becomes visible (Fix #2)
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', function() {
      if (!document.hidden) {
        hideUnreadBadge();
      }
    });
  }

  /**
   * Handle typing indicator — send typing event debounced (Fix #3).
   */
  function handleTypingInput() {
    var now = Date.now();
    if (now - lastTypingSent > 3000) {
      lastTypingSent = now;
      sendWebSocketMessage('typing', {});
    }
  }

  /**
   * Show "Someone is typing..." indicator (Fix #3).
   */
  function showTypingIndicator(displayName) {
    var messagesEl = document.getElementById('chat-messages');
    if (!messagesEl) return;

    var indicator = document.getElementById('typing-indicator');
    if (!indicator) {
      indicator = document.createElement('div');
      indicator.id = 'typing-indicator';
      indicator.className = 'chat__typing';
      messagesEl.parentNode.insertBefore(indicator, messagesEl.nextSibling);
    }
    indicator.textContent = (displayName || 'Someone') + ' is typing…';
    indicator.style.display = 'block';

    if (typingTimeout) clearTimeout(typingTimeout);
    typingTimeout = setTimeout(function() {
      indicator.style.display = 'none';
    }, 3000);
  }

  // --- Captions (Web Speech API) ---

  let transcriptionActive = false;
  let speechRecognition = null;

  /**
   * Add a "Start Captions" button to the caption area for presenters.
   */
  function addCaptionControlButton() {
    var captionArea = document.getElementById('caption-area');
    if (!captionArea) return;

    var headerDiv = captionArea.querySelector('div');
    if (!headerDiv) return;

    // Check if Web Speech API is available
    if (!('webkitSpeechRecognition' in window) && !('SpeechRecognition' in window)) {
      var note = document.createElement('span');
      note.textContent = 'Captions unavailable. Use Chrome or Edge.';
      headerDiv.appendChild(note);
      return;
    }

    var btn = document.createElement('button');
    btn.id = 'btn-start-captions';
    btn.textContent = 'Start captions';
    btn.className = 'ctl ctl--sm';
    btn.onclick = function() {
      if (transcriptionActive) {
        stopTranscription();
      } else {
        startTranscription();
      }
    };
    headerDiv.appendChild(btn);
  }

  /**
   * Start live captions using the Web Speech API (SpeechRecognition).
   * Zero setup, zero cost, works in Chrome/Edge, captures mic audio
   * via browser-native speech recognition.
   */
  function startTranscription() {
    var SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      showNotification('Captions require Chrome or Edge browser.');
      return;
    }

    var btn = document.getElementById('btn-start-captions');

    speechRecognition = new SpeechRecognition();
    speechRecognition.continuous = true;
    speechRecognition.interimResults = true;

    // Map caption language selector to BCP-47 codes
    var langMap = { 'en': 'en-US', 'es': 'es-ES', 'fr': 'fr-FR', 'de': 'de-DE', 'pt': 'pt-BR', 'ja': 'ja-JP', 'ko': 'ko-KR', 'zh': 'zh-CN' };
    speechRecognition.lang = langMap[captionLanguage] || 'en-US';

    speechRecognition.onresult = function(event) {
      var transcript = '';
      var isFinal = false;
      for (var i = event.resultIndex; i < event.results.length; i++) {
        transcript += event.results[i][0].transcript;
        if (event.results[i].isFinal) {
          isFinal = true;
        }
      }
      displayCaption(transcript);
      if (isFinal && transcript.trim()) {
        broadcastCaptionToAttendees(transcript.trim(), captionLanguage);
      }
    };

    speechRecognition.onerror = function(event) {
      if (event.error === 'no-speech') return; // Normal — silence
      if (event.error === 'aborted') return; // We stopped it
      console.error('SpeechRecognition error:', event.error);
      showNotification('Caption error: ' + event.error);
    };

    // Auto-restart on end (browser stops after silence or time limits)
    speechRecognition.onend = function() {
      if (transcriptionActive) {
        try { speechRecognition.start(); } catch (e) {}
      }
    };

    try {
      speechRecognition.start();
      transcriptionActive = true;
      if (btn) {
        btn.textContent = 'Stop captions';
        btn.classList.add('ctl--danger');
      }
      setCaptionNote('Listening…');
    } catch (err) {
      showNotification('Failed to start captions: ' + err.message);
    }
  }

  /**
   * Stop live captions and clean up.
   */
  function stopTranscription() {
    transcriptionActive = false;
    if (speechRecognition) {
      speechRecognition.abort();
      speechRecognition = null;
    }

    var btn = document.getElementById('btn-start-captions');
    if (btn) {
      btn.textContent = 'Start captions';
      btn.classList.remove('ctl--danger');
    }

    setCaptionNote('Captions stopped');
  }

  /**
   * Broadcast a caption to all attendees via WebSocket.
   * @param {string} text - The transcribed text.
   * @param {string} language - The language code.
   */
  function broadcastCaptionToAttendees(text, language) {
    sendWebSocketMessage('broadcastCaption', {
      text: text,
      language: language || 'en',
      isFinal: true,
    });
  }

  /**
   * Set the caption language. For a presenter this sets the Web Speech API
   * recognition language (what the browser transcribes from their mic) —
   * captions are broadcast in whatever language the presenter speaks. For
   * everyone else it also tells the signaling server which caption lane this
   * connection wants, so the server can translate incoming captions into it.
   */
  function setCaptionLanguage(langCode) {
    captionLanguage = langCode;
    // Update speech recognition language if active
    if (speechRecognition && transcriptionActive) {
      var langMap = { 'en': 'en-US', 'es': 'es-ES', 'fr': 'fr-FR', 'de': 'de-DE', 'pt': 'pt-BR', 'ja': 'ja-JP', 'ko': 'ko-KR', 'zh': 'zh-CN' };
      speechRecognition.lang = langMap[langCode] || 'en-US';
      // Restart to apply new language
      try { speechRecognition.abort(); } catch (e) {}
      try { speechRecognition.start(); } catch (e) {}
    }
    // Viewers (attendee / co-presenter / speak-granted): sync the selection
    // to the server so caption fan-out targets this connection's lane, and
    // keep it for their next session.
    if (userRole !== 'presenter') {
      CaptionLanguage.remember(langCode);
      sendWebSocketMessage('setCaptionLanguage', { language: langCode });
    }
  }

  /**
   * Display a caption line.
   * Req 19.3: Display captions with no more than 5 seconds delay.
   */
  function displayCaption(text) {
    var captionEl = document.getElementById('caption-text');
    if (captionEl) {
      captionEl.textContent = text;
      captionEl.classList.remove('captions__text--idle');
    }
  }

  /**
   * Show a note where captions will appear, set apart from spoken words.
   */
  function setCaptionNote(text) {
    var captionEl = document.getElementById('caption-text');
    if (captionEl) {
      captionEl.textContent = text;
      captionEl.classList.add('captions__text--idle');
    }
  }

  // --- Presenter Dashboard ---

  /**
   * Switch the active tab in the presenter dashboard.
   */
  function switchDashboardTab(tab) {
    dashboardActiveTab = tab;
    // Bans live only in DynamoDB, so refresh the list every time the tab
    // opens (the server replies with a BAN_LIST message).
    if (tab === 'bans') {
      sendWebSocketMessage('listBans', {});
    }
    var tabs = ['attendees', 'questions', 'hands', 'bans'];
    tabs.forEach(function(t) {
      var btn = document.getElementById('dashboard-tab-' + t);
      var panel = document.getElementById('dashboard-panel-' + t);
      if (btn && panel) {
        btn.classList.toggle('tab--on', t === tab);
        panel.style.display = t === tab ? 'block' : 'none';
      }
    });
  }

  /**
   * Render the attendees list in the dashboard panel.
   * Shows two sections: registered users (top) and anonymous users (bottom).
   * Req 4.1: Display anonymous users visually separated from registered users.
   * Req 4.3: Display anonymous users with "Anon-{6 hex chars}" labels.
   * Req 4.4: Display total count of currently connected anonymous users.
   */
  function renderDashboardAttendees() {
    var panel = document.getElementById('dashboard-panel-attendees');
    if (!panel) return;
    // Join/leave churn re-renders this list; preserve the scroll position
    // of the surrounding pane so the re-render doesn't yank it around.
    var scrollHost = document.getElementById('dashboard-content');
    var savedScroll = scrollHost ? scrollHost.scrollTop : 0;

    var totalCount = dashboardAttendees.length + dashboardAnonymousAttendees.length;
    var countEl = document.getElementById('dashboard-count-attendees');
    if (countEl) countEl.textContent = totalCount;

    var html = '';

    // --- Registered Users Section (top) ---
    html += '<h2 class="panel__heading">Registered users (' + dashboardAttendees.length + ')</h2>';

    if (dashboardAttendees.length === 0) {
      html += '<p class="panel__note">No registered attendees connected</p>';
    } else {
      dashboardAttendees.forEach(function(attendee) {
        function action(name, label, title, look) {
          return '<button class="ctl ctl--sm' + (look || '') + '" data-action="' + name + '" data-connection-id="' + escapeHtml(attendee.connectionId) + '" data-user-id="' + escapeHtml(attendee.userId) + '" title="' + title + '">' + label + '</button>';
        }

        var isPresenter = attendee.role === 'presenter';
        var roleBadge = '<span class="entry__role' + (isPresenter ? ' entry__role--presenter' : '') + '">' + escapeHtml(attendee.role || 'attendee') + '</span>';

        var promoteHtml = '';
        var moderationHtml = '';
        if (!isPresenter) {
          promoteHtml = attendee.role === 'co-presenter'
            ? action('demote-user', 'Demote', 'Demote to attendee')
            : action('promote-user', 'Promote', 'Promote to co-presenter');
          moderationHtml = '<div class="entry__actions">'
            + action('mute-user', 'Mute', 'Mute this user\'s audio — they won\'t be able to unmute until you grant permission again')
            + action('mute-user-video', 'Video off', 'Disable this user\'s video — their camera feed stops for everyone')
            + action('restrict-user-chat', 'Chat off', 'Restrict chat — this user won\'t be able to send messages')
            + action('restrict-user-questions', 'Questions off', 'Restrict questions — this user won\'t be able to submit questions')
            + action('kick-user', 'Kick', 'Kick — remove this user from the session immediately', ' ctl--danger')
            + action('ban-user', 'Ban', 'Ban — permanently block this user from rejoining this event', ' ctl--danger')
            + '</div>';
        }

        html += '<div class="entry registered-attendee-entry" data-user-id="' + escapeHtml(attendee.userId) + '">'
          + '<div class="entry__top">'
          + '<div class="entry__text">'
          + '<span class="entry__name">' + escapeHtml(attendee.displayName || 'Unknown') + '</span> '
          + '<span class="entry__detail">' + escapeHtml(attendee.email || '') + '</span>'
          + '</div>'
          + '<div class="entry__actions">' + promoteHtml + roleBadge + '</div>'
          + '</div>'
          + moderationHtml
          + '</div>';
      });
    }

    // --- Anonymous Users Section (bottom) ---
    html += '<h2 class="panel__heading">Anonymous viewers (<span id="dashboard-anonymous-count">' + dashboardAnonymousAttendees.length + '</span>)</h2>';

    if (dashboardAnonymousAttendees.length === 0) {
      html += '<p class="panel__note">No anonymous viewers connected</p>';
    } else {
      dashboardAnonymousAttendees.forEach(function(anon) {
        html += '<div class="entry"><div class="entry__top">'
          + '<span class="entry__name"'
          + (anon.joinedAt ? ' title="Joined ' + escapeHtml(new Date(anon.joinedAt).toLocaleTimeString()) + '"' : '')
          + '>' + escapeHtml(anon.displayLabel) + '</span>'
          + '<span class="entry__role">viewer</span>'
          + '</div></div>';
      });
    }

    panel.innerHTML = html;
    if (scrollHost) scrollHost.scrollTop = savedScroll;

    // Attach hover event listeners to registered user entries for profile popover
    var registeredEntries = panel.querySelectorAll('.registered-attendee-entry[data-user-id]');
    registeredEntries.forEach(function(entry) {
      var userId = entry.getAttribute('data-user-id');
      entry.addEventListener('mouseenter', function() {
        showUserProfilePopover(userId, entry);
      });
      entry.addEventListener('mouseleave', function() {
        dismissProfilePopover();
      });
    });
  }

  /**
   * Render the questions queue in the dashboard panel.
   * Shows two sections: "Pending" and "Answered".
   */
  function renderDashboardQuestions() {
    var panel = document.getElementById('dashboard-panel-questions');
    if (!panel) return;

    var countEl = document.getElementById('dashboard-count-questions');
    if (countEl) countEl.textContent = dashboardQuestions.length;

    var html = '';

    function entry(q, prefix, extra, right) {
      var timeStr = q.submittedAt ? new Date(q.submittedAt).toLocaleTimeString() : '';
      return '<div class="entry"><div class="entry__top">'
        + '<div class="entry__text">'
        + '<p>' + prefix + escapeHtml(q.text) + '</p>'
        + extra
        + '<span class="entry__detail">' + escapeHtml(q.displayName || 'Anonymous') + ' · ' + timeStr + '</span>'
        + '</div>'
        + right
        + '</div></div>';
    }

    // Pending section
    html += '<h2 class="panel__heading">Pending</h2>';
    if (dashboardQuestions.length === 0) {
      html += '<p class="panel__note">No pending questions</p>';
    } else {
      dashboardQuestions.forEach(function(q) {
        var target = '" data-question-id="' + escapeHtml(q.questionId) + '"';
        var stamp = ' data-timestamp="' + escapeHtml(q.submittedAt || q.timestamp || '') + '"';
        html += entry(q, '', '', '<div class="entry__actions">'
          + '<button class="ctl ctl--sm ctl--on" data-action="answer-question' + target + stamp + '>Answer</button>'
          + '<button class="ctl ctl--sm" data-action="pin-question' + target + ' data-text="' + escapeHtml(q.text) + '" data-display-name="' + escapeHtml(q.displayName || 'Anonymous') + '">Pin</button>'
          + '<button class="ctl ctl--sm" data-action="dismiss-question' + target + stamp + '>Dismiss</button>'
          + '</div>');
      });
    }

    // Answered section
    if (dashboardAnsweredQuestions.length > 0) {
      html += '<h2 class="panel__heading">Answered</h2>';
      dashboardAnsweredQuestions.forEach(function(q) {
        html += entry(q, 'Q: ',
          q.answer ? '<p class="room__ok">A: ' + escapeHtml(q.answer) + '</p>' : '',
          '<span class="entry__role">Answered</span>');
      });
    }

    panel.innerHTML = html;
  }

  /**
   * Render the raised hands list in the dashboard panel.
   */
  function renderDashboardHands() {
    var panel = document.getElementById('dashboard-panel-hands');
    if (!panel) return;

    var countEl = document.getElementById('dashboard-count-hands');
    if (countEl) countEl.textContent = dashboardHands.length;

    if (dashboardHands.length === 0) {
      panel.innerHTML = '<p class="panel__note">No raised hands</p>';
      return;
    }

    var html = '';
    dashboardHands.forEach(function(h) {
      var timeStr = h.timestamp ? new Date(h.timestamp).toLocaleTimeString() : '';
      var target = '" data-user-id="' + escapeHtml(h.userId) + '" data-timestamp="' + escapeHtml(h.timestamp || '') + '"';
      html += '<div class="entry"><div class="entry__top">'
        + '<div class="entry__text">'
        + '<span class="entry__name">' + escapeHtml(h.displayName || 'Unknown') + '</span> '
        + '<span class="entry__detail">' + timeStr + '</span>'
        + '</div>'
        + '<div class="entry__actions">'
        + '<button class="ctl ctl--sm ctl--on" data-action="acknowledge-hand' + target + '>Acknowledge</button>'
        + '<button class="ctl ctl--sm" data-action="dismiss-hand' + target + '>Dismiss</button>'
        + '</div>'
        + '</div></div>';
    });
    panel.innerHTML = html;
  }

  // --- Presenter Action Functions ---

  /**
   * Acknowledge a raised hand — grants speak permission.
   * Req 4.2: Remove hand record, broadcast HAND_LOWERED, grant speak.
   */
  /**
   * Render the banned-users list in the dashboard panel.
   * Data arrives via the BAN_LIST message in response to `listBans`.
   */
  function renderDashboardBans() {
    var panel = document.getElementById('dashboard-panel-bans');
    if (!panel) return;

    var countEl = document.getElementById('dashboard-count-bans');
    if (countEl) countEl.textContent = dashboardBans.length;

    if (dashboardBans.length === 0) {
      panel.innerHTML = '<p class="panel__note">No banned users.</p>';
      return;
    }

    var html = '';
    dashboardBans.forEach(function(ban) {
      html += '<div class="entry"><div class="entry__top"><div class="entry__text">';
      html += '<div class="entry__name">' + escapeHtml(ban.userId || 'unknown') + '</div>';
      if (ban.reason) {
        html += '<div class="entry__detail">' + escapeHtml(ban.reason) + '</div>';
      }
      if (ban.timestamp) {
        html += '<div class="entry__detail">' + escapeHtml(new Date(ban.timestamp).toLocaleString()) + '</div>';
      }
      html += '</div>';
      html += '<button class="ctl ctl--sm" data-action="unban-user" data-user-id="' + escapeHtml(ban.userId) + '" aria-label="Unban user">Unban</button>';
      html += '</div></div>';
    });
    panel.innerHTML = html;
  }

  /**
   * Lift a ban so the user can rejoin the event.
   */
  function unbanUser(userId) {
    if (!confirm('Unban this user? They will be able to rejoin the event.')) return;
    sendWebSocketMessage('unbanUser', { userId: userId });
    // Optimistic removal; the next tab open re-syncs from the server.
    dashboardBans = dashboardBans.filter(function(ban) { return ban.userId !== userId; });
    renderDashboardBans();
    showNotification('User unbanned');
  }

  function acknowledgeHand(userId, timestamp) {
    sendWebSocketMessage('acknowledgeHand', { userId: userId, timestamp: timestamp });
  }

  /**
   * Dismiss a raised hand — no speak permission granted.
   * Req 4.3: Remove hand record, broadcast HAND_LOWERED, no speak grant.
   */
  function dismissHand(userId, timestamp) {
    sendWebSocketMessage('dismissHand', { userId: userId, timestamp: timestamp });
  }

  /**
   * Mark a question as answered.
   * Req 3.2: Update status to "answered", broadcast QUESTION_ANSWERED.
   */
  function answerQuestion(questionId, timestamp) {
    var answer = prompt('Type your answer:');
    if (answer === null) return; // cancelled
    sendWebSocketMessage('answerQuestion', { questionId: questionId, timestamp: timestamp, answer: answer });
  }

  /**
   * Dismiss a question from the queue.
   * Req 3.3: Update status to "dismissed", broadcast QUESTION_DISMISSED.
   */
  function dismissQuestion(questionId, timestamp) {
    sendWebSocketMessage('dismissQuestion', { questionId: questionId, timestamp: timestamp });
  }

  /**
   * Pin a question so it's visible to all participants.
   * Prompts the presenter for an answer before pinning.
   */
  function pinQuestion(questionId, text, displayName) {
    var answer = prompt('Type your answer (or leave blank to pin without answer):') || '';
    sendWebSocketMessage('pinQuestion', { questionId: questionId, text: text, displayName: displayName, answer: answer });
  }

  /**
   * Unpin the currently pinned question.
   */
  function unpinQuestion(questionId) {
    sendWebSocketMessage('unpinQuestion', { questionId: questionId });
  }

  /**
   * Render the pinned question banner above the video area.
   * Visible to all users (presenter and attendees).
   * Shows answer if provided.
   */
  function renderPinnedQuestion() {
    var existing = document.getElementById('pinned-question-banner');
    if (existing) existing.remove();

    if (!pinnedQuestion) return;

    var container = document.getElementById('stage-video-container');
    if (!container) return;

    var banner = document.createElement('div');
    banner.id = 'pinned-question-banner';
    banner.className = 'room__pinned';
    banner.setAttribute('role', 'status');
    banner.setAttribute('aria-live', 'polite');

    var textContent = '';
    if (pinnedQuestion.answer) {
      textContent = 'Q: ' + escapeHtml(pinnedQuestion.text) + ' A: ' + escapeHtml(pinnedQuestion.answer);
    } else {
      textContent = escapeHtml(pinnedQuestion.text);
    }

    var textHtml = '<div>' + textContent
      + ' <span class="room__pinned-by">' + escapeHtml(pinnedQuestion.displayName || 'Anonymous') + '</span></div>';

    var unpinHtml = '';
    if (userRole === 'presenter') {
      unpinHtml = '<button class="ctl ctl--sm" data-action="unpin-question" data-question-id="' + escapeHtml(pinnedQuestion.questionId) + '">Unpin</button>';
    }

    banner.innerHTML = textHtml + unpinHtml;
    container.insertBefore(banner, container.firstChild);
  }

  /**
   * Request initial dashboard state from the server.
   * Called when dashboard renders and on WebSocket reconnect.
   */
  function requestDashboardState() {
    sendWebSocketMessage('getAttendeeList', {});
    sendWebSocketMessage('getQuestionQueue', {});
    sendWebSocketMessage('getHandsList', {});
  }

  // --- Countdown Timer ---

  /**
   * Initialize the countdown timer from session state.
   * Req 7.1: Include scheduledEnd in session state for client-side countdown.
   * Req 7.5: Hide countdown for open-ended events.
   * @param {string|null} endTime - ISO 8601 scheduledEnd or null for open-ended.
   */
  function initCountdown(endTime) {
    scheduledEnd = endTime || null;
    if (countdownInterval) {
      clearInterval(countdownInterval);
      countdownInterval = null;
    }

    var timerEl = document.getElementById('countdown-timer');
    if (!timerEl) return;

    if (!scheduledEnd) {
      timerEl.style.display = 'none';
      return;
    }

    timerEl.style.display = 'inline-block';
    updateCountdownDisplay();
    countdownInterval = setInterval(updateCountdownDisplay, 1000);
  }

  /**
   * Update the countdown display element with remaining time.
   * Format: "Xh Ym Zs remaining" or "Ym Zs remaining" if under 1 hour.
   */
  function updateCountdownDisplay() {
    var timerEl = document.getElementById('countdown-timer');
    if (!timerEl || !scheduledEnd) return;

    var now = Date.now();
    var endMs = new Date(scheduledEnd).getTime();
    var remainingMs = endMs - now;

    if (remainingMs <= 0) {
      timerEl.textContent = '0s remaining';
      timerEl.classList.add('room__timer--last');
      if (countdownInterval) {
        clearInterval(countdownInterval);
        countdownInterval = null;
      }
      return;
    }

    var totalSeconds = Math.floor(remainingMs / 1000);
    var hours = Math.floor(totalSeconds / 3600);
    var minutes = Math.floor((totalSeconds % 3600) / 60);
    var seconds = totalSeconds % 60;

    var display = '';
    if (hours > 0) {
      display = hours + 'h ' + minutes + 'm ' + seconds + 's remaining';
    } else {
      display = minutes + 'm ' + seconds + 's remaining';
    }

    timerEl.textContent = display;

    // Visual styling based on remaining time
    timerEl.classList.toggle('room__timer--last', totalSeconds <= 60);
    timerEl.classList.toggle('room__timer--soon', totalSeconds > 60 && totalSeconds <= 300);
  }

  /**
   * Show a time warning alert banner.
   * Req 7.3: TIME_WARNING at 5 minutes.
   * Req 7.4: FINAL_WARNING at 1 minute.
   * @param {string} type - 'TIME_WARNING' or 'FINAL_WARNING'
   * @param {object} data - { remainingSeconds, scheduledEnd, message }
   */
  function showTimeWarning(type, data) {
    var container = document.getElementById('live-session-container');
    if (!container) return;

    var alertEl = document.createElement('div');
    alertEl.setAttribute('role', 'alert');
    alertEl.setAttribute('aria-live', 'assertive');

    if (type === 'FINAL_WARNING') {
      alertEl.className = 'toast toast--urgent';
      alertEl.textContent = data.message || 'Event ending in 1 minute';
    } else {
      alertEl.className = 'toast toast--warning';
      alertEl.textContent = data.message || 'Event ending in 5 minutes';
    }

    document.body.appendChild(alertEl);

    setTimeout(function() {
      alertEl.remove();
    }, 8000);
  }

  /**
   * Handle DURATION_EXTENDED message: update scheduledEnd and reset countdown.
   * Req 6.4: Broadcast DURATION_EXTENDED to update clients.
   * @param {object} data - { newScheduledEnd, additionalMinutes, remainingSeconds, newDurationMinutes }
   */
  function handleDurationExtended(data) {
    if (data.newScheduledEnd) {
      scheduledEnd = data.newScheduledEnd;
      if (countdownInterval) {
        clearInterval(countdownInterval);
      }
      var timerEl = document.getElementById('countdown-timer');
      if (timerEl) {
        timerEl.style.display = 'inline-block';
      }
      updateCountdownDisplay();
      countdownInterval = setInterval(updateCountdownDisplay, 1000);
      showNotification('Event extended by ' + data.additionalMinutes + ' minutes');
    }
  }

  /**
   * Handle EVENT_ENDED — clear the video container and show an ended message.
   * If a recording URL is available, show a link to it.
   */
  function handleEventEnded(data) {
    // Stop countdown
    if (countdownInterval) {
      clearInterval(countdownInterval);
      countdownInterval = null;
    }

    setStatus('Ended');

    // Tear down the device picker (and any other body-appended overlay) that
    // may still be open when the session ends, so it can't block the ended
    // state or the next page after navigating away.
    removeBodyOverlays();

    // The session is over — remove the presenter/publish controls and
    // dashboard outright. Leaving them rendered stranded the End Session
    // button on its disabled "Ending…" state forever.
    ['presenter-controls', 'publish-controls', 'presenter-dashboard'].forEach(function(id) {
      var el = document.getElementById(id);
      if (el) el.style.display = 'none';
    });

    // Clear all video/audio elements from the stage container
    var videoContainer = document.getElementById('stage-video-container');
    if (videoContainer) {
      // Remove all video and audio children
      var media = videoContainer.querySelectorAll('video, audio');
      media.forEach(function(el) { el.srcObject = null; el.remove(); });

      // Show ended message
      var recordingHtml = '';
      if (data && data.hlsPlaybackUrl) {
        recordingHtml = '<a href="#/events/' + escapeHtml(eventId) + '" class="btn btn--outline">View recording</a>';
      } else {
        recordingHtml = '<p>A recording will be available shortly.</p>';
      }

      videoContainer.innerHTML =
        '<div class="room__message">' +
          '<h2>This event has ended</h2>' +
          '<p>Thanks for joining!</p>' +
          recordingHtml +
        '</div>';
    }

    // Show notification to all participants
    if (userRole !== 'presenter') {
      showNotification('The event has ended. Thank you for attending!');
    }

    // Fetch the event detail page to get the recording URL if not in the WS message
    if (eventId && (!data || !data.hlsPlaybackUrl)) {
      var apiBase = window.API_BASE_URL || '/api';
      fetch(apiBase + '/events/' + encodeURIComponent(eventId))
        .then(function(r) { return r.json(); })
        .then(function(evt) {
          if (evt.hlsPlaybackUrl || evt.recordingUrl) {
            var url = evt.hlsPlaybackUrl || evt.recordingUrl;
            var recordingBtn = videoContainer && videoContainer.querySelector('a.btn--outline');
            if (!recordingBtn && videoContainer) {
              var p = videoContainer.querySelector('p:last-child');
              if (p) {
                p.innerHTML = '<a href="#/events/' + escapeHtml(eventId) + '" class="btn btn--outline">View recording</a>';
              }
            }
          }
        })
        .catch(function() {});
    }
  }

  // --- WebSocket Connection ---

  /**
   * Connect to the signaling WebSocket for hand-raising, questions, etc.
   */
  function connectWebSocket(wsUrl) {
    if (!wsUrl) return;

    try {
      websocket = new WebSocket(wsUrl);

      websocket.onopen = function() {
        console.log('LiveSession: WebSocket connected');
        // Re-request dashboard state on reconnect (Task 7.4)
        if (userRole === 'presenter') {
          requestDashboardState();
        }
        // Tell the server which language to translate into. It's stored on
        // the connection row, so every reconnect has to send it again.
        if (userRole !== 'presenter' && captionLanguage !== 'original') {
          sendWebSocketMessage('setCaptionLanguage', { language: captionLanguage });
        }
      };

      websocket.onmessage = function(event) {
        handleWebSocketMessage(event.data);
      };

      websocket.onclose = function() {
        console.log('LiveSession: WebSocket disconnected');
        // Only reconnect if not intentionally disconnected
        if (websocket !== null) {
          setTimeout(function() {
            connectWebSocket(wsUrl);
          }, 3000);
        }
      };

      websocket.onerror = function(err) {
        console.error('LiveSession: WebSocket error', err);
      };
    } catch (err) {
      console.error('LiveSession: Failed to connect WebSocket', err);
    }
  }

  /**
   * Send a message over the signaling WebSocket.
   */
  function sendWebSocketMessage(action, data) {
    if (!websocket || websocket.readyState !== WebSocket.OPEN) {
      console.warn('LiveSession: WebSocket not connected');
      return;
    }
    websocket.send(JSON.stringify({
      action: action,
      eventId: eventId,
      data: data
    }));
  }

  /**
   * Handle incoming WebSocket messages.
   */
  function handleWebSocketMessage(rawData) {
    try {
      var msg = JSON.parse(rawData);
      switch (msg.type) {
        case 'ATTENDEE_JOINED':
          if (msg.data && userRole === 'presenter') {
            // The full list can arrive first and already include them.
            dashboardAttendees = dashboardAttendees.filter(function(a) {
              return a.connectionId !== msg.data.connectionId;
            });
            dashboardAttendees.push({
              userId: msg.data.userId,
              displayName: msg.data.displayName,
              email: msg.data.email,
              role: msg.data.role,
              connectionId: msg.data.connectionId
            });
            renderDashboardAttendees();
          }
          break;
        case 'ATTENDEE_LEFT':
          if (msg.data && userRole === 'presenter') {
            dashboardAttendees = dashboardAttendees.filter(function(a) {
              // Remove by connectionId when the payload carries one: a user who
              // rejoins gets a FRESH row with the same userId, and the OLD
              // socket's late $disconnect must not wipe that new row. Fall back
              // to userId only for older payloads without a connectionId.
              if (msg.data.connectionId) {
                return a.connectionId !== msg.data.connectionId;
              }
              return a.userId !== msg.data.userId;
            });
            // Guests leave through this message too, named by their short id.
            dashboardAnonymousAttendees = dashboardAnonymousAttendees.filter(function(a) {
              return 'anon-' + (a.fingerprint || '').substring(0, 8) !== msg.data.userId;
            });
            renderDashboardAttendees();
          }
          break;
        case 'ATTENDEE_LIST':
          if (msg.data && userRole === 'presenter') {
            dashboardAttendees = msg.data.attendees || [];
            renderDashboardAttendees();
          }
          break;
        case 'ANON_JOINED':
          if (msg.data && userRole === 'presenter') {
            dashboardAnonymousAttendees = dashboardAnonymousAttendees.filter(function(a) {
              return a.fingerprint !== msg.data.fingerprint;
            });
            dashboardAnonymousAttendees.push({
              fingerprint: msg.data.fingerprint,
              displayLabel: msg.data.label || ('Anon-' + (msg.data.fingerprint || '').substring(0, 6)),
              sessionId: msg.data.sessionId,
              joinedAt: msg.data.joinedAt || new Date().toISOString()
            });
            renderDashboardAttendees();
          }
          break;
        case 'ANON_LEFT':
          if (msg.data && userRole === 'presenter') {
            dashboardAnonymousAttendees = dashboardAnonymousAttendees.filter(function(a) {
              return a.fingerprint !== msg.data.fingerprint;
            });
            renderDashboardAttendees();
          }
          break;
        case 'ANON_LIST':
          if (msg.data && userRole === 'presenter') {
            dashboardAnonymousAttendees = (msg.data.anonymous || []).map(function(a) {
              return {
                fingerprint: a.fingerprint,
                displayLabel: a.label || ('Anon-' + (a.fingerprint || '').substring(0, 6)),
                sessionId: a.sessionId,
                joinedAt: a.joinedAt
              };
            });
            renderDashboardAttendees();
          }
          break;
        case 'QUESTION_SUBMITTED':
          if (msg.data && userRole === 'presenter') {
            dashboardQuestions.push({
              questionId: msg.data.questionId,
              userId: msg.data.userId,
              displayName: msg.data.displayName,
              text: msg.data.text,
              submittedAt: msg.data.submittedAt || msg.data.timestamp
            });
            renderDashboardQuestions();
          }
          break;
        case 'QUESTION_ANSWERED':
          if (msg.data && userRole === 'presenter') {
            var answeredQ = dashboardQuestions.find(function(q) {
              return q.questionId === msg.data.questionId;
            });
            dashboardQuestions = dashboardQuestions.filter(function(q) {
              return q.questionId !== msg.data.questionId;
            });
            if (answeredQ) {
              answeredQ.answer = msg.data.answer || '';
              dashboardAnsweredQuestions.push(answeredQ);
            }
            renderDashboardQuestions();
          } else {
            // Update mySubmittedQuestions if this is our question (Fix #1)
            var myQ = mySubmittedQuestions.find(function(q) { return q.status === 'queued'; });
            if (myQ) {
              myQ.status = 'answered';
              myQ.answer = msg.data.answer || '';
              renderMyQuestions();
            }
            var answerText = msg.data.answer ? ': ' + msg.data.answer : '';
            showNotification('Your question has been answered' + answerText);
          }
          break;
        case 'QUESTION_DISMISSED':
          if (msg.data && userRole === 'presenter') {
            dashboardQuestions = dashboardQuestions.filter(function(q) {
              return q.questionId !== msg.data.questionId;
            });
            renderDashboardQuestions();
          } else {
            // Update mySubmittedQuestions (Fix #1)
            var myDismissedQ = mySubmittedQuestions.find(function(q) { return q.status === 'queued'; });
            if (myDismissedQ) {
              myDismissedQ.status = 'dismissed';
              renderMyQuestions();
            }
            showNotification('Your question was dismissed.');
          }
          break;
        case 'QUESTION_QUEUE':
          if (msg.data && userRole === 'presenter') {
            dashboardQuestions = msg.data.questions || [];
            dashboardAnsweredQuestions = msg.data.answered || [];
            renderDashboardQuestions();
          }
          break;
        case 'QUESTION_PINNED':
          if (msg.data) {
            pinnedQuestion = {
              questionId: msg.data.questionId,
              text: msg.data.text,
              displayName: msg.data.displayName,
              answer: msg.data.answer || ''
            };
            renderPinnedQuestion();
          }
          break;
        case 'QUESTION_UNPINNED':
          pinnedQuestion = null;
          renderPinnedQuestion();
          break;
        case 'HAND_RAISED':
          if (msg.data && userRole === 'presenter') {
            dashboardHands.push({
              userId: msg.data.userId,
              displayName: msg.data.displayName,
              timestamp: msg.data.timestamp
            });
            renderDashboardHands();
          }
          break;
        case 'HAND_LOWERED':
          if (msg.data && userRole === 'presenter') {
            dashboardHands = dashboardHands.filter(function(h) {
              return h.userId !== msg.data.userId;
            });
            renderDashboardHands();
          }
          break;
        case 'HANDS_LIST':
          if (msg.data && userRole === 'presenter') {
            dashboardHands = msg.data.hands || [];
            renderDashboardHands();
          }
          break;
        case 'CAPTION':
          if (msg.data && (captionLanguage === 'original'
            ? msg.data.original
            : msg.data.language === captionLanguage)) {
            displayCaption(msg.data.text);
          }
          break;
        case 'ROLE_CHANGED': {
          // The backend sends the new role as `newRole` (promote/demote in
          // signaling.js). The handler previously read `msg.data.role`,
          // which is always undefined — so ROLE_CHANGED never actually
          // changed anyone's role. Read `newRole` (with a `role` fallback).
          //
          // ROLE_CHANGED is broadcast to the whole event but applies ONLY to
          // the promoted/demoted user — gate on the target userId so it
          // can't change every recipient's role. The token-bearing copy is
          // sent to the target connection alone (never broadcast), so only
          // this user's message carries `stageToken`.
          var changedRole = msg.data && (msg.data.newRole || msg.data.role);
          if (changedRole && msg.data.userId === currentUserId) {
            var wasPublisher = (userRole === 'presenter' || userRole === 'co-presenter');
            var nowPublisher = (changedRole === 'presenter' || changedRole === 'co-presenter');
            userRole = changedRole;
            // Demotion also clears speak permission server-side — mirror it so
            // canPublish doesn't stay true off a stale speak flag.
            if (changedRole === 'attendee') {
              hasSpeakPermission = false;
            }
            // Demotion strips publish capability — stop any live tracks before
            // rejoining SUBSCRIBE-only so devices are released and buttons reset.
            if (wasPublisher && !nowPublisher) {
              stopLocalPublishing();
            }
            // Rejoin the stage with the new-capability token when one was
            // delivered; renderUI() then shows/hides the publish controls.
            if (msg.data.stageToken) {
              applyStageToken(msg.data.stageToken);
            }
            renderUI();
            if (changedRole === 'co-presenter') {
              showNotification('You are now a co-presenter — you can share audio and video.');
            } else if (changedRole === 'attendee' && wasPublisher) {
              showNotification('You are no longer a co-presenter.');
            }
          }
          break;
        }
        case 'SPEAK_PERMISSION_CHANGED': {
          // Granting/revoking speak permission keeps the attendee role but
          // flips PUBLISH capability. Like ROLE_CHANGED, the token-bearing
          // copy reaches only the target connection, so act on self alone.
          if (msg.data && msg.data.userId === currentUserId) {
            hasSpeakPermission = msg.data.hasSpeakPermission === true;
            if (!hasSpeakPermission) {
              stopLocalPublishing();
            }
            if (msg.data.stageToken) {
              applyStageToken(msg.data.stageToken);
            }
            renderUI();
            showNotification(hasSpeakPermission
              ? 'You have been granted speaking permission — turn on your mic to speak.'
              : 'Speaking permission revoked.');
          }
          break;
        }
        case 'AUDIO_MUTED':
        case 'MUTED_BY_PRESENTER':
          stopMic();
          showNotification('You have been muted by the presenter.');
          break;
        case 'VIDEO_DISABLED':
          stopWebcam();
          showNotification('Your video has been disabled by the presenter.');
          break;
        case 'CHAT_RESTRICTED':
          chatRestricted = true;
          showNotification((msg.data && msg.data.message) || CHAT_RESTRICTED_MESSAGE);
          // The server ended the old chat connection; this one can only read.
          if (msg.data && msg.data.chatToken) {
            chatToken = msg.data.chatToken;
            if (chatRoom) {
              try { chatRoom.disconnect(); } catch (e) { /* already closed */ }
            }
            connectChat();
          }
          break;
        case 'CHAT_DISABLED':
          showNotification((msg.data && msg.data.message) || 'Group chat is currently disabled by the presenter.');
          break;
        case 'QUESTIONS_RESTRICTED':
          showNotification((msg.data && msg.data.message) || 'Your question submission has been restricted by the presenter.');
          break;
        case 'GLOBAL_AUDIO_MUTE':
          // Broadcast to everyone; the presenter's own mic stays live — the
          // flag applies to the audience, and the presenter copy just keeps
          // the toggle button in sync with the server.
          globalAudioMuteActive = !!(msg.data && msg.data.globalAudioMute);
          if (userRole === 'presenter') {
            updateControlButton('btn-global-mute-audio', globalAudioMuteActive ? 'Unmute all audio' : 'Mute all audio', globalAudioMuteActive);
          } else if (globalAudioMuteActive) {
            stopMic();
            showNotification('The presenter has muted audio for all attendees.');
          } else {
            showNotification('The presenter has lifted the global audio mute.');
          }
          break;
        case 'GLOBAL_VIDEO_MUTE':
          globalVideoMuteActive = !!(msg.data && msg.data.globalVideoMute);
          if (userRole === 'presenter') {
            updateControlButton('btn-global-mute-video', globalVideoMuteActive ? 'Enable all video' : 'Disable all video', globalVideoMuteActive);
          } else if (globalVideoMuteActive) {
            stopWebcam();
            showNotification('The presenter has disabled video for all attendees.');
          } else {
            showNotification('The presenter has lifted the global video mute.');
          }
          break;
        case 'GROUP_MESSAGE':
          // WS-signaling group broadcast (dashboard "message all attendees").
          // The sender is included in the broadcast, so no local echo is
          // needed. Announcement framing only for presenter/co-presenter
          // senders — senderRole is server-derived from the connection row,
          // so an attendee sending the raw action can't gain the framing.
          if (msg.data) {
            var gmSender = msg.data.displayName || msg.data.userId || 'Unknown';
            var gmRole = msg.data.senderRole;
            if (gmRole === 'presenter' || gmRole === 'co-presenter') {
              gmSender += ' (Announcement)';
            }
            appendChatMessage(gmSender, msg.data.message, 'group');
          }
          break;
        case 'TIME_WARNING':
          showTimeWarning('TIME_WARNING', msg.data || {});
          break;
        case 'FINAL_WARNING':
          showTimeWarning('FINAL_WARNING', msg.data || {});
          break;
        case 'EVENT_ENDED':
          handleEventEnded(msg.data || {});
          break;
        case 'DURATION_EXTENDED':
          handleDurationExtended(msg.data || {});
          break;
        case 'DIRECT_MESSAGE':
          if (msg.data) {
            var dmSender = msg.data.displayName || msg.data.userId || 'Unknown';
            appendChatMessage(dmSender + ' (DM)', msg.data.message, 'direct');
          }
          break;
        case 'DIRECT_MESSAGE_CONFIRMED':
          // Already shown locally when sent
          break;
        case 'BAN_LIST':
          dashboardBans = (msg.data && msg.data.bans) || [];
          renderDashboardBans();
          break;
        case 'KICKED':
          showNotification('You have been removed from this session.');
          disconnect();
          break;
        case 'USER_KICKED':
          // Backend sends USER_KICKED both directly to the kicked user and as a
          // broadcast to every remaining participant. Only self-disconnect when
          // it is about us — otherwise everyone would drop when anyone is kicked.
          if (msg.data && msg.data.userId === currentUserId) {
            showNotification('You have been removed from this session.');
            disconnect();
          } else if (msg.data && userRole === 'presenter') {
            // Someone else was kicked — remove them from the dashboard, same as
            // ATTENDEE_LEFT (the broadcast carries userId only).
            dashboardAttendees = dashboardAttendees.filter(function(a) {
              return a.userId !== msg.data.userId;
            });
            renderDashboardAttendees();
          }
          break;
        case 'TYPING':
          if (msg.data && msg.data.userId !== currentUserId) {
            showTypingIndicator(msg.data.displayName);
          }
          break;
        default:
          break;
      }
    } catch (err) {
      console.error('LiveSession: Failed to parse WebSocket message', err);
    }
  }


  // --- Utilities ---

  /**
   * Update a control button's text and active state.
   */
  function updateControlButton(btnId, text, active) {
    var btn = document.getElementById(btnId);
    if (!btn) return;
    btn.textContent = text;
    btn.classList.toggle('ctl--on', !!active);
  }

  /**
   * Show a notification message to the user.
   */
  function showNotification(message) {
    var container = document.getElementById('live-session-container');
    if (!container) return;

    var notif = document.createElement('div');
    notif.className = 'toast';
    notif.textContent = message;
    notif.setAttribute('role', 'alert');
    document.body.appendChild(notif);

    setTimeout(function() {
      notif.remove();
    }, 5000);
  }

  // --- User Profile Popover ---

  // Reference to the currently active popover element
  var activePopover = null;
  // Timeout for dismissing the popover
  var popoverDismissTimeout = null;
  // Timeout for showing the popover (debounce rapid hovers)
  var popoverShowTimeout = null;

  /**
   * Show a hover popover with registered user profile details.
   * Fetches user profile from the API and displays it in a tooltip/popover within 1 second.
   * Does NOT trigger for anonymous user entries.
   * Works during both live meetings and recorded playback.
   * Req 9.1, 9.2, 9.3, 9.4
   *
   * @param {string} userId - The registered user's ID
   * @param {HTMLElement} targetEl - The element being hovered
   */
  function showUserProfilePopover(userId, targetEl) {
    if (!userId || !targetEl) return;

    // Clear any pending dismiss
    if (popoverDismissTimeout) {
      clearTimeout(popoverDismissTimeout);
      popoverDismissTimeout = null;
    }

    // Clear any pending show from a previous hover
    if (popoverShowTimeout) {
      clearTimeout(popoverShowTimeout);
      popoverShowTimeout = null;
    }

    // Dismiss any existing popover first
    removeActivePopover();

    // Profile data comes from what the session already knows about the
    // attendee (join broadcasts / attendee list) — there is deliberately no
    // profile API. A backend lookup would have to reach into Cognito and
    // re-expose fields like email that issue #85 removed from broadcasts.
    renderPopover(buildLocalProfile(userId, targetEl), targetEl);
  }

  /**
   * Build a profile object from session-local attendee data.
   * @param {string} userId - The user ID to look up
   * @param {HTMLElement} targetEl - The hovered element (name-text fallback)
   * @returns {Object} Profile data { displayName, role }
   */
  // userId → { registeredAt, source, attendedAt } for presenter hover
  // cards. Loaded once per session from the owner-only signups endpoint.
  var signupInfoByUserId = {};

  async function loadSignupInfo() {
    try {
      var apiBase = window.API_BASE_URL || '/api';
      var token = Auth.getIdToken();
      var cursor = null;
      do {
        var path = apiBase + '/events/' + encodeURIComponent(eventId) + '/signups'
          + (cursor ? '?cursor=' + encodeURIComponent(cursor) : '');
        var res = await fetch(path, {
          headers: { 'Authorization': 'Bearer ' + token },
        });
        if (!res.ok) return;
        var data = await res.json();
        (data.signups || []).forEach(function(su) {
          signupInfoByUserId[su.userId] = {
            registeredAt: su.registeredAt,
            source: su.source,
            attendedAt: su.attendedAt,
          };
        });
        cursor = data.nextCursor || null;
      } while (cursor);
    } catch (e) {
      // Hover cards degrade to name + role — non-blocking.
    }
  }

  function buildLocalProfile(userId, targetEl) {
    var profile = null;
    for (var i = 0; i < dashboardAttendees.length; i++) {
      if (dashboardAttendees[i].userId === userId) {
        profile = {
          displayName: dashboardAttendees[i].displayName || 'Unknown',
          role: dashboardAttendees[i].role || '',
        };
        break;
      }
    }
    if (!profile) {
      profile = { displayName: getFallbackDisplayName(userId, targetEl) };
    }
    // Presenter-only registration context (empty map for attendees).
    var signup = signupInfoByUserId[userId];
    if (signup) {
      profile.registrationType = signup.source === 'auto-join' ? 'Walk-in' : 'Pre-registered';
      profile.registeredAt = signup.registeredAt;
    }
    return profile;
  }

  /**
   * Get a fallback display name from the attendee data or the target element text.
   * @param {string} userId - The user ID
   * @param {HTMLElement} targetEl - The hovered element
   * @returns {string} Display name fallback
   */
  function getFallbackDisplayName(userId, targetEl) {
    // Try to find the display name from the dashboardAttendees array
    for (var i = 0; i < dashboardAttendees.length; i++) {
      if (dashboardAttendees[i].userId === userId) {
        return dashboardAttendees[i].displayName || 'Unknown';
      }
    }
    // Fallback to text content of the element
    var nameSpan = targetEl.querySelector('.entry__name');
    return nameSpan ? nameSpan.textContent : 'Unknown';
  }

  /**
   * Render the profile popover positioned relative to the target element.
   * Req 9.2: Display name, avatar, and other publicly available profile fields.
   *
   * @param {Object} profile - Profile data { displayName, email, avatar, role, loadFailed }
   * @param {HTMLElement} targetEl - The element to position the popover near
   */
  function renderPopover(profile, targetEl) {
    removeActivePopover();

    var popover = document.createElement('div');
    popover.id = 'user-profile-popover';
    popover.setAttribute('role', 'tooltip');
    popover.setAttribute('aria-label', 'User profile: ' + escapeHtml(profile.displayName || 'Unknown'));
    popover.className = 'profile-pop';

    var html = '';

    // Avatar and display name header
    html += '<div class="profile-pop__head">';
    html += profile.avatar
      ? '<img class="profile-pop__avatar" src="' + escapeHtml(profile.avatar) + '" alt="">'
      : '<div class="profile-pop__avatar"></div>';
    html += '<div>';
    html += '<div class="profile-pop__name">' + escapeHtml(profile.displayName || 'Unknown') + '</div>';
    if (profile.email && !profile.loadFailed) {
      html += '<div>' + escapeHtml(profile.email) + '</div>';
    }
    html += '</div>';
    html += '</div>';

    if (profile.loadFailed) {
      // Req 9.7: Show "details unavailable" indicator on failure
      html += '<div>Profile details unavailable</div>';
    } else {
      // Show additional profile fields if available
      if (profile.role) {
        html += '<div>Role: <strong class="profile-pop__role">' + escapeHtml(profile.role) + '</strong></div>';
      }
      if (profile.memberSince) {
        html += '<div>Member since: <strong>' + escapeHtml(profile.memberSince) + '</strong></div>';
      }
      if (profile.registrationType) {
        var regDetail = profile.registrationType;
        if (profile.registeredAt) {
          try { regDetail += ' · ' + new Date(profile.registeredAt).toLocaleString(); } catch (e) {}
        }
        html += '<div>Registration: <strong>' + escapeHtml(regDetail) + '</strong></div>';
      }
      if (profile.bio) {
        html += '<div>' + escapeHtml(profile.bio) + '</div>';
      }
    }

    popover.innerHTML = html;

    // Below the attendee, or above when the list would cut it off
    targetEl.style.position = 'relative';
    popover.style.left = '0px';
    popover.style.top = (targetEl.offsetHeight + 4) + 'px';
    targetEl.appendChild(popover);
    activePopover = popover;

    var listEl = document.getElementById('dashboard-content');
    if (!listEl) return;
    var list = listEl.getBoundingClientRect();
    var roomAbove = targetEl.getBoundingClientRect().top - list.top;
    if (popover.getBoundingClientRect().bottom > list.bottom && roomAbove > popover.offsetHeight + 4) {
      popover.style.top = -(popover.offsetHeight + 4) + 'px';
    }
  }

  /**
   * Dismiss the profile popover within 500ms when cursor moves away.
   * Req 9.5: Dismiss within 500 milliseconds.
   */
  function dismissProfilePopover() {
    if (popoverShowTimeout) {
      clearTimeout(popoverShowTimeout);
      popoverShowTimeout = null;
    }

    // Dismiss within 500ms as per requirement
    popoverDismissTimeout = setTimeout(function() {
      removeActivePopover();
    }, 300);
  }

  /**
   * Immediately remove the active popover element from the DOM.
   */
  function removeActivePopover() {
    if (activePopover) {
      activePopover.remove();
      activePopover = null;
    }
  }

  function setPlaceholder(text) {
    var el = document.getElementById('stage-placeholder');
    if (el) {
      el.textContent = text;
      el.style.display = text ? 'block' : 'none';
    }
  }

  function showElement(id) {
    var el = document.getElementById(id);
    if (el) el.style.display = 'block';
  }

  function hideElement(id) {
    var el = document.getElementById(id);
    if (el) el.style.display = 'none';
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

  // --- Delegated event handling ---
  //
  // Rendered HTML carries data-action attributes instead of inline on*
  // handlers so the CloudFront CSP can serve script-src without
  // 'unsafe-inline'. Handler arguments travel as data-* attributes.
  // Action names must stay unique across all modules — every module
  // installs its own document-level listener and ignores unknown actions.

  var CLICK_ACTIONS = {
    'toggle-screen-share': function() { toggleScreenShare(); },
    'toggle-webcam': function() { toggleWebcam(); },
    'toggle-mic': function() { toggleMic(); },
    'toggle-device-audio': function() { toggleDeviceAudio(); },
    'toggle-hand-raise': function() { toggleHandRaise(); },
    'toggle-question-form': function() { toggleQuestionForm(); },
    'switch-dashboard-tab': function(el) { switchDashboardTab(el.dataset.tab); },
    'switch-chat-tab': function(el) { switchChatTab(el.dataset.tab); },
    'go-live': function() { goLive(); },
    'extend-duration': function(el) { extendDuration(parseInt(el.dataset.minutes, 10)); },
    'end-session': function() { endSession(); },
    'unban-user': function(el) { unbanUser(el.dataset.userId); },
    'promote-user': function(el) { promoteUser(el.dataset.connectionId, el.dataset.userId); },
    'demote-user': function(el) { demoteUser(el.dataset.connectionId, el.dataset.userId); },
    'mute-user': function(el) { muteUser(el.dataset.connectionId, el.dataset.userId); },
    'mute-user-video': function(el) { muteUserVideo(el.dataset.connectionId, el.dataset.userId); },
    'restrict-user-chat': function(el) { restrictUserChat(el.dataset.connectionId, el.dataset.userId); },
    'restrict-user-questions': function(el) { restrictUserQuestions(el.dataset.connectionId, el.dataset.userId); },
    'toggle-global-mute-audio': function() { toggleGlobalMuteAudio(); },
    'toggle-global-mute-video': function() { toggleGlobalMuteVideo(); },
    'kick-user': function(el) { kickUser(el.dataset.connectionId, el.dataset.userId); },
    'ban-user': function(el) { banUser(el.dataset.connectionId, el.dataset.userId); },
    'answer-question': function(el) { answerQuestion(el.dataset.questionId, el.dataset.timestamp); },
    'pin-question': function(el) { pinQuestion(el.dataset.questionId, el.dataset.text, el.dataset.displayName); },
    'dismiss-question': function(el) { dismissQuestion(el.dataset.questionId, el.dataset.timestamp); },
    'acknowledge-hand': function(el) { acknowledgeHand(el.dataset.userId, el.dataset.timestamp); },
    'dismiss-hand': function(el) { dismissHand(el.dataset.userId, el.dataset.timestamp); },
    'unpin-question': function(el) { unpinQuestion(el.dataset.questionId); },
  };

  var SUBMIT_ACTIONS = {
    'submit-question': submitQuestion,
    'send-chat-message': sendChatMessage,
    'send-group-broadcast': sendGroupBroadcast,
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

    document.addEventListener('change', function(e) {
      var t = e.target;
      if (t && t.getAttribute && t.getAttribute('data-action') === 'set-caption-language') {
        setCaptionLanguage(t.value);
      }
    });
  }

  // --- Cleanup ---

  /**
   * Promote an attendee to co-presenter.
   */
  function promoteUser(connectionId, userId) {
    sendWebSocketMessage('promoteUser', { targetConnectionId: connectionId, userId: userId });
  }

  /**
   * Demote a co-presenter back to attendee.
   */
  function demoteUser(connectionId, userId) {
    sendWebSocketMessage('demoteUser', { targetConnectionId: connectionId, userId: userId });
  }

  /**
   * Mute a user's audio.
   */
  function muteUser(connectionId, userId) {
    sendWebSocketMessage('muteAudio', { targetConnectionId: connectionId, userId: userId });
    showNotification('User muted');
  }

  /**
   * Disable a user's video.
   */
  function muteUserVideo(connectionId, userId) {
    sendWebSocketMessage('muteVideo', { targetConnectionId: connectionId, userId: userId });
    showNotification('Video disabled for user');
  }

  /**
   * Restrict a user's chat participation.
   */
  function restrictUserChat(connectionId, userId) {
    sendWebSocketMessage('restrictChat', { targetConnectionId: connectionId, userId: userId });
    showNotification('Chat restricted for user');
  }

  /**
   * Restrict a user's question submission.
   */
  function restrictUserQuestions(connectionId, userId) {
    sendWebSocketMessage('restrictQuestions', { targetConnectionId: connectionId, userId: userId });
    showNotification('Questions restricted for user');
  }

  /**
   * Toggle the event-wide audio mute. The button state flips when the
   * server's GLOBAL_AUDIO_MUTE broadcast comes back, not optimistically.
   */
  function toggleGlobalMuteAudio() {
    sendWebSocketMessage('globalMuteAudio', { enabled: !globalAudioMuteActive });
  }

  /**
   * Toggle the event-wide video mute. The button state flips when the
   * server's GLOBAL_VIDEO_MUTE broadcast comes back, not optimistically.
   */
  function toggleGlobalMuteVideo() {
    sendWebSocketMessage('globalMuteVideo', { enabled: !globalVideoMuteActive });
  }

  /**
   * Send a message to all attendees from the dashboard (sendGroupMessage
   * over WS signaling). The GROUP_MESSAGE broadcast — which includes the
   * sender — renders it in chat, so there is no local echo here.
   */
  function sendGroupBroadcast(event) {
    event.preventDefault();
    var input = document.getElementById('dashboard-broadcast-input');
    if (!input || !input.value.trim()) return;
    sendWebSocketMessage('sendGroupMessage', { message: input.value.trim() });
    input.value = '';
  }

  /**
   * Kick a user from the session.
   */
  function kickUser(connectionId, userId) {
    if (!confirm('Kick this user from the session?')) return;
    sendWebSocketMessage('kickUser', { targetConnectionId: connectionId, userId: userId });
    showNotification('User kicked');
  }

  /**
   * Ban a user from the session.
   */
  function banUser(connectionId, userId) {
    if (!confirm('Ban this user? They will not be able to rejoin.')) return;
    sendWebSocketMessage('banUser', { targetConnectionId: connectionId, userId: userId });
    showNotification('User banned');
  }

  /**
   * Disconnect from stage, chat, and WebSocket.
   */
  function disconnect() {
    // Tear down any body-appended overlays (e.g. the device picker) so they
    // don't linger across navigation and block clicks on the next page.
    removeBodyOverlays();
    // Stop transcription if active
    if (transcriptionActive) {
      stopTranscription();
    }
    if (stage) {
      stage.leave();
      stage = null;
    }
    if (chatRoom) {
      chatRoom.disconnect();
      chatRoom = null;
    }
    if (websocket) {
      var ws = websocket;
      websocket = null; // null first so onclose doesn't trigger reconnect
      ws.close();
    }
    if (countdownInterval) {
      clearInterval(countdownInterval);
      countdownInterval = null;
    }
    scheduledEnd = null;
    teardownAudioMixer();
    teardownCompositor();
    // Stop all local streams
    Object.keys(localStreams).forEach(function(key) {
      if (localStreams[key]) {
        localStreams[key].stop();
        localStreams[key] = null;
      }
    });
    isScreenSharing = false;
    isCameraEnabled = false;
    isMicEnabled = false;
    isDeviceAudioEnabled = false;
    isHandRaised = false;
  }

  // --- Public API ---
  return {
    init: init,
    renderPage: renderPage,
    setStatus: setStatus,
    initCountdown: initCountdown,
    showDevicePicker: showDevicePicker,
    toggleScreenShare: toggleScreenShare,
    toggleWebcam: toggleWebcam,
    toggleMic: toggleMic,
    toggleDeviceAudio: toggleDeviceAudio,
    toggleHandRaise: toggleHandRaise,
    toggleQuestionForm: toggleQuestionForm,
    submitQuestion: submitQuestion,
    sendChatMessage: sendChatMessage,
    switchChatTab: switchChatTab,
    setCaptionLanguage: setCaptionLanguage,
    broadcastCaptionToAttendees: broadcastCaptionToAttendees,
    switchDashboardTab: switchDashboardTab,
    getRole: function() { return userRole; },
    getPublishVideoMode: getPublishVideoMode,
    requestDashboardState: requestDashboardState,
    appendChatMessage: appendChatMessage,
    acknowledgeHand: acknowledgeHand,
    dismissHand: dismissHand,
    answerQuestion: answerQuestion,
    dismissQuestion: dismissQuestion,
    pinQuestion: pinQuestion,
    unpinQuestion: unpinQuestion,
    promoteUser: promoteUser,
    demoteUser: demoteUser,
    muteUser: muteUser,
    muteUserVideo: muteUserVideo,
    restrictUserChat: restrictUserChat,
    restrictUserQuestions: restrictUserQuestions,
    toggleGlobalMuteAudio: toggleGlobalMuteAudio,
    toggleGlobalMuteVideo: toggleGlobalMuteVideo,
    sendGroupBroadcast: sendGroupBroadcast,
    kickUser: kickUser,
    banUser: banUser,
    unbanUser: unbanUser,
    goLive: goLive,
    extendDuration: extendDuration,
    endSession: endSession,
    showUserProfilePopover: showUserProfilePopover,
    dismissProfilePopover: dismissProfilePopover,
    disconnect: disconnect
  };
})();
