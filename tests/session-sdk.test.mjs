import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTestSession, loadSDK, mountTestSession } from './fixtures/session-sdk.mjs'

const [{ Context }, { buildSessionHeader }, { Session, SessionStore }] = await Promise.all([
  loadSDK('@deepseek-ai/cordis'), loadSDK('@deepseek-ai/dsh-session'), loadSDK('@deepseek-ai/dsh-session-store'),
])

test('detached fixture leaves an empty unseeded Session empty and marks nonempty replay', () => {
  const empty = createTestSession('empty', [])
  assert.ok(empty instanceof Session)
  assert.deepEqual(empty.snapshotEvents(), [])
  assert.deepEqual(createTestSession('omitted').snapshotEvents(), [])
  const event = empty.append('fixture/noop', { value: 1 })
  assert.equal(event.seq, 0)
  const replay = createTestSession('replay', [event])
  assert.equal(replay.firstLiveSeq, 1)
  assert.deepEqual(replay.snapshotEvents().map(({ seq, type, data }) => ({ seq, type, data })), [
    { seq: 0, type: 'fixture/noop', data: { value: 1 } },
    { seq: 1, type: 'session/end-seed', data: {} },
  ])
  assert.throws(() => createTestSession('invalid', [{ ...event, seq: 1 }]), /seed must be contiguous/)
})

test('an explicitly empty fork keeps its tagged inherited marker', () => {
  const header = buildSessionHeader('fork', { isSeeded: true, parentSession: 'parent' })
  const fork = createTestSession(header.id, [], header, 0)
  assert.equal(fork.inheritedEventCount, 0)
  assert.equal(fork.firstLifecycleSeq, 0)
  assert.deepEqual(fork.snapshotEvents().map(({ seq, type, data }) => ({ seq, type, data })), [
    { seq: 0, type: 'session/end-seed', data: { inherited: true } },
  ])
  assert.throws(() => createTestSession(header.id, undefined, header, 0), /requires an explicit constructor seed/)
})

test('mounted fixture uses the exact native Store lifecycle and detaches at teardown', async t => {
  const ctx = new Context(), store = new SessionStore(ctx), edges = []
  t.after(() => ctx.fiber.dispose())
  ctx.on('session/created', session => edges.push(['created', session]))
  ctx.on('session/event', (session, event) => edges.push(['event', session, event]))
  ctx.on('session/disposed', session => edges.push(['disposed', session]))
  const session = await mountTestSession(ctx, store, 'published', { cwd: '/fixture' })
  assert.ok(session instanceof Session)
  assert.equal(store.get(session.id), session)
  assert.equal(session.header.cwd, '/fixture')
  const event = session.append('fixture/noop', {})
  await ctx.fiber.dispose()
  assert.equal(store.get(session.id), undefined)
  assert.deepEqual(edges, [['created', session], ['event', session, event], ['disposed', session]])
  assert.throws(() => session.append('fixture/noop', {}), /cannot append outside a SessionStore/)
})
