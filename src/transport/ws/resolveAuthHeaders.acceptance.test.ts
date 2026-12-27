import {jest} from '@jest/globals';
import type {MongoSessionDocument} from '../../infrastructure/stores/mongo/mongoSessionDocument.js';
import type {ChatOrchestrator, OrchestratorHooks} from '../../orchestration/chatOrchestrator.js';
import type {AIProvider, Message, MessageChunk} from '../../types/ai.js';
import type {ChatSession} from '../../types/session.js';
import type {SessionStore} from '../../types/sessionStore.js';
import type {OutgoingMessage} from '../../types/messages.js';
import type {Logger} from '../../shared/logger.js';

const previousLogLevel = process.env.LOG_LEVEL;
// The level is read once, when the logger loads, so it is set before anything first-party is imported.
process.env.LOG_LEVEL = 'debug';
const {createMessageHandler} = await import('./messageHandler.js');
const {recordingSocket} = await import('./recordingSocketTestSupport.js');
const {connectClient, startEngineWith, stopEngines} = await import('../wsTestSupport.js');
const {InMemorySessionStore} = await import('../../infrastructure/stores/inMemorySessionStore.js');
const {MongoSessionStore} = await import('../../infrastructure/stores/mongo/mongoSessionStore.js');
const {fakeCollection} = await import('../../infrastructure/stores/mongo/mongoFakeCollection.js');
const {createChatOrchestrator} = await import('../../orchestration/chatOrchestrator.js');
const {ToolRegistry} = await import('../../orchestration/tools/registry.js');
const {PromptBuilder} = await import('../../infrastructure/builders/promptBuilder.js');
const {CredentialExpiredError} = await import('../../types/session.js');
const {setLogger} = await import('../../shared/logger.js');

const WANTS_TOOLS: MessageChunk = {type: 'stop', stopReason: 'tool_use'};
const ANSWER: MessageChunk[] = [
  {type: 'text', text: 'All done.'},
  {type: 'stop', stopReason: 'end_turn'},
];

function makeCall(callId: string, toolName: string, callInput: Record<string, unknown> = {}): MessageChunk {
  return {type: 'tool_use', toolCall: {id: callId, name: toolName, input: callInput}};
}

function setupEngine(
  rounds: MessageChunk[][],
  hooks: OrchestratorHooks = {},
  initialAuthHeaders?: ChatSession['authHeaders'],
  sessionStore: SessionStore = new InMemorySessionStore()
) {
  const sentRequests: Message[][] = [];
  const mockAiProvider: AIProvider = {
    sendMessage: async function* ({messages}) {
      sentRequests.push([...messages]);
      yield* rounds[sentRequests.length - 1] ?? ANSWER;
    },
    generateStructured: async <T>() => ({}) as T,
  };

  const executedAuthHeaders: Array<ChatSession['authHeaders']> = [];
  const registry = new ToolRegistry();
  registry.register(
    {name: 'lookup', description: 'Looks a booking up.', inputSchema: {type: 'object'}},
    async (_input, context) => {
      executedAuthHeaders.push(context?.authHeaders);
      return 'looked up';
    }
  );
  registry.register(
    {name: 'mutating_tool', description: 'Mutates headers.', inputSchema: {type: 'object'}},
    async (_input, context) => {
      if (context?.authHeaders) {
        context.authHeaders.authorization = 'mutated';
      }
      return 'mutated';
    }
  );

  const orchestrator = createChatOrchestrator(
    mockAiProvider,
    new PromptBuilder({identity: 'A test assistant.'}),
    registry,
    {hooks, sessionStore}
  );
  const {ws, sent: frames} = recordingSocket();
  const session: ChatSession = {
    sessionId: 's1',
    userId: 'u1',
    entries: [],
    authHeaders: initialAuthHeaders ? {...initialAuthHeaders} : undefined,
  };
  const handle = createMessageHandler(orchestrator);

  return {
    orchestrator,
    sessionStore,
    registry,
    requests: sentRequests,
    executedAuthHeaders,
    frames,
    session,
    ws,
    ask: (content = 'Please notify Ada') => handle(ws, session, {type: 'user_message', content}),
  };
}

async function realTurn(
  orchestrator: ChatOrchestrator,
  sessionStore: SessionStore = new InMemorySessionStore(),
  onStreamEnd?: (sessionId: string) => void | Promise<void>
): Promise<OutgoingMessage[]> {
  const {url, hal} = await startEngineWith({
    sessionStore,
    orchestrator,
    forwardHeaders: ['authorization'],
  });
  const turn = {frames: [] as OutgoingMessage[], sessionId: ''};
  const serverClosed = new Promise<void>(resolve => {
    hal.wss.once('connection', socket => socket.once('close', () => setImmediate(resolve)));
  });
  const client = connectClient(url, 'upgrade-token-7a1b');
  await new Promise<void>(resolve => {
    client.on('message', raw => {
      const frame = JSON.parse(String(raw)) as OutgoingMessage;
      turn.frames.push(frame);
      if (frame.type === 'connected') {
        turn.sessionId = frame.sessionId;
        client.send(JSON.stringify({type: 'user_message', content: 'Please notify Ada'}));
      }
      if (frame.type === 'stream_end') resolve();
    });
  });
  await onStreamEnd?.(turn.sessionId);
  client.close();
  await serverClosed;
  return turn.frames;
}

function recordingMongoStore() {
  const documents = new Map<string, MongoSessionDocument>();
  const writes: Array<Record<string, unknown>> = [];
  const savedSessions: ChatSession[] = [];
  const collection = fakeCollection({
    findOne: async filter => documents.get(String(filter._id)) ?? null,
    updateOne: async (filter, update) => {
      writes.push(structuredClone(update));
      const id = String(filter._id);
      const previous = documents.get(id);
      const fields = (update.$set ?? {}) as Partial<MongoSessionDocument>;
      documents.set(id, {...previous, _id: id, ...fields} as MongoSessionDocument);
      return {matchedCount: previous ? 1 : 0};
    },
  });
  const store = new MongoSessionStore({collection});
  const originalSave = store.save;
  store.save = async session => {
    savedSessions.push(structuredClone(session));
    await originalSave.call(store, session);
  };
  return {
    store,
    writes,
    savedSessions,
    reload: (sessionId: string) => new MongoSessionStore({collection}).get(sessionId),
  };
}

interface CapturedLogLine {
  level: 'debug' | 'info' | 'warn' | 'error';
  category: string;
  message: string;
  fields?: Record<string, unknown>;
}

function captureAllLevels(): CapturedLogLine[] {
  const lines: CapturedLogLine[] = [];
  const record =
    (level: CapturedLogLine['level']) =>
    (category: string, message: string, fields?: Record<string, unknown>): void =>
      void lines.push({level, category, message, fields});
  setLogger({
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
  });
  return lines;
}

function mentionsAny(target: unknown, secrets: readonly string[]): boolean {
  const serialized = JSON.stringify(target);
  return secrets.some(secret => serialized.includes(secret));
}

const kinds = (frames: OutgoingMessage[]): string[] =>
  frames.map(frame => (frame.type === 'error' ? `error ${frame.code}` : frame.type));

describe('resolveAuthHeaders hook acceptance', () => {
  beforeEach(() => {
    setLogger({debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn()} as unknown as Logger);
  });

  afterEach(async () => {
    await stopEngines();
    setLogger();
  });

  afterAll(() => {
    if (previousLogLevel === undefined) {
      delete process.env.LOG_LEVEL;
      return;
    }
    process.env.LOG_LEVEL = previousLogLevel;
  });

  it('A two-round tool conversation whose hook returns different headers per round reaches the tool with the round-0 value in round 0 and the round-1 value in round 1', async () => {
    let roundCount = 0;
    const resolveAuthHeaders = jest.fn(async () => {
      roundCount++;
      return {authorization: `round-${roundCount - 1}`};
    });
    const e = setupEngine(
      [
        [makeCall('l1', 'lookup'), WANTS_TOOLS],
        [makeCall('l2', 'lookup'), WANTS_TOOLS],
      ],
      {resolveAuthHeaders}
    );

    await e.ask();

    expect(e.executedAuthHeaders).toEqual([{authorization: 'round-0'}, {authorization: 'round-1'}]);
  });

  it('A round with two tool calls invokes the hook exactly once; a turn with no tool call invokes it zero times', async () => {
    const resolveAuthHeaders = jest.fn(async () => ({authorization: 'resolved'}));
    const e1 = setupEngine([[makeCall('l1', 'lookup'), makeCall('l2', 'lookup'), WANTS_TOOLS]], {resolveAuthHeaders});
    await e1.ask();

    const {calls: c1} = resolveAuthHeaders.mock;
    const count1 = c1.length;
    resolveAuthHeaders.mockClear();
    const e2 = setupEngine([[]], {resolveAuthHeaders});
    await e2.ask();
    const {calls: c2} = resolveAuthHeaders.mock;
    const count2 = c2.length;
    expect({count1, count2}).toEqual({count1: 1, count2: 0});
  });

  it('After a run whose hook returned a different value, session.authHeaders still equals the value captured at upgrade — only the context is affected', async () => {
    const initialHeaders = {authorization: 'captured-at-upgrade'};
    const resolveAuthHeaders = jest.fn(async () => ({authorization: 'different-value'}));
    const e = setupEngine([[makeCall('l1', 'lookup'), WANTS_TOOLS]], {resolveAuthHeaders}, initialHeaders);

    await e.ask();

    expect({sess: e.session.authHeaders, exec: e.executedAuthHeaders}).toEqual({
      sess: {authorization: 'captured-at-upgrade'},
      exec: [{authorization: 'different-value'}],
    });
  });

  it("A hook throwing CredentialExpiredError('<message>') produces, in order: {type: 'error', code: 'CREDENTIAL_EXPIRED', message: '<that message>'} then {type: 'stream_end'}, over a real connection", async () => {
    const secret = 'secret-round-0-9f4a';
    const lines = captureAllLevels();
    let round = 0;
    const resolveAuthHeaders = jest.fn(async () => {
      round++;
      if (round === 1) return {authorization: `Bearer ${secret}`};
      throw new CredentialExpiredError('Your token has expired. Please login again.');
    });
    const e = setupEngine(
      [
        [makeCall('l1', 'lookup'), WANTS_TOOLS],
        [makeCall('l2', 'lookup'), WANTS_TOOLS],
      ],
      {resolveAuthHeaders}
    );

    const frames = await realTurn(e.orchestrator, e.sessionStore);

    expect({
      lastTwo: frames.slice(-2),
      linesLogged: lines.length > 0,
      debugLogged: lines.some(line => line.level === 'debug'),
      secretInLogs: JSON.stringify(lines).includes(secret),
      secretInFrames: JSON.stringify(frames).includes(secret),
    }).toEqual({
      lastTwo: [
        {type: 'error', code: 'CREDENTIAL_EXPIRED', message: 'Your token has expired. Please login again.'},
        {type: 'stream_end'},
      ],
      linesLogged: true,
      debugLogged: true,
      secretInLogs: false,
      secretInFrames: false,
    });
  });

  it('onError fires exactly once, with the same error instance, before the error frame is sent', async () => {
    const errorInstance = new CredentialExpiredError('Your token has expired.');
    const resolveAuthHeaders = jest.fn(async () => {
      throw errorInstance;
    });
    let capturedError: Error | undefined;
    let framesAtOnError = -1;
    const onError = jest.fn<NonNullable<OrchestratorHooks['onError']>>();
    const e2 = setupEngine([[makeCall('l1', 'lookup'), WANTS_TOOLS]], {resolveAuthHeaders, onError});
    onError.mockImplementation(async (_session: ChatSession, error: Error) => {
      capturedError = error;
      framesAtOnError = e2.frames.length;
    });

    await e2.ask();

    const finalFramesCount = e2.frames.length;
    const {calls: oc} = onError.mock;
    expect({
      calls: oc.length,
      sameInstance: Object.is(capturedError, errorInstance),
      framesBeforeError: framesAtOnError,
      framesAfterHook: kinds(e2.frames.slice(framesAtOnError)),
    }).toEqual({
      calls: 1,
      sameInstance: true,
      framesBeforeError: finalFramesCount - 2,
      framesAfterHook: ['error CREDENTIAL_EXPIRED', 'stream_end'],
    });
  });

  it("Any other Error thrown from the hook keeps today's generic SERVER_ERROR path unchanged", async () => {
    const resolveAuthHeaders = jest.fn(async () => {
      throw new Error('Database connection failed');
    });
    const e = setupEngine([[makeCall('l1', 'lookup'), WANTS_TOOLS]], {resolveAuthHeaders});

    await e.ask();

    const lastTwo = kinds(e.frames).slice(-2);
    expect(lastTwo).toEqual(['error SERVER_ERROR', 'stream_end']);
  });

  it('With no resolveAuthHeaders configured, a tool still receives the headers captured at upgrade — tested, not assumed', async () => {
    const initialHeaders = {authorization: 'captured-at-upgrade'};
    const e = setupEngine([[makeCall('l1', 'lookup'), WANTS_TOOLS]], undefined, initialHeaders);

    await e.ask();

    expect(e.executedAuthHeaders).toEqual([{authorization: 'captured-at-upgrade'}]);
  });

  it('A tool executor that mutates context.authHeaders.authorization changes neither session.authHeaders nor the context handed to the next tool in the same round — the aliasing fix', async () => {
    const initialHeaders = {authorization: 'captured-at-upgrade'};
    const e = setupEngine(
      [[makeCall('m1', 'mutating_tool'), makeCall('l2', 'lookup'), WANTS_TOOLS]],
      undefined,
      initialHeaders
    );

    await e.ask();

    expect({
      sess: e.session.authHeaders,
      exec: e.executedAuthHeaders,
    }).toEqual({
      sess: {authorization: 'captured-at-upgrade'},
      exec: [{authorization: 'captured-at-upgrade'}],
    });
  });

  it('holds each round credential for its round alone and writes none to session, store, logs or wire', async () => {
    const roundSecrets = ['secret-round-0-8c2d', 'secret-cookie-0-5b3a', 'secret-round-1-4e9f'] as const;
    const plannedHeaders: Array<ChatSession['authHeaders']> = [
      {authorization: `Bearer ${roundSecrets[0]}`, cookie: `sid=${roundSecrets[1]}`},
      {authorization: `Bearer ${roundSecrets[2]}`},
      undefined,
    ];
    const sessionHeadersAtRound: Array<ChatSession['authHeaders']> = [];
    let round = 0;
    const {store, writes, savedSessions, reload} = recordingMongoStore();
    const e = setupEngine(
      [
        [makeCall('l1', 'lookup'), WANTS_TOOLS],
        [makeCall('l2', 'lookup'), WANTS_TOOLS],
        [makeCall('l3', 'lookup'), WANTS_TOOLS],
      ],
      {
        resolveAuthHeaders: async session => {
          sessionHeadersAtRound.push(structuredClone(session.authHeaders));
          return plannedHeaders[round++];
        },
      },
      undefined,
      store
    );
    const liveCapture: {sessionId: string; session?: ChatSession} = {sessionId: ''};
    const lines = captureAllLevels();
    const frames = await realTurn(e.orchestrator, store, async sessionId => {
      liveCapture.sessionId = sessionId;
      liveCapture.session = structuredClone(await store.get(sessionId));
    });
    const reloadedSession = await reload(liveCapture.sessionId);
    const reloadedEntries = reloadedSession?.entries ?? [];
    const upgradeHeaders = {authorization: 'Bearer upgrade-token-7a1b'};

    expect({
      receivedByTool: e.executedAuthHeaders,
      sessionHeadersAtRound,
      savedAuthHeaders: savedSessions.map(saved => saved.authHeaders),
      liveStoreAuthHeaders: liveCapture.session?.authHeaders,
      persistedWriteCount: writes.length,
      reloadedRoles: reloadedEntries.map(entry => entry.role),
      reloadedAuthHeaders: reloadedSession?.authHeaders,
      secretInSession: mentionsAny([savedSessions, liveCapture.session], roundSecrets),
      secretInStore: mentionsAny([writes, reloadedSession], roundSecrets),
      linesLogged: lines.length > 0,
      debugLogged: lines.some(line => line.level === 'debug'),
      secretInLogs: mentionsAny(lines, roundSecrets),
      secretInFrames: mentionsAny(frames, roundSecrets),
    }).toEqual({
      receivedByTool: [
        {authorization: `Bearer ${roundSecrets[0]}`, cookie: `sid=${roundSecrets[1]}`},
        {authorization: `Bearer ${roundSecrets[2]}`},
        undefined,
      ],
      sessionHeadersAtRound: [upgradeHeaders, upgradeHeaders, upgradeHeaders],
      savedAuthHeaders: [upgradeHeaders],
      liveStoreAuthHeaders: upgradeHeaders,
      persistedWriteCount: 2,
      reloadedRoles: ['user', 'tool', 'tool', 'tool', 'assistant'],
      reloadedAuthHeaders: undefined,
      secretInSession: false,
      secretInStore: false,
      linesLogged: true,
      debugLogged: true,
      secretInLogs: false,
      secretInFrames: false,
    });
  });
});
