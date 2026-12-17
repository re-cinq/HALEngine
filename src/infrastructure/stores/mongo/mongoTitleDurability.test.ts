import {MongoSessionStore} from './mongoSessionStore.js';
import {mongoCollection} from './mongoTestSupport.js';
import type {ChatSession} from '../../../types/session.js';

// specs/hal-engine-conversation-list/spec.md#a-stored-title

const SENT_AT = '2026-01-01T00:00:00.000Z';

describe('MongoSessionStore title durability', () => {
  const collectionFor = mongoCollection();

  it('a title written by setTitle survives a subsequent save', async () => {
    const store = new MongoSessionStore({collection: collectionFor()});
    const reader = new MongoSessionStore({collection: collectionFor()});
    const session = (await store.create('s1', 'u1')) as ChatSession;
    await store.setTitle('s1', 'Surviving Title');
    session.entries.push({role: 'user', content: 'hello', timestamp: SENT_AT});
    await store.save(session);
    expect(((await reader.get('s1')) as ChatSession | undefined)?.title).toBe('Surviving Title');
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

  it('omits title on get and listFor when a stored document holds a non-string title field', async () => {
    const at = new Date(SENT_AT);
    const collection = collectionFor();
    await collection.insertMany([
      {
        _id: 'numeric-title',
        userId: 'u1',
        entries: [],
        title: 12345 as unknown as string,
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
    ]);
    const store = new MongoSessionStore({collection});

    const numericSession = await store.get('numeric-title');
    const nullSession = await store.get('null-title');
    const summaries = await store.listFor('u1');

    expect({
      numericSessionHasTitle: Object.hasOwn(numericSession ?? {}, 'title'),
      nullSessionHasTitle: Object.hasOwn(nullSession ?? {}, 'title'),
      summariesWithTitle: summaries.filter(summary => Object.hasOwn(summary, 'title')),
      listedIds: summaries.map(summary => summary.sessionId),
    }).toEqual({
      numericSessionHasTitle: false,
      nullSessionHasTitle: false,
      summariesWithTitle: [],
      listedIds: ['numeric-title', 'null-title'],
    });
  });
});
