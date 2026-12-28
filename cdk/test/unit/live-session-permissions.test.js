'use strict';

// Who may do what in a live session, tested against a small in-memory
// database: two events, their owners, attendees and a guest. Nothing between
// the incoming message and the database is faked.

const rows = new Map();
const keyOf = (table, k) => `${table}|${k.connectionId || `${k.PK}|${k.SK}`}`;
const row = (table, k) => rows.get(keyOf(table, k));

const mockDb = jest.fn(async ({ type, params }) => {
  const { TableName: T, Key, Item } = params;
  if (type === 'Get') return { Item: row(T, Key) };
  if (type === 'Put') { rows.set(keyOf(T, Item), Item); return {}; }
  if (type === 'Delete') { rows.delete(keyOf(T, Key)); return {}; }
  if (type === 'Update') {
    const next = { ...Key, ...row(T, Key) };
    for (const [, name, value] of params.UpdateExpression.matchAll(/(#\w+) = (:\w+)/g)) {
      next[params.ExpressionAttributeNames[name]] = params.ExpressionAttributeValues[value];
    }
    rows.set(keyOf(T, Key), next);
    return { Attributes: next };
  }
  if (type === 'Query') {
    const v = params.ExpressionAttributeValues;
    const all = [...rows.entries()].filter(([k]) => k.startsWith(`${T}|`)).map(([, r]) => r);
    return { Items: v[':eventId'] ? all.filter((r) => r.eventId === v[':eventId'] && (!v[':userId'] || r.userId === v[':userId']))
      : all.filter((r) => r.PK === v[':pk'] && r.SK.startsWith(v[':sk'] || v[':prefix'] || v[':skPrefix'] || '')) };
  }
  return {};
});
jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn(() => ({})) }));
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const c = (type) => jest.fn((params) => ({ type, params }));
  return {
    DynamoDBDocumentClient: { from: () => ({ send: (cmd) => mockDb(cmd) }) },
    GetCommand: c('Get'), PutCommand: c('Put'), DeleteCommand: c('Delete'),
    UpdateCommand: c('Update'), QueryCommand: c('Query'), BatchWriteCommand: c('BatchWrite'),
  };
});

const mockStage = jest.fn();
const mockChat = jest.fn();
const mockPost = jest.fn();
jest.mock('@aws-sdk/client-ivs-realtime', () => ({
  IVSRealTimeClient: jest.fn(() => ({ send: (c) => mockStage(c) })),
  DisconnectParticipantCommand: jest.fn((params) => ({ type: 'Disconnect', params })),
  CreateParticipantTokenCommand: jest.fn((params) => ({ type: 'Create', params })),
}));
jest.mock('@aws-sdk/client-ivschat', () => ({
  IvschatClient: jest.fn(() => ({ send: (c) => mockChat(c) })),
  DisconnectUserCommand: jest.fn((params) => ({ type: 'Disconnect', params })),
  CreateChatTokenCommand: jest.fn((params) => ({ type: 'Create', params })),
}));
jest.mock('@aws-sdk/client-apigatewaymanagementapi', () => ({
  ApiGatewayManagementApiClient: jest.fn(() => ({ send: (c) => mockPost(c) })),
  PostToConnectionCommand: jest.fn((params) => ({ type: 'Post', params })),
  DeleteConnectionCommand: jest.fn((params) => ({ type: 'Close', params })),
}));
jest.mock('../../lambda/websocket/rate-limiter', () => ({ checkRateLimit: async () => ({ allowed: true, count: 1 }) }));

process.env.TABLE_NAME = 'Main';
process.env.CONNECTIONS_TABLE_NAME = 'Conns';
process.env.WEBSOCKET_ENDPOINT = 'https://ws.test';

const { handler: signaling } = require('../../lambda/websocket/signaling');
const { handler: tokens } = require('../../lambda/token-generator/index');

const connection = (connectionId, eventId, userId, role, extra = {}) => rows.set(`Conns|${connectionId}`, {
  connectionId, eventId, userId, role, displayName: userId, ...extra,
});
const send = (from, action, eventId, data = {}) => signaling({
  requestContext: { connectionId: from }, body: JSON.stringify({ action, eventId, data }),
});
const http = (path, sub, body, claims = {}) => tokens({
  httpMethod: 'POST', resource: `/events/{id}/${path}`, pathParameters: { id: 'evt_b' }, body: JSON.stringify(body || {}),
  requestContext: { authorizer: { claims: { sub, email: `${sub}@example.com`, email_verified: 'true', ...claims } } },
});
const told = (connectionId) => mockPost.mock.calls.map(([c]) => c)
  .filter((c) => c.type === 'Post' && c.params.ConnectionId === connectionId).map((c) => JSON.parse(c.params.Data));
const revoked = () => mockStage.mock.calls.filter(([c]) => c.type === 'Disconnect').map(([c]) => c.params.participantId);
const FINGERPRINT = 'a3f8b2c1d4e5f6a7';

beforeEach(() => {
  rows.clear();
  [mockDb, mockStage, mockChat, mockPost].forEach((m) => m.mockClear());
  let n = 0;
  mockStage.mockImplementation(async (c) => (c.type === 'Create' ? { participantToken: { token: `t${n += 1}`, participantId: `p${n}` } } : {}));
  mockChat.mockImplementation(async (c) => (c.type === 'Create' ? { token: 'chat' } : {}));
  mockPost.mockResolvedValue({});
  for (const id of ['evt_a', 'evt_b']) {
    rows.set(`Main|EVENT#${id}|METADATA`, {
      PK: `EVENT#${id}`, SK: 'METADATA', eventId: id, status: 'live', ownerUserId: `owner-${id}`, stageArn: `stage-${id}`, chatRoomArn: `room-${id}`,
    });
  }
  rows.set(`Main|EVENT#evt_b|ANON#${FINGERPRINT}#s1`, { PK: 'EVENT#evt_b', SK: `ANON#${FINGERPRINT}#s1`, sessionId: 's1', status: 'active' });
  connection('a-owner', 'evt_a', 'owner-evt_a', 'presenter');
  connection('b-owner', 'evt_b', 'owner-evt_b', 'presenter');
  connection('b-co', 'evt_b', 'co', 'co-presenter');
  connection('b-member', 'evt_b', 'member', 'attendee');
  connection('b-guest', 'evt_b', 'anon-1', 'anonymous', { anonymous: true, sessionId: 'full-session-id-1234567890' });
});

describe('acting on another event', () => {
  test.each([
    'promoteUser', 'demoteUser', 'grantSpeak', 'revokeSpeak', 'muteAudio', 'muteVideo', 'restrictChat', 'restrictQuestions', 'kickUser', 'banUser', 'sendDirectMessage',
  ])('%s cannot reach someone in a different event', async (action) => {
    const before = JSON.stringify([...rows]);
    const result = await send('a-owner', action, 'evt_a', { targetConnectionId: 'b-member', userId: 'member', message: 'hi' });
    expect(result.statusCode).toBe(403);
    expect(JSON.stringify([...rows])).toBe(before);
    expect(mockPost).not.toHaveBeenCalled();
  });

  test.each(['sendGroupMessage', 'sendDirectMessage', 'answerQuestion', 'getQuestionQueue', 'getAttendeeList', 'getHandsList', 'typing'])(
    '%s cannot be aimed at a different event', async (action) => {
      const result = await send('a-owner', action, 'evt_b', { message: 'hi', questionId: 'q', timestamp: 't', answer: 'x' });
      expect(result.statusCode).toBe(403);
      expect(mockPost).not.toHaveBeenCalled();
    });
});

describe('within an event', () => {
  test.each(['answerQuestion', 'getQuestionQueue', 'getAttendeeList', 'getHandsList'])('%s is for presenters', async (action) => {
    const data = { questionId: 'q', timestamp: 't', answer: 'x' };
    expect((await send('b-member', action, 'evt_b', data)).statusCode).toBe(403);
    expect((await send('b-co', action, 'evt_b', data)).statusCode).toBe(200);
  });

  test('guests can choose a caption language and nothing else', async () => {
    expect((await send('b-guest', 'setCaptionLanguage', 'evt_b', { language: 'fr' })).statusCode).toBe(200);
    for (const action of ['sendGroupMessage', 'sendDirectMessage', 'raiseHand', 'submitQuestion', 'typing', 'getAttendeeList']) {
      expect((await send('b-guest', action, 'evt_b', { message: 'hi', text: 'hi' })).statusCode).toBe(403);
    }
  });

  test('the attendee list does not carry a guest\'s session id', async () => {
    await send('b-owner', 'getAttendeeList', 'evt_b');
    const list = told('b-owner').find((m) => m.type === 'ANON_LIST');
    expect(list.data.anonymous).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain('full-session-id-1234567890');
  });

  test('messages have a length limit', async () => {
    expect((await send('b-member', 'sendGroupMessage', 'evt_b', { message: 'x'.repeat(1001) })).statusCode).toBe(400);
    expect((await send('b-member', 'sendGroupMessage', 'evt_b', { message: 'x'.repeat(1000) })).statusCode).toBe(200);
  });

  test.each(['kickUser', 'banUser', 'promoteUser', 'demoteUser', 'revokeSpeak', 'restrictChat', 'restrictQuestions'])(
    'a co-presenter cannot use %s on the owner', async (action) => {
      const result = await send('b-co', action, 'evt_b', { targetConnectionId: 'b-owner', userId: 'owner-evt_b' });
      expect(result.statusCode).toBe(403);
      expect(row('Conns', { connectionId: 'b-owner' }).role).toBe('presenter');
    });

  test('naming the owner beside someone else\'s connection, or a gone one, does not ban the owner', async () => {
    await send('b-co', 'banUser', 'evt_b', { targetConnectionId: 'b-member', userId: 'owner-evt_b' });
    expect(row('Main', { PK: 'EVENT#evt_b', SK: 'BAN#owner-evt_b' })).toBeUndefined();
    expect(row('Main', { PK: 'EVENT#evt_b', SK: 'BAN#member' })).toBeDefined();
    const gone = await send('b-co', 'banUser', 'evt_b', { targetConnectionId: 'left-already', userId: 'owner-evt_b' });
    expect(gone.statusCode).toBe(403);
    expect(row('Main', { PK: 'EVENT#evt_b', SK: 'BAN#owner-evt_b' })).toBeUndefined();
  });
});

describe('removing people takes effect on the server', () => {
  test('a kick ends video, chat and the connection, and the old connection stops working', async () => {
    await http('join', 'member');
    await http('join', 'member'); // joined twice, for example after a reload
    const result = await send('b-owner', 'kickUser', 'evt_b', { targetConnectionId: 'b-member', userId: 'member' });
    expect(result.statusCode).toBe(200);
    expect(revoked()).toEqual(['p1', 'p2']);
    expect(mockChat).toHaveBeenCalledWith({ type: 'Disconnect', params: expect.objectContaining({ roomIdentifier: 'room-evt_b', userId: 'member' }) });
    expect(mockPost).toHaveBeenCalledWith({ type: 'Close', params: { ConnectionId: 'b-member' } });
    expect((await send('b-member', 'sendGroupMessage', 'evt_b', { message: 'still here' })).statusCode).toBe(401);
  });

  test('a banned person cannot come back, directly or through the guest page', async () => {
    await send('b-owner', 'banUser', 'evt_b', { targetConnectionId: 'b-member', userId: 'member' });
    mockStage.mockClear();
    expect((await http('join', 'member')).statusCode).toBe(403);
    expect((await http('upgrade-session', 'member', { anonSessionId: 's1', fingerprint: FINGERPRINT })).statusCode).toBe(403);
    expect(mockStage).not.toHaveBeenCalled();
  });

  test.each([['demoteUser', { role: 'co-presenter' }], ['revokeSpeak', { hasSpeakPermission: true }]])(
    '%s cancels the pass that could publish and keeps the new view-only one', async (action, was) => {
      connection('b-member', 'evt_b', 'member', was.role || 'attendee', was);
      await http('join', 'member');
      expect(mockStage.mock.calls[0][0].params.capabilities).toContain('PUBLISH');
      expect((await send('b-owner', action, 'evt_b', { targetConnectionId: 'b-member', userId: 'member' })).statusCode).toBe(200);
      expect(mockStage.mock.calls[1][0].params.capabilities).toEqual(['SUBSCRIBE']);
      expect(revoked()).toEqual(['p1']);
      expect(told('b-member').some((m) => m.data.stageToken === 't2')).toBe(true);
    });

  test('restricting chat swaps in a read-only pass, and rejoining does not lift it', async () => {
    await send('b-owner', 'restrictChat', 'evt_b', { targetConnectionId: 'b-member', userId: 'member' });
    expect(mockChat.mock.calls.map(([c]) => c.type)).toEqual(['Disconnect', 'Create']);
    expect(mockChat.mock.calls[1][0].params.capabilities).toEqual([]);
    expect(told('b-member').find((m) => m.type === 'CHAT_RESTRICTED').data.chatToken).toBe('chat');
    mockChat.mockClear();
    expect((await http('join', 'member')).statusCode).toBe(200);
    expect(mockChat.mock.calls[0][0].params.capabilities).toEqual([]);
  });
});

describe('a guest who signs in', () => {
  const upgrade = (claims) => http('upgrade-session', 'member', { anonSessionId: 's1', fingerprint: FINGERPRINT }, claims);

  test('gets to watch and chat, not to broadcast', async () => {
    const result = await upgrade();
    expect(result.statusCode).toBe(200);
    expect(mockStage.mock.calls[0][0].params.capabilities).toEqual(['SUBSCRIBE']);
    expect(mockChat.mock.calls[0][0].params.capabilities).toEqual(['SEND_MESSAGE']);
  });

  test('needs a confirmed email', async () => {
    expect((await upgrade({ email_verified: 'false' })).statusCode).toBe(403);
    expect(mockStage).not.toHaveBeenCalled();
  });
});
