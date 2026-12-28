'use strict';

// Mock AWS SDK
const mockSend = jest.fn();
jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn(() => ({})),
}));
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: {
    from: jest.fn(() => ({ send: mockSend })),
  },
  // GetCommand also covers the issue #70 dispatcher authz check on
  // lowerAllHands / acknowledgeHand / dismissHand.
  GetCommand: jest.fn((params) => ({ type: 'Get', params })),
  PutCommand: jest.fn((params) => ({ type: 'Put', params })),
  DeleteCommand: jest.fn((params) => ({ type: 'Delete', params })),
  QueryCommand: jest.fn((params) => ({ type: 'Query', params })),
  BatchWriteCommand: jest.fn((params) => ({ type: 'BatchWrite', params })),
}));

// Mock broadcast
const mockBroadcast = jest.fn().mockResolvedValue({ sent: 2, failed: 0, cleaned: 0 });
jest.mock('../../lambda/websocket/broadcast', () => ({
  broadcast: mockBroadcast,
}));

// Mock rate limiter — always allow in tests
jest.mock('../../lambda/websocket/rate-limiter', () => ({
  checkRateLimit: jest.fn().mockResolvedValue({ allowed: true, count: 1 }),
  RATE_LIMIT: 60,
  RATE_WINDOW_SECONDS: 60,
}));

// Issue #4: signaling.js calls checkConnectionAuth at the top of every
// request. In unit tests we always want it to allow through; specific
// expiry/reject paths are covered in websocket-signaling-tokenexp.test.js.
jest.mock('../../lambda/websocket/auth-check', () => ({
  checkConnectionAuth: jest.fn().mockResolvedValue({ allowed: true, connection: null }),
}));

// Mock API Gateway Management API (used by sendToConnection for the
// getHandsList pagination test added in issue #66).
const mockApiSend = jest.fn().mockResolvedValue({});
jest.mock('@aws-sdk/client-apigatewaymanagementapi', () => ({
  ApiGatewayManagementApiClient: jest.fn(() => ({ send: mockApiSend })),
  PostToConnectionCommand: jest.fn((params) => ({ type: 'PostToConnection', params })),
}));

// Set env before requiring handler
process.env.TABLE_NAME = 'TestTable';
process.env.CONNECTIONS_TABLE_NAME = 'TestConnectionsTable';
process.env.WEBSOCKET_ENDPOINT = 'https://test.execute-api.us-east-1.amazonaws.com/prod';

const { handler } = require('../../lambda/websocket/signaling');

function buildEvent({ action, eventId, data, userId, timestamp, connectionId = 'conn-123' }) {
  const body = { action, eventId };
  if (data) body.data = data;
  if (userId) body.userId = userId;
  if (timestamp) body.timestamp = timestamp;
  return {
    requestContext: { connectionId },
    body: JSON.stringify(body),
  };
}

// Issue #70: prepend a presenter Item to satisfy the dispatcher's authz
// check on presenter-only actions (lowerAllHands, acknowledgeHand,
// dismissHand). Tests for non-presenter actions don't call this.
function presenterAuth() {
  mockSend.mockResolvedValueOnce({ Item: { connectionId: 'conn-123', role: 'presenter', eventId: 'evt_abc123' } });
}

// raiseHand / lowerHand take the sender's identity from their connection
// record (never the body), so their first DDB call is that GetCommand.
function senderConn(overrides = {}) {
  mockSend.mockResolvedValueOnce({
    Item: {
      connectionId: 'conn-123', eventId: 'evt_abc123', userId: 'user_xyz', displayName: 'Jane', role: 'attendee',
      ...overrides,
    },
  });
}

describe('WebSocket Signaling Handler — Hand Raising', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('General routing', () => {
    it('returns 400 for invalid JSON body', async () => {
      const event = {
        requestContext: { connectionId: 'conn-123' },
        body: 'not-json{{{',
      };

      const result = await handler(event);
      expect(result.statusCode).toBe(400);
      expect(result.body).toBe('Invalid JSON');
    });

    it('returns 400 when eventId is missing', async () => {
      const event = {
        requestContext: { connectionId: 'conn-123' },
        body: JSON.stringify({ action: 'raiseHand' }),
      };

      const result = await handler(event);
      expect(result.statusCode).toBe(400);
      expect(result.body).toBe('Missing eventId');
    });

    it('returns 400 for unknown action', async () => {
      const event = buildEvent({ action: 'unknownAction', eventId: 'evt_abc123' });

      const result = await handler(event);
      expect(result.statusCode).toBe(400);
      expect(result.body).toContain('Unknown action');
    });
  });

  describe('raiseHand', () => {
    it('stores hand item in DynamoDB and broadcasts HAND_RAISED', async () => {
      senderConn();
      mockSend.mockResolvedValueOnce({}); // PutCommand

      const event = buildEvent({ action: 'raiseHand', eventId: 'evt_abc123' });

      const result = await handler(event);
      expect(result.statusCode).toBe(200);
      expect(result.body).toBe('Hand raised');

      // Verify DynamoDB put
      const { PutCommand } = require('@aws-sdk/lib-dynamodb');
      expect(PutCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'TestTable',
          Item: expect.objectContaining({
            PK: 'EVENT#evt_abc123',
            eventId: 'evt_abc123',
            userId: 'user_xyz',
            displayName: 'Jane',
            type: 'HAND',
          }),
        })
      );

      // Verify SK format: HAND#{timestamp}#{userId}
      const putCall = PutCommand.mock.calls[0][0];
      expect(putCall.Item.SK).toMatch(/^HAND#\d{4}-\d{2}-\d{2}T.*#user_xyz$/);

      // Verify broadcast
      expect(mockBroadcast).toHaveBeenCalledWith('evt_abc123', {
        type: 'HAND_RAISED',
        eventId: 'evt_abc123',
        data: expect.objectContaining({
          userId: 'user_xyz',
          displayName: 'Jane',
        }),
      });
    });

    it('takes userId and displayName from the connection record, ignoring the body', async () => {
      senderConn();
      mockSend.mockResolvedValueOnce({});

      // Old web clients sent the attendee's email as displayName; an
      // attacker could send someone else's userId.
      const event = buildEvent({
        action: 'raiseHand',
        eventId: 'evt_abc123',
        data: { userId: 'someone_else', displayName: 'jane@example.com' },
        userId: 'someone_else',
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(200);

      const { PutCommand } = require('@aws-sdk/lib-dynamodb');
      const putCall = PutCommand.mock.calls[0][0];
      expect(putCall.Item.userId).toBe('user_xyz');
      expect(putCall.Item.displayName).toBe('Jane');
      expect(putCall.Item.SK).toMatch(/#user_xyz$/);
      expect(JSON.stringify(mockBroadcast.mock.calls)).not.toContain('jane@example.com');
      expect(JSON.stringify(mockBroadcast.mock.calls)).not.toContain('someone_else');
    });

    it('falls back to userId, never email, when the connection has no displayName', async () => {
      senderConn({ displayName: '', email: 'jane@example.com' });
      mockSend.mockResolvedValueOnce({});

      const result = await handler(buildEvent({ action: 'raiseHand', eventId: 'evt_abc123' }));
      expect(result.statusCode).toBe(200);
      expect(mockBroadcast.mock.calls[0][1].data.displayName).toBe('user_xyz');
      expect(JSON.stringify(mockBroadcast.mock.calls)).not.toContain('jane@example.com');
    });

    it('returns 403 when the connection record is missing', async () => {
      mockSend.mockResolvedValueOnce({}); // GetCommand: no Item

      const result = await handler(buildEvent({ action: 'raiseHand', eventId: 'evt_abc123' }));
      expect(result.statusCode).toBe(403);
      expect(result.body).toBe('Connection not found');
      expect(mockBroadcast).not.toHaveBeenCalled();
    });

    it('returns 403 for an anonymous viewer', async () => {
      senderConn({ userId: 'anon-abcd1234', displayName: 'Anon-abcd12', role: 'anonymous', anonymous: true });

      const result = await handler(buildEvent({ action: 'raiseHand', eventId: 'evt_abc123' }));
      expect(result.statusCode).toBe(403);
      expect(result.body).toBe('Anonymous viewers cannot perform this action');
      expect(mockBroadcast).not.toHaveBeenCalled();
    });

    it('returns 403 when the connection belongs to a different event (issue #75 pattern)', async () => {
      senderConn({ eventId: 'evt_other' });

      const result = await handler(buildEvent({ action: 'raiseHand', eventId: 'evt_abc123' }));
      expect(result.statusCode).toBe(403);
      expect(result.body).toBe('Connection is for a different event');
      expect(mockBroadcast).not.toHaveBeenCalled();
    });

    it('includes timestamp in broadcast data', async () => {
      senderConn();
      mockSend.mockResolvedValueOnce({});

      await handler(buildEvent({ action: 'raiseHand', eventId: 'evt_abc123' }));

      expect(mockBroadcast).toHaveBeenCalledWith(
        'evt_abc123',
        expect.objectContaining({
          data: expect.objectContaining({
            timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
          }),
        })
      );
    });

    it('returns 500 when DynamoDB put fails', async () => {
      senderConn();
      mockSend.mockRejectedValueOnce(new Error('DynamoDB failure'));

      const result = await handler(buildEvent({ action: 'raiseHand', eventId: 'evt_abc123' }));
      expect(result.statusCode).toBe(500);
      expect(result.body).toBe('Internal server error');
    });
  });

  describe('lowerHand', () => {
    it("finds the sender's hand by userId, deletes it and broadcasts HAND_LOWERED", async () => {
      senderConn();
      mockSend.mockResolvedValueOnce({
        Items: [{ PK: 'EVENT#evt_abc123', SK: 'HAND#2024-01-15T10:30:00Z#user_xyz', userId: 'user_xyz' }],
      }); // QueryCommand
      mockSend.mockResolvedValueOnce({}); // DeleteCommand

      // The web client sends no timestamp (it never knew it); this used to 400.
      const result = await handler(buildEvent({ action: 'lowerHand', eventId: 'evt_abc123' }));
      expect(result.statusCode).toBe(200);
      expect(result.body).toBe('Hand lowered');

      const { QueryCommand, DeleteCommand } = require('@aws-sdk/lib-dynamodb');
      expect(QueryCommand).toHaveBeenCalledWith(expect.objectContaining({
        TableName: 'TestTable',
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
        FilterExpression: 'userId = :userId',
        ExpressionAttributeValues: { ':pk': 'EVENT#evt_abc123', ':skPrefix': 'HAND#', ':userId': 'user_xyz' },
      }));
      expect(DeleteCommand).toHaveBeenCalledWith({
        TableName: 'TestTable',
        Key: { PK: 'EVENT#evt_abc123', SK: 'HAND#2024-01-15T10:30:00Z#user_xyz' },
      });

      expect(mockBroadcast).toHaveBeenCalledWith('evt_abc123', {
        type: 'HAND_LOWERED',
        eventId: 'evt_abc123',
        data: { userId: 'user_xyz' },
      });
    });

    it('lowers only the sender\'s own hand, ignoring a body userId', async () => {
      senderConn();
      mockSend.mockResolvedValueOnce({ Items: [] });

      await handler(buildEvent({
        action: 'lowerHand',
        eventId: 'evt_abc123',
        data: { userId: 'someone_else', timestamp: '2024-01-15T10:30:00Z' },
      }));

      const { QueryCommand, DeleteCommand } = require('@aws-sdk/lib-dynamodb');
      expect(QueryCommand.mock.calls[0][0].ExpressionAttributeValues[':userId']).toBe('user_xyz');
      expect(DeleteCommand).not.toHaveBeenCalled();
    });

    it('deletes every duplicate hand the sender has and broadcasts once', async () => {
      senderConn();
      mockSend.mockResolvedValueOnce({
        Items: [
          { PK: 'EVENT#evt_abc123', SK: 'HAND#2024-01-15T10:30:00Z#user_xyz', userId: 'user_xyz' },
          { PK: 'EVENT#evt_abc123', SK: 'HAND#2024-01-15T10:31:00Z#user_xyz', userId: 'user_xyz' },
        ],
      });
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});

      const result = await handler(buildEvent({ action: 'lowerHand', eventId: 'evt_abc123' }));
      expect(result.statusCode).toBe(200);

      const { DeleteCommand } = require('@aws-sdk/lib-dynamodb');
      expect(DeleteCommand).toHaveBeenCalledTimes(2);
      expect(mockBroadcast).toHaveBeenCalledTimes(1);
    });

    it('returns 200 without broadcasting when the sender has no raised hand', async () => {
      senderConn();
      mockSend.mockResolvedValueOnce({ Items: [] });

      const result = await handler(buildEvent({ action: 'lowerHand', eventId: 'evt_abc123' }));
      expect(result.statusCode).toBe(200);
      expect(result.body).toBe('No raised hand');
      expect(mockBroadcast).not.toHaveBeenCalled();
    });

    it('returns 403 for an anonymous viewer', async () => {
      senderConn({ role: 'anonymous', anonymous: true });

      const result = await handler(buildEvent({ action: 'lowerHand', eventId: 'evt_abc123' }));
      expect(result.statusCode).toBe(403);
      expect(mockBroadcast).not.toHaveBeenCalled();
    });

    it('returns 500 when DynamoDB delete fails', async () => {
      senderConn();
      mockSend.mockResolvedValueOnce({
        Items: [{ PK: 'EVENT#evt_abc123', SK: 'HAND#2024-01-15T10:30:00Z#user_xyz', userId: 'user_xyz' }],
      });
      mockSend.mockRejectedValueOnce(new Error('DynamoDB failure'));

      const result = await handler(buildEvent({ action: 'lowerHand', eventId: 'evt_abc123' }));
      expect(result.statusCode).toBe(500);
      expect(result.body).toBe('Internal server error');
    });
  });

  describe('lowerAllHands', () => {
    beforeEach(() => {
      // lowerAllHands is in PRESENTER_ONLY_ACTIONS (issue #70). Each test
      // here needs the dispatcher's authz GET satisfied first.
      presenterAuth();
    });

    it('queries all HAND# items, batch deletes them, and broadcasts HANDS_CLEARED', async () => {
      // Mock query returning 2 hand items
      mockSend.mockResolvedValueOnce({
        Items: [
          { PK: 'EVENT#evt_abc123', SK: 'HAND#2024-01-15T10:30:00Z#user_1' },
          { PK: 'EVENT#evt_abc123', SK: 'HAND#2024-01-15T10:31:00Z#user_2' },
        ],
      });
      // Mock batch delete
      mockSend.mockResolvedValueOnce({});

      const event = buildEvent({
        action: 'lowerAllHands',
        eventId: 'evt_abc123',
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(200);
      expect(result.body).toBe('All hands lowered');

      // Verify query with begins_with
      const { QueryCommand } = require('@aws-sdk/lib-dynamodb');
      expect(QueryCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          TableName: 'TestTable',
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
          ExpressionAttributeValues: {
            ':pk': 'EVENT#evt_abc123',
            ':skPrefix': 'HAND#',
          },
        })
      );

      // Verify batch delete
      const { BatchWriteCommand } = require('@aws-sdk/lib-dynamodb');
      expect(BatchWriteCommand).toHaveBeenCalledWith({
        RequestItems: {
          TestTable: [
            { DeleteRequest: { Key: { PK: 'EVENT#evt_abc123', SK: 'HAND#2024-01-15T10:30:00Z#user_1' } } },
            { DeleteRequest: { Key: { PK: 'EVENT#evt_abc123', SK: 'HAND#2024-01-15T10:31:00Z#user_2' } } },
          ],
        },
      });

      // Verify broadcast with count
      expect(mockBroadcast).toHaveBeenCalledWith('evt_abc123', {
        type: 'HANDS_CLEARED',
        eventId: 'evt_abc123',
        data: { count: 2 },
      });
    });

    it('handles empty hands list without batch delete', async () => {
      mockSend.mockResolvedValueOnce({ Items: [] });

      const event = buildEvent({
        action: 'lowerAllHands',
        eventId: 'evt_abc123',
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(200);

      // BatchWriteCommand should NOT be called
      const { BatchWriteCommand } = require('@aws-sdk/lib-dynamodb');
      expect(BatchWriteCommand).not.toHaveBeenCalled();

      // Broadcast should still be called with count 0
      expect(mockBroadcast).toHaveBeenCalledWith('evt_abc123', {
        type: 'HANDS_CLEARED',
        eventId: 'evt_abc123',
        data: { count: 0 },
      });
    });

    it('paginates through query results', async () => {
      // First page
      mockSend.mockResolvedValueOnce({
        Items: [{ PK: 'EVENT#evt_abc123', SK: 'HAND#2024-01-15T10:30:00Z#user_1' }],
        LastEvaluatedKey: { PK: 'EVENT#evt_abc123', SK: 'HAND#2024-01-15T10:30:00Z#user_1' },
      });
      // Second page
      mockSend.mockResolvedValueOnce({
        Items: [{ PK: 'EVENT#evt_abc123', SK: 'HAND#2024-01-15T10:31:00Z#user_2' }],
      });
      // Batch delete
      mockSend.mockResolvedValueOnce({});

      const event = buildEvent({
        action: 'lowerAllHands',
        eventId: 'evt_abc123',
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(200);

      // Should have queried twice
      const { QueryCommand } = require('@aws-sdk/lib-dynamodb');
      expect(QueryCommand).toHaveBeenCalledTimes(2);

      // Broadcast count should be 2 (from both pages)
      expect(mockBroadcast).toHaveBeenCalledWith('evt_abc123', {
        type: 'HANDS_CLEARED',
        eventId: 'evt_abc123',
        data: { count: 2 },
      });
    });

    it('chunks batch deletes for more than 25 items', async () => {
      // Generate 30 hand items
      const items = Array.from({ length: 30 }, (_, i) => ({
        PK: 'EVENT#evt_abc123',
        SK: `HAND#2024-01-15T10:${String(i).padStart(2, '0')}:00Z#user_${i}`,
      }));

      mockSend.mockResolvedValueOnce({ Items: items });
      // Two batch deletes (25 + 5)
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});

      const event = buildEvent({
        action: 'lowerAllHands',
        eventId: 'evt_abc123',
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(200);

      // Should have 2 batch write calls
      const { BatchWriteCommand } = require('@aws-sdk/lib-dynamodb');
      expect(BatchWriteCommand).toHaveBeenCalledTimes(2);

      // First batch should have 25 items
      const firstBatch = BatchWriteCommand.mock.calls[0][0];
      expect(firstBatch.RequestItems.TestTable).toHaveLength(25);

      // Second batch should have 5 items
      const secondBatch = BatchWriteCommand.mock.calls[1][0];
      expect(secondBatch.RequestItems.TestTable).toHaveLength(5);

      // Broadcast count should be 30
      expect(mockBroadcast).toHaveBeenCalledWith('evt_abc123', {
        type: 'HANDS_CLEARED',
        eventId: 'evt_abc123',
        data: { count: 30 },
      });
    });

    it('returns 500 when query fails', async () => {
      mockSend.mockRejectedValueOnce(new Error('DynamoDB failure'));

      const event = buildEvent({
        action: 'lowerAllHands',
        eventId: 'evt_abc123',
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(500);
      expect(result.body).toBe('Internal server error');
    });
  });

  describe('getHandsList pagination (issue #66)', () => {
    beforeEach(() => {
      mockSend.mockResolvedValueOnce({ Item: { role: 'presenter', eventId: 'evt_abc123' } });
    });

    it('paginates HAND# queries and accumulates across pages before sending', async () => {
      // Page 1: 2 hands + LastEvaluatedKey
      mockSend.mockResolvedValueOnce({
        Items: [
          { userId: 'u1', displayName: 'Alice', timestamp: '2024-01-01T10:00:00Z' },
          { userId: 'u2', displayName: 'Bob', timestamp: '2024-01-01T10:01:00Z' },
        ],
        LastEvaluatedKey: { PK: 'EVENT#evt_abc', SK: 'HAND#2024-01-01T10:01:00Z' },
      });
      // Page 2: 1 hand, no LastEvaluatedKey (terminates)
      mockSend.mockResolvedValueOnce({
        Items: [
          { userId: 'u3', displayName: 'Carol', timestamp: '2024-01-01T10:02:00Z' },
        ],
      });
      // PostToConnectionCommand (sendToConnection) — assume success.
      mockApiSend.mockResolvedValueOnce({});

      const event = buildEvent({
        action: 'getHandsList',
        eventId: 'evt_abc123',
      });
      const result = await handler(event);
      expect(result.statusCode).toBe(200);

      // The push to the requesting connection must include ALL 3 hands.
      const { PostToConnectionCommand } = require('@aws-sdk/client-apigatewaymanagementapi');
      const sentPayload = JSON.parse(PostToConnectionCommand.mock.calls[0][0].Data);
      expect(sentPayload.type).toBe('HANDS_LIST');
      expect(sentPayload.data.hands).toHaveLength(3);
      expect(sentPayload.data.count).toBe(3);

      // Second Query must have carried the first page's ExclusiveStartKey.
      const { QueryCommand } = require('@aws-sdk/lib-dynamodb');
      const queryCalls = QueryCommand.mock.calls.filter(
        (c) => c[0] && c[0].ExpressionAttributeValues && c[0].ExpressionAttributeValues[':skPrefix'] === 'HAND#',
      );
      expect(queryCalls.length).toBe(2);
      expect(queryCalls[0][0].ExclusiveStartKey).toBeUndefined();
      expect(queryCalls[1][0].ExclusiveStartKey).toEqual({ PK: 'EVENT#evt_abc', SK: 'HAND#2024-01-01T10:01:00Z' });
    });
  });
});
