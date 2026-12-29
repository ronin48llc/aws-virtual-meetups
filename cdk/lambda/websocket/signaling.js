'use strict';

/**
 * WebSocket signaling handler for hand-raising, question queue, role management, chat control, messaging, mute/participation controls, and abuse management actions.
 * Routes based on the `action` field in the WebSocket message body.
 * Supports: raiseHand, lowerHand, lowerAllHands, submitQuestion, answerQuestion, dismissQuestion,
 *           promoteUser, demoteUser, grantSpeak, revokeSpeak, toggleChat, sendGroupMessage, sendDirectMessage,
 *           muteAudio, muteVideo, restrictChat, restrictQuestions, globalMuteAudio, globalMuteVideo,
 *           kickUser, banUser, unbanUser, listBans, acknowledgeHand, dismissHand,
 *           getAttendeeList, getQuestionQueue, getHandsList
 * @module websocket/signaling
 */

const crypto = require('crypto');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, PutCommand, DeleteCommand, QueryCommand, UpdateCommand, BatchWriteCommand, GetCommand } = require('@aws-sdk/lib-dynamodb');
const { ApiGatewayManagementApiClient, PostToConnectionCommand, DeleteConnectionCommand } = require('@aws-sdk/client-apigatewaymanagementapi');
const { IVSRealTimeClient, DisconnectParticipantCommand, CreateParticipantTokenCommand } = require('@aws-sdk/client-ivs-realtime');
const { IvschatClient, DisconnectUserCommand, CreateChatTokenCommand } = require('@aws-sdk/client-ivschat');
const { broadcast, getConnectionsForEvent, sendToConnections } = require('./broadcast');
const { checkRateLimit } = require('./rate-limiter');
const { checkConnectionAuth } = require('./auth-check');
const { buildEventPK, buildHandSK, buildQuestionSK, chunk } = require('../shared/dynamo-utils');
const { KEY_PREFIX, SK, SESSION_ROLE, QUESTION_STATUS, MAX_DISPLAY_NAME_LENGTH, MAX_QUESTION_TEXT_LENGTH, MAX_ANSWER_TEXT_LENGTH, MAX_CAPTION_TEXT_LENGTH, MAX_MESSAGE_TEXT_LENGTH, CHAT_RESTRICTION_PREFIX } = require('../shared/constants');
const { recordStageToken, revokeStageTokens } = require('../shared/stage-tokens');

// @aws-sdk/client-translate ships with the nodejs24 Lambda runtime (functions
// deploy via Code.fromAsset, unbundled) but is not a local devDependency.
// Guard the require so unit tests that don't mock it still load this module;
// when unavailable, translation lanes fall back to the original text.
let TranslateClient = null;
let TranslateTextCommand = null;
try {
  ({ TranslateClient, TranslateTextCommand } = require('@aws-sdk/client-translate'));
} catch (err) {
  console.warn('@aws-sdk/client-translate unavailable — caption translation disabled');
}

const ddbClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(ddbClient);
const ivsRealTimeClient = new IVSRealTimeClient({});
const ivsChatClient = new IvschatClient({});
const translateClient = TranslateClient ? new TranslateClient({}) : null;

const TABLE_NAME = process.env.TABLE_NAME;
const CONNECTIONS_TABLE_NAME = process.env.CONNECTIONS_TABLE_NAME;
const WEBSOCKET_ENDPOINT = process.env.WEBSOCKET_ENDPOINT;

// Moderation actions that require the sender to be a presenter or
// co-presenter. Centralized in the dispatcher so the per-handler check
// can't be forgotten on future additions. See #70.
const PRESENTER_ONLY_ACTIONS = new Set([
  'promoteUser',
  'demoteUser',
  'grantSpeak',
  'revokeSpeak',
  'toggleChat',
  'restrictChat',
  'restrictQuestions',
  'globalMuteAudio',
  'globalMuteVideo',
  'kickUser',
  'banUser',
  'unbanUser',
  'listBans',
  'acknowledgeHand',
  'dismissHand',
  'lowerAllHands',
  'pinQuestion',
  'unpinQuestion',
  'dismissQuestion',
  'answerQuestion',
  'getAttendeeList',
  'getQuestionQueue',
  'getHandsList',
]);

// Caption language codes selectable by viewers — must stay in sync with
// CAPTION_LANGUAGES in frontend/js/live-session.js. setCaptionLanguage is
// deliberately NOT presenter-only: any connection (attendee or anonymous)
// picks its own caption lane.
const CAPTION_LANGUAGE_CODES = new Set(['en', 'es', 'fr', 'de', 'pt', 'ja', 'ko', 'zh']);

// Caption segment retention: 30 days.
const CAPTION_TTL_SECONDS = 30 * 24 * 60 * 60;

/**
 * Run a Query and loop through DynamoDB's LastEvaluatedKey until the
 * full result is accumulated. DDB caps a single Query page at 1 MB;
 * without this, snapshot handlers like getQuestionQueue / getHandsList
 * silently truncate past ~1500 items. See issue #66.
 *
 * @param {Object} params - QueryCommand params (no ExclusiveStartKey).
 * @returns {Promise<Array<Object>>}
 */
async function paginatedQuery(params) {
  const items = [];
  let exclusiveStartKey;
  do {
    const queryParams = { ...params };
    if (exclusiveStartKey) {
      queryParams.ExclusiveStartKey = exclusiveStartKey;
    }
    const result = await docClient.send(new QueryCommand(queryParams));
    items.push(...(result.Items || []));
    exclusiveStartKey = result.LastEvaluatedKey;
  } while (exclusiveStartKey);
  return items;
}

/**
 * Resolve the sender of a participant self-action (raiseHand, lowerHand,
 * submitQuestion, typing) from their connection record.
 *
 * Identity comes only from the record connect.js wrote: userId from the
 * verified Cognito token and a displayName that is never the full email.
 * Any userId / displayName in the message body is ignored. Trusting the
 * body let an attendee act as someone else, and the web client used to put
 * the attendee's email in displayName, which was then broadcast to every
 * connection on the event. Same fix chat got in #79.
 *
 * @param {string} eventId - The event the message targets.
 * @param {string} connectionId - The sender's WebSocket connection ID.
 * @returns {Promise<{userId: string, displayName: string, connection: Object}|{error: Object}>}
 *   The sender, or `error` holding the response to return.
 */
async function resolveParticipant(eventId, connectionId) {
  const result = await docClient.send(new GetCommand({
    TableName: CONNECTIONS_TABLE_NAME,
    Key: { connectionId },
  }));
  const connection = result && result.Item;
  if (!connection) {
    return { error: { statusCode: 403, body: 'Connection not found' } };
  }
  // Issue #75 pattern: the body's eventId must match the connection's.
  if (connection.eventId !== eventId) {
    return { error: { statusCode: 403, body: 'Connection is for a different event' } };
  }
  // Anonymous viewers have no hand-raise / question controls by design
  // (anonymous-viewer.js hides them and prompts to register).
  if (connection.anonymous || connection.role === 'anonymous') {
    return { error: { statusCode: 403, body: 'Anonymous viewers cannot perform this action' } };
  }
  return {
    userId: connection.userId,
    // Never fall back to email: this name is broadcast to every participant.
    displayName: connection.displayName || connection.userId || 'Unknown',
    connection,
  };
}

/**
 * Main handler — routes WebSocket messages by action.
 *
 * @param {Object} event - API Gateway WebSocket event.
 * @returns {Object} Response with statusCode.
 */
async function handler(event) {
  const connectionId = event.requestContext.connectionId;
  let body;

  try {
    body = JSON.parse(event.body);
  } catch (err) {
    console.error('Invalid JSON body', { connectionId, error: err.message });
    return { statusCode: 400, body: 'Invalid JSON' };
  }

  const action = body.action;
  const eventId = body.eventId;

  if (!eventId) {
    console.error('Missing eventId', { connectionId, action });
    return { statusCode: 400, body: 'Missing eventId' };
  }

  // -------------------------------------------------------
  // Per-message auth check (issue #4)
  // The $connect handler captured the Cognito ID-token's `exp` claim onto
  // the connection record. We verify it hasn't passed before dispatching
  // any action — expired tokens are rejected even if the WebSocket is
  // still open.
  // -------------------------------------------------------
  const auth = await checkConnectionAuth(connectionId, {
    eventId,
    action,
    targetConnectionId: body.data?.targetConnectionId || body.targetConnectionId,
  });
  if (!auth.allowed) {
    return { statusCode: auth.statusCode || 401, body: auth.body || 'Unauthorized: token expired' };
  }
  // Act on the person the target connection belongs to, not on whoever the
  // message names alongside it.
  if (auth.target && auth.target.userId) {
    body.data = { ...(body.data || {}), userId: auth.target.userId };
  }

  // -------------------------------------------------------
  // Rate Limiting: max 60 actions per connection per minute
  // Uses the connections table with TTL for automatic cleanup.
  // -------------------------------------------------------
  const rateCheck = await checkRateLimit(connectionId);
  if (!rateCheck.allowed) {
    console.warn('Rate limit exceeded', { connectionId, action, eventId, count: rateCheck.count });
    return { statusCode: 429, body: 'Rate limit exceeded. Please slow down.' };
  }

  // Centralized displayName length validation. 6+ handlers read
  // body.data?.displayName || body.displayName and write/broadcast it
  // without bounds — same DDB-bloat / broadcast-amplification pattern
  // PR #47 fixed for HTTP signup. Validating once here covers every
  // current handler that reads this shape AND any future addition.
  // Absent/empty displayName is fine — many handlers don't need one.
  // See #60.
  const dn = (body.data && body.data.displayName) || body.displayName;
  if (dn !== undefined && dn !== null && dn !== '') {
    if (typeof dn !== 'string' || dn.length > MAX_DISPLAY_NAME_LENGTH) {
      return { statusCode: 400, body: `displayName must be <= ${MAX_DISPLAY_NAME_LENGTH} characters` };
    }
  }

  // -------------------------------------------------------
  // Authorization: 19 moderation actions require presenter or
  // co-presenter role. Without this centralized check, any
  // authenticated attendee can promote themselves to co-presenter,
  // kick the actual presenter, globally mute everyone, etc. See #70.
  // -------------------------------------------------------
  if (PRESENTER_ONLY_ACTIONS.has(action)) {
    let senderConn;
    try {
      const senderResult = await docClient.send(new GetCommand({
        TableName: CONNECTIONS_TABLE_NAME,
        Key: { connectionId },
      }));
      senderConn = senderResult.Item || null;
    } catch (authErr) {
      console.error('Failed to fetch connection for authz', { connectionId, action, error: authErr.message });
      return { statusCode: 500, body: 'Internal server error' };
    }
    // Issue #75: verify the connection's eventId matches the body's.
    // Without this, an attendee/co-presenter of event A could act on event B
    // by spoofing body.eventId. PR #71's role check covers the action being
    // gated, but it's gating the WRONG event.
    if (senderConn && senderConn.eventId !== eventId) {
      console.warn('Cross-event presenter action denied', {
        connectionId, action, bodyEventId: eventId, connEventId: senderConn.eventId,
      });
      return { statusCode: 403, body: 'Connection is for a different event' };
    }
    const role = senderConn && senderConn.role;
    if (role !== SESSION_ROLE.PRESENTER && role !== SESSION_ROLE.CO_PRESENTER) {
      console.warn('Presenter-only action denied', { connectionId, action, eventId, role });
      return { statusCode: 403, body: 'Only presenters can perform this action' };
    }
  }

  try {
    switch (action) {
      case 'raiseHand':
        return await handleRaiseHand(eventId, body, connectionId);
      case 'lowerHand':
        return await handleLowerHand(eventId, body, connectionId);
      case 'lowerAllHands':
        return await handleLowerAllHands(eventId, body, connectionId);
      case 'submitQuestion':
        return await handleSubmitQuestion(eventId, body, connectionId);
      case 'answerQuestion':
        return await handleAnswerQuestion(eventId, body, connectionId);
      case 'dismissQuestion':
        return await handleDismissQuestion(eventId, body, connectionId);
      case 'promoteUser':
        return await handlePromoteUser(eventId, body, connectionId);
      case 'demoteUser':
        return await handleDemoteUser(eventId, body, connectionId);
      case 'grantSpeak':
        return await handleGrantSpeak(eventId, body, connectionId);
      case 'revokeSpeak':
        return await handleRevokeSpeak(eventId, body, connectionId);
      case 'toggleChat':
        return await handleToggleChat(eventId, body, connectionId);
      case 'sendGroupMessage':
        return await handleSendGroupMessage(eventId, body, connectionId);
      case 'sendDirectMessage':
        return await handleSendDirectMessage(eventId, body, connectionId);
      case 'muteAudio':
        return await handleMuteAudio(eventId, body, connectionId);
      case 'muteVideo':
        return await handleMuteVideo(eventId, body, connectionId);
      case 'restrictChat':
        return await handleRestrictChat(eventId, body, connectionId);
      case 'restrictQuestions':
        return await handleRestrictQuestions(eventId, body, connectionId);
      case 'globalMuteAudio':
        return await handleGlobalMuteAudio(eventId, body, connectionId);
      case 'globalMuteVideo':
        return await handleGlobalMuteVideo(eventId, body, connectionId);
      case 'kickUser':
        return await handleKickUser(eventId, body, connectionId);
      case 'banUser':
        return await handleBanUser(eventId, body, connectionId);
      case 'unbanUser':
        return await handleUnbanUser(eventId, body, connectionId);
      case 'listBans':
        return await handleListBans(eventId, body, connectionId);
      case 'acknowledgeHand':
        return await handleAcknowledgeHand(eventId, body, connectionId);
      case 'dismissHand':
        return await handleDismissHand(eventId, body, connectionId);
      case 'getAttendeeList':
        return await handleGetAttendeeList(eventId, body, connectionId);
      case 'getQuestionQueue':
        return await handleGetQuestionQueue(eventId, body, connectionId);
      case 'getHandsList':
        return await handleGetHandsList(eventId, body, connectionId);
      case 'pinQuestion':
        return await handlePinQuestion(eventId, body, connectionId);
      case 'unpinQuestion':
        return await handleUnpinQuestion(eventId, body, connectionId);
      case 'typing':
        return await handleTyping(eventId, body, connectionId);
      case 'broadcastCaption':
        return await handleBroadcastCaption(eventId, body, connectionId);
      case 'setCaptionLanguage':
        return await handleSetCaptionLanguage(eventId, body, connectionId);
      default:
        console.error('Unknown action', { connectionId, action });
        return { statusCode: 400, body: `Unknown action: ${action}` };
    }
  } catch (error) {
    console.error('Handler error', { connectionId, action, eventId, error: error.message });
    return { statusCode: 500, body: 'Internal server error' };
  }
}

/**
 * Handle raiseHand action.
 * Stores a hand item in DynamoDB and broadcasts HAND_RAISED to the event.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID.
 * @returns {Object} Response with statusCode 200.
 */
async function handleRaiseHand(eventId, body, connectionId) {
  const sender = await resolveParticipant(eventId, connectionId);
  if (sender.error) {
    return sender.error;
  }
  const { userId, displayName } = sender;

  const timestamp = new Date().toISOString();
  const pk = buildEventPK(eventId);
  const sk = buildHandSK(timestamp, userId);

  await docClient.send(new PutCommand({
    TableName: TABLE_NAME,
    Item: {
      PK: pk,
      SK: sk,
      eventId,
      userId,
      displayName,
      timestamp,
      type: 'HAND',
    },
  }));

  await broadcast(eventId, {
    type: 'HAND_RAISED',
    eventId,
    data: {
      userId,
      displayName,
      timestamp,
    },
  });

  console.info('Hand raised', { eventId, userId, timestamp });
  return { statusCode: 200, body: 'Hand raised' };
}

/**
 * Handle lowerHand action.
 * Deletes every raised hand the sender has on the event and broadcasts
 * HAND_LOWERED once.
 *
 * The sender can lower only their own hand: userId comes from the
 * connection record. The client doesn't know its hand's timestamp (it
 * never sent one, so every attendee "Lower Hand" click used to fail with
 * a 400), so the hand is found by userId instead. Deleting all of the
 * sender's hands also cleans up duplicates left by a re-raise after a
 * reconnect.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body (unused; identity is server-side).
 * @param {string} connectionId - The WebSocket connection ID.
 * @returns {Object} Response with statusCode 200.
 */
async function handleLowerHand(eventId, body, connectionId) {
  const sender = await resolveParticipant(eventId, connectionId);
  if (sender.error) {
    return sender.error;
  }
  const { userId } = sender;

  const hands = await paginatedQuery({
    TableName: TABLE_NAME,
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
    FilterExpression: 'userId = :userId',
    ExpressionAttributeValues: {
      ':pk': buildEventPK(eventId),
      ':skPrefix': KEY_PREFIX.HAND,
      ':userId': userId,
    },
  });

  if (hands.length === 0) {
    // Already lowered or dismissed by the presenter: nothing to broadcast.
    return { statusCode: 200, body: 'No raised hand' };
  }

  for (const hand of hands) {
    await docClient.send(new DeleteCommand({
      TableName: TABLE_NAME,
      Key: { PK: hand.PK, SK: hand.SK },
    }));
  }

  await broadcast(eventId, {
    type: 'HAND_LOWERED',
    eventId,
    data: { userId },
  });

  console.info('Hand lowered', { eventId, userId, count: hands.length });
  return { statusCode: 200, body: 'Hand lowered' };
}

/**
 * Handle lowerAllHands action.
 * Queries all HAND# items for the event, batch deletes them, and broadcasts HANDS_CLEARED.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID.
 * @returns {Object} Response with statusCode 200.
 */
async function handleLowerAllHands(eventId, body, connectionId) {
  const pk = buildEventPK(eventId);

  // Query all HAND# items for this event
  const hands = [];
  let lastEvaluatedKey;

  do {
    const params = {
      TableName: TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
      ExpressionAttributeValues: {
        ':pk': pk,
        ':skPrefix': KEY_PREFIX.HAND,
      },
    };

    if (lastEvaluatedKey) {
      params.ExclusiveStartKey = lastEvaluatedKey;
    }

    const result = await docClient.send(new QueryCommand(params));
    hands.push(...(result.Items || []));
    lastEvaluatedKey = result.LastEvaluatedKey;
  } while (lastEvaluatedKey);

  const count = hands.length;

  // Batch delete all hand items (25 per batch, DynamoDB limit)
  if (count > 0) {
    const batches = chunk(hands, 25);
    for (const batch of batches) {
      await docClient.send(new BatchWriteCommand({
        RequestItems: {
          [TABLE_NAME]: batch.map((item) => ({
            DeleteRequest: {
              Key: { PK: item.PK, SK: item.SK },
            },
          })),
        },
      }));
    }
  }

  await broadcast(eventId, {
    type: 'HANDS_CLEARED',
    eventId,
    data: {
      count,
    },
  });

  console.info('All hands lowered', { eventId, count });
  return { statusCode: 200, body: 'All hands lowered' };
}

/**
 * Handle submitQuestion action.
 * Stores a question item in DynamoDB and broadcasts QUESTION_SUBMITTED to the event.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID.
 * @returns {Object} Response with statusCode 200.
 */
async function handleSubmitQuestion(eventId, body, connectionId) {
  const text = body.data?.text || body.text;

  if (!text) {
    return { statusCode: 400, body: 'Missing question text' };
  }

  // Length cap matches the DDB item-bloat fixes from #32/#33 and #46/#47.
  // text is broadcast to every connection on the event, so the cap also
  // bounds outbound bandwidth amplification. See #48.
  if (typeof text !== 'string' || text.trim().length === 0 || text.length > MAX_QUESTION_TEXT_LENGTH) {
    return { statusCode: 400, body: `question text must be 1-${MAX_QUESTION_TEXT_LENGTH} characters` };
  }

  const sender = await resolveParticipant(eventId, connectionId);
  if (sender.error) {
    return sender.error;
  }
  const { userId, displayName } = sender;

  // Check if the sender's question submission is restricted
  if (sender.connection.questionsRestricted) {
    await sendToConnection(connectionId, {
      type: 'QUESTIONS_RESTRICTED',
      eventId,
      data: {
        message: 'Your question submission has been restricted by the presenter',
      },
    });

    console.info('Question rejected — questions restricted for user', { eventId, userId, connectionId });
    return { statusCode: 200, body: 'Questions restricted' };
  }

  const questionId = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  const pk = buildEventPK(eventId);
  const sk = buildQuestionSK(timestamp, questionId);

  await docClient.send(new PutCommand({
    TableName: TABLE_NAME,
    Item: {
      PK: pk,
      SK: sk,
      eventId,
      questionId,
      userId,
      displayName,
      text,
      status: QUESTION_STATUS.QUEUED,
      submittedAt: timestamp,
      type: 'QUESTION',
    },
  }));

  await broadcast(eventId, {
    type: 'QUESTION_SUBMITTED',
    eventId,
    data: {
      questionId,
      userId,
      displayName,
      text,
      status: QUESTION_STATUS.QUEUED,
      submittedAt: timestamp,
    },
  });

  console.info('Question submitted', { eventId, userId, questionId, timestamp });
  return { statusCode: 200, body: 'Question submitted' };
}

/**
 * Handle answerQuestion action.
 * Updates question status to "answered" and broadcasts QUESTION_ANSWERED to the event.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID.
 * @returns {Object} Response with statusCode 200.
 */
async function handleAnswerQuestion(eventId, body, connectionId) {
  const questionId = body.data?.questionId || body.questionId;
  const timestamp = body.data?.timestamp || body.timestamp;
  const answer = body.data?.answer || body.answer || '';

  if (!questionId || !timestamp) {
    return { statusCode: 400, body: 'Missing questionId or timestamp' };
  }

  // Empty answer is intentionally allowed (marks the question answered
  // without a written reply); only cap when an answer is supplied. See #48.
  if (answer && (typeof answer !== 'string' || answer.length > MAX_ANSWER_TEXT_LENGTH)) {
    return { statusCode: 400, body: `answer text must be <= ${MAX_ANSWER_TEXT_LENGTH} characters` };
  }

  const pk = buildEventPK(eventId);
  const sk = buildQuestionSK(timestamp, questionId);

  // Update status and store answer text
  const updateExpression = answer
    ? 'SET #status = :status, #answer = :answer'
    : 'SET #status = :status';
  const expressionNames = { '#status': 'status' };
  const expressionValues = { ':status': QUESTION_STATUS.ANSWERED };
  if (answer) {
    expressionNames['#answer'] = 'answer';
    expressionValues[':answer'] = answer;
  }

  await docClient.send(new UpdateCommand({
    TableName: TABLE_NAME,
    Key: { PK: pk, SK: sk },
    UpdateExpression: updateExpression,
    ExpressionAttributeNames: expressionNames,
    ExpressionAttributeValues: expressionValues,
  }));

  await broadcast(eventId, {
    type: 'QUESTION_ANSWERED',
    eventId,
    data: {
      questionId,
      timestamp,
      answer,
    },
  });

  console.info('Question answered', { eventId, questionId, timestamp });
  return { statusCode: 200, body: 'Question answered' };
}

/**
 * Handle dismissQuestion action.
 * Updates question status to "dismissed" and broadcasts QUESTION_DISMISSED to the event.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID.
 * @returns {Object} Response with statusCode 200.
 */
async function handleDismissQuestion(eventId, body, connectionId) {
  const questionId = body.data?.questionId || body.questionId;
  const timestamp = body.data?.timestamp || body.timestamp;

  if (!questionId || !timestamp) {
    return { statusCode: 400, body: 'Missing questionId or timestamp' };
  }

  const pk = buildEventPK(eventId);
  const sk = buildQuestionSK(timestamp, questionId);

  await docClient.send(new UpdateCommand({
    TableName: TABLE_NAME,
    Key: { PK: pk, SK: sk },
    UpdateExpression: 'SET #status = :status',
    ExpressionAttributeNames: { '#status': 'status' },
    ExpressionAttributeValues: { ':status': QUESTION_STATUS.DISMISSED },
  }));

  await broadcast(eventId, {
    type: 'QUESTION_DISMISSED',
    eventId,
    data: {
      questionId,
      timestamp,
    },
  });

  console.info('Question dismissed', { eventId, questionId, timestamp });
  return { statusCode: 200, body: 'Question dismissed' };
}

// IVS Real-Time Stage participant token duration (minutes). Matches the
// join/upgrade token-generator (max 720 = 12h).
const STAGE_TOKEN_DURATION_MINUTES = 720;
const CHAT_TOKEN_DURATION_MINUTES = 180;

/**
 * IVS Stage capabilities for a connection's authoritative state. Mirrors
 * token-generator's determineStageCapabilities so a mid-session token issued
 * here grants exactly what a fresh join would.
 * - presenter / co-presenter: PUBLISH + SUBSCRIBE
 * - attendee WITH speak permission: PUBLISH + SUBSCRIBE
 * - everyone else: SUBSCRIBE only
 *
 * @param {string} role - The connection's session role.
 * @param {boolean} hasSpeakPermission - Whether the attendee may speak.
 * @returns {string[]}
 */
function stageCapabilitiesFor(role, hasSpeakPermission) {
  if (role === SESSION_ROLE.PRESENTER || role === SESSION_ROLE.CO_PRESENTER) {
    return ['PUBLISH', 'SUBSCRIBE'];
  }
  if (hasSpeakPermission === true) {
    return ['PUBLISH', 'SUBSCRIBE'];
  }
  return ['SUBSCRIBE'];
}

/**
 * Cancel the video passes a person holds for an event. Best-effort.
 */
async function revokeStageAccess(eventId, stageArn, userId, { reason, keepParticipantId } = {}) {
  if (!stageArn || !userId) return;
  await revokeStageTokens(docClient, {
    tableName: TABLE_NAME,
    eventId,
    userId,
    keepParticipantId,
    disconnect: (participantId) => ivsRealTimeClient.send(new DisconnectParticipantCommand({
      stageArn,
      participantId,
      reason: reason || 'Removed by presenter',
    })),
  });
}

/**
 * Swap a person's chat pass for one that can read but not send.
 * @returns {Promise<string|null>} The new chat token, or null on failure.
 */
async function moveToReadOnlyChat(eventId, targetConnectionId, userId) {
  try {
    const [eventRes, connRes] = await Promise.all([
      docClient.send(new GetCommand({ TableName: TABLE_NAME, Key: { PK: buildEventPK(eventId), SK: SK.METADATA } })),
      docClient.send(new GetCommand({ TableName: CONNECTIONS_TABLE_NAME, Key: { connectionId: targetConnectionId } })),
    ]);
    const roomIdentifier = eventRes?.Item?.chatRoomArn;
    if (!roomIdentifier) return null;
    const conn = connRes?.Item || {};
    await ivsChatClient.send(new DisconnectUserCommand({ roomIdentifier, userId, reason: 'Chat restricted by presenter' }));
    const result = await ivsChatClient.send(new CreateChatTokenCommand({
      roomIdentifier,
      userId,
      capabilities: [],
      sessionDurationInMinutes: CHAT_TOKEN_DURATION_MINUTES,
      attributes: { displayName: conn.displayName || '', role: conn.role || SESSION_ROLE.ATTENDEE },
    }));
    return result?.token || null;
  } catch (err) {
    console.error('Failed to move user to read-only chat', { eventId, userId, error: err.message });
    return null;
  }
}

/**
 * Mint an IVS Real-Time Stage participant token for a target connection,
 * scoped to that connection's CURRENT role + speak permission. Call this
 * AFTER persisting the role/permission change so the token's capabilities
 * match the new state.
 *
 * The token is a publish/subscribe credential and must be delivered ONLY to
 * the target connection — never on the event-wide broadcast. Returns null
 * (non-fatal) when the stage or connection can't be resolved or IVS rejects
 * the request; callers still broadcast the label change so the UI stays
 * correct even when a token can't be issued.
 *
 * @param {string} eventId - The event identifier.
 * @param {string} targetConnectionId - The connection to mint a token for.
 * @returns {Promise<string|null>} The participant token, or null on failure.
 */
async function mintStageToken(eventId, targetConnectionId) {
  try {
    const [eventRes, connRes] = await Promise.all([
      docClient.send(new GetCommand({
        TableName: TABLE_NAME,
        Key: { PK: buildEventPK(eventId), SK: SK.METADATA },
      })),
      docClient.send(new GetCommand({
        TableName: CONNECTIONS_TABLE_NAME,
        Key: { connectionId: targetConnectionId },
        // Strongly consistent: this Get runs immediately after the role/speak
        // UpdateCommand, and the token's capabilities are derived from that
        // fresh state. An eventually-consistent read could see the old role
        // and mint a SUBSCRIBE-only token for a just-promoted co-presenter.
        ConsistentRead: true,
      })),
    ]);

    const stageArn = eventRes.Item && eventRes.Item.stageArn;
    const conn = connRes.Item;
    if (!stageArn || !conn || !conn.userId) {
      console.error('Cannot mint stage token — missing stageArn or connection', {
        eventId, targetConnectionId, hasStageArn: Boolean(stageArn), hasConn: Boolean(conn),
      });
      return null;
    }

    const capabilities = stageCapabilitiesFor(conn.role, conn.hasSpeakPermission);
    const result = await ivsRealTimeClient.send(new CreateParticipantTokenCommand({
      stageArn,
      userId: conn.userId,
      capabilities,
      duration: STAGE_TOKEN_DURATION_MINUTES,
      attributes: {
        displayName: conn.displayName || '',
        role: conn.role || SESSION_ROLE.ATTENDEE,
      },
    }));

    const { token, participantId } = result.participantToken || {};
    await recordStageToken(docClient, {
      tableName: TABLE_NAME, eventId, userId: conn.userId, participantId, durationMinutes: STAGE_TOKEN_DURATION_MINUTES,
    });
    return token ? { token, participantId, stageArn, userId: conn.userId } : null;
  } catch (err) {
    console.error('Failed to mint stage token', { eventId, targetConnectionId, error: err.message });
    return null;
  }
}

/**
 * Broadcast a role/permission-change message event-wide WITHOUT the stage
 * token (so every client updates its roster label), then deliver a
 * token-bearing copy to the target connection only. The stage token is a
 * credential and must never ride the event-wide broadcast.
 *
 * @param {string} eventId - The event identifier.
 * @param {string} targetConnectionId - The connection the change targets.
 * @param {Object} message - The base message (type + eventId + data).
 * @param {string|null} stageToken - The publish/subscribe token, or null.
 * @returns {Promise<void>}
 */
async function broadcastChangeWithToken(eventId, targetConnectionId, message, stageToken) {
  // Roster labels for everyone except the target (it gets the token copy).
  await broadcast(eventId, message, { excludeConnectionId: targetConnectionId });

  // Targeted, token-bearing delivery so the promoted/granted user can leave
  // and rejoin the stage with the new capabilities.
  try {
    await sendToConnection(targetConnectionId, {
      ...message,
      data: { ...message.data, stageToken: stageToken || null },
    });
  } catch (err) {
    console.error('Failed to deliver stage token to target connection', {
      eventId, targetConnectionId, error: err.message,
    });
  }
}

/**
 * Handle promoteUser action.
 * Promotes the connection to co-presenter, mints a PUBLISH-capable stage
 * token, and delivers it to the target only while broadcasting the label
 * change event-wide.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the requester.
 * @returns {Object} Response with statusCode 200.
 */
async function handlePromoteUser(eventId, body, connectionId) {
  const targetConnectionId = body.data?.targetConnectionId || body.targetConnectionId;
  const userId = body.data?.userId || body.userId;

  if (!targetConnectionId) {
    return { statusCode: 400, body: 'Missing targetConnectionId' };
  }

  await docClient.send(new UpdateCommand({
    TableName: CONNECTIONS_TABLE_NAME,
    Key: { connectionId: targetConnectionId },
    UpdateExpression: 'SET #role = :role',
    ExpressionAttributeNames: { '#role': 'role' },
    ExpressionAttributeValues: { ':role': SESSION_ROLE.CO_PRESENTER },
  }));

  // Mint a PUBLISH token from the now-updated connection state and deliver it
  // to the target only. Without this the promoted user keeps a SUBSCRIBE-only
  // token and IVS rejects any publish attempt.
  const minted = await mintStageToken(eventId, targetConnectionId);
  const stageToken = minted && minted.token;

  await broadcastChangeWithToken(eventId, targetConnectionId, {
    type: 'ROLE_CHANGED',
    eventId,
    data: {
      connectionId: targetConnectionId,
      userId,
      newRole: SESSION_ROLE.CO_PRESENTER,
    },
  }, stageToken);

  console.info('User promoted to co-presenter', { eventId, targetConnectionId, userId, tokenIssued: Boolean(stageToken) });
  return { statusCode: 200, body: 'User promoted' };
}

/**
 * Handle demoteUser action.
 * Reverts the connection role to attendee, revokes speak permission, and broadcasts ROLE_CHANGED.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the requester.
 * @returns {Object} Response with statusCode 200.
 */
async function handleDemoteUser(eventId, body, connectionId) {
  const targetConnectionId = body.data?.targetConnectionId || body.targetConnectionId;
  const userId = body.data?.userId || body.userId;

  if (!targetConnectionId) {
    return { statusCode: 400, body: 'Missing targetConnectionId' };
  }

  await docClient.send(new UpdateCommand({
    TableName: CONNECTIONS_TABLE_NAME,
    Key: { connectionId: targetConnectionId },
    UpdateExpression: 'SET #role = :role, #hasSpeakPermission = :speak',
    ExpressionAttributeNames: { '#role': 'role', '#hasSpeakPermission': 'hasSpeakPermission' },
    ExpressionAttributeValues: { ':role': SESSION_ROLE.ATTENDEE, ':speak': false },
  }));

  // Mint a fresh SUBSCRIBE-only token so the demoted user rejoins without
  // publish capability — their old co-presenter token stays PUBLISH-capable
  // until it's replaced.
  const minted = await mintStageToken(eventId, targetConnectionId);
  const stageToken = minted && minted.token;

  await broadcastChangeWithToken(eventId, targetConnectionId, {
    type: 'ROLE_CHANGED',
    eventId,
    data: {
      connectionId: targetConnectionId,
      userId,
      newRole: SESSION_ROLE.ATTENDEE,
    },
  }, stageToken);

  // They have a view-only pass now, so cancel the ones that can publish.
  if (minted) {
    await revokeStageAccess(eventId, minted.stageArn, minted.userId, {
      reason: 'Moved back to the audience', keepParticipantId: minted.participantId,
    });
  }

  console.info('User demoted to attendee', { eventId, targetConnectionId, userId, tokenIssued: Boolean(stageToken) });
  return { statusCode: 200, body: 'User demoted' };
}

/**
 * Handle grantSpeak action.
 * Updates hasSpeakPermission to true on the connection and broadcasts SPEAK_PERMISSION_CHANGED.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the requester.
 * @returns {Object} Response with statusCode 200.
 */
async function handleGrantSpeak(eventId, body, connectionId) {
  const targetConnectionId = body.data?.targetConnectionId || body.targetConnectionId;
  const userId = body.data?.userId || body.userId;

  if (!targetConnectionId) {
    return { statusCode: 400, body: 'Missing targetConnectionId' };
  }

  await docClient.send(new UpdateCommand({
    TableName: CONNECTIONS_TABLE_NAME,
    Key: { connectionId: targetConnectionId },
    UpdateExpression: 'SET #hasSpeakPermission = :speak',
    ExpressionAttributeNames: { '#hasSpeakPermission': 'hasSpeakPermission' },
    ExpressionAttributeValues: { ':speak': true },
  }));

  // Speak permission grants PUBLISH capability — mint the token and deliver
  // it to the target so they can actually turn on their mic.
  const minted = await mintStageToken(eventId, targetConnectionId);
  const stageToken = minted && minted.token;

  await broadcastChangeWithToken(eventId, targetConnectionId, {
    type: 'SPEAK_PERMISSION_CHANGED',
    eventId,
    data: {
      connectionId: targetConnectionId,
      userId,
      hasSpeakPermission: true,
    },
  }, stageToken);

  console.info('Speak permission granted', { eventId, targetConnectionId, userId, tokenIssued: Boolean(stageToken) });
  return { statusCode: 200, body: 'Speak permission granted' };
}

/**
 * Handle revokeSpeak action.
 * Updates hasSpeakPermission to false on the connection and broadcasts SPEAK_PERMISSION_CHANGED.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the requester.
 * @returns {Object} Response with statusCode 200.
 */
async function handleRevokeSpeak(eventId, body, connectionId) {
  const targetConnectionId = body.data?.targetConnectionId || body.targetConnectionId;
  const userId = body.data?.userId || body.userId;

  if (!targetConnectionId) {
    return { statusCode: 400, body: 'Missing targetConnectionId' };
  }

  await docClient.send(new UpdateCommand({
    TableName: CONNECTIONS_TABLE_NAME,
    Key: { connectionId: targetConnectionId },
    UpdateExpression: 'SET #hasSpeakPermission = :speak',
    ExpressionAttributeNames: { '#hasSpeakPermission': 'hasSpeakPermission' },
    ExpressionAttributeValues: { ':speak': false },
  }));

  // Mint a fresh token reflecting the revoked state (SUBSCRIBE-only for a
  // plain attendee) so the user rejoins without publish capability.
  const minted = await mintStageToken(eventId, targetConnectionId);
  const stageToken = minted && minted.token;

  await broadcastChangeWithToken(eventId, targetConnectionId, {
    type: 'SPEAK_PERMISSION_CHANGED',
    eventId,
    data: {
      connectionId: targetConnectionId,
      userId,
      hasSpeakPermission: false,
    },
  }, stageToken);

  // They have a view-only pass now, so cancel the ones that can publish.
  if (minted) {
    await revokeStageAccess(eventId, minted.stageArn, minted.userId, {
      reason: 'Speaking turn ended', keepParticipantId: minted.participantId,
    });
  }

  console.info('Speak permission revoked', { eventId, targetConnectionId, userId, tokenIssued: Boolean(stageToken) });
  return { statusCode: 200, body: 'Speak permission revoked' };
}

/**
 * Handle toggleChat action.
 * Stores chat enabled/disabled state on event metadata and broadcasts CHAT_STATE_CHANGED.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the requester.
 * @returns {Object} Response with statusCode 200.
 */
async function handleToggleChat(eventId, body, connectionId) {
  const enabled = body.data?.enabled;

  if (typeof enabled !== 'boolean') {
    return { statusCode: 400, body: 'Missing or invalid enabled field' };
  }

  const pk = buildEventPK(eventId);

  await docClient.send(new UpdateCommand({
    TableName: TABLE_NAME,
    Key: { PK: pk, SK: SK.METADATA },
    UpdateExpression: 'SET #chatEnabled = :chatEnabled',
    ExpressionAttributeNames: { '#chatEnabled': 'chatEnabled' },
    ExpressionAttributeValues: { ':chatEnabled': enabled },
  }));

  await broadcast(eventId, {
    type: 'CHAT_STATE_CHANGED',
    eventId,
    data: {
      chatEnabled: enabled,
    },
  });

  console.info('Chat state toggled', { eventId, chatEnabled: enabled });
  return { statusCode: 200, body: `Chat ${enabled ? 'enabled' : 'disabled'}` };
}

/**
 * Send a message to a specific WebSocket connection via API Gateway Management API.
 *
 * @param {string} connectionId - The target connection ID.
 * @param {Object} message - The message payload to send.
 * @returns {Promise<void>}
 */
async function sendToConnection(connectionId, message) {
  const apiClient = new ApiGatewayManagementApiClient({
    endpoint: WEBSOCKET_ENDPOINT,
  });

  const payload = typeof message === 'string' ? message : JSON.stringify(message);

  await apiClient.send(new PostToConnectionCommand({
    ConnectionId: connectionId,
    Data: payload,
  }));
}

/**
 * Handle sendGroupMessage action.
 * Checks if chat is enabled for the event, then broadcasts the message to all participants.
 * If chat is disabled, sends a CHAT_DISABLED notification back to the sender only.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the sender.
 * @returns {Object} Response with statusCode 200.
 */
async function handleSendGroupMessage(eventId, body, connectionId) {
  const message = body.data?.message || body.message;

  if (!message) {
    return { statusCode: 400, body: 'Missing message' };
  }
  if (typeof message !== 'string' || message.length > MAX_MESSAGE_TEXT_LENGTH) {
    return { statusCode: 400, body: `message must be <= ${MAX_MESSAGE_TEXT_LENGTH} characters` };
  }

  // Issue #79: derive sender identity from the connection record, not the
  // body. Without this, an attendee can spoof body.userId / body.displayName
  // and the broadcast carries fake "from" attribution — phishing inside the
  // chat surface. The body's userId / displayName are now ignored.
  const senderConn = await docClient.send(new GetCommand({
    TableName: CONNECTIONS_TABLE_NAME,
    Key: { connectionId },
  }));
  if (!senderConn.Item) {
    return { statusCode: 403, body: 'Connection not found' };
  }
  const userId = senderConn.Item.userId;
  // Never fall back to email — the sender name is broadcast to every
  // participant. connect.js always stores a non-empty displayName; userId
  // (a Cognito sub) is the safe non-PII fallback.
  const displayName = senderConn.Item.displayName || userId || 'Unknown';

  if (senderConn.Item?.chatRestricted) {
    await sendToConnection(connectionId, {
      type: 'CHAT_RESTRICTED',
      eventId,
      data: {
        message: 'Your chat participation has been restricted by the presenter',
      },
    });

    console.info('Group message rejected — chat restricted for user', { eventId, userId, connectionId });
    return { statusCode: 200, body: 'Chat restricted' };
  }

  // Fetch event metadata to check chatEnabled flag
  const pk = buildEventPK(eventId);
  const metadataResult = await docClient.send(new GetCommand({
    TableName: TABLE_NAME,
    Key: { PK: pk, SK: SK.METADATA },
  }));

  const metadata = metadataResult.Item;
  const chatEnabled = metadata?.chatEnabled !== false; // Default to true if not explicitly set

  if (!chatEnabled) {
    // Send CHAT_DISABLED notification back to sender only
    await sendToConnection(connectionId, {
      type: 'CHAT_DISABLED',
      eventId,
      data: {
        message: 'Group chat is currently disabled by the presenter',
      },
    });

    console.info('Group message rejected — chat disabled', { eventId, userId, connectionId });
    return { statusCode: 200, body: 'Chat disabled' };
  }

  const timestamp = new Date().toISOString();

  // Broadcast the message to all connections for the event
  await broadcast(eventId, {
    type: 'GROUP_MESSAGE',
    eventId,
    data: {
      userId,
      displayName,
      // Server-derived role, so clients can frame presenter announcements
      // differently — an attendee crafting this action can never gain
      // announcement framing (the body's identity fields are ignored).
      senderRole: senderConn.Item.role,
      message,
      timestamp,
    },
  });

  console.info('Group message sent', { eventId, userId, timestamp });
  return { statusCode: 200, body: 'Message sent' };
}

/**
 * Handle sendDirectMessage action.
 * Routes the message only to presenter connection(s) and sends delivery confirmation to sender.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the sender.
 * @returns {Object} Response with statusCode 200.
 */
async function handleSendDirectMessage(eventId, body, connectionId) {
  const message = body.data?.message || body.message;
  const targetConnectionId = body.data?.targetConnectionId || body.targetConnectionId;

  if (!message) {
    return { statusCode: 400, body: 'Missing message' };
  }
  if (typeof message !== 'string' || message.length > MAX_MESSAGE_TEXT_LENGTH) {
    return { statusCode: 400, body: `message must be <= ${MAX_MESSAGE_TEXT_LENGTH} characters` };
  }

  // Issue #79: derive sender identity from the connection record, not the
  // body. The body's userId / displayName are ignored to prevent
  // sender-spoofing / phishing inside the DM surface.
  const senderConn = await docClient.send(new GetCommand({
    TableName: CONNECTIONS_TABLE_NAME,
    Key: { connectionId },
  }));
  if (!senderConn.Item) {
    return { statusCode: 403, body: 'Connection not found' };
  }
  const userId = senderConn.Item.userId;
  // Never fall back to email (broadcast to all participants).
  const senderDisplayName = senderConn.Item.displayName || userId || 'Unknown';

  const timestamp = new Date().toISOString();

  const directMessage = {
    type: 'DIRECT_MESSAGE',
    eventId,
    data: {
      userId,
      displayName: senderDisplayName,
      message,
      timestamp,
    },
  };

  if (targetConnectionId) {
    // Issue #89: verify the target connection is in THIS event before
    // delivering. Without this, any logged-in user can DM into another
    // event by supplying a connectionId from elsewhere — cross-event
    // message leak. PR #76 closed the sender-side cross-event hole;
    // this closes the target side.
    const targetConn = await docClient.send(new GetCommand({
      TableName: CONNECTIONS_TABLE_NAME,
      Key: { connectionId: targetConnectionId },
    }));
    if (!targetConn.Item || targetConn.Item.eventId !== eventId) {
      console.warn('DM target not in this event', {
        eventId, targetConnectionId, targetEventId: targetConn.Item && targetConn.Item.eventId,
      });
      return { statusCode: 403, body: 'Target connection not in this event' };
    }

    // Presenter sending to a specific attendee
    try {
      await sendToConnection(targetConnectionId, directMessage);
    } catch (error) {
      console.error('Failed to send direct message to target', {
        targetConnectionId,
        error: error.message,
      });
    }
  } else {
    // Attendee sending to all presenters
    const connections = await getConnectionsForEvent(eventId);
    const presenterConnections = connections.filter(
      (conn) => conn.role === SESSION_ROLE.PRESENTER
    );

    for (const presenterConn of presenterConnections) {
      try {
        await sendToConnection(presenterConn.connectionId, directMessage);
      } catch (error) {
        console.error('Failed to send direct message to presenter', {
          connectionId: presenterConn.connectionId,
          error: error.message,
        });
      }
    }
  }

  // Send delivery confirmation back to the sender
  await sendToConnection(connectionId, {
    type: 'DIRECT_MESSAGE_CONFIRMED',
    eventId,
    data: {
      message,
      timestamp,
    },
  });

  console.info('Direct message sent', { eventId, userId, targetConnectionId, timestamp });
  return { statusCode: 200, body: 'Direct message sent' };
}

/**
 * Handle muteAudio action.
 * Updates the target connection record with audioMuted flag and notifies the affected user.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the requester (presenter).
 * @returns {Object} Response with statusCode 200.
 */
async function handleMuteAudio(eventId, body, connectionId) {
  const targetConnectionId = body.data?.targetConnectionId || body.targetConnectionId;
  const userId = body.data?.userId || body.userId;

  if (!targetConnectionId || !userId) {
    return { statusCode: 400, body: 'Missing targetConnectionId or userId' };
  }

  // Self-mute is allowed for anyone; third-party mute requires presenter
  // role. PR #71's centralized dispatcher check skipped this handler to
  // preserve the self-mute UX. See #72.
  if (targetConnectionId !== connectionId) {
    const senderConn = await docClient.send(new GetCommand({
      TableName: CONNECTIONS_TABLE_NAME,
      Key: { connectionId },
    }));
    const role = senderConn.Item && senderConn.Item.role;
    if (role !== SESSION_ROLE.PRESENTER && role !== SESSION_ROLE.CO_PRESENTER) {
      return { statusCode: 403, body: 'Only presenters can mute other attendees' };
    }
  }

  await docClient.send(new UpdateCommand({
    TableName: CONNECTIONS_TABLE_NAME,
    Key: { connectionId: targetConnectionId },
    UpdateExpression: 'SET #audioMuted = :val',
    ExpressionAttributeNames: { '#audioMuted': 'audioMuted' },
    ExpressionAttributeValues: { ':val': true },
  }));

  await sendToConnection(targetConnectionId, {
    type: 'AUDIO_MUTED',
    eventId,
    data: {
      userId,
      message: 'Your audio has been muted by the presenter',
    },
  });

  console.info('Audio muted for user', { eventId, targetConnectionId, userId });
  return { statusCode: 200, body: 'Audio muted' };
}

/**
 * Handle muteVideo action.
 * Updates the target connection record with videoDisabled flag and notifies the affected user.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the requester (presenter).
 * @returns {Object} Response with statusCode 200.
 */
async function handleMuteVideo(eventId, body, connectionId) {
  const targetConnectionId = body.data?.targetConnectionId || body.targetConnectionId;
  const userId = body.data?.userId || body.userId;

  if (!targetConnectionId || !userId) {
    return { statusCode: 400, body: 'Missing targetConnectionId or userId' };
  }

  // Self-mute (video off) is allowed for anyone; third-party requires
  // presenter role. See #72.
  if (targetConnectionId !== connectionId) {
    const senderConn = await docClient.send(new GetCommand({
      TableName: CONNECTIONS_TABLE_NAME,
      Key: { connectionId },
    }));
    const role = senderConn.Item && senderConn.Item.role;
    if (role !== SESSION_ROLE.PRESENTER && role !== SESSION_ROLE.CO_PRESENTER) {
      return { statusCode: 403, body: 'Only presenters can disable other attendees\' video' };
    }
  }

  await docClient.send(new UpdateCommand({
    TableName: CONNECTIONS_TABLE_NAME,
    Key: { connectionId: targetConnectionId },
    UpdateExpression: 'SET #videoDisabled = :val',
    ExpressionAttributeNames: { '#videoDisabled': 'videoDisabled' },
    ExpressionAttributeValues: { ':val': true },
  }));

  await sendToConnection(targetConnectionId, {
    type: 'VIDEO_DISABLED',
    eventId,
    data: {
      userId,
      message: 'Your video has been disabled by the presenter',
    },
  });

  console.info('Video disabled for user', { eventId, targetConnectionId, userId });
  return { statusCode: 200, body: 'Video disabled' };
}

/**
 * Handle restrictChat action.
 * Updates the target connection record with chatRestricted flag and notifies the affected user.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the requester (presenter).
 * @returns {Object} Response with statusCode 200.
 */
async function handleRestrictChat(eventId, body, connectionId) {
  const targetConnectionId = body.data?.targetConnectionId || body.targetConnectionId;
  const userId = body.data?.userId || body.userId;

  if (!targetConnectionId || !userId) {
    return { statusCode: 400, body: 'Missing targetConnectionId or userId' };
  }

  await docClient.send(new UpdateCommand({
    TableName: CONNECTIONS_TABLE_NAME,
    Key: { connectionId: targetConnectionId },
    UpdateExpression: 'SET #chatRestricted = :val',
    ExpressionAttributeNames: { '#chatRestricted': 'chatRestricted' },
    ExpressionAttributeValues: { ':val': true },
  }));

  // Kept with the event, so it still applies if they reconnect.
  await docClient.send(new PutCommand({
    TableName: TABLE_NAME,
    Item: {
      PK: buildEventPK(eventId),
      SK: `${CHAT_RESTRICTION_PREFIX}${userId}`,
      type: 'CHAT_RESTRICTION',
      userId,
      timestamp: new Date().toISOString(),
    },
  }));
  const chatToken = await moveToReadOnlyChat(eventId, targetConnectionId, userId);

  await sendToConnection(targetConnectionId, {
    type: 'CHAT_RESTRICTED',
    eventId,
    data: {
      userId,
      message: 'Your chat participation has been restricted by the presenter',
      ...(chatToken ? { chatToken } : {}),
    },
  });

  console.info('Chat restricted for user', { eventId, targetConnectionId, userId });
  return { statusCode: 200, body: 'Chat restricted' };
}

/**
 * Handle restrictQuestions action.
 * Updates the target connection record with questionsRestricted flag and notifies the affected user.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the requester (presenter).
 * @returns {Object} Response with statusCode 200.
 */
async function handleRestrictQuestions(eventId, body, connectionId) {
  const targetConnectionId = body.data?.targetConnectionId || body.targetConnectionId;
  const userId = body.data?.userId || body.userId;

  if (!targetConnectionId || !userId) {
    return { statusCode: 400, body: 'Missing targetConnectionId or userId' };
  }

  await docClient.send(new UpdateCommand({
    TableName: CONNECTIONS_TABLE_NAME,
    Key: { connectionId: targetConnectionId },
    UpdateExpression: 'SET #questionsRestricted = :val',
    ExpressionAttributeNames: { '#questionsRestricted': 'questionsRestricted' },
    ExpressionAttributeValues: { ':val': true },
  }));

  await sendToConnection(targetConnectionId, {
    type: 'QUESTIONS_RESTRICTED',
    eventId,
    data: {
      userId,
      message: 'Your question submission has been restricted by the presenter',
    },
  });

  console.info('Questions restricted for user', { eventId, targetConnectionId, userId });
  return { statusCode: 200, body: 'Questions restricted' };
}

/**
 * Handle globalMuteAudio action.
 * Updates event metadata with globalAudioMute flag and broadcasts to all attendees.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the requester (presenter).
 * @returns {Object} Response with statusCode 200.
 */
async function handleGlobalMuteAudio(eventId, body, connectionId) {
  const enabled = body.data?.enabled;

  if (typeof enabled !== 'boolean') {
    return { statusCode: 400, body: 'Missing or invalid enabled field' };
  }

  const pk = buildEventPK(eventId);

  await docClient.send(new UpdateCommand({
    TableName: TABLE_NAME,
    Key: { PK: pk, SK: SK.METADATA },
    UpdateExpression: 'SET #globalAudioMute = :val',
    ExpressionAttributeNames: { '#globalAudioMute': 'globalAudioMute' },
    ExpressionAttributeValues: { ':val': enabled },
  }));

  await broadcast(eventId, {
    type: 'GLOBAL_AUDIO_MUTE',
    eventId,
    data: {
      globalAudioMute: enabled,
    },
  });

  console.info('Global audio mute toggled', { eventId, globalAudioMute: enabled });
  return { statusCode: 200, body: `Global audio mute ${enabled ? 'enabled' : 'disabled'}` };
}

/**
 * Handle globalMuteVideo action.
 * Updates event metadata with globalVideoMute flag and broadcasts to all attendees.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the requester (presenter).
 * @returns {Object} Response with statusCode 200.
 */
async function handleGlobalMuteVideo(eventId, body, connectionId) {
  const enabled = body.data?.enabled;

  if (typeof enabled !== 'boolean') {
    return { statusCode: 400, body: 'Missing or invalid enabled field' };
  }

  const pk = buildEventPK(eventId);

  await docClient.send(new UpdateCommand({
    TableName: TABLE_NAME,
    Key: { PK: pk, SK: SK.METADATA },
    UpdateExpression: 'SET #globalVideoMute = :val',
    ExpressionAttributeNames: { '#globalVideoMute': 'globalVideoMute' },
    ExpressionAttributeValues: { ':val': enabled },
  }));

  await broadcast(eventId, {
    type: 'GLOBAL_VIDEO_MUTE',
    eventId,
    data: {
      globalVideoMute: enabled,
    },
  });

  console.info('Global video mute toggled', { eventId, globalVideoMute: enabled });
  return { statusCode: 200, body: `Global video mute ${enabled ? 'enabled' : 'disabled'}` };
}

/**
 * Execute the kick flow: disconnect from IVS Stage, IVS Chat, send USER_KICKED message, delete WebSocket connection.
 *
 * @param {string} eventId - The event identifier.
 * @param {string} userId - The user to kick.
 * @param {string} targetConnectionId - The WebSocket connection ID of the target user.
 * @param {string} reason - The reason for the kick.
 * @returns {Promise<void>}
 */
async function executeKickFlow(eventId, userId, targetConnectionId, reason, beforeRemoval) {
  // Get event metadata for IVS Stage ARN and Chat Room ARN
  const pk = buildEventPK(eventId);
  const metadataResult = await docClient.send(new GetCommand({
    TableName: TABLE_NAME,
    Key: { PK: pk, SK: SK.METADATA },
  }));

  const metadata = metadataResult.Item;

  // The owner can't be removed from their own event.
  if (metadata?.ownerUserId && metadata.ownerUserId === userId) {
    return false;
  }

  if (beforeRemoval) {
    await beforeRemoval();
  }

  // End their video and chat on the server, whatever their browser does.
  await revokeStageAccess(eventId, metadata?.stageArn, userId, { reason });
  if (metadata?.chatRoomArn) {
    try {
      await ivsChatClient.send(new DisconnectUserCommand({
        roomIdentifier: metadata.chatRoomArn,
        userId,
        reason: reason || 'Kicked by presenter',
      }));
    } catch (error) {
      console.error('Failed to disconnect user from IVS Chat', { eventId, userId, error: error.message });
    }
  }

  // Send USER_KICKED message to the target connection before disconnecting
  try {
    await sendToConnection(targetConnectionId, {
      type: 'USER_KICKED',
      eventId,
      data: {
        userId,
        reason: reason || 'You have been removed',
      },
    });
  } catch (error) {
    console.error('Failed to send USER_KICKED message', { eventId, userId, targetConnectionId, error: error.message });
  }

  // Delete WebSocket connection from connections table
  await docClient.send(new DeleteCommand({
    TableName: CONNECTIONS_TABLE_NAME,
    Key: { connectionId: targetConnectionId },
  }));

  // Force-close the actual WebSocket. Removing the connections row above stops
  // future broadcasts, but the socket stays open until the client notices —
  // leaving a "zombie" that can still send. Use the same management API client
  // and endpoint as sendToConnection. Best-effort: a GoneException means the
  // socket already closed, so swallow it.
  try {
    const apiClient = new ApiGatewayManagementApiClient({
      endpoint: WEBSOCKET_ENDPOINT,
    });
    await apiClient.send(new DeleteConnectionCommand({
      ConnectionId: targetConnectionId,
    }));
  } catch (error) {
    if (error.name === 'GoneException') {
      console.info('WebSocket already closed on kick', { eventId, userId, targetConnectionId });
    } else {
      console.error('Failed to close WebSocket on kick', { eventId, userId, targetConnectionId, error: error.message });
    }
  }
  return true;
}

/**
 * Handle kickUser action.
 * Disconnects the user from IVS Stage, IVS Chat, sends USER_KICKED message, and removes WebSocket connection.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the requester (presenter).
 * @returns {Object} Response with statusCode 200.
 */
async function handleKickUser(eventId, body, connectionId) {
  const userId = body.data?.userId || body.userId;
  const targetConnectionId = body.data?.targetConnectionId || body.targetConnectionId;
  const reason = body.data?.reason || body.reason || 'Kicked by presenter';

  if (!userId) {
    return { statusCode: 400, body: 'Missing userId' };
  }

  if (!targetConnectionId) {
    return { statusCode: 400, body: 'Missing targetConnectionId' };
  }

  if (!await executeKickFlow(eventId, userId, targetConnectionId, reason)) {
    return { statusCode: 403, body: 'This can\'t be done to the event owner' };
  }

  // Broadcast USER_KICKED to remaining participants
  await broadcast(eventId, {
    type: 'USER_KICKED',
    eventId,
    data: {
      userId,
      reason,
    },
  });

  console.info('User kicked', { eventId, userId, targetConnectionId });
  return { statusCode: 200, body: 'User kicked' };
}

/**
 * Handle banUser action.
 * Executes the kick flow and writes a BAN#{userId} item to DynamoDB.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the requester (presenter).
 * @returns {Object} Response with statusCode 200.
 */
async function handleBanUser(eventId, body, connectionId) {
  const userId = body.data?.userId || body.userId;
  const targetConnectionId = body.data?.targetConnectionId || body.targetConnectionId;
  const reason = body.data?.reason || body.reason || 'Banned by presenter';
  const bannedBy = body.data?.bannedBy || body.bannedBy || '';

  if (!userId) {
    return { statusCode: 400, body: 'Missing userId' };
  }

  if (!targetConnectionId) {
    return { statusCode: 400, body: 'Missing targetConnectionId' };
  }

  // Record the ban before removing them, so they can't rejoin in between.
  const recordBan = () => docClient.send(new PutCommand({
    TableName: TABLE_NAME,
    Item: {
      PK: buildEventPK(eventId),
      SK: `BAN#${userId}`,
      eventId,
      userId,
      bannedBy,
      reason,
      timestamp: new Date().toISOString(),
      type: 'BAN',
    },
  }));
  if (!await executeKickFlow(eventId, userId, targetConnectionId, reason, recordBan)) {
    return { statusCode: 403, body: 'This can\'t be done to the event owner' };
  }

  // Broadcast USER_BANNED to remaining participants
  await broadcast(eventId, {
    type: 'USER_BANNED',
    eventId,
    data: {
      userId,
      reason,
    },
  });

  console.info('User banned', { eventId, userId, bannedBy, reason });
  return { statusCode: 200, body: 'User banned' };
}

/**
 * Handle unbanUser action.
 * Deletes the BAN#{userId} item from DynamoDB.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the requester (presenter).
 * @returns {Object} Response with statusCode 200.
 */
async function handleUnbanUser(eventId, body, connectionId) {
  const userId = body.data?.userId || body.userId;

  if (!userId) {
    return { statusCode: 400, body: 'Missing userId' };
  }

  const pk = buildEventPK(eventId);

  await docClient.send(new DeleteCommand({
    TableName: TABLE_NAME,
    Key: { PK: pk, SK: `BAN#${userId}` },
  }));

  console.info('User unbanned', { eventId, userId });
  return { statusCode: 200, body: 'User unbanned' };
}

/**
 * Handle listBans action.
 * Queries all BAN# items for the event and sends the list back to the requester.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the requester (presenter).
 * @returns {Object} Response with statusCode 200.
 */
async function handleListBans(eventId, body, connectionId) {
  const pk = buildEventPK(eventId);

  const bans = [];
  let lastEvaluatedKey;

  do {
    const params = {
      TableName: TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
      ExpressionAttributeValues: {
        ':pk': pk,
        ':skPrefix': 'BAN#',
      },
    };

    if (lastEvaluatedKey) {
      params.ExclusiveStartKey = lastEvaluatedKey;
    }

    const result = await docClient.send(new QueryCommand(params));
    bans.push(...(result.Items || []));
    lastEvaluatedKey = result.LastEvaluatedKey;
  } while (lastEvaluatedKey);

  // Send the ban list back to the requester
  await sendToConnection(connectionId, {
    type: 'BAN_LIST',
    eventId,
    data: {
      bans: bans.map((ban) => ({
        userId: ban.userId,
        bannedBy: ban.bannedBy,
        reason: ban.reason,
        timestamp: ban.timestamp,
      })),
    },
  });

  console.info('Ban list queried', { eventId, count: bans.length });
  return { statusCode: 200, body: 'Ban list sent' };
}

/**
 * Handle acknowledgeHand action.
 * Removes hand record, grants speak permission to the user, broadcasts HAND_LOWERED and SPEAK_PERMISSION_CHANGED.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the requester (presenter).
 * @returns {Object} Response with statusCode 200.
 */
async function handleAcknowledgeHand(eventId, body, connectionId) {
  const userId = body.data?.userId || body.userId;
  const timestamp = body.data?.timestamp || body.timestamp;

  if (!userId || !timestamp) {
    return { statusCode: 400, body: 'Missing userId or timestamp' };
  }

  // Delete hand record
  const pk = buildEventPK(eventId);
  const sk = buildHandSK(timestamp, userId);
  await docClient.send(new DeleteCommand({
    TableName: TABLE_NAME,
    Key: { PK: pk, SK: sk },
  }));

  // Find user's connection and grant speak permission
  const connections = await getConnectionsForEvent(eventId);
  const userConn = connections.find(c => c.userId === userId);

  if (userConn) {
    await docClient.send(new UpdateCommand({
      TableName: CONNECTIONS_TABLE_NAME,
      Key: { connectionId: userConn.connectionId },
      UpdateExpression: 'SET #hasSpeakPermission = :speak',
      ExpressionAttributeNames: { '#hasSpeakPermission': 'hasSpeakPermission' },
      ExpressionAttributeValues: { ':speak': true },
    }));
  }

  // Broadcast hand lowered
  await broadcast(eventId, {
    type: 'HAND_LOWERED',
    eventId,
    data: { userId, timestamp },
  });

  // Grant speak permission with a PUBLISH token delivered to the acknowledged
  // user only — acknowledging a raised hand is the "Grant speak permission"
  // path, so it must actually hand them a mic-capable token.
  if (userConn) {
    const stageToken = await mintStageToken(eventId, userConn.connectionId);
    await broadcastChangeWithToken(eventId, userConn.connectionId, {
      type: 'SPEAK_PERMISSION_CHANGED',
      eventId,
      data: {
        connectionId: userConn.connectionId,
        userId,
        hasSpeakPermission: true,
      },
    }, stageToken);
  }

  console.info('Hand acknowledged', { eventId, userId, timestamp });
  return { statusCode: 200, body: 'Hand acknowledged' };
}

/**
 * Handle dismissHand action.
 * Removes hand record without granting speak permission, broadcasts HAND_LOWERED.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the requester (presenter).
 * @returns {Object} Response with statusCode 200.
 */
async function handleDismissHand(eventId, body, connectionId) {
  const userId = body.data?.userId || body.userId;
  const timestamp = body.data?.timestamp || body.timestamp;

  if (!userId || !timestamp) {
    return { statusCode: 400, body: 'Missing userId or timestamp' };
  }

  // Delete hand record
  const pk = buildEventPK(eventId);
  const sk = buildHandSK(timestamp, userId);
  await docClient.send(new DeleteCommand({
    TableName: TABLE_NAME,
    Key: { PK: pk, SK: sk },
  }));

  // Broadcast hand lowered (no speak permission change)
  await broadcast(eventId, {
    type: 'HAND_LOWERED',
    eventId,
    data: { userId, timestamp },
  });

  console.info('Hand dismissed', { eventId, userId, timestamp });
  return { statusCode: 200, body: 'Hand dismissed' };
}

/**
 * Handle getAttendeeList action.
 * Returns all current connections for the event to the requesting connection.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the requester.
 * @returns {Object} Response with statusCode 200.
 */
async function handleGetAttendeeList(eventId, body, connectionId) {
  const connections = await getConnectionsForEvent(eventId);
  // Issue #85: do not include email in the WS response. Every attendee can
  // call this action, so emails would be harvested by any participant. The
  // presenter's auth-gated GET /events/{id}/signups endpoint is the place
  // for email visibility.
  const attendees = connections
    .filter(c => !c.anonymous)
    .map(c => ({
      userId: c.userId,
      displayName: c.displayName || '',
      role: c.role,
      connectionId: c.connectionId,
    }));

  const anonymous = connections
    .filter(c => c.anonymous)
    .map(c => ({
      fingerprint: (c.sessionId || c.userId || '').slice(0, 12),
      label: c.displayName || `Anon-${(c.sessionId || '').slice(0, 6)}`,
      joinedAt: c.connectedAt || '',
    }));

  await sendToConnection(connectionId, {
    type: 'ATTENDEE_LIST',
    eventId,
    data: { attendees, count: attendees.length },
  });

  // Also send anonymous list
  if (anonymous.length > 0) {
    await sendToConnection(connectionId, {
      type: 'ANON_LIST',
      eventId,
      data: { anonymous, count: anonymous.length },
    });
  }

  console.info('Attendee list sent', { eventId, registered: attendees.length, anonymous: anonymous.length });
  return { statusCode: 200, body: 'Attendee list sent' };
}

/**
 * Handle getQuestionQueue action.
 * Returns all queued questions for the event to the requesting connection.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the requester.
 * @returns {Object} Response with statusCode 200.
 */
async function handleGetQuestionQueue(eventId, body, connectionId) {
  const pk = buildEventPK(eventId);

  const items = await paginatedQuery({
    TableName: TABLE_NAME,
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
    ExpressionAttributeValues: {
      ':pk': pk,
      ':skPrefix': KEY_PREFIX.QUESTION,
    },
    ScanIndexForward: true,
  });

  const questions = items
    .filter(q => q.status === QUESTION_STATUS.QUEUED)
    .map(q => ({
      questionId: q.questionId,
      userId: q.userId,
      displayName: q.displayName,
      text: q.text,
      status: q.status,
      submittedAt: q.submittedAt,
      timestamp: q.submittedAt,
    }));

  const answered = items
    .filter(q => q.status === QUESTION_STATUS.ANSWERED)
    .map(q => ({
      questionId: q.questionId,
      userId: q.userId,
      displayName: q.displayName,
      text: q.text,
      status: q.status,
      submittedAt: q.submittedAt,
      timestamp: q.submittedAt,
    }));

  await sendToConnection(connectionId, {
    type: 'QUESTION_QUEUE',
    eventId,
    data: { questions, answered, count: questions.length },
  });

  console.info('Question queue sent', { eventId, count: questions.length, answeredCount: answered.length });
  return { statusCode: 200, body: 'Question queue sent' };
}

/**
 * Handle getHandsList action.
 * Returns all raised hands for the event in chronological order to the requesting connection.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the requester.
 * @returns {Object} Response with statusCode 200.
 */
async function handleGetHandsList(eventId, body, connectionId) {
  const pk = buildEventPK(eventId);

  const items = await paginatedQuery({
    TableName: TABLE_NAME,
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
    ExpressionAttributeValues: {
      ':pk': pk,
      ':skPrefix': KEY_PREFIX.HAND,
    },
    ScanIndexForward: true,
  });

  const hands = items.map(h => ({
    userId: h.userId,
    displayName: h.displayName,
    timestamp: h.timestamp,
  }));

  await sendToConnection(connectionId, {
    type: 'HANDS_LIST',
    eventId,
    data: { hands, count: hands.length },
  });

  console.info('Hands list sent', { eventId, count: hands.length });
  return { statusCode: 200, body: 'Hands list sent' };
}

/**
 * Handle pinQuestion action.
 * Broadcasts QUESTION_PINNED to all connections for the event.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the requester (presenter).
 * @returns {Object} Response with statusCode 200.
 */
async function handlePinQuestion(eventId, body, connectionId) {
  const questionId = body.data?.questionId || body.questionId;
  const text = body.data?.text || body.text;
  const displayName = body.data?.displayName || body.displayName || '';
  const answer = body.data?.answer || body.answer || '';

  if (!questionId || !text) {
    return { statusCode: 400, body: 'Missing questionId or text' };
  }

  await broadcast(eventId, {
    type: 'QUESTION_PINNED',
    eventId,
    data: {
      questionId,
      text,
      displayName,
      answer,
    },
  });

  console.info('Question pinned', { eventId, questionId });
  return { statusCode: 200, body: 'Question pinned' };
}

/**
 * Handle unpinQuestion action.
 * Broadcasts QUESTION_UNPINNED to all connections for the event.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the requester (presenter).
 * @returns {Object} Response with statusCode 200.
 */
async function handleUnpinQuestion(eventId, body, connectionId) {
  const questionId = body.data?.questionId || body.questionId;

  if (!questionId) {
    return { statusCode: 400, body: 'Missing questionId' };
  }

  await broadcast(eventId, {
    type: 'QUESTION_UNPINNED',
    eventId,
    data: {
      questionId,
    },
  });

  console.info('Question unpinned', { eventId, questionId });
  return { statusCode: 200, body: 'Question unpinned' };
}

/**
 * Handle typing action.
 * Broadcasts TYPING to all connections for the event (excluding sender).
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - The parsed message body.
 * @param {string} connectionId - The WebSocket connection ID of the sender.
 * @returns {Object} Response with statusCode 200.
 */
async function handleTyping(eventId, body, connectionId) {
  // Sender identity from the connection record only; a body-supplied
  // name could put words in someone else's mouth ("Alice is typing").
  const sender = await resolveParticipant(eventId, connectionId);
  if (sender.error) {
    return sender.error;
  }
  const senderUserId = sender.userId;
  const senderDisplayName = sender.displayName;

  // Broadcast to all connections except sender
  const connections = await getConnectionsForEvent(eventId);
  const otherConnections = connections.filter(c => c.connectionId !== connectionId);

  const message = {
    type: 'TYPING',
    eventId,
    data: {
      userId: senderUserId,
      displayName: senderDisplayName,
    },
  };

  for (const conn of otherConnections) {
    try {
      await sendToConnection(conn.connectionId, message);
    } catch (error) {
      // Ignore stale connections
    }
  }

  return { statusCode: 200, body: 'Typing broadcast' };
}

/**
 * Handle broadcastCaption action.
 * Presenter sends transcribed text to all attendees via WebSocket.
 * Only presenters/co-presenters can broadcast captions.
 *
 * Connections are grouped into language "lanes" by their captionLang
 * selection (set via setCaptionLanguage; absent = the source language).
 * Each non-source lane gets ONE Amazon Translate call and a targeted send
 * to just its connections — never an event-wide broadcast per lane. A
 * caption segment row is persisted afterwards for post-event VTT assembly.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - { text, language, isFinal }
 * @param {string} connectionId - The sender's WebSocket connection ID.
 */
async function handleBroadcastCaption(eventId, body, connectionId) {
  // The client wraps action payloads under `data` ({action, eventId, data:
  // {...}}). Reading from the top level rejected EVERY caption with 400,
  // so attendees sat on "Waiting for presenter to enable captions" forever.
  const { text, language, isFinal } = body.data || body;

  if (!text || !language) {
    return { statusCode: 400, body: 'text and language are required' };
  }
  if (typeof text !== 'string' || text.length > MAX_CAPTION_TEXT_LENGTH) {
    return { statusCode: 400, body: `caption text must be <= ${MAX_CAPTION_TEXT_LENGTH} characters` };
  }
  if (!CAPTION_LANGUAGE_CODES.has(language)) {
    return { statusCode: 400, body: 'Unsupported caption language' };
  }

  // Verify sender is a presenter
  const connections = await getConnectionsForEvent(eventId);
  const senderConn = connections.find(c => c.connectionId === connectionId);
  if (!senderConn || (senderConn.role !== 'presenter' && senderConn.role !== 'co-presenter')) {
    return { statusCode: 403, body: 'Only presenters can broadcast captions' };
  }

  const src = language;
  const timestamp = new Date().toISOString();

  // Group connections into language lanes.
  const lanes = new Map();
  for (const conn of connections) {
    const lane = conn.captionLang || src;
    if (!lanes.has(lane)) {
      lanes.set(lane, []);
    }
    lanes.get(lane).push(conn.connectionId);
  }

  const buildCaptionMessage = (laneText, laneLang, original) => ({
    type: 'CAPTION',
    eventId,
    data: {
      text: laneText,
      language: laneLang,
      original,
      isFinal: isFinal !== false,
      timestamp,
    },
  });

  // Successful per-lane translations, collected for the segment row.
  const translations = {};

  if (lanes.size === 1 && lanes.has(src)) {
    // Everyone is on the original lane — an event-wide broadcast IS the
    // lane send, and reuses broadcast()'s well-worn stale-cleanup path.
    await broadcast(eventId, buildCaptionMessage(text, src, true));
  } else {
    await Promise.all(Array.from(lanes.entries()).map(async ([lane, laneConnectionIds]) => {
      if (lane === src) {
        await sendToConnections(laneConnectionIds, buildCaptionMessage(text, src, true));
        return;
      }
      try {
        if (!translateClient) {
          throw new Error('translate client unavailable');
        }
        const result = await translateClient.send(new TranslateTextCommand({
          Text: text,
          SourceLanguageCode: src,
          TargetLanguageCode: lane,
        }));
        translations[lane] = result.TranslatedText;
        await sendToConnections(laneConnectionIds, buildCaptionMessage(result.TranslatedText, lane, false));
      } catch (error) {
        // Never silence a lane — fall back to the original text.
        console.error('Caption translation failed — sending original text', {
          eventId, lane, source: src, error: error.message,
        });
        await sendToConnections(laneConnectionIds, buildCaptionMessage(text, lane, true));
      }
    }));
  }

  // Fire-and-forget segment persistence for post-event VTT assembly —
  // a failed write must never fail the live broadcast.
  try {
    await persistCaptionSegment(eventId, text, src, translations, timestamp);
  } catch (error) {
    console.error('Caption segment persistence failed', { eventId, error: error.message });
  }

  return { statusCode: 200, body: 'Caption broadcast' };
}

/**
 * Persist one caption segment row for later VTT generation.
 * SK carries the ISO timestamp (sortable) plus 4 random hex chars so two
 * segments in the same millisecond can't collide.
 *
 * @param {string} eventId - The event identifier.
 * @param {string} text - The original caption text.
 * @param {string} src - The source language code.
 * @param {Object} translations - Map of lane code -> translated text (successful lanes only).
 * @param {string} timestamp - ISO timestamp of the segment.
 * @returns {Promise<void>}
 */
async function persistCaptionSegment(eventId, text, src, translations, timestamp) {
  await docClient.send(new PutCommand({
    TableName: TABLE_NAME,
    Item: {
      PK: buildEventPK(eventId),
      SK: `${KEY_PREFIX.CAPTION}${timestamp}#${crypto.randomBytes(2).toString('hex')}`,
      entityType: 'CAPTION',
      text,
      language: src,
      translations,
      timestamp,
      ttl: Math.floor(Date.now() / 1000) + CAPTION_TTL_SECONDS,
    },
  }));
}

/**
 * Handle setCaptionLanguage action.
 * Records the sender's preferred caption lane on its own connection row so
 * caption fan-out can target it. Open to ANY connection (attendee or
 * anonymous) — viewers pick their own language. Mirrors the grantSpeak
 * UpdateCommand pattern.
 *
 * The sentinel "original" REMOVEs captionLang instead, returning the
 * connection to the original (source-language) lane.
 *
 * @param {string} eventId - The event identifier.
 * @param {Object} body - { data: { language } }
 * @param {string} connectionId - The sender's WebSocket connection ID.
 * @returns {Object} Response with statusCode 200.
 */
async function handleSetCaptionLanguage(eventId, body, connectionId) {
  const language = body.data?.language || body.language;

  if (!language || (language !== 'original' && !CAPTION_LANGUAGE_CODES.has(language))) {
    return { statusCode: 400, body: 'Invalid caption language' };
  }

  if (language === 'original') {
    await docClient.send(new UpdateCommand({
      TableName: CONNECTIONS_TABLE_NAME,
      Key: { connectionId },
      UpdateExpression: 'REMOVE #captionLang',
      ExpressionAttributeNames: { '#captionLang': 'captionLang' },
    }));
  } else {
    await docClient.send(new UpdateCommand({
      TableName: CONNECTIONS_TABLE_NAME,
      Key: { connectionId },
      UpdateExpression: 'SET #captionLang = :lang',
      ExpressionAttributeNames: { '#captionLang': 'captionLang' },
      ExpressionAttributeValues: { ':lang': language },
    }));
  }

  console.info('Caption language set', { eventId, connectionId, language });
  return { statusCode: 200, body: 'Caption language set' };
}

module.exports = { handler };
