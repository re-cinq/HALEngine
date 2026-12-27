import {MongoSessionStore} from './mongoSessionStore.js';
import {mongoCollection} from './mongoTestSupport.js';
import type {ChatSession} from '../../../types/session.js';

// specs/hal-engine-conversation-list/spec.md#a-stored-title

const SENT_AT = '2026-01-01T00:00:00.000Z';

describe('MongoSessionStore title durability', () => {
  const collectionFor = mongoCollection();

  it('a title written by setTitle survives a subsequent save', async () => {
    const writer = new MongoSessionStore({collection: collectionFor()});
    const titler = new MongoSessionStore({collection: collectionFor()});
    const plainSession = (await writer.create('s1', 'u1')) as ChatSession;
    const editedSession = (await writer.create('s2', 'u1')) as ChatSession;

    await titler.setTitle('s1', 'Surviving Title');
    await writer.setTitle('s2', 'Stored Title');
    editedSession.title = 'Conflicting Local Title';
    plainSession.entries.push({role: 'user', content: 'hello', timestamp: SENT_AT});
    editedSession.entries.push({role: 'user', content: 'world', timestamp: SENT_AT});
    await writer.save(plainSession);
    await writer.save(editedSession);

    const reader = new MongoSessionStore({collection: collectionFor()});
    const savedPlain = await reader.get('s1');
    const savedEdited = await reader.get('s2');
    expect({
      localPlainTitle: plainSession.title,
      s1: {title: savedPlain?.title, entries: savedPlain?.entries},
      s2: {title: savedEdited?.title, entries: savedEdited?.entries},
    }).toEqual({
      localPlainTitle: undefined,
      s1: {title: 'Surviving Title', entries: [{role: 'user', content: 'hello', timestamp: SENT_AT}]},
      s2: {title: 'Stored Title', entries: [{role: 'user', content: 'world', timestamp: SENT_AT}]},
    });
  });

  it('is erased together with its conversation by eraseConversation', async () => {
    const store = new MongoSessionStore({collection: collectionFor()});
    const reader = new MongoSessionStore({collection: collectionFor()});
    await store.create('s1', 'u1');
    await store.setTitle('s1', 'Doomed Title');
    await store.eraseConversation('s1');
    expect(await reader.get('s1')).toBeUndefined();
  });

  it('is erased together with its conversation by eraseOlderThan', async () => {
    const store = new MongoSessionStore({collection: collectionFor()});
    await store.create('s1', 'u1');
    await store.setTitle('s1', 'Aged Title');
    const removed = await store.eraseOlderThan(new Date('2999-01-01T00:00:00.000Z'));
    expect({removed, held: await collectionFor().countDocuments()}).toEqual({removed: 1, held: 0});
  });

  it('is erased together with its conversation by eraseAll', async () => {
    const store = new MongoSessionStore({collection: collectionFor()});
    await store.create('s1', 'u1');
    await store.setTitle('s1', 'Wiped Title');
    const removed = await store.eraseAll();
    expect({removed, held: await collectionFor().countDocuments()}).toEqual({removed: 1, held: 0});
  });

  it('is erased together with its conversation by delete', async () => {
    const store = new MongoSessionStore({collection: collectionFor()});
    await store.create('s1', 'u1');
    await store.setTitle('s1', 'Deleted Title');
    const deleted = await store.delete('s1');
    expect({deleted, reread: await store.get('s1'), listed: await store.listFor('u1')}).toEqual({
      deleted: true,
      reread: undefined,
      listed: [],
    });
  });

  it('is erased together with its conversation by evict', async () => {
    const store = new MongoSessionStore({collection: collectionFor()});
    await store.create('s1', 'u1');
    await store.setTitle('s1', 'Evicted Title');
    const evicted = await store.evict('s1');
    expect({evicted, held: await collectionFor().countDocuments(), reread: await store.get('s1')}).toEqual({
      evicted: true,
      held: 0,
      reread: undefined,
    });
  });

  it('reaches the database even when no cached session is held', async () => {
    const creator = new MongoSessionStore({collection: collectionFor()});
    const titler = new MongoSessionStore({collection: collectionFor()});
    const reader = new MongoSessionStore({collection: collectionFor()});
    await creator.create('s1', 'u1');
    await titler.setTitle('s1', 'Cold Cache Title');
    expect(((await reader.get('s1')) as ChatSession | undefined)?.title).toBe('Cold Cache Title');
  });

  it('creates no document when setting a title on a session id the store does not hold', async () => {
    const store = new MongoSessionStore({collection: collectionFor()});
    await store.setTitle('missing', 'Ghost Title');
    expect({
      session: await store.get('missing'),
      held: await collectionFor().countDocuments(),
    }).toEqual({session: undefined, held: 0});
  });

  it('updates the cached session in place so the same store instance sees the title on get', async () => {
    const store = new MongoSessionStore({collection: collectionFor()});
    const session = (await store.create('s1', 'u1')) as ChatSession;

    await store.setTitle('s1', 'Cached Title');
    const fetched = await store.get('s1');

    expect({
      onSession: session.title,
      fromGet: fetched?.title,
      sameReference: fetched === session,
    }).toEqual({
      onSession: 'Cached Title',
      fromGet: 'Cached Title',
      sameReference: true,
    });
  });

  it('evicts an aged-out cached session without mutating it while still writing the title to the database', async () => {
    let clock = Date.parse(SENT_AT);
    const store = new MongoSessionStore({collection: collectionFor(), maxAgeMs: 1000, now: () => new Date(clock)});
    const cached = (await store.create('s1', 'u1')) as ChatSession;
    clock += 1001;

    await store.setTitle('s1', 'Written After Expiry');
    // Stepping the clock back makes any surviving cache entry read as fresh, so only eviction during setTitle explains a reload.
    clock = Date.parse(SENT_AT) + 500;
    const reloaded = await store.get('s1');

    expect({
      staleTitle: cached.title,
      evictedFromCache: reloaded !== cached,
      storedTitle: reloaded?.title,
    }).toEqual({
      staleTitle: undefined,
      evictedFromCache: true,
      storedTitle: 'Written After Expiry',
    });
  });

  it('omits title on get and listFor when a stored document has an absent, null or non-string title field', async () => {
    const at = new Date(SENT_AT);
    const collection = collectionFor();
    await collection.insertMany([
      {
        _id: 'absent-title',
        userId: 'u1',
        entries: [],
        createdAt: at,
        updatedAt: at,
      },
      {
        _id: 'null-title',
        userId: 'u1',
        entries: [],
        title: null as unknown as string,
        createdAt: at,
        updatedAt: at,
      },
      {
        _id: 'numeric-title',
        userId: 'u1',
        entries: [],
        title: 12345 as unknown as string,
        createdAt: at,
        updatedAt: at,
      },
    ]);
    const store = new MongoSessionStore({collection});

    const absentSession = await store.get('absent-title');
    const nullSession = await store.get('null-title');
    const numericSession = await store.get('numeric-title');
    const summaries = await store.listFor('u1');

    expect({
      readIds: [absentSession?.sessionId, nullSession?.sessionId, numericSession?.sessionId],
      sessionsWithTitle: [absentSession, nullSession, numericSession].filter(
        session => session !== undefined && Object.hasOwn(session, 'title')
      ),
      listedIds: summaries.map(summary => summary.sessionId),
      summariesWithTitle: summaries.filter(summary => Object.hasOwn(summary, 'title')),
    }).toEqual({
      readIds: ['absent-title', 'null-title', 'numeric-title'],
      sessionsWithTitle: [],
      listedIds: ['numeric-title', 'null-title', 'absent-title'],
      summariesWithTitle: [],
    });
  });
});
