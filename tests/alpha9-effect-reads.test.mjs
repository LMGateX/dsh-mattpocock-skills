import assert from 'node:assert/strict'
import { test } from 'node:test'
import { caller, fixture, loadSDK, mountedFixture, policy, signal } from './fixtures/runtime-host.mjs'

test('an ordinary legacy resource lookup failure does not claim a failed durability commit', async t => {
  const f = await fixture(t, { initialPolicy: policy(), known: true })
  const who = caller('root')
  const first = await f.runtime.preStep(who, signal())
  assert.match(first[0]?.content[0]?.text, /Current runtime facts/)
  const read = f.resourceStorage.read.bind(f.resourceStorage)
  const compareAndSwap = f.resourceStorage.compareAndSwap.bind(f.resourceStorage)
  const outage = new Error('ordinary fixture resource read failure')
  let failed = false, writes = 0
  f.resourceStorage.read = async () => { if (!failed) { failed = true; throw outage } return read() }
  f.resourceStorage.compareAndSwap = (...args) => { writes++; return compareAndSwap(...args) }
  await assert.rejects(f.runtime.resourceAction(who, 'root', { action: 'read', resourceId: 'fixture-resource' }, signal()), error => error === outage)
  const next = await f.runtime.preStep(who, signal())
  assert.match(next[0]?.content[0]?.text, /Current runtime facts/)
  assert.doesNotMatch(next[0].content[0].text, /durability-commit-failed/)
  assert.equal(writes, 0)
})

const { Session } = await loadSDK('@deepseek-ai/dsh-session')
const { TypertGatewayService } = await loadSDK('@deepseek-ai/dsh-api-gateway')

async function warmMounted(t) {
  const samples = []
  const f = await mountedFixture(t, {
    futureNativeActivityKnown: true,
    runtimeCreated(_runtime, ports) { ports.reportConsumptionTiming = sample => samples.push(sample) },
    configureBeforeMount({ root }) { root.session = Session.create(root.id, [], root.session.header) },
  })
  await f.saveEnabledFixturePolicy(policy())
  const gateway = new TypertGatewayService(f.ctx, {})
  let step = 0
  async function admit() {
    samples.length = 0
    const decision = await f.ctx.waterfall('agent/pre-step', { agent: f.root, messages: [], turn: 1, step: ++step, signal: signal() },
      async () => ({ kind: 'enter', messages: [] }))
    assert.equal(decision.kind, 'enter')
    for (const message of decision.messages) f.root.session.append('user/message', message, { surfaceOp: 'append' })
    return samples.map(row => row.mode)
  }
  await admit()
  await admit()
  assert.deepEqual(await admit(), ['prepared-cache'], 'control: unchanged warm step is proved and reusable')
  return { ...f, admit, remote: (method, args) => gateway.invoke({ namespace: 'mattpocockControls', method, args, peer: f.peer, signal: signal() }) }
}

test('a history query with no backfill work preserves the prepared owner cut', async t => {
  const f = await warmMounted(t)
  const result = await f.remote('historyAction', { sessionId: f.root.id, request: { action: 'query', query: { kind: 'configuration' } } })
  assert.equal(result.sourceRefresh.status, 'current')
  assert.equal(result.total, 1)
  assert.deepEqual(await f.admit(), ['prepared-cache'])
})

test('grant reread does not invalidate another owner; an issued grant still refreshes', async t => {
  const f = await warmMounted(t)
  const grant = (sessionId, enabled, expectedRevision) => f.remote('grantPolicy', { sessionId, enabled, expectedRevision })
  const noChange = await grant(f.child.id, false, 0)
  assert.equal(noChange.revision, 0)
  assert.deepEqual(await f.admit(), ['prepared-cache'])
  const changed = await grant(f.root.id, true, 0)
  assert.deepEqual(changed.grants, [{ sessionId: f.root.id, enabled: true }])
  assert.deepEqual(await f.admit(), ['refresh'])
  assert.equal((await grant(f.root.id, true, 1)).revision, 1)
  assert.deepEqual(await f.admit(), ['prepared-cache'])
})
