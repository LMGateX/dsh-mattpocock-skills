import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture, mountedFixture, loadSDK, caller, signal, policy, workflow, ticket } from './fixtures/runtime-host.mjs'

const { Session } = await loadSDK('@deepseek-ai/dsh-session')
const { createUserMessage } = await loadSDK('@deepseek-ai/dsh-llm')
async function ready(t, configure = () => {}, runtimeCreated) {
  const f = await mountedFixture(t, { futureNativeActivityKnown: true, runtimeCreated,
    configureBeforeMount(state) {
      state.root.session = Session.create(state.root.id, [], state.root.session.header)
      configure(state)
    },
  })
  await f.saveEnabledFixturePolicy(policy())
  return f
}
const propose = (f, control = signal(), messages = [], step = 1) => f.ctx.waterfall('agent/pre-step', {
  agent: f.root, messages, turn: 1, step, signal: control,
}, async () => ({ kind: 'enter', messages }))
const snapshots = decision => decision.messages.filter(message => message.source.kind === 'mattpocock-controls')
const body = message => message.content[0].text
// Deliberately wrap the Host's own prepended listener so we can observe a
// prepared snapshot before rejecting, rewriting or cancelling the native step.
function outerPreStep(t, f, listener) {
  t.after(f.ctx.on('agent/pre-step', listener, { prepend: true }))
}

// Public Cordis Host/Runtime seam plus the actual installed native Session surface.
// No private loop calls, native reflection, SDK writes, provider/model requests, or profile boot.
test('an outer pre-step rejection does not consume unchanged instrument state on retry', async t => {
  let reject = true, prepared
  const f = await ready(t)
  outerPreStep(t, f, async (_payload, next) => {
    const decision = await next()
    if (!reject) return decision
    prepared = snapshots(decision)[0]
    return { kind: 'reject' }
  })
  assert.equal((await propose(f)).kind, 'reject')
  assert.ok(prepared, 'the inner Host prepared a real snapshot before outer rejection')
  assert.deepEqual(f.root.session.deriveMessages(), [])
  reject = false
  assert.equal(snapshots(await propose(f)).length, 0, 'one admitted step installs one identical snapshot')
  const retry = snapshots(await propose(f, signal(), [], 2))
  assert.equal(retry.length, 1, 'unchanged state must retry at the next admitted step until it reaches the effective input')
  assert.equal(body(retry[0]), body(prepared))
  assert.notEqual(retry[0].id, prepared.id, 'a retry is a newly attributed native message')
})

test('confirmed append deduplicates unchanged state only on the actual native model surface', async t => {
  const f = await ready(t)
  const first = snapshots(await propose(f))
  assert.equal(first.length, 1)
  f.root.session.append('user/message', first[0], { surfaceOp: 'append' })
  assert.equal(f.root.session.deriveMessages()[0].id, first[0].id)
  assert.equal(snapshots(await propose(f)).length, 0, 'visible unchanged state is not appended every step')
})

test('a native tool batch leaves snapshot publication to the next admitted model step', async t => {
  const f = await ready(t)
  const { ToolStep } = await loadSDK('@deepseek-ai/dsh-tools/pipeline')
  const batch = await f.ctx.tools.execute({ agent: f.root, signal: signal(), toolStep: ToolStep.capture(f.ctx.tools, f.root),
    calls: [1, 2, 3].map(n => ({ type: 'tool-call', id: `batch-${n}`, name: 'mattpocock_controls', arguments: '{"request":{"action":"read"}}' })),
  })
  assert.equal(batch.results.length, 3)
  assert.ok(batch.results.every(row => !row.result.isError))
  assert.equal(batch.additionalContexts.filter(message => message.source.kind === 'mattpocock-controls').length, 0)
  assert.deepEqual(f.root.session.deriveMessages(), [])
  const native = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'ordinary native input' }] })
  const accepted = await propose(f, signal(), [native], 2)
  assert.equal(accepted.messages[0], native)
  assert.equal(snapshots(accepted).length, 1)
  f.root.session.append('user/message', snapshots(accepted)[0], { surfaceOp: 'append' })
  assert.equal(snapshots(await propose(f, signal(), [], 3)).length, 0)
})

test('legacy queued snapshots are replaced once without disturbing original peer contexts', async t => {
  let reject = true, prepared
  const f = await ready(t)
  outerPreStep(t, f, async (_payload, next) => {
    const decision = await next()
    if (!reject) return decision
    prepared = snapshots(decision)
    return { kind: 'reject' }
  })
  const legacy = () => f.mounted.ports.makeSnapshotMessage('obsolete legacy tool-deferred snapshot')
  const peerContext = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'keep the peer context' }] })
  const contexts = [legacy(), peerContext, legacy()]
  assert.equal((await propose(f, signal(), contexts)).kind, 'reject')
  assert.equal(prepared.length, 1)
  assert.doesNotMatch(body(prepared[0]), /obsolete legacy tool-deferred snapshot/)
  assert.deepEqual(f.root.session.deriveMessages(), [])
  reject = false
  const resumed = await propose(f, signal(), contexts, 2)
  assert.equal(resumed.messages[0], peerContext)
  const retry = snapshots(resumed)
  assert.equal(retry.length, 1)
  assert.equal(body(retry[0]), body(prepared[0]))
  f.root.session.append('user/message', retry[0], { surfaceOp: 'append' })
  assert.equal(snapshots(await propose(f, signal(), [], 2)).length, 0)
})

test('a revalidated exact snapshot in the same admitted batch keeps its original object', async t => {
  const f = await ready(t)
  const [candidate] = snapshots(await propose(f))
  const peer = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'peer input' }] })
  const accepted = await propose(f, signal(), [candidate, peer, candidate])
  assert.equal(accepted.messages.length, 2)
  assert.equal(accepted.messages[0], candidate)
  assert.equal(accepted.messages[1], peer)
})

test('a child whose assignment is revoked after prepare cannot receive its former task at native admission', async t => {
  const f = await ready(t)
  const create = async command => {
    const current = await f.runtime.readSession(caller('root'), 'root', signal())
    await f.runtime.applyInstrument(caller('root'), 'root', { expectedRevision: current.records.businessRevision, workflowId: 'flow', ...command }, signal())
  }
  await create({ action: 'put-workflow', operationId: 'revoke-flow', value: workflow })
  await create({ action: 'put-ticket', operationId: 'revoke-ticket', localTicketId: 'A', value: ticket('repair', 'FORMER-SCOPE-ONLY') })
  await f.runtime.assign(caller('root'), { sessionId: 'child', workflowId: 'flow', ticketIds: ['A'] }, signal())
  const pre = f.runtime.preStep.bind(f.runtime)
  f.runtime.preStep = async (...args) => {
    const candidates = await pre(...args)
    assert.match(body(candidates[0]), /FORMER-SCOPE-ONLY/)
    await f.runtime.assign(caller('root'), { sessionId: 'child', workflowId: null, ticketIds: [] }, signal())
    return candidates
  }
  const native = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'keep this request' }] })
  const accepted = await propose({ ...f, root: f.child }, signal(), [native])
  assert.deepEqual(accepted.messages, [native])
})

test('revocation outside the plugin waterfall also fences the exact native message iteration', async t => {
  const f = await ready(t)
  const write = (expectedRevision, command) => f.runtime.applyInstrument(caller('root'), 'root', { expectedRevision, workflowId: 'flow', ...command }, signal())
  await write(0, { action: 'put-workflow', operationId: 'outer-revoke-flow', value: workflow })
  await write(1, { action: 'put-ticket', operationId: 'outer-revoke-ticket', localTicketId: 'A', value: ticket('repair', 'outer scope fixture') })
  await f.runtime.assign(caller('root'), { sessionId: 'child', workflowId: 'flow', ticketIds: ['A'] }, signal())
  const peer = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'unrelated peer input' }] })
  let messagesBeforeRevocation
  outerPreStep(t, f, async (_payload, next) => {
    const decision = await next()
    assert.match(body(snapshots(decision)[0]), /outer scope fixture/)
    messagesBeforeRevocation = decision.messages // what native copies during proposal
    await f.runtime.assign(caller('root'), { sessionId: 'child', workflowId: null, ticketIds: [] }, signal())
    return decision
  })
  const accepted = await propose({ ...f, root: f.child }, signal(), [peer])
  assert.equal(accepted.kind, 'enter', 'never cancel the unrelated native input')
  assert.deepEqual(accepted.messages, [peer], 'the outer decision carries no revoked candidate')
  assert.deepEqual([...messagesBeforeRevocation], [peer], 'native for-of is fenced even after a previously prepared decision')
})

test('an outer rewrite with the prepared id but a different body cannot consume the exact baseline', async t => {
  let rewrite = true, prepared
  const f = await ready(t)
  outerPreStep(t, f, async (_payload, next) => {
    const decision = await next()
    if (!rewrite) return decision
    prepared = snapshots(decision)[0]
    return { ...decision, messages: decision.messages.map(message => message === prepared
      ? { ...message, content: [{ type: 'text', text: 'synthetic rewritten unrelated body' }] } : message) }
  })
  const altered = await propose(f)
  for (const message of altered.messages) f.root.session.append('user/message', message, { surfaceOp: 'append' })
  assert.equal(f.root.session.deriveMessages()[0].id, prepared.id)
  assert.notEqual(body(f.root.session.deriveMessages()[0]), body(prepared))
  rewrite = false
  const retry = snapshots(await propose(f, signal(), [], 2))
  assert.equal(retry.length, 1)
  assert.equal(body(retry[0]), body(prepared))
})

test('a source-spoofed message with the prepared id and body is not the owned baseline', async t => {
  const f = await ready(t)
  const first = snapshots(await propose(f))[0]
  f.root.session.append('user/message', { ...first, source: { kind: 'user' } }, { surfaceOp: 'append' })
  assert.equal(f.root.session.deriveMessages()[0].id, first.id)
  assert.equal(body(f.root.session.deriveMessages()[0]), body(first))
  const retry = snapshots(await propose(f, signal(), [], 2))
  assert.equal(retry.length, 1)
  assert.equal(retry[0].source.kind, 'mattpocock-controls')
})

test('Agent replacement and native Session replacement reinstall even when copied old input remains visible', async t => {
  const f = await ready(t)
  const first = snapshots(await propose(f))[0]
  f.root.session.append('user/message', first, { surfaceOp: 'append' })
  assert.equal(snapshots(await propose(f)).length, 0)
  const formerAgent = f.root
  f.root = { ...formerAgent }
  f.agents.set(f.root.id, f.root)
  const replacement = snapshots(await propose(f, signal(), [], 2))
  assert.equal(replacement.length, 1, 'another live Agent does not inherit preparation identity')
  f.root.session.append('user/message', replacement[0], { surfaceOp: 'append' })
  assert.equal(snapshots(await propose(f, signal(), [], 2)).length, 0)
  const formerSession = f.root.session
  f.root.session = Session.create(f.root.id, formerSession.ownEvents(), formerSession.header)
  assert.ok(f.root.session.deriveMessages().some(message => message.id === replacement[0].id))
  const restored = snapshots(await propose(f, signal(), [], 3))
  assert.equal(restored.length, 1, 'a replacement Session cannot reuse the old live-session proof')
  assert.equal(body(restored[0]), body(replacement[0]))
  assert.equal(f.mounted.ports.snapshotVisible(caller('child'), f.root, restored[0]), false)
})

test('a source read failure retries a short redacted warning after preparation is discarded', async t => {
  let reject = true, prepared
  const f = await ready(t)
  outerPreStep(t, f, async (_payload, next) => {
    const decision = await next()
    if (!reject) return decision
    prepared = snapshots(decision)[0]
    return { kind: 'reject' }
  })
  f.mounted.ports.instrumentStorage.read = async () => { throw new Error('synthetic records temporarily unavailable') }
  assert.equal((await propose(f)).kind, 'reject')
  assert.match(body(prepared), /Instrument state unknown: snapshot-read-failed/)
  reject = false
  const retry = snapshots(await propose(f, signal(), [], 2))
  assert.equal(retry.length, 1)
  assert.equal(body(retry[0]), body(prepared))
  assert.doesNotMatch(body(retry[0]), /synthetic records temporarily unavailable|Current runtime facts/)
  assert.ok(Buffer.byteLength(body(retry[0])) <= 512)
})

test('missing or failing trustworthy visibility conservatively reinstalls freshly consumed state', async t => {
  const f = await fixture(t, { initialPolicy: policy(), known: true })
  const agent = f.agents.get('root')
  agent.session = Session.create(agent.id, [], agent.session.header)
  const first = await f.runtime.preStep(caller('root'), signal())
  agent.session.append('user/message', first[0], { surfaceOp: 'append' })
  assert.equal(f.ports.snapshotVisible, undefined)
  const retry = await f.runtime.preStep(caller('root'), signal())
  assert.equal(retry.length, 1)
  assert.equal(body(retry[0]), body(first[0]))
  f.ports.snapshotVisible = () => { throw new Error('synthetic unavailable projection') }
  const again = await f.runtime.preStep(caller('root'), signal())
  assert.equal(again.length, 1)
  assert.equal(body(again[0]), body(first[0]))
})

test('fresh child snapshots never reuse owner payload and assignment changes replace the child baseline', async t => {
  const f = await ready(t)
  const descriptor = f.child.session.ownEvents()[0]
  f.child.session = Session.create(f.child.id, [], f.child.session.header)
  f.child.session.append(descriptor.type, descriptor.data)
  let operation = 0
  const apply = async fields => {
    const view = await f.runtime.readSession(caller('root'), 'root', signal())
    return f.runtime.applyInstrument(caller('root'), 'root', { operationId: 'synthetic-business-' + ++operation,
      expectedRevision: view.records.businessRevision, workflowId: 'flow', ...fields }, signal())
  }
  await apply({ action: 'put-workflow', value: workflow })
  await apply({ action: 'put-ticket', localTicketId: 'A', value: ticket('partial', 'synthetic-alpha-details') })
  await apply({ action: 'put-ticket', localTicketId: 'B', value: ticket('repair', 'synthetic-beta-owner-details') })
  await f.runtime.assign(caller('root'), { sessionId: 'child', workflowId: 'flow', ticketIds: ['A'] }, signal())
  const owner = snapshots(await propose(f))[0]
  f.root.session.append('user/message', owner, { surfaceOp: 'append' })
  const child = snapshots(await propose({ ...f, root: f.child }))
  assert.equal(child.length, 1)
  assert.match(body(child[0]), /synthetic-alpha-details/)
  assert.doesNotMatch(body(child[0]), /synthetic-beta-owner-details/)
  assert.notEqual(child[0].id, owner.id)
  assert.equal(f.mounted.ports.snapshotVisible(caller('child'), f.child, owner), false)
  f.child.session.append('user/message', child[0], { surfaceOp: 'append' })
  assert.equal(snapshots(await propose({ ...f, root: f.child })).length, 0)
  await f.runtime.assign(caller('root'), { sessionId: 'child', workflowId: 'flow', ticketIds: ['B'] }, signal())
  const changed = snapshots(await propose({ ...f, root: f.child }, signal(), [], 4))
  assert.equal(changed.length, 1)
  assert.match(body(changed[0]), /synthetic-beta-owner-details/)
  assert.doesNotMatch(body(changed[0]), /synthetic-alpha-details/)
  assert.ok(body(changed[0]).length <= 24000)
})

test('a committed native message projection keeping the id but changing content invalidates the baseline', async t => {
  const projection = { type: 'synthetic/baseline-projection', project(event, context) {
    const original = context.events.find(item => item.seq === event.data.seq).data
    return new Map([[event.data.seq, { ...original, content: [{ type: 'text', text: 'synthetic projected body' }] }]])
  } }
  const f = await ready(t, ({ root }) => { root.session = Session.create(root.id, [], root.session.header, 0, [projection]) })
  const first = snapshots(await propose(f))[0]
  const event = f.root.session.append('user/message', first, { surfaceOp: 'append' })
  assert.equal(snapshots(await propose(f)).length, 0)
  f.root.session.append(projection.type, { seq: event.seq })
  assert.equal(f.root.session.deriveMessages()[0].id, first.id)
  assert.equal(body(f.root.session.deriveMessages()[0]), 'synthetic projected body')
  assert.equal(body(f.root.session.ownEvents()[event.seq].data), body(first), 'event log content itself remains unchanged')
  const retry = snapshots(await propose(f, signal(), [], 2))
  assert.equal(retry.length, 1)
  assert.equal(body(retry[0]), body(first))
})

test('late Host abort after snapshot preparation retains unchanged state for a new attempt', async t => {
  const stop = new AbortController(), reason = new Error('synthetic late cancellation')
  let abort = true, prepared
  const f = await ready(t)
  outerPreStep(t, f, async (_payload, next) => {
    const decision = await next()
    if (abort) { prepared = snapshots(decision)[0]; stop.abort(reason); _payload.signal.throwIfAborted() }
    return decision
  })
  await assert.rejects(propose(f, stop.signal), error => error === reason)
  assert.ok(prepared)
  assert.deepEqual(f.root.session.deriveMessages(), [])
  abort = false
  const retry = snapshots(await propose(f, signal(), [], 2))
  assert.equal(retry.length, 1)
  assert.equal(body(retry[0]), body(prepared))
})

test('native compaction replacing a visible snapshot reinstalls fresh bounded state despite retained event history', async t => {
  const f = await ready(t)
  const first = snapshots(await propose(f))[0]
  const appended = f.root.session.append('user/message', first, { surfaceOp: 'append' })
  assert.equal(snapshots(await propose(f)).length, 0)
  const summary = createUserMessage({ content: [{ type: 'text', text: 'Compacted unrelated conversation.' }], source: { kind: 'user' } })
  f.root.session.append('user/message', summary, { surfaceOp: { op: 'replace', startSeq: appended.seq, endSeq: appended.seq }, sourceEventSeqs: [appended.seq] })
  assert.ok(f.root.session.ownEvents().some(event => event.type === 'user/message' && event.data.id === first.id))
  assert.ok(!f.root.session.deriveMessages().some(message => message.id === first.id))
  const retry = snapshots(await propose(f, signal(), [], 2))
  assert.equal(retry.length, 1)
  assert.equal(body(retry[0]), body(first))
  assert.ok(body(retry[0]).length <= 24000)
  f.root.session.append('user/message', retry[0], { surfaceOp: 'append' })
  assert.equal(snapshots(await propose(f, signal(), [], 2)).length, 0)
})

test('only a committed recovery can supersede the latest effective warning', async t => {
  const f = await ready(t)
  const storage = f.mounted.ports.instrumentStorage, original = storage.read.bind(storage)
  const fail = async () => { storage.read = async () => { throw new Error('synthetic read outage') }; await f.runtime.serializePolicyPermission(async () => {}) }
  const recover = async () => { storage.read = original; await f.runtime.serializePolicyPermission(async () => {}) }
  const append = message => f.root.session.append('user/message', message, { surfaceOp: 'append' })
  const step = async n => snapshots(await propose(f, signal(), [], n))
  let rejected
  outerPreStep(t, f, async ({ step: n }, next) => {
    const decision = await next()
    if (n !== 3) return decision
    rejected = snapshots(decision)[0]
    return { kind: 'reject' }
  })
  const [initial] = await step(1)
  append(initial)
  await fail()
  const [warning] = await step(2)
  assert.match(body(warning), /^Instrument state stale: snapshot-read-failed/)
  append(warning)
  await recover()
  assert.equal((await propose(f, signal(), [], 3)).kind, 'reject')
  assert.equal(body(rejected), body(initial))
  assert.equal(f.root.session.deriveMessages().at(-1).id, warning.id)
  await fail()
  assert.deepEqual(await step(4), [], 'an aborted recovery did not supersede the still-effective warning')
  await recover()
  const [current] = await step(5)
  assert.equal(body(current), body(initial))
  append(current)
  await fail()
  const [newWarning] = await step(6)
  assert.equal(body(newWarning), body(warning))
  assert.notEqual(newWarning.id, warning.id, 'a real new failure must supersede the committed recovery')
})

async function timeoutFixture(t) {
  let online = true, reads = 0
  const f = await ready(t, undefined, (_runtime, ports) => {
    const read = ports.readPolicyGrants.bind(ports)
    ports.readPolicyGrants = () => { reads++; return online ? read() : new Promise(() => {}) }
  })
  const session = f.root.session
  const peer = createUserMessage({ content: [{ type: 'text', text: 'Keep this native business input.' }], source: { kind: 'user' } })
  const source = async available => { online = available; await f.runtime.serializePolicyPermission(async () => {}) }
  const step = async (n, control = signal()) => {
    const decision = await propose(f, control, [peer], n)
    assert.equal(decision.messages[0], peer)
    return snapshots(decision)
  }
  const append = message => session.append('user/message', message, { surfaceOp: 'append' })
  return { f, session, step, source, append, readCount: () => reads }
}

test('visible timeout survives isolated same-body reads until a second independent read succeeds', async t => {
  const { f, session, step, source, append, readCount } = await timeoutFixture(t)
  let discarded
  const cancelled = new AbortController(), reason = new Error('exact outer cancellation of confirmed recovery')
  outerPreStep(t, f, async ({ step: n, signal: control }, next) => {
    const decision = await next()
    if (n !== 6) return decision
    discarded = snapshots(decision)[0]
    cancelled.abort(reason)
    control.throwIfAborted()
  })
  const [initial] = await step(1)
  assert.match(body(initial), /Current runtime facts/)
  append(initial)
  await source(false)
  const [warning] = await step(2)
  assert.match(body(warning), /^Instrument state stale: consumption-timeout[.]/)
  assert.doesNotMatch(body(warning), /Current runtime facts/)
  append(warning)
  await source(true)
  assert.deepEqual(await step(3), [], 'one same-body read must not supersede a visible timeout')
  const observed = readCount()
  assert.deepEqual(await step(3), [], 'the same admitted step cannot confirm its own recovery')
  assert.equal(readCount(), observed, 'same-step reassembly leaves the bounded cache in place')
  await source(false)
  assert.deepEqual(await step(4), [], 'the next timeout must not reissue the still-visible warning')
  await source(true)
  assert.deepEqual(await step(5), [], 'the timeout reset unconfirmed recovery')
  const beforeConfirmation = readCount()
  await assert.rejects(step(6, cancelled.signal), error => error === reason)
  assert.ok(readCount() > beforeConfirmation, 'neither cache can certify timeout recovery')
  assert.equal(body(discarded), body(initial))
  assert.equal(session.deriveMessages().at(-1).id, warning.id, 'a discarded confirmation did not replace the warning')
  await source(false)
  assert.deepEqual(await step(7), [], 'the next timeout still sees the original warning')
  await source(true)
  assert.deepEqual(await step(8), [])
  const [restored] = await step(9)
  assert.equal(body(restored), body(initial))
  append(restored)
  await source(false)
  const [newWarning] = await step(10)
  assert.equal(body(newWarning), body(warning))
  assert.notEqual(newWarning.id, warning.id)
  assert.deepEqual(session.deriveMessages().map(message => message.id), [initial.id, warning.id, restored.id],
    'recovery leaves every previously accepted message in the native surface')
})

test('loss of timeout visibility and a new obligation each restore a successful read without confirmation', async t => {
  const { f, session, step, source, append } = await timeoutFixture(t)
  const [initial] = await step(1)
  append(initial)
  await source(false)
  const [warning] = await step(2)
  const warningEvent = append(warning)
  await source(true)
  assert.deepEqual(await step(3), [])
  const summary = createUserMessage({ content: [{ type: 'text', text: 'A compacted unrelated summary.' }], source: { kind: 'user' } })
  session.append('user/message', summary, { surfaceOp: { op: 'replace', startSeq: warningEvent.seq, endSeq: warningEvent.seq }, sourceEventSeqs: [warningEvent.seq] })
  assert.ok(session.ownEvents().some(event => event.type === 'user/message' && event.data.id === warning.id))
  assert.ok(!session.deriveMessages().some(message => message.id === warning.id))
  const [restored] = await step(4)
  assert.equal(body(restored), body(initial), 'raw historical timeout is not a reason to delay the current input')
  append(restored)
  await source(false)
  const [newWarning] = await step(5)
  append(newWarning)
  const root = caller('root')
  await f.runtime.applyInstrument(root, 'root', { action: 'put-workflow', expectedRevision: 0, operationId: 'timeout-flow', workflowId: 'flow', value: workflow }, signal())
  await f.runtime.applyInstrument(root, 'root', { action: 'put-decision', expectedRevision: 1, operationId: 'timeout-obligation', workflowId: 'flow', decisionId: 'D',
    value: { question: 'NEW-OBLIGATION-AFTER-TIMEOUT', status: 'undecided', pending: true } }, signal())
  await source(true)
  const [changed] = await step(6)
  assert.match(body(changed), /NEW-OBLIGATION-AFTER-TIMEOUT/, 'the first successful changed body is delivered immediately')
  assert.doesNotMatch(body(changed), /consumption-timeout/)
})

test('a rejected recovery in another presentation scope retains the admitted fact-free owner warning', async t => {
  const f = await fixture(t, { initialPolicy: policy(), known: true })
  const root = caller('root'), agent = f.agents.get('root')
  agent.session = Session.create(agent.id, [], agent.session.header)
  const trusted = (await f.read()).policy
  f.ports.readSessionPolicy = async () => trusted
  f.ports.snapshotVisible = (_caller, exact, message) => exact.session.deriveMessages().some(row => row.id === message.id)
  const read = f.controlsStorage.read.bind(f.controlsStorage)
  const readOffline = async () => { throw new Error('synthetic early policy source outage') }
  const step = n => f.runtime.preStep(root, signal(), [], `2:${n}`)
  f.controlsStorage.read = readOffline
  const [unavailable] = await step(1)
  assert.match(body(unavailable), /^Instrument context unavailable: internal-error/)
  agent.session.append('user/message', unavailable, { surfaceOp: 'append' })
  f.controlsStorage.read = read
  const [recovery] = await step(2) // prepared, never appended by the outer listener
  assert.match(body(recovery), /Current runtime facts/)
  f.controlsStorage.read = readOffline
  try { assert.deepEqual(await step(3), []) } finally { f.controlsStorage.read = read }
})

test('append-only growth preserves a proven immutable native surface without walking it again', async t => {
  const f = await ready(t)
  const [first] = snapshots(await propose(f))
  const session = f.root.session, nativeDerive = session.deriveMessages.bind(session)
  let materializations = 0
  session.deriveMessages = () => { materializations++; return nativeDerive() }
  session.append('user/message', first, { surfaceOp: 'append' })
  const visible = () => f.mounted.ports.snapshotVisible(caller('root'), f.root, first)
  assert.equal(visible(), true)
  assert.equal(materializations, 1)
  for (let i = 0; i < 100; i++) {
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'other native message' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    assert.equal(visible(), true)
  }
  assert.equal(materializations, 1, 'positive proof survives pure append, not replacements or projections')
})

test('a prepared-cache hit is counted separately and does not report a second timed refresh', async t => {
  const samples = []
  const f = await ready(t, undefined, (_runtime, ports) => { ports.reportConsumptionTiming = sample => samples.push(sample) })
  const [initial] = snapshots(await propose(f))
  f.root.session.append('user/message', initial, { surfaceOp: 'append' })
  assert.deepEqual(snapshots(await propose(f, signal(), [], 2)), [])
  assert.deepEqual(samples.map(({ mode, outcome }) => [mode, outcome]), [['refresh', 'current'], ['prepared-cache', 'current']])
  const [refresh] = samples
  for (const value of [refresh.frontierWaitMs, refresh.queueWaitMs, refresh.projectionMs, refresh.readMs, refresh.verifyMs, refresh.renderMs]) assert.ok(typeof value === 'number' && value >= 0)
  assert.equal(refresh.budgetTimerLatenessMs, null, 'no firing is not a zero-latency timer measurement')
})
