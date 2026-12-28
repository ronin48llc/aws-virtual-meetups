'use strict';

/**
 * Keeps track of the video passes (IVS stage tokens) handed to each person,
 * so they can be revoked. IVS revokes by participantId, which only the
 * response that created the token carries.
 */

const { PutCommand, QueryCommand, DeleteCommand } = require('@aws-sdk/lib-dynamodb');
const { buildEventPK } = require('./dynamo-utils');

const prefixFor = (userId) => `STAGETOKEN#${userId}#`;

/** Remember an issued token until it expires. Never throws. */
async function recordStageToken(docClient, { tableName, eventId, userId, participantId, durationMinutes }) {
  if (!participantId || !userId) return;
  try {
    await docClient.send(new PutCommand({
      TableName: tableName,
      Item: {
        PK: buildEventPK(eventId),
        SK: `${prefixFor(userId)}${participantId}`,
        type: 'STAGE_TOKEN',
        userId,
        participantId,
        ttl: Math.floor(Date.now() / 1000) + durationMinutes * 60,
      },
    }));
  } catch (err) {
    console.error('Failed to record stage token', { eventId, userId, error: err.message });
  }
}

/**
 * Revoke every token a person holds for an event, except `keepParticipantId`.
 * `disconnect(participantId)` performs the IVS call. Never throws.
 */
async function revokeStageTokens(docClient, { tableName, eventId, userId, keepParticipantId, disconnect }) {
  let revoked = 0;
  try {
    const PK = buildEventPK(eventId);
    let ExclusiveStartKey;
    do {
      const page = await docClient.send(new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
        ExpressionAttributeValues: { ':pk': PK, ':sk': prefixFor(userId) },
        ConsistentRead: true,
        ...(ExclusiveStartKey ? { ExclusiveStartKey } : {}),
      }));
      for (const { SK, participantId } of (page && page.Items) || []) {
        if (!participantId || participantId === keepParticipantId) continue;
        try {
          await disconnect(participantId);
          await docClient.send(new DeleteCommand({ TableName: tableName, Key: { PK, SK } }));
          revoked += 1;
        } catch (err) {
          console.error('Failed to revoke stage token', { eventId, userId, participantId, error: err.message });
        }
      }
      ExclusiveStartKey = page && page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
  } catch (err) {
    console.error('Failed to look up stage tokens', { eventId, userId, error: err.message });
  }
  return revoked;
}

module.exports = { recordStageToken, revokeStageTokens };
