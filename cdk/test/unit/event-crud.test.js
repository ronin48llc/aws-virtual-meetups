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
  PutCommand: jest.fn((params) => ({ type: 'Put', params })),
  GetCommand: jest.fn((params) => ({ type: 'Get', params })),
  UpdateCommand: jest.fn((params) => ({ type: 'Update', params })),
  DeleteCommand: jest.fn((params) => ({ type: 'Delete', params })),
  QueryCommand: jest.fn((params) => ({ type: 'Query', params })),
  BatchGetCommand: jest.fn((params) => ({ type: 'BatchGet', params })),
}));

// Mock S3 client for the recording existence check
const mockS3Send = jest.fn();
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn(() => ({ send: mockS3Send })),
  HeadObjectCommand: jest.fn((params) => ({ type: 'HeadObject', params })),
}));

// Mock Lambda client for email invocation
const mockLambdaSend = jest.fn().mockResolvedValue({});
jest.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: jest.fn(() => ({ send: mockLambdaSend })),
  InvokeCommand: jest.fn((params) => ({ type: 'Invoke', params })),
}));

// Mock scheduler-utils
const mockCreateReminderSchedules = jest.fn().mockResolvedValue(undefined);
const mockDeleteReminderSchedules = jest.fn().mockResolvedValue(undefined);
jest.mock('../../lambda/shared/scheduler-utils', () => ({
  createReminderSchedules: mockCreateReminderSchedules,
  deleteReminderSchedules: mockDeleteReminderSchedules,
}));

// Set env before requiring handler
process.env.TABLE_NAME = 'TestTable';
process.env.RECORDING_BUCKET_NAME = 'test-recording-bucket';
process.env.EMAIL_LAMBDA_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:VirtualMeetup-EmailSender';
process.env.SCHEDULER_ROLE_ARN = 'arn:aws:iam::123456789012:role/VirtualMeetup-SchedulerRole';

const { handler } = require('../../lambda/event-crud/index');

function buildEvent({ method, resource, body, pathParameters, queryStringParameters, claims }) {
  const event = {
    httpMethod: method,
    resource,
    body: body ? JSON.stringify(body) : null,
    pathParameters: pathParameters || null,
    queryStringParameters: queryStringParameters || null,
    requestContext: {},
  };
  if (claims) {
    event.requestContext.authorizer = { claims };
  }
  return event;
}

const validClaims = {
  sub: 'user-123',
  email: 'test@example.com',
  'custom:role': 'organizer',
};

const futureDate = new Date(Date.now() + 86400000).toISOString();

describe('Event CRUD Lambda handler', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLambdaSend.mockResolvedValue({});
    mockCreateReminderSchedules.mockResolvedValue(undefined);
    mockDeleteReminderSchedules.mockResolvedValue(undefined);
  });

  describe('POST /events - Create Event', () => {
    it('creates an event with valid data and returns 201', async () => {
      mockSend.mockResolvedValueOnce({});

      const event = buildEvent({
        method: 'POST',
        resource: '/events',
        body: { title: 'Test Event', description: 'A test', scheduledStart: futureDate },
        claims: validClaims,
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(201);

      const body = JSON.parse(result.body);
      expect(body.eventId).toMatch(/^evt_/);
      expect(body.title).toBe('Test Event');
      expect(body.description).toBe('A test');
      expect(body.scheduledStart).toBe(futureDate);
      expect(body.status).toBe('scheduled');
      expect(body.url).toBe(`/events/${body.eventId}`);
      expect(body.ownerUserId).toBe('user-123');
    });

    it('returns 401 when unauthenticated', async () => {
      const event = buildEvent({
        method: 'POST',
        resource: '/events',
        body: { title: 'Test', description: 'Desc', scheduledStart: futureDate },
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(401);
    });

    it('returns 400 when required fields are missing', async () => {
      const event = buildEvent({
        method: 'POST',
        resource: '/events',
        body: { title: 'Test' },
        claims: validClaims,
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(400);
      const body = JSON.parse(result.body);
      expect(body.message).toContain('Missing required fields');
    });

    it('returns 400 when scheduledStart is in the past', async () => {
      const pastDate = new Date(Date.now() - 86400000).toISOString();
      const event = buildEvent({
        method: 'POST',
        resource: '/events',
        body: { title: 'Test', description: 'Desc', scheduledStart: pastDate },
        claims: validClaims,
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(400);
      const body = JSON.parse(result.body);
      expect(body.message).toContain('future');
    });

    it('returns 400 when scheduledStart is invalid', async () => {
      const event = buildEvent({
        method: 'POST',
        resource: '/events',
        body: { title: 'Test', description: 'Desc', scheduledStart: 'not-a-date' },
        claims: validClaims,
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(400);
      const body = JSON.parse(result.body);
      expect(body.message).toContain('valid ISO 8601');
    });

    it('returns 400 when body is empty', async () => {
      const event = buildEvent({
        method: 'POST',
        resource: '/events',
        claims: validClaims,
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(400);
    });

    describe('length bounds (issue #32)', () => {
      it('rejects title longer than 200 chars with 400', async () => {
        const event = buildEvent({
          method: 'POST',
          resource: '/events',
          body: {
            title: 'x'.repeat(201),
            description: 'ok',
            scheduledStart: futureDate,
          },
          claims: validClaims,
        });
        const result = await handler(event);
        expect(result.statusCode).toBe(400);
        expect(JSON.parse(result.body).message).toMatch(/title/);
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('accepts title exactly at the 200-char cap', async () => {
        mockSend.mockResolvedValueOnce({});
        const event = buildEvent({
          method: 'POST',
          resource: '/events',
          body: {
            title: 'x'.repeat(200),
            description: 'ok',
            scheduledStart: futureDate,
          },
          claims: validClaims,
        });
        const result = await handler(event);
        expect(result.statusCode).toBe(201);
      });

      it('rejects description longer than 5000 chars with 400', async () => {
        const event = buildEvent({
          method: 'POST',
          resource: '/events',
          body: {
            title: 'ok',
            description: 'x'.repeat(5001),
            scheduledStart: futureDate,
          },
          claims: validClaims,
        });
        const result = await handler(event);
        expect(result.statusCode).toBe(400);
        expect(JSON.parse(result.body).message).toMatch(/description/);
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('rejects empty title (zero-length after trim) with 400', async () => {
        const event = buildEvent({
          method: 'POST',
          resource: '/events',
          body: {
            title: '   ',
            description: 'ok',
            scheduledStart: futureDate,
          },
          claims: validClaims,
        });
        const result = await handler(event);
        expect(result.statusCode).toBe(400);
      });
    });
  });

  describe('GET /events - List Events', () => {
    it('returns upcoming events sorted by start time', async () => {
      mockSend.mockResolvedValueOnce({
        Items: [
          {
            eventId: 'evt_001',
            title: 'Event 1',
            description: 'Desc 1',
            scheduledStart: '2025-06-01T10:00:00Z',
            status: 'scheduled',
            url: '/events/evt_001',
            ownerUserId: 'user-1',
            createdAt: '2025-01-01T00:00:00Z',
          },
          {
            eventId: 'evt_002',
            title: 'Event 2',
            description: 'Desc 2',
            scheduledStart: '2025-07-01T10:00:00Z',
            status: 'scheduled',
            url: '/events/evt_002',
            ownerUserId: 'user-2',
            createdAt: '2025-01-02T00:00:00Z',
          },
        ],
      });

      const event = buildEvent({ method: 'GET', resource: '/events' });
      const result = await handler(event);
      expect(result.statusCode).toBe(200);

      const body = JSON.parse(result.body);
      expect(body.events).toHaveLength(2);
      expect(body.events[0].eventId).toBe('evt_001');
      expect(body.events[1].eventId).toBe('evt_002');
    });

    it('returns empty list when no upcoming events', async () => {
      mockSend.mockResolvedValueOnce({ Items: [] });

      const event = buildEvent({ method: 'GET', resource: '/events' });
      const result = await handler(event);
      expect(result.statusCode).toBe(200);

      const body = JSON.parse(result.body);
      expect(body.events).toEqual([]);
    });

    it('does not require authentication', async () => {
      mockSend.mockResolvedValueOnce({ Items: [] });

      const event = buildEvent({ method: 'GET', resource: '/events' });
      const result = await handler(event);
      expect(result.statusCode).toBe(200);
    });

    it("does not expose the owner's account id, in the list or the event page", async () => {
      const item = { PK: 'EVENT#evt_1', eventId: 'evt_1', title: 'T', status: 'scheduled', scheduledStart: futureDate, ownerUserId: 'owner-sub-1' };
      mockSend.mockImplementation(async ({ type }) => (type === 'Get' ? { Item: item } : { Items: [item], Count: 0 }));
      const list = await handler(buildEvent({ method: 'GET', resource: '/events' }));
      const one = await handler(buildEvent({ method: 'GET', resource: '/events/{id}', pathParameters: { id: 'evt_1' } }));
      mockSend.mockReset();
      expect([list.statusCode, one.statusCode]).toEqual([200, 200]);
      expect(list.body + one.body).toContain('evt_1');
      expect(list.body + one.body).not.toContain('owner-sub-1');
    });

    describe('signupCount', () => {
      const past = (n, status = 'ended') => ({ eventId: `evt_p${n}`, title: `Past ${n}`, status });
      const listed = async () => {
        const result = await handler(buildEvent({ method: 'GET', resource: '/events' }));
        expect(result.statusCode).toBe(200);
        return Object.fromEntries(JSON.parse(result.body).events.map((e) => [e.eventId, e.signupCount]));
      };

      /** Answers the three kinds of read by shape, so call order doesn't matter. */
      function mockTable({ items, totals = {}, pages = {}, batchError }) {
        mockSend.mockImplementation(async ({ type, params }) => {
          if (type === 'BatchGet') {
            if (batchError) throw batchError;
            const { Keys } = params.RequestItems.TestTable;
            expect(Keys.length).toBeLessThanOrEqual(100);
            return { Responses: { TestTable: Keys
              .filter(({ PK }) => PK.slice(6) in totals)
              .map(({ PK }) => ({ PK, totalAttendees: totals[PK.slice(6)] })) } };
          }
          if (params.IndexName === 'GSI1') return { Items: items };
          expect(params).toMatchObject({ Select: 'COUNT' });
          expect(params.ExpressionAttributeValues[':skPrefix']).toBe('SIGNUP#');
          const counts = pages[params.ExpressionAttributeValues[':pk'].slice(6)] || [0];
          const page = params.ExclusiveStartKey ? params.ExclusiveStartKey.page : 0;
          return { Count: counts[page], LastEvaluatedKey: page + 1 < counts.length ? { page: page + 1 } : undefined };
        });
      }
      const sent = (type) => mockSend.mock.calls.map(([c]) => c).filter((c) => c.type === type);

      afterEach(() => mockSend.mockReset());

      it('uses the saved total for finished events and counts rows for the rest', async () => {
        mockTable({
          items: [{ eventId: 'evt_up', status: 'scheduled' }, { eventId: 'evt_live', status: 'live' }, past(1), past(2, 'published')],
          totals: { evt_p1: 12, evt_p2: 0 },
          pages: { evt_up: [1000, 7], evt_live: [3] },
        });
        expect(await listed()).toEqual({ evt_up: 1007, evt_live: 3, evt_p1: 12, evt_p2: 0 });
        const counted = sent('Query').filter((c) => c.params.Select).map((c) => c.params.ExpressionAttributeValues[':pk']);
        expect(new Set(counted)).toEqual(new Set(['EVENT#evt_up', 'EVENT#evt_live']));
      });

      it('counts rows for a finished event that has no saved total', async () => {
        mockTable({ items: [past(1), past(2)], totals: { evt_p1: 5 }, pages: { evt_p2: [9] } });
        expect(await listed()).toEqual({ evt_p1: 5, evt_p2: 9 });
      });

      it('splits the saved totals into DynamoDB-sized batches', async () => {
        const items = Array.from({ length: 230 }, (_, n) => past(n));
        mockTable({ items, totals: Object.fromEntries(items.map((e, n) => [e.eventId, n])) });
        const counts = await listed();
        expect(sent('BatchGet')).toHaveLength(3);
        expect(counts.evt_p229).toBe(229);
      });

      it('still lists the events when counting fails', async () => {
        mockTable({ items: [past(1)], batchError: new Error('throttled') });
        expect(await listed()).toEqual({ evt_p1: undefined });
      });
    });

    describe('pagination', () => {
      function getQueryParams() {
        // Find the most recent QueryCommand invocation against GSI1 in mockSend.
        for (let i = mockSend.mock.calls.length - 1; i >= 0; i--) {
          const cmd = mockSend.mock.calls[i][0];
          if (cmd && cmd.type === 'Query' && cmd.params && cmd.params.IndexName === 'GSI1') {
            return cmd.params;
          }
        }
        throw new Error('no QueryCommand against GSI1 was issued');
      }

      it('applies a default Limit of 100 when none is supplied', async () => {
        mockSend.mockResolvedValueOnce({ Items: [] });

        const event = buildEvent({ method: 'GET', resource: '/events' });
        const result = await handler(event);

        expect(result.statusCode).toBe(200);
        expect(getQueryParams().Limit).toBe(100);
      });

      it('honors an explicit ?limit within the cap', async () => {
        mockSend.mockResolvedValueOnce({ Items: [] });

        const event = buildEvent({
          method: 'GET',
          resource: '/events',
          queryStringParameters: { limit: '50' },
        });
        const result = await handler(event);

        expect(result.statusCode).toBe(200);
        expect(getQueryParams().Limit).toBe(50);
      });

      it('rejects ?limit above the cap with 400', async () => {
        const event = buildEvent({
          method: 'GET',
          resource: '/events',
          queryStringParameters: { limit: '5000' },
        });
        const result = await handler(event);

        expect(result.statusCode).toBe(400);
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('rejects non-positive-integer ?limit with 400', async () => {
        for (const bad of ['0', '-3', '1.5', 'abc', ' ']) {
          mockSend.mockClear();
          const event = buildEvent({
            method: 'GET',
            resource: '/events',
            queryStringParameters: { limit: bad },
          });
          const result = await handler(event);
          expect(result.statusCode).toBe(400);
          expect(mockSend).not.toHaveBeenCalled();
        }
      });

      it('returns nextCursor when DynamoDB returns a LastEvaluatedKey', async () => {
        const lastKey = { PK: 'EVENT#abc', SK: 'META', GSI1PK: 'UPCOMING', GSI1SK: '2026-06-01T10:00:00Z' };
        mockSend.mockResolvedValueOnce({ Items: [], LastEvaluatedKey: lastKey });

        const event = buildEvent({ method: 'GET', resource: '/events' });
        const result = await handler(event);

        expect(result.statusCode).toBe(200);
        const body = JSON.parse(result.body);
        expect(typeof body.nextCursor).toBe('string');
        // Round-trip: the cursor decodes back to the original LastEvaluatedKey.
        const decoded = JSON.parse(Buffer.from(body.nextCursor, 'base64url').toString('utf8'));
        expect(decoded).toEqual(lastKey);
      });

      it('omits nextCursor when DynamoDB returns no LastEvaluatedKey', async () => {
        mockSend.mockResolvedValueOnce({ Items: [] });

        const event = buildEvent({ method: 'GET', resource: '/events' });
        const result = await handler(event);

        expect(result.statusCode).toBe(200);
        const body = JSON.parse(result.body);
        expect(body).not.toHaveProperty('nextCursor');
      });

      it('forwards a valid ?cursor as ExclusiveStartKey on the Query', async () => {
        const startKey = { PK: 'EVENT#xyz', SK: 'META', GSI1PK: 'UPCOMING', GSI1SK: '2026-05-15T08:00:00Z' };
        const cursor = Buffer.from(JSON.stringify(startKey), 'utf8').toString('base64url');
        mockSend.mockResolvedValueOnce({ Items: [] });

        const event = buildEvent({
          method: 'GET',
          resource: '/events',
          queryStringParameters: { cursor },
        });
        const result = await handler(event);

        expect(result.statusCode).toBe(200);
        expect(getQueryParams().ExclusiveStartKey).toEqual(startKey);
      });

      it('rejects a malformed ?cursor with 400', async () => {
        const event = buildEvent({
          method: 'GET',
          resource: '/events',
          queryStringParameters: { cursor: 'not-base64url-json!!!' },
        });
        const result = await handler(event);

        expect(result.statusCode).toBe(400);
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('rejects a ?cursor that decodes to a non-object with 400', async () => {
        const cursor = Buffer.from('"just a string"', 'utf8').toString('base64url');
        const event = buildEvent({
          method: 'GET',
          resource: '/events',
          queryStringParameters: { cursor },
        });
        const result = await handler(event);

        expect(result.statusCode).toBe(400);
        expect(mockSend).not.toHaveBeenCalled();
      });
    });
  });

  describe('GET /events/{id} - Get Event', () => {
    it('returns event details for a valid ID', async () => {
      mockSend.mockResolvedValueOnce({
        Item: {
          eventId: 'evt_abc',
          title: 'My Event',
          description: 'Description',
          scheduledStart: futureDate,
          status: 'scheduled',
          url: '/events/evt_abc',
          ownerUserId: 'user-123',
          createdAt: '2025-01-01T00:00:00Z',
          updatedAt: '2025-01-01T00:00:00Z',
        },
      });

      const event = buildEvent({
        method: 'GET',
        resource: '/events/{id}',
        pathParameters: { id: 'evt_abc' },
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(200);

      const body = JSON.parse(result.body);
      expect(body.eventId).toBe('evt_abc');
      expect(body.title).toBe('My Event');
    });

    it('returns 404 when event not found', async () => {
      mockSend.mockResolvedValueOnce({ Item: undefined });

      const event = buildEvent({
        method: 'GET',
        resource: '/events/{id}',
        pathParameters: { id: 'evt_nonexistent' },
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(404);
    });

    it('does not require authentication', async () => {
      mockSend.mockResolvedValueOnce({
        Item: {
          eventId: 'evt_abc',
          title: 'My Event',
          description: 'Description',
          scheduledStart: futureDate,
          status: 'scheduled',
          url: '/events/evt_abc',
          ownerUserId: 'user-123',
          createdAt: '2025-01-01T00:00:00Z',
          updatedAt: '2025-01-01T00:00:00Z',
        },
      });

      const event = buildEvent({
        method: 'GET',
        resource: '/events/{id}',
        pathParameters: { id: 'evt_abc' },
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(200);
    });

    it('returns displayMode "signup" and countdown for scheduled events', async () => {
      mockSend.mockResolvedValueOnce({
        Item: {
          eventId: 'evt_abc',
          title: 'My Event',
          description: 'Description',
          scheduledStart: futureDate,
          status: 'scheduled',
          url: '/events/evt_abc',
          ownerUserId: 'user-123',
          createdAt: '2025-01-01T00:00:00Z',
          updatedAt: '2025-01-01T00:00:00Z',
        },
      });

      const event = buildEvent({
        method: 'GET',
        resource: '/events/{id}',
        pathParameters: { id: 'evt_abc' },
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(200);

      const body = JSON.parse(result.body);
      expect(body.displayMode).toBe('signup');
      expect(body.countdown).toBeGreaterThan(0);
      expect(body.title).toBe('My Event');
      expect(body.scheduledStart).toBe(futureDate);
    });

    it('returns displayMode "live" for live events without countdown', async () => {
      mockSend.mockResolvedValueOnce({
        Item: {
          eventId: 'evt_live',
          title: 'Live Event',
          description: 'Currently live',
          scheduledStart: '2025-01-01T10:00:00Z',
          status: 'live',
          url: '/events/evt_live',
          ownerUserId: 'user-123',
          createdAt: '2025-01-01T00:00:00Z',
          updatedAt: '2025-01-01T10:00:00Z',
        },
      });

      const event = buildEvent({
        method: 'GET',
        resource: '/events/{id}',
        pathParameters: { id: 'evt_live' },
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(200);

      const body = JSON.parse(result.body);
      expect(body.displayMode).toBe('live');
      expect(body.countdown).toBeUndefined();
    });

    it('returns displayMode "ended" for ended events', async () => {
      mockSend.mockResolvedValueOnce({
        Item: {
          eventId: 'evt_ended',
          title: 'Ended Event',
          description: 'This event has ended',
          scheduledStart: '2025-01-01T10:00:00Z',
          status: 'ended',
          url: '/events/evt_ended',
          ownerUserId: 'user-123',
          createdAt: '2025-01-01T00:00:00Z',
          updatedAt: '2025-01-01T12:00:00Z',
        },
      });

      const event = buildEvent({
        method: 'GET',
        resource: '/events/{id}',
        pathParameters: { id: 'evt_ended' },
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(200);

      const body = JSON.parse(result.body);
      expect(body.displayMode).toBe('ended');
      expect(body.countdown).toBeUndefined();
    });

    it('returns displayMode "ended" with recordingUrl for ended events with recording', async () => {
      mockSend.mockResolvedValueOnce({
        Item: {
          eventId: 'evt_recorded',
          title: 'Recorded Event',
          description: 'Has a recording',
          scheduledStart: '2025-01-01T10:00:00Z',
          status: 'ended',
          url: '/events/evt_recorded',
          ownerUserId: 'user-123',
          hlsPlaybackUrl: 'https://cdn.example.com/recordings/evt_recorded/master.m3u8',
          createdAt: '2025-01-01T00:00:00Z',
          updatedAt: '2025-01-01T12:00:00Z',
        },
      });

      const event = buildEvent({
        method: 'GET',
        resource: '/events/{id}',
        pathParameters: { id: 'evt_recorded' },
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(200);

      const body = JSON.parse(result.body);
      expect(body.displayMode).toBe('ended');
      expect(body.recordingUrl).toBe('https://cdn.example.com/recordings/evt_recorded/master.m3u8');
    });

    it('includes anonymousViewers in metrics when present on the METRICS item', async () => {
      mockSend.mockResolvedValueOnce({
        Item: {
          eventId: 'evt_ended',
          title: 'Ended Event',
          description: 'This event has ended',
          scheduledStart: '2025-01-01T10:00:00Z',
          status: 'ended',
          url: '/events/evt_ended',
          ownerUserId: 'user-123',
          createdAt: '2025-01-01T00:00:00Z',
          updatedAt: '2025-01-01T12:00:00Z',
        },
      });
      mockSend.mockResolvedValueOnce({
        Item: {
          totalAttendees: 12,
          totalQuestions: 4,
          durationSeconds: 3600,
          anonymousViewers: 7,
        },
      }); // metrics Get

      const event = buildEvent({
        method: 'GET',
        resource: '/events/{id}',
        pathParameters: { id: 'evt_ended' },
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(200);

      const body = JSON.parse(result.body);
      expect(body.metrics).toEqual({
        totalAttendees: 12,
        totalQuestions: 4,
        durationSeconds: 3600,
        anonymousViewers: 7,
      });
    });

    it('omits anonymousViewers from metrics for legacy events without it', async () => {
      mockSend.mockResolvedValueOnce({
        Item: {
          eventId: 'evt_legacy',
          title: 'Legacy Ended Event',
          description: 'Ended before anonymous-viewer tracking',
          scheduledStart: '2025-01-01T10:00:00Z',
          status: 'ended',
          url: '/events/evt_legacy',
          ownerUserId: 'user-123',
          createdAt: '2025-01-01T00:00:00Z',
          updatedAt: '2025-01-01T12:00:00Z',
        },
      });
      mockSend.mockResolvedValueOnce({
        Item: {
          totalAttendees: 12,
          totalQuestions: 4,
          durationSeconds: 3600,
        },
      }); // metrics Get — no anonymousViewers

      const event = buildEvent({
        method: 'GET',
        resource: '/events/{id}',
        pathParameters: { id: 'evt_legacy' },
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(200);

      const body = JSON.parse(result.body);
      expect(body.metrics).toEqual({
        totalAttendees: 12,
        totalQuestions: 4,
        durationSeconds: 3600,
      });
      expect(body.metrics).not.toHaveProperty('anonymousViewers');
    });

    it('returns displayMode "cancelled" for cancelled events', async () => {
      mockSend.mockResolvedValueOnce({
        Item: {
          eventId: 'evt_cancelled',
          title: 'Cancelled Event',
          description: 'This was cancelled',
          scheduledStart: '2025-06-01T10:00:00Z',
          status: 'cancelled',
          url: '/events/evt_cancelled',
          ownerUserId: 'user-123',
          createdAt: '2025-01-01T00:00:00Z',
          updatedAt: '2025-01-05T00:00:00Z',
        },
      });

      const event = buildEvent({
        method: 'GET',
        resource: '/events/{id}',
        pathParameters: { id: 'evt_cancelled' },
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(200);

      const body = JSON.parse(result.body);
      expect(body.displayMode).toBe('cancelled');
      expect(body.countdown).toBeUndefined();
    });

    it('returns countdown of 0 when scheduled start has passed but status is still scheduled', async () => {
      const pastDate = new Date(Date.now() - 60000).toISOString();
      mockSend.mockResolvedValueOnce({
        Item: {
          eventId: 'evt_past',
          title: 'Past Scheduled',
          description: 'Start time passed',
          scheduledStart: pastDate,
          status: 'scheduled',
          url: '/events/evt_past',
          ownerUserId: 'user-123',
          createdAt: '2025-01-01T00:00:00Z',
          updatedAt: '2025-01-01T00:00:00Z',
        },
      });

      const event = buildEvent({
        method: 'GET',
        resource: '/events/{id}',
        pathParameters: { id: 'evt_past' },
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(200);

      const body = JSON.parse(result.body);
      expect(body.displayMode).toBe('signup');
      expect(body.countdown).toBe(0);
    });
  });

  describe('PUT /events/{id} - Update Event', () => {
    it('updates event metadata and preserves URL', async () => {
      // First call: GetCommand to verify ownership
      mockSend.mockResolvedValueOnce({
        Item: {
          eventId: 'evt_abc',
          ownerUserId: 'user-123',
          url: '/events/evt_abc',
        },
      });
      // Second call: UpdateCommand
      mockSend.mockResolvedValueOnce({
        Attributes: {
          eventId: 'evt_abc',
          title: 'Updated Title',
          description: 'Updated Desc',
          scheduledStart: futureDate,
          status: 'scheduled',
          url: '/events/evt_abc',
          ownerUserId: 'user-123',
          createdAt: '2025-01-01T00:00:00Z',
          updatedAt: '2025-01-15T00:00:00Z',
        },
      });

      const event = buildEvent({
        method: 'PUT',
        resource: '/events/{id}',
        pathParameters: { id: 'evt_abc' },
        body: { title: 'Updated Title', description: 'Updated Desc' },
        claims: validClaims,
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(200);

      const body = JSON.parse(result.body);
      expect(body.title).toBe('Updated Title');
      expect(body.url).toBe('/events/evt_abc');
    });

    it('returns 401 when unauthenticated', async () => {
      const event = buildEvent({
        method: 'PUT',
        resource: '/events/{id}',
        pathParameters: { id: 'evt_abc' },
        body: { title: 'Updated' },
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(401);
    });

    it('returns 403 when not the owner', async () => {
      mockSend.mockResolvedValueOnce({
        Item: {
          eventId: 'evt_abc',
          ownerUserId: 'other-user',
        },
      });

      const event = buildEvent({
        method: 'PUT',
        resource: '/events/{id}',
        pathParameters: { id: 'evt_abc' },
        body: { title: 'Updated' },
        claims: validClaims,
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(403);
    });

    it('returns 404 when event not found', async () => {
      mockSend.mockResolvedValueOnce({ Item: undefined });

      const event = buildEvent({
        method: 'PUT',
        resource: '/events/{id}',
        pathParameters: { id: 'evt_nonexistent' },
        body: { title: 'Updated' },
        claims: validClaims,
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(404);
    });

    it('updates GSI sort keys when scheduledStart changes', async () => {
      const newFutureDate = new Date(Date.now() + 172800000).toISOString();
      mockSend.mockResolvedValueOnce({
        Item: { eventId: 'evt_abc', ownerUserId: 'user-123' },
      });
      mockSend.mockResolvedValueOnce({
        Attributes: {
          eventId: 'evt_abc',
          title: 'Event',
          description: 'Desc',
          scheduledStart: newFutureDate,
          status: 'scheduled',
          url: '/events/evt_abc',
          ownerUserId: 'user-123',
          createdAt: '2025-01-01T00:00:00Z',
          updatedAt: '2025-01-15T00:00:00Z',
        },
      });

      const event = buildEvent({
        method: 'PUT',
        resource: '/events/{id}',
        pathParameters: { id: 'evt_abc' },
        body: { scheduledStart: newFutureDate },
        claims: validClaims,
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(200);

      // Verify UpdateCommand was called with GSI sort key updates
      const { UpdateCommand } = require('@aws-sdk/lib-dynamodb');
      const updateCall = UpdateCommand.mock.calls[0][0];
      expect(updateCall.UpdateExpression).toContain('GSI1SK');
      expect(updateCall.UpdateExpression).toContain('GSI2SK');
    });

    describe('length bounds (issue #32)', () => {
      it('rejects too-long title on PUT with 400', async () => {
        mockSend.mockResolvedValueOnce({
          Item: { eventId: 'evt_abc', ownerUserId: 'user-123', status: 'scheduled' },
        });
        const event = buildEvent({
          method: 'PUT',
          resource: '/events/{id}',
          pathParameters: { id: 'evt_abc' },
          body: { title: 'x'.repeat(201) },
          claims: validClaims,
        });
        const result = await handler(event);
        expect(result.statusCode).toBe(400);
        expect(JSON.parse(result.body).message).toMatch(/title/);
      });

      it('rejects too-long description on PUT with 400', async () => {
        mockSend.mockResolvedValueOnce({
          Item: { eventId: 'evt_abc', ownerUserId: 'user-123', status: 'scheduled' },
        });
        const event = buildEvent({
          method: 'PUT',
          resource: '/events/{id}',
          pathParameters: { id: 'evt_abc' },
          body: { description: 'x'.repeat(5001) },
          claims: validClaims,
        });
        const result = await handler(event);
        expect(result.statusCode).toBe(400);
        expect(JSON.parse(result.body).message).toMatch(/description/);
      });

      it('skips length validation when title/description are absent on PUT', async () => {
        mockSend.mockResolvedValueOnce({
          Item: { eventId: 'evt_abc', ownerUserId: 'user-123', status: 'scheduled', scheduledStart: futureDate },
        });
        mockSend.mockResolvedValueOnce({ Attributes: {} });
        const event = buildEvent({
          method: 'PUT',
          resource: '/events/{id}',
          pathParameters: { id: 'evt_abc' },
          body: { scheduledStart: futureDate },
          claims: validClaims,
        });
        const result = await handler(event);
        expect(result.statusCode).toBe(200);
      });
    });
  });

  describe('DELETE /events/{id} - Delete Event', () => {
    it('marks event as cancelled and removes from listing', async () => {
      mockSend.mockResolvedValueOnce({
        Item: { eventId: 'evt_abc', ownerUserId: 'user-123' },
      });
      mockSend.mockResolvedValueOnce({});

      const event = buildEvent({
        method: 'DELETE',
        resource: '/events/{id}',
        pathParameters: { id: 'evt_abc' },
        claims: validClaims,
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(200);

      const body = JSON.parse(result.body);
      expect(body.message).toBe('Event deleted');
      expect(body.eventId).toBe('evt_abc');
    });

    it('returns 401 when unauthenticated', async () => {
      const event = buildEvent({
        method: 'DELETE',
        resource: '/events/{id}',
        pathParameters: { id: 'evt_abc' },
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(401);
    });

    it('returns 403 when not the owner', async () => {
      mockSend.mockResolvedValueOnce({
        Item: { eventId: 'evt_abc', ownerUserId: 'other-user' },
      });

      const event = buildEvent({
        method: 'DELETE',
        resource: '/events/{id}',
        pathParameters: { id: 'evt_abc' },
        claims: validClaims,
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(403);
    });

    it('returns 404 when event not found', async () => {
      mockSend.mockResolvedValueOnce({ Item: undefined });

      const event = buildEvent({
        method: 'DELETE',
        resource: '/events/{id}',
        pathParameters: { id: 'evt_nonexistent' },
        claims: validClaims,
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(404);
    });
  });

  describe('Unsupported routes', () => {
    it('returns 400 for unsupported method/resource', async () => {
      const event = buildEvent({ method: 'PATCH', resource: '/events' });
      const result = await handler(event);
      expect(result.statusCode).toBe(400);
    });
  });

  describe('Error handling', () => {
    it('returns 500 on unexpected errors', async () => {
      mockSend.mockRejectedValueOnce(new Error('DynamoDB failure'));

      const event = buildEvent({
        method: 'POST',
        resource: '/events',
        body: { title: 'Test', description: 'Desc', scheduledStart: futureDate },
        claims: validClaims,
      });

      const result = await handler(event);
      expect(result.statusCode).toBe(500);
    });
  });
});

describe('GET /health', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns 200 with status ok when DynamoDB responds', async () => {
    mockSend.mockResolvedValueOnce({}); // GetItem probe — key never exists

    const event = buildEvent({ method: 'GET', resource: '/health' });
    const result = await handler(event);

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(result.body);
    expect(body.status).toBe('ok');
    expect(body.dependencies.dynamodb).toBe('ok');
    expect(body.timestamp).toBeDefined();
  });

  it('returns 503 when the DynamoDB probe fails', async () => {
    mockSend.mockRejectedValueOnce(new Error('connect timeout'));

    const event = buildEvent({ method: 'GET', resource: '/health' });
    const result = await handler(event);

    expect(result.statusCode).toBe(503);
    const body = JSON.parse(result.body);
    expect(body.status).toBe('unhealthy');
    expect(body.dependencies.dynamodb).toBe('error');
  });

  it('requires no authentication', async () => {
    mockSend.mockResolvedValueOnce({});

    // No claims on the event at all.
    const event = buildEvent({ method: 'GET', resource: '/health' });
    const result = await handler(event);

    expect(result.statusCode).toBe(200);
  });
});

describe('GET /events/{id} — recording existence gate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const endedEvent = {
    PK: 'EVENT#evt_rec',
    SK: 'METADATA',
    eventId: 'evt_rec',
    title: 'Recorded',
    status: 'ended',
    ownerUserId: 'owner-1',
    hlsPlaybackUrl: 'https://recordings.example.com/ivs/v1/prefix/media/hls/master.m3u8',
  };

  it('returns recordingUrl when the manifest object exists', async () => {
    mockSend.mockResolvedValueOnce({ Item: endedEvent }); // event Get
    mockS3Send.mockResolvedValueOnce({});                 // HeadObject OK
    mockSend.mockResolvedValueOnce({ Item: null });       // metrics Get

    const event = buildEvent({ method: 'GET', resource: '/events/{id}', pathParameters: { id: 'evt_rec' } });
    const result = await handler(event);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(200);
    expect(body.recordingUrl).toBe(endedEvent.hlsPlaybackUrl);
    expect(body.recordingStatus).toBeUndefined();

    const { HeadObjectCommand } = require('@aws-sdk/client-s3');
    const headCall = mockS3Send.mock.calls.map((c) => c[0]).find((cmd) => cmd && cmd.type === 'HeadObject');
    expect(headCall.params.Key).toBe('ivs/v1/prefix/media/hls/master.m3u8');
  });

  it('returns recordingStatus processing (no URL) when the manifest is missing', async () => {
    mockSend.mockResolvedValueOnce({ Item: endedEvent }); // event Get
    const notFound = new Error('not found');
    notFound.name = 'NotFound';
    mockS3Send.mockRejectedValueOnce(notFound);           // HeadObject 404
    mockSend.mockResolvedValueOnce({ Item: null });       // metrics Get

    const event = buildEvent({ method: 'GET', resource: '/events/{id}', pathParameters: { id: 'evt_rec' } });
    const result = await handler(event);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(200);
    expect(body.recordingUrl).toBeUndefined();
    expect(body.recordingStatus).toBe('processing');
  });

  it('fails open (keeps the URL) on transient S3 errors', async () => {
    mockSend.mockResolvedValueOnce({ Item: endedEvent }); // event Get
    mockS3Send.mockRejectedValueOnce(new Error('Throttled')); // transient
    mockSend.mockResolvedValueOnce({ Item: null });       // metrics Get

    const event = buildEvent({ method: 'GET', resource: '/events/{id}', pathParameters: { id: 'evt_rec' } });
    const result = await handler(event);
    const body = JSON.parse(result.body);

    expect(body.recordingUrl).toBe(endedEvent.hlsPlaybackUrl);
  });
});
