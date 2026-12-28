'use strict';

/**
 * Per-message authentication check for WebSocket signaling (issue #4).
 *
 * Looks up the connection record stored at $connect time and verifies that
 * the captured Cognito ID-token `exp` claim has not passed. Returns one of:
 *
 *   { allowed: true,  connection: <record or null> }   // continue
 *   { allowed: false, reason: 'token-expired' }        // reject 401
 *
 * If the connection record is missing entirely (DDB blip, race with the
 * disconnect handler), we return `allowed: true` with a null connection —
 * the $connect handler is the security boundary, not signaling.
 *
 * Extracted from signaling.js so tests can `jest.mock` this module
 * directly without chasing every action's DDB-mock setup.
 *
 * @module websocket/auth-check
 */

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand } = require('@aws-sdk/lib-dynamodb');

const ddbClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(ddbClient);

const CONNECTIONS_TABLE_NAME = process.env.CONNECTIONS_TABLE_NAME;

// Guests watch and pick a caption language. Everything else needs an account.
const GUEST_ACTIONS = new Set(['setCaptionLanguage']);

// Someone who has just dropped off can still be kicked or banned.
const TARGET_MAY_BE_GONE = new Set(['kickUser', 'banUser']);

// A co-presenter can't use these on the event's owner.
const OWNER_PROTECTED_ACTIONS = new Set([
  'kickUser', 'banUser', 'promoteUser', 'demoteUser', 'revokeSpeak', 'restrictChat', 'restrictQuestions',
]);

async function loadConnection(connectionId) {
  const result = await docClient.send(new GetCommand({
    TableName: CONNECTIONS_TABLE_NAME,
    Key: { connectionId },
    ConsistentRead: true,
  }));
  return (result && result.Item) || null;
}

function deny(statusCode, body, reason, details) {
  console.warn('Message denied', { reason, ...details });
  return { allowed: false, statusCode, body, reason };
}

/**
 * Decide whether a connection may send a message. Everything is judged from
 * the stored connection, never from what the message claims:
 * - the sender must still be connected (a kicked person's row is gone)
 * - their sign-in must not have expired
 * - the message must be about the event they are connected to
 * - guests may only do what the guest page does
 * - anyone they act on must be in the same event
 *
 * @param {string} connectionId
 * @param {{eventId?: string, action?: string, targetConnectionId?: string}} [message]
 * @returns {Promise<{allowed: boolean, connection?: object, target?: object|null, statusCode?: number, body?: string, reason?: string}>}
 */
async function checkConnectionAuth(connectionId, { eventId, action, targetConnectionId } = {}) {
  try {
    const connection = await loadConnection(connectionId);
    const details = { connectionId, action, eventId };

    if (!connection) {
      return deny(401, 'Unauthorized: not connected', 'no-connection', details);
    }
    if (connection.tokenExp != null && Math.floor(Date.now() / 1000) >= connection.tokenExp) {
      return deny(401, 'Unauthorized: token expired', 'token-expired', details);
    }
    if (eventId !== undefined && connection.eventId !== eventId) {
      return deny(403, 'Connection is for a different event', 'wrong-event', details);
    }
    if (connection.anonymous && !GUEST_ACTIONS.has(action)) {
      return deny(403, 'Sign in to do this', 'guest', details);
    }

    let target = null;
    if (targetConnectionId) {
      target = targetConnectionId === connectionId ? connection : await loadConnection(targetConnectionId);
      if (target ? target.eventId !== connection.eventId : !TARGET_MAY_BE_GONE.has(action)) {
        return deny(403, 'Target connection not in this event', 'wrong-target', details);
      }
      if (target && target.role === 'presenter' && OWNER_PROTECTED_ACTIONS.has(action)) {
        return deny(403, 'This can\'t be done to the event owner', 'owner', details);
      }
    }

    return { allowed: true, connection, target };
  } catch (err) {
    console.error('Failed to check connection', { connectionId, action, error: err.message });
    return { allowed: false, statusCode: 500, body: 'Internal server error', reason: 'lookup-failed' };
  }
}

module.exports = { checkConnectionAuth };
