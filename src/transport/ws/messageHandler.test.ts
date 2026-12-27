import {jest} from '@jest/globals';
import {WebSocket} from 'ws';
import {createMessageHandler} from './messageHandler.js';
import {createChatOrchestrator, TOOL_BUDGET_EXHAUSTED} from '../../orchestration/chatOrchestrator.js';
import type {ChatOrchestrator} from '../../orchestration/chatOrchestrator.js';
import {ToolRegistry} from '../../orchestration/tools/registry.js';
import {PromptBuilder} from '../../infrastructure/builders/promptBuilder.js';
import type {AIProvider, MessageChunk, ToolCall} from '../../types/ai.js';
import {AIError} from '../../types/ai.js';
import type {ChatSession, SessionEntry} from '../../types/session.js';
import type {OutgoingMessage} from '../../types/messages.js';
import {PerSessionLock} from '../../shared/perSessionLock.js';
import {deferred} from '../wsTestSupport.js';
import {recordingSocket} from './recordingSocketTestSupport.js';
import {setLogger} from '../../shared/logger.js';

// The frames, in order, are the contract - above all for suppression, which retracts.

// One line per frame; entries carry generated timestamps no assertion should read.
const wire = (sent: OutgoingMessage[]): string[] =>
  sent.map(frame => {
    if (frame.type === 'entry_upsert') {
      const content = 'content' in frame.entry ? frame.entry.content : '';
      return `upsert ${frame.index} ${frame.entry.role} ${JSON.stringify(content)}`;
    }
    if (frame.type === 'entry_delta') return `delta ${frame.index} ${JSON.stringify(frame.delta)}`;
    if (frame.type === 'entry_commit') return `commit ${frame.index}`;
    if (frame.type === 'entry_skip') return `skip ${frame.index}`;
    if (frame.type === 'error') return `error ${frame.code}`;
    if (frame.type === 'pong') return `pong ${frame.timestamp}`;
    return frame.type;
  });

const text = (value: string): MessageChunk => ({type: 'text', text: value});
const STOP: MessageChunk = {type: 'stop', stopReason: 'end_turn'};
const SUPPRESS = {type: 'suppress_output'} as unknown as MessageChunk;

interface StreamScript {
  failWith?: Error;
  pauseAfter?: {chunks: number; until: Promise<void>};
}

const harness = (chunks: MessageChunk[], {failWith, pauseAfter}: StreamScript = {}) => {
  const {ws, sent} = recordingSocket();

  const stream = async function* (): AsyncGenerator<MessageChunk> {
    for (const [position, chunk] of chunks.entries()) {
      if (pauseAfter && position === pauseAfter.chunks) await pauseAfter.until;
      yield chunk;
    }
    if (failWith) throw failWith;
  };

  const processMessageStream = jest.fn(stream);
  const orchestrator = {processMessageStream} as unknown as ChatOrchestrator;
  const session: ChatSession = {sessionId: 's1', userId: 'u1', entries: []};

  const handle = createMessageHandler(orchestrator);

  return {
    session,
    processMessageStream,
    sent,
    frames: () => wire(sent),
    send: (raw: unknown = {type: 'user_message', content: 'hello'}, signal?: AbortSignal) =>
      handle(ws, session, raw, signal),
  };
};

describe('the websocket message handler', () => {
  describe('dispatch', () => {
    it('rejects an unparseable message and never starts a stream', async () => {
      const h = harness([]);

      await h.send({type: 'nonsense'});

      const {calls} = h.processMessageStream.mock;

      expect({frames: h.frames(), streams: calls.length}).toEqual({frames: ['error INVALID_MESSAGE'], streams: 0});
    });

    it('answers a ping with the timestamp it was given', async () => {
      const h = harness([]);

      await h.send({type: 'ping', timestamp: 1234});

      expect(h.frames()).toEqual(['pong 1234']);
    });
  });

  describe('a plain assistant reply', () => {
    it('sends the user entry, then the assistant entry, its delta, its commit and stream_end', async () => {
      const h = harness([text('hi there'), STOP]);

      await h.send();

      expect(h.frames()).toEqual([
        'upsert 0 user "hello"',
        'upsert 1 assistant ""',
        'delta 1 "hi there"',
        'commit 1',
        'stream_end',
      ]);
    });

    it('leaves the committed assistant entry in the session, no longer streaming', async () => {
      const h = harness([text('hi there'), STOP]);

      await h.send();

      const {entries} = h.session;

      expect(entries[1]).toMatchObject({role: 'assistant', content: 'hi there', isStreaming: false});
    });
  });

  describe('thinking segments', () => {
    it('commits the thinking entry before the assistant entry opens', async () => {
      const h = harness([text('<thinking>pondering</thinking>answer'), STOP]);

      await h.send();

      expect(h.frames()).toEqual([
        'upsert 0 user "hello"',
        'upsert 1 thinking ""',
        'delta 1 "pondering"',
        'commit 1',
        'upsert 2 assistant ""',
        'delta 2 "answer"',
        'commit 2',
        'stream_end',
      ]);
    });

    it('commits the thinking entry when text resumes, not when a tool entry appears', async () => {
      const h = harness([
        text('<thinking>I should look up the weather for Berlin.</thinking>'),
        {type: 'tool_use', toolCall: {id: 'c1', name: 'get_weather', input: {location: 'Berlin'}}} as MessageChunk,
        text('Berlin currently has '),
        text('a temperature of 18 degrees Celsius with clear skies.'),
        STOP,
      ]);

      await h.send();

      expect(h.frames()).toEqual([
        'upsert 0 user "hello"',
        'upsert 1 thinking ""',
        'delta 1 "I should look up the weather for Berlin."',
        'upsert 2 tool ""',
        'commit 1',
        'upsert 3 assistant ""',
        'delta 3 "Berlin currently has "',
        'delta 3 "a temperature of 18 degrees Celsius with clear skies."',
        'commit 3',
        'stream_end',
      ]);
    });
  });

  describe('tool chunks', () => {
    it('sends a tool entry for a tool call', async () => {
      const h = harness([{type: 'tool_use', toolCall: {id: 'c1', name: 'lookup', input: {q: 1}}}, STOP]);

      await h.send();

      expect(h.frames()).toEqual(['upsert 0 user "hello"', 'upsert 1 tool ""', 'stream_end']);
    });

    it('forwards a tool result to the client untouched', async () => {
      const forwarded = {type: 'entry_commit', index: 41} as OutgoingMessage;
      const h = harness([{type: 'tool_result', clientMessages: [forwarded]} as MessageChunk, STOP]);

      await h.send();

      expect(h.frames()).toEqual(['upsert 0 user "hello"', 'commit 41', 'stream_end']);
    });
  });

  describe('suppression', () => {
    it('blanks an assistant entry that was already sent', async () => {
      const h = harness([text('leaked'), STOP, SUPPRESS]);

      await h.send();

      expect(h.frames()).toEqual([
        'upsert 0 user "hello"',
        'upsert 1 assistant ""',
        'delta 1 "leaked"',
        'commit 1',
        'upsert 1 assistant ""',
        'stream_end',
      ]);
    });

    it('blanks a thinking entry already sent beside the answer, and no frame after suppression carries its text', async () => {
      const h = harness([text('<thinking>private</thinking>said'), STOP, SUPPRESS]);

      await h.send();

      const afterSuppression = h.sent.slice(h.frames().indexOf('commit 2') + 1);
      expect({frames: h.frames(), leaked: /private|said/.test(JSON.stringify(afterSuppression))}).toEqual({
        frames: [
          'upsert 0 user "hello"',
          'upsert 1 thinking ""',
          'delta 1 "private"',
          'commit 1',
          'upsert 2 assistant ""',
          'delta 2 "said"',
          'commit 2',
          'upsert 1 thinking ""',
          'upsert 2 assistant ""',
          'stream_end',
        ],
        leaked: false,
      });
    });

    it('skips rather than upserts a segment opened after suppression', async () => {
      const h = harness([SUPPRESS, text('hidden'), STOP]);

      await h.send();

      expect(h.frames()).toEqual(['upsert 0 user "hello"', 'skip 1', 'stream_end']);
    });

    it('still records a suppressed reply in the session, so history keeps it', async () => {
      const h = harness([SUPPRESS, text('hidden'), STOP]);

      await h.send();

      const {entries} = h.session;

      expect(entries[1]).toMatchObject({role: 'assistant', content: 'hidden', isStreaming: false});
    });

    it('does not resurrect an entry the client only ever saw skipped', async () => {
      const h = harness([SUPPRESS, text('hidden'), STOP, SUPPRESS]);

      await h.send();

      expect(h.frames()).toEqual(['upsert 0 user "hello"', 'skip 1', 'stream_end']);
    });

    it('blanks each sent entry once, so a second suppression repeats nothing', async () => {
      const h = harness([text('leaked'), STOP, SUPPRESS, SUPPRESS]);

      await h.send();

      expect(h.frames().filter(frame => frame === 'upsert 1 assistant ""')).toHaveLength(2);
    });

    it('marks a sent assistant entry it blanked as suppressed in the session, keeping its text', async () => {
      const h = harness([text('leaked'), STOP, SUPPRESS]);

      await h.send();

      const [, answer] = h.session.entries;
      expect(answer).toMatchObject({role: 'assistant', content: 'leaked', suppressed: true});
    });

    it('marks a segment opened after suppression as suppressed in the session', async () => {
      const h = harness([SUPPRESS, text('hidden'), STOP]);

      await h.send();

      const [, answer] = h.session.entries;
      expect(answer).toMatchObject({role: 'assistant', content: 'hidden', suppressed: true});
    });

    it('marks a blanked thinking entry suppressed beside the blanked answer, keeping both texts', async () => {
      const h = harness([text('<thinking>private</thinking>said'), STOP, SUPPRESS]);

      await h.send();

      const [, thinking, answer] = h.session.entries;
      expect({thinking, answer}).toMatchObject({
        thinking: {role: 'thinking', content: 'private', suppressed: true},
        answer: {role: 'assistant', content: 'said', suppressed: true},
      });
    });

    it('commits and retracts an answer still open when suppression begins, and skips what follows as a new entry', async () => {
      const h = harness([text('before'), SUPPRESS, text(' after'), STOP]);

      await h.send();

      const [, answer, after] = h.session.entries;
      expect({frames: h.frames(), answer, after}).toMatchObject({
        frames: [
          'upsert 0 user "hello"',
          'upsert 1 assistant ""',
          'delta 1 "before"',
          'commit 1',
          'upsert 1 assistant ""',
          'skip 2',
          'stream_end',
        ],
        answer: {role: 'assistant', content: 'before', isStreaming: false, suppressed: true},
        after: {role: 'assistant', content: ' after', suppressed: true},
      });
    });

    it('commits and retracts a thought still open when suppression begins, and skips what follows as a new entry', async () => {
      const h = harness([text('<thinking>early'), SUPPRESS, text(' later</thinking>'), STOP]);

      await h.send();

      const [, thought, after] = h.session.entries;
      expect({frames: h.frames(), thought, after}).toMatchObject({
        frames: [
          'upsert 0 user "hello"',
          'upsert 1 thinking ""',
          'delta 1 "early"',
          'commit 1',
          'upsert 1 thinking ""',
          'skip 2',
          'stream_end',
        ],
        thought: {role: 'thinking', content: 'early', isStreaming: false, suppressed: true},
        after: {role: 'thinking', content: ' later', suppressed: true},
      });
    });

    it('skips a thinking entry opened after suppression rather than blanking it', async () => {
      const h = harness([SUPPRESS, text('<thinking>hidden</thinking>'), STOP]);

      await h.send();

      expect(h.frames()).toEqual(['upsert 0 user "hello"', 'skip 1', 'stream_end']);
    });

    it('still sends a tool entry opened under suppression as an entry_upsert carrying its toolName and toolInput', async () => {
      const h = harness([SUPPRESS, {type: 'tool_use', toolCall: {id: 'c1', name: 'lookup', input: {q: 1}}}, STOP]);

      await h.send();

      expect({frames: h.frames(), tool: h.sent[1]}).toMatchObject({
        frames: ['upsert 0 user "hello"', 'upsert 1 tool ""', 'stream_end'],
        tool: {type: 'entry_upsert', index: 1, entry: {role: 'tool', toolName: 'lookup', toolInput: {q: 1}}},
      });
    });

    describe('the blanking log line', () => {
      const lines: Array<{level: string; category: string; message: string; fields?: Record<string, unknown>}> = [];
      const into = (level: string) => (category: string, message: string, fields?: Record<string, unknown>) =>
        void lines.push({level, category, message, fields});

      beforeEach(() => {
        lines.length = 0;
        setLogger({debug: into('debug'), info: into('info'), warn: into('warn'), error: into('error')});
      });
      afterEach(() => setLogger());

      it('lists thinking index 1 and assistant index 2 at suppression, and no line carries their text', async () => {
        await harness([text('<thinking>private</thinking>said'), STOP, SUPPRESS]).send();

        expect({
          blanking: lines.filter(line => line.message === 'suppression activated'),
          leaked: /private|said|hello/.test(JSON.stringify(lines)),
        }).toEqual({
          blanking: [
            {level: 'info', category: 'stream', message: 'suppression activated', fields: {blankingEntries: [1, 2]}},
          ],
          leaked: false,
        });
      });
    });
  });

  describe('failures', () => {
    it('tells the client to retry when the provider is rate limited', async () => {
      // eslint-disable-next-line re-lint/no-flag-params -- AIError's retryable flag; see adrs/ADR-006-lint-suppressions.md
      const h = harness([], {failWith: new AIError('slow down', 'RATE_LIMITED', true)});

      await h.send();

      expect(h.frames()).toEqual(['upsert 0 user "hello"', 'error RATE_LIMITED', 'stream_end']);
    });

    it('reports any other failure as a server error', async () => {
      const h = harness([], {failWith: new Error('boom')});

      await h.send();

      expect(h.frames()).toEqual(['upsert 0 user "hello"', 'error SERVER_ERROR', 'stream_end']);
    });
  });

  describe('the terminal frame', () => {
    it('ends a provider failure mid-stream with error then stream_end, stream_end last', async () => {
      const h = harness([text('Half an ans')], {failWith: new Error('provider dropped')});

      await h.send();

      expect(h.frames()).toEqual([
        'upsert 0 user "hello"',
        'upsert 1 assistant ""',
        'delta 1 "Half an ans"',
        'upsert 1 assistant "Half an ans"',
        'commit 1',
        'error SERVER_ERROR',
        'stream_end',
      ]);
    });

    const invalidRun = async (content: string) => {
      const h = harness([]);
      await h.send({type: 'user_message', content});
      const {calls} = h.processMessageStream.mock;
      return {frames: h.frames(), streams: calls.length};
    };
    const REFUSED = {frames: ['error INVALID_MESSAGE', 'stream_end'], streams: 0};

    it('answers an empty user_message with INVALID_MESSAGE then stream_end', async () => {
      expect(await invalidRun('')).toEqual(REFUSED);
    });

    it('answers a blank user_message with INVALID_MESSAGE then stream_end', async () => {
      expect(await invalidRun('   ')).toEqual(REFUSED);
    });

    it('answers an over-length user_message with INVALID_MESSAGE then stream_end', async () => {
      expect(await invalidRun('x'.repeat(10_001))).toEqual(REFUSED);
    });

    it('answers a malformed ping with INVALID_MESSAGE and no stream_end', async () => {
      const h = harness([]);

      await h.send({type: 'ping', timestamp: 'soon'});

      expect(h.frames()).toEqual(['error INVALID_MESSAGE']);
    });

    it('keeps one stream_end, last, when a malformed ping lands mid-run', async () => {
      const gate = deferred();
      const h = harness([text('first '), text('second'), STOP], {pauseAfter: {chunks: 1, until: gate.until}});

      const run = h.send();
      await new Promise(resolve => setImmediate(resolve));
      await h.send({type: 'ping', timestamp: 'soon'});
      gate.release();
      await run;

      expect(h.frames()).toEqual([
        'upsert 0 user "hello"',
        'upsert 1 assistant ""',
        'delta 1 "first "',
        'error INVALID_MESSAGE',
        'delta 1 "second"',
        'commit 1',
        'stream_end',
      ]);
    });

    it('sends one stream_end for a three-round tool conversation', async () => {
      const call = (id: string): MessageChunk => ({type: 'tool_use', toolCall: {id, name: 'lookup', input: {id}}});
      const h = harness([call('c1'), call('c2'), call('c3'), text('Done'), STOP]);

      await h.send();

      const frames = h.frames();
      expect({ends: frames.filter(frame => frame === 'stream_end').length, last: frames.at(-1)}).toEqual({
        ends: 1,
        last: 'stream_end',
      });
    });
  });

  describe('open entries on every terminal path', () => {
    const stillStreaming = ({entries}: ChatSession): number =>
      entries.filter(entry => 'isStreaming' in entry && entry.isStreaming).length;
    const DROPPED = new Error('provider dropped');

    it('commits a partial answer as streamed, before the error, when the provider throws', async () => {
      const h = harness([text('partial answer')], {failWith: DROPPED});

      await h.send();

      const [, answer] = h.session.entries;
      expect({frames: h.frames(), open: stillStreaming(h.session), answer}).toMatchObject({
        frames: [
          'upsert 0 user "hello"',
          'upsert 1 assistant ""',
          'delta 1 "partial answer"',
          'upsert 1 assistant "partial answer"',
          'commit 1',
          'error SERVER_ERROR',
          'stream_end',
        ],
        open: 0,
        answer: {role: 'assistant', content: 'partial answer', isStreaming: false},
      });
    });

    it('commits an open thinking entry too when the provider throws mid-thought', async () => {
      const h = harness([text('<thinking>half a thou')], {failWith: DROPPED});

      await h.send();

      expect({
        commits: h.frames().filter(frame => frame.startsWith('commit')),
        open: stillStreaming(h.session),
      }).toEqual({
        commits: ['commit 1'],
        open: 0,
      });
    });

    it('commits the answer, flagged truncated, when a round ends on a tool call with no stop chunk', async () => {
      const lookup: MessageChunk = {type: 'tool_use', toolCall: {id: 'c1', name: 'lookup', input: {}}};
      const h = harness([text('Let me check'), lookup]);

      await h.send();

      const [, answer] = h.session.entries;
      expect({last: h.frames().slice(-2), open: stillStreaming(h.session), answer}).toMatchObject({
        last: ['commit 1', 'stream_end'],
        open: 0,
        answer: {role: 'assistant', content: 'Let me check', truncated: true},
      });
    });

    it('sends one commit per opened entry when the turn ends on a stop chunk', async () => {
      const h = harness([text('<thinking>pondering</thinking>answer'), STOP]);

      await h.send();

      expect(h.frames().filter(frame => frame.startsWith('commit'))).toEqual(['commit 1', 'commit 2']);
    });

    it('records the open entries under suppression without sending a commit when the provider throws', async () => {
      const h = harness([SUPPRESS, text('hidden')], {failWith: DROPPED});

      await h.send();

      expect({frames: h.frames(), open: stillStreaming(h.session)}).toEqual({
        frames: ['upsert 0 user "hello"', 'skip 1', 'error SERVER_ERROR', 'stream_end'],
        open: 0,
      });
    });
  });

  describe('an entry cut short', () => {
    const DROPPED = new Error('provider dropped');
    const upsertsOf = (sent: OutgoingMessage[], index: number) =>
      sent.flatMap(frame => (frame.type === 'entry_upsert' && frame.index === index ? [frame.entry] : []));

    it('flags a partial answer truncated in the session and re-sends it with the flag before its commit', async () => {
      const h = harness([text('partial answer')], {failWith: DROPPED});

      await h.send();

      const [, stored] = h.session.entries;
      const resent = upsertsOf(h.sent, 1).at(-1);
      const frames = h.frames();
      expect({
        stored,
        resent,
        resentBeforeCommit: frames.lastIndexOf('upsert 1 assistant "partial answer"') < frames.indexOf('commit 1'),
      }).toMatchObject({
        stored: {role: 'assistant', content: 'partial answer', isStreaming: false, truncated: true},
        resent: {role: 'assistant', content: 'partial answer', truncated: true},
        resentBeforeCommit: true,
      });
    });

    it('flags an open thinking entry truncated when the provider throws mid-thought', async () => {
      const h = harness([text('<thinking>half a thou')], {failWith: DROPPED});

      await h.send();

      const [, thought] = h.session.entries;
      expect(thought).toMatchObject({role: 'thinking', isStreaming: false, truncated: true});
    });

    it('leaves an entry committed on a stop chunk without the flag and sends it once', async () => {
      const h = harness([text('All done.'), STOP]);

      await h.send();

      const [, answer] = h.session.entries;
      expect({flagged: 'truncated' in answer, upserts: upsertsOf(h.sent, 1).length}).toEqual({
        flagged: false,
        upserts: 1,
      });
    });

    it('flags a suppressed entry that a throw cut short in the session but never re-sends it', async () => {
      const h = harness([SUPPRESS, text('hidden')], {failWith: DROPPED});

      await h.send();

      const [, hidden] = h.session.entries;
      expect({hidden, upserts: upsertsOf(h.sent, 1).length}).toMatchObject({
        hidden: {content: 'hidden', truncated: true},
        upserts: 0,
      });
    });

    it('keeps the text the thinking-tag parser still held when a throw cuts the answer short', async () => {
      const h = harness([text('Half <thi')], {failWith: DROPPED});

      await h.send();

      const [, stored] = h.session.entries;
      expect({stored, resent: upsertsOf(h.sent, 1).at(-1)}).toMatchObject({
        stored: {content: 'Half <thi', truncated: true},
        resent: {content: 'Half <thi', truncated: true},
      });
    });

    it('keeps the held text in a suppressed entry too, flagged, without sending any of it', async () => {
      const h = harness([SUPPRESS, text('Half <thi')], {failWith: DROPPED});

      await h.send();

      const [, hidden] = h.session.entries;
      expect({hidden, toClient: h.frames().filter(frame => /^\w+ 1( |$)/.test(frame))}).toMatchObject({
        hidden: {content: 'Half <thi', truncated: true, isStreaming: false},
        toClient: ['skip 1'],
      });
    });
  });

  describe('an exhausted tool budget', () => {
    const SENTENCE = 'A colleague will follow up on this.';
    const LOOKUP: MessageChunk = {type: 'tool_use', toolCall: {id: 'c1', name: 'lookup', input: {}}};
    const TOOL_STOP: MessageChunk = {type: 'stop', stopReason: 'tool_use'};
    const BUDGET_STOP: MessageChunk = {type: 'stop', stopReason: TOOL_BUDGET_EXHAUSTED};

    it("renders the hook's sentence as its own committed entry, then stream_end, with no error", async () => {
      const h = harness([LOOKUP, TOOL_STOP, text(SENTENCE), BUDGET_STOP]);

      await h.send();

      const frames = h.frames();
      expect({tail: frames.slice(-4), errors: frames.filter(frame => frame.startsWith('error'))}).toEqual({
        tail: ['upsert 2 assistant ""', `delta 2 ${JSON.stringify(SENTENCE)}`, 'commit 2', 'stream_end'],
        errors: [],
      });
    });

    it('writes the sentence into the session but only skips it on the wire under suppression', async () => {
      const h = harness([LOOKUP, TOOL_STOP, SUPPRESS, text(SENTENCE), BUDGET_STOP]);

      await h.send();

      const frames = h.frames();
      const [, , stored] = h.session.entries;
      expect({
        skipped: frames.includes('skip 2'),
        deltas: frames.filter(frame => frame.startsWith('delta 2')),
        stored,
      }).toMatchObject({skipped: true, deltas: [], stored: {role: 'assistant', content: SENTENCE}});
    });

    it('sends no frame for the synthetic stop when no hook wrote a sentence, so the run ends as it did without one', async () => {
      const exhausted = harness([LOOKUP, TOOL_STOP, BUDGET_STOP]);
      const withoutIt = harness([LOOKUP, TOOL_STOP]);

      await exhausted.send();
      await withoutIt.send();

      const frames = exhausted.frames();
      expect({frames, last: frames.at(-1)}).toEqual({frames: withoutIt.frames(), last: 'stream_end'});
    });
  });
});

const userMessage = (content: string) => ({type: 'user_message', content});
const afterPendingWork = () => new Promise(resolve => setImmediate(resolve));

// Each run answers with its own number and then waits at its gate, so a test decides when it ends.
const gated = (runs: number) => {
  const socket = recordingSocket();
  const {ws, sent} = socket;
  const gates = Array.from({length: runs}, () => deferred());
  const handed: SessionEntry[][] = [];
  const processMessageStream = async function* (session: ChatSession): AsyncGenerator<MessageChunk> {
    const run = handed.length;
    handed.push(structuredClone(session.entries));
    yield text(`answer ${run}`);
    await gates[run].until;
    yield STOP;
  };
  const session: ChatSession = {sessionId: 's1', userId: 'u1', entries: []};
  const handle = createMessageHandler({processMessageStream} as unknown as ChatOrchestrator);

  return {
    session,
    handed,
    release: (run: number) => gates[run].release(),
    close: socket.close,
    frames: () => wire(sent),
    send: (raw: unknown) => handle(ws, session, raw),
  };
};

describe('one message at a time per session', () => {
  it('answers a second user_message only after the first has sent its stream_end, in the order they arrived', async () => {
    const h = gated(2);
    const first = h.send(userMessage('A'));
    const second = h.send(userMessage('B'));
    await afterPendingWork();
    h.release(0);
    await first;
    h.release(1);
    await second;

    const {entries} = h.session;
    expect({
      entries: entries.map(entry => `${entry.role} ${'content' in entry ? entry.content : ''}`),
      frames: h.frames(),
    }).toEqual({
      entries: ['user A', 'assistant answer 0', 'user B', 'assistant answer 1'],
      frames: [
        'upsert 0 user "A"',
        'upsert 1 assistant ""',
        'delta 1 "answer 0"',
        'commit 1',
        'stream_end',
        'upsert 2 user "B"',
        'upsert 3 assistant ""',
        'delta 3 "answer 1"',
        'commit 3',
        'stream_end',
      ],
    });
  });

  it('hands the second run a history whose first answer is finished, never one still streaming', async () => {
    const h = gated(2);
    const first = h.send(userMessage('A'));
    await afterPendingWork();
    const second = h.send(userMessage('B'));
    await afterPendingWork();
    h.release(0);
    await first;
    h.release(1);
    await second;

    expect(h.handed[1]).toEqual([
      {role: 'user', content: 'A', timestamp: expect.any(String)},
      {role: 'assistant', content: 'answer 0', timestamp: expect.any(String), isStreaming: false},
      {role: 'user', content: 'B', timestamp: expect.any(String)},
    ]);
  });

  it('answers a ping at once while a run is pending', async () => {
    const h = gated(1);
    const run = h.send(userMessage('A'));
    await afterPendingWork();
    void h.send({type: 'ping', timestamp: 7});
    await afterPendingWork();
    const beforeTheRunEnds = h.frames();
    h.release(0);
    await run;

    expect(beforeTheRunEnds).toEqual(['upsert 0 user "A"', 'upsert 1 assistant ""', 'delta 1 "answer 0"', 'pong 7']);
  });

  it('answers an invalid ping at once but an invalid user_message in turn, after the run in progress', async () => {
    const h = gated(1);
    const sends = [h.send(userMessage('A'))];
    await afterPendingWork();
    sends.push(h.send({type: 'ping'}), h.send(userMessage('')));
    await afterPendingWork();
    const beforeTheRunEnds = h.frames();
    h.release(0);
    await Promise.all(sends);

    expect({beforeTheRunEnds, after: h.frames().slice(beforeTheRunEnds.length)}).toEqual({
      beforeTheRunEnds: ['upsert 0 user "A"', 'upsert 1 assistant ""', 'delta 1 "answer 0"', 'error INVALID_MESSAGE'],
      after: ['commit 1', 'stream_end', 'error INVALID_MESSAGE', 'stream_end'],
    });
  });

  it('queues three messages sent in one tick before the handler returns, and answers them in that order', async () => {
    const queued = jest.spyOn(PerSessionLock.prototype, 'run');
    const h = gated(3);
    const sends = ['A', 'B', 'C'].map(content => h.send(userMessage(content)));
    const {calls} = queued.mock;
    const queuedBeforeAnyAwait = calls.length;
    for (const run of [0, 1, 2]) h.release(run);
    await Promise.all(sends);
    queued.mockRestore();

    const {entries} = h.session;
    expect({
      queuedBeforeAnyAwait,
      asked: entries.filter(entry => entry.role === 'user').map(entry => ('content' in entry ? entry.content : '')),
    }).toEqual({queuedBeforeAnyAwait: 3, asked: ['A', 'B', 'C']});
  });

  it('drops a queued message whose socket closed before its turn, without asking the model or recording it', async () => {
    const h = gated(2);
    const sends = [h.send(userMessage('A')), h.send(userMessage('B'))];
    await afterPendingWork();
    h.close();
    h.release(0);
    await Promise.all(sends);

    const {entries} = h.session;
    expect({
      asked: h.handed.length,
      entries: entries.map(entry => `${entry.role} ${'content' in entry ? entry.content : ''}`),
    }).toEqual({asked: 1, entries: ['user A', 'assistant answer 0']});
  });
});

describe('a turn whose socket closes', () => {
  it('abandons the turn mid-stream with no error and no stream_end, committing the cut-off answer as it stood', async () => {
    const gate = deferred();
    const h = harness([text('Hal'), text('lo there'), STOP], {pauseAfter: {chunks: 1, until: gate.until}});
    const connection = new AbortController();
    const turn = h.send(undefined, connection.signal);
    await afterPendingWork();
    const beforeClose = h.frames().length;
    connection.abort();
    gate.release();
    await turn;

    const [, answer] = h.session.entries;
    expect({afterClose: h.frames().slice(beforeClose), answer}).toEqual({
      afterClose: ['upsert 1 assistant "Hal"', 'commit 1'],
      answer: {role: 'assistant', content: 'Hal', timestamp: expect.any(String), isStreaming: false, truncated: true},
    });
  });

  it('drops a turn whose connection signal is already aborted: records nothing, asks nothing, sends nothing', async () => {
    const h = harness([text('hi'), STOP]);

    await h.send(undefined, AbortSignal.abort());

    const {calls} = h.processMessageStream.mock;
    expect({entries: h.session.entries, asked: calls.length, frames: h.frames()}).toEqual({
      entries: [],
      asked: 0,
      frames: [],
    });
  });

  it('hands the run its connection signal', async () => {
    const handed: Array<AbortSignal | undefined> = [];
    const orchestrator = {
      async *processMessageStream(
        _session: ChatSession,
        options?: {signal?: AbortSignal}
      ): AsyncGenerator<MessageChunk> {
        handed.push(options?.signal);
        yield STOP;
      },
    } as unknown as ChatOrchestrator;
    const ws = {send: () => undefined} as unknown as WebSocket;
    const session: ChatSession = {sessionId: 's1', userId: 'u1', entries: []};
    const connection = new AbortController();

    await createMessageHandler(orchestrator)(ws, session, {type: 'user_message', content: 'hello'}, connection.signal);

    expect({runs: handed.length, same: handed[0] === connection.signal}).toEqual({runs: 1, same: true});
  });

  it('answers a ping whose connection signal is aborted', async () => {
    const h = harness([]);

    await h.send({type: 'ping', timestamp: 9}, AbortSignal.abort());

    expect(h.frames()).toEqual(['pong 9']);
  });
});

describe('a tool call that fails', () => {
  it('completes a turn whose tool name the model invented: its answer streams, then stream_end, with no error frame', async () => {
    const frames = await turnOver({id: 'a', name: 'get_wether', input: {}}, new ToolRegistry());

    expect(outcomeOf(frames)).toEqual({answered: true, last: 'stream_end', errors: []});
  });

  it('completes a turn whose tool executor threw: its answer streams, then stream_end, with no error frame', async () => {
    const registry = new ToolRegistry();
    registry.register({name: 'lookup', description: 'Looks it up.', inputSchema: {type: 'object'}}, async () => {
      throw new Error('upstream down');
    });

    const frames = await turnOver({id: 'b', name: 'lookup', input: {}}, registry);

    expect(outcomeOf(frames)).toEqual({answered: true, last: 'stream_end', errors: []});
  });
});

// One real turn through the handler: the model asks for `call` and, handed its result, answers.
async function turnOver(call: ToolCall, registry: ToolRegistry): Promise<string[]> {
  let requests = 0;
  const provider: AIProvider = {
    async *sendMessage(): AsyncGenerator<MessageChunk> {
      requests++;
      const asks: MessageChunk[] = [
        {type: 'tool_use', toolCall: call},
        {type: 'stop', stopReason: 'tool_use'},
      ];
      yield* requests === 1 ? asks : [text('all done'), STOP];
    },
    async generateStructured<T>(): Promise<T> {
      return {} as T;
    },
  };
  const {ws, sent} = recordingSocket();
  const orchestrator = createChatOrchestrator(provider, new PromptBuilder({identity: 'Failure test.'}), registry);
  const session: ChatSession = {sessionId: 's1', userId: 'u1', entries: []};

  await createMessageHandler(orchestrator)(ws, session, userMessage('hello'));
  return wire(sent);
}

// What the client saw of the turn: whether the answer streamed, the last frame, and any error frames.
function outcomeOf(frames: string[]): {answered: boolean; last: string | undefined; errors: string[]} {
  return {
    answered: frames.some(frame => frame.startsWith('delta') && frame.endsWith(JSON.stringify('all done'))),
    last: frames.at(-1),
    errors: frames.filter(frame => frame.startsWith('error')),
  };
}

describe('the websocket error frame, from the one AIError table', () => {
  const errorFramesFor = async (failWith: Error) => {
    const h = harness([], {failWith});
    await h.send();
    return h.sent.filter(frame => frame.type === 'error');
  };

  it('sends SERVICE_UNAVAILABLE and TIMEOUT error frames with their fixed sentences', async () => {
    const frames = [
      ...(await errorFramesFor(new AIError('x', 'SERVICE_UNAVAILABLE'))),
      ...(await errorFramesFor(new AIError('x', 'TIMEOUT'))),
    ];

    expect(frames).toEqual([
      {type: 'error', code: 'SERVICE_UNAVAILABLE', message: 'AI service temporarily unavailable'},
      {type: 'error', code: 'TIMEOUT', message: 'AI service timed out'},
    ]);
  });

  it('still sends RATE_LIMITED byte-identically, and SERVER_ERROR only for a throw that is no AIError', async () => {
    const frames = [
      ...(await errorFramesFor(new AIError('slow down', 'RATE_LIMITED'))),
      ...(await errorFramesFor(new Error('boom'))),
    ];

    expect(frames).toEqual([
      {type: 'error', code: 'RATE_LIMITED', message: 'AI service is busy, please try again'},
      {type: 'error', code: 'SERVER_ERROR', message: 'Failed to process message'},
    ]);
  });

  it('keeps the AIError message secret-detail-77 out of every frame it sends', async () => {
    const h = harness([], {failWith: new AIError('secret-detail-77', 'BEDROCK_ERROR')});

    await h.send();

    expect({
      error: h.sent.find(frame => frame.type === 'error'),
      leaked: JSON.stringify(h.sent).includes('secret-detail-77'),
    }).toEqual({
      error: {type: 'error', code: 'UPSTREAM_ERROR', message: 'AI service temporarily unavailable'},
      leaked: false,
    });
  });

  it('ends a SERVICE_UNAVAILABLE turn with the same terminal frames as an engine defect', async () => {
    const provider = harness([], {failWith: new AIError('x', 'SERVICE_UNAVAILABLE')});
    const defect = harness([], {failWith: new Error('boom')});

    await provider.send();
    await defect.send();

    expect({provider: provider.frames(), defect: defect.frames()}).toEqual({
      provider: ['upsert 0 user "hello"', 'error SERVICE_UNAVAILABLE', 'stream_end'],
      defect: ['upsert 0 user "hello"', 'error SERVER_ERROR', 'stream_end'],
    });
  });

  it('sends no entry_upsert after the tool entry when the assistant response is suppressed', async () => {
    const h = harness([
      {type: 'tool_use', toolCall: {id: 'c1', name: 'lookup', input: {q: 1}}},
      {type: 'stop', stopReason: 'tool_use'},
      SUPPRESS,
      text('hidden follow-up'),
      STOP,
    ]);

    await h.send();

    const toolPosition = h.frames().indexOf('upsert 1 tool ""');
    const afterTool = h.sent.slice(toolPosition + 1);
    expect({
      frames: h.frames(),
      upsertsAfterTool: afterTool.filter(frame => frame.type === 'entry_upsert'),
    }).toEqual({
      frames: ['upsert 0 user "hello"', 'upsert 1 tool ""', 'skip 2', 'stream_end'],
      upsertsAfterTool: [],
    });
  });
});
