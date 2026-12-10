import assert from 'node:assert/strict'
import { after, test } from 'node:test'

const hostRoot = process.env.DSH_RECOVERY_HOST_ROOT ?? process.env.DSH_CONTROLS_HOST_ROOT
if (!hostRoot && process.env.DSH_RECOVERY_NATIVE_REQUIRED === '1') throw new Error('Native input progress requires an explicit DSH host')
const { React, mount, snapshot, summary, ok, closeFixture } = hostRoot ? await import('./fixtures/client-recovery-native.mjs') : {}
if (closeFixture) after(closeFixture)

function progress(view) {
  const small = summary(view)
  return { sessionId: view.sessionId, instance: view.instance, caller: view.caller, policy: small.policy,
    policyGrants: { revision: view.policyGrants.revision }, scope: { kind: 'coordinator' },
    records: { summary: { countingScope: 'instance', totalTickets: 4, totalTaskReferences: 2,
      pendingUserDecisionCount: 1, awaitingImplementationCount: 0 }, workflows: [{ workflowId: 'Fixture flow', lastActivity: 2,
      referenceCount: 2, ticketCount: 4, axes: [{ axisKey: 'stage', label: '阶段', counting: 'exclusive', unreported: 0,
        statuses: [{ statusKey: 'progress', label: '进行中', count: 4 }] }] }], needsRecordCheck: false },
    windows: null, health: [{ scope: 'windows', status: 'unknown', reason: 'fixture-windows-unavailable' }] }
}

test('native collapsed progress uses only the bounded current projection; explicit open and close control the full read', { skip: !hostRoot }, async t => {
  const view = snapshot(), calls = []
  const f = await mount(t, { view, components: [0], fullMode: 'pending', readInputProgress: async (id, signal) => {
    calls.push({ id, signal }); return ok(progress(view))
  } })
  const composer = f.container.querySelector('textarea')
  composer.value = 'not sent'; composer.focus()
  const section = () => f.container.querySelector('[aria-label="协作进度摘要"]')
  assert.match(section()?.textContent ?? '', /Fixture flow/)
  assert.match(section().textContent, /任务引用 2/)
  assert.doesNotMatch(section().textContent, /Native fixture decision/)
  assert.equal(calls.length, 1)
  assert.deepEqual(f.initial.fullCalls, [], 'folded input never requests complete history')
  await React.act(async () => section().querySelector('[aria-label="查看待你裁决事项"]').click())
  assert.equal(f.initial.fullCalls.length, 1, 'user disclosure starts the full observation')
  await React.act(async () => f.initial.pending[0].resolve(ok(view)))
  assert.match(f.container.querySelector('[aria-label="待你裁决详情"]')?.textContent ?? '', /Native fixture decision/)
  await React.act(async () => section().querySelector('[aria-label="关闭详情"]').click())
  assert.doesNotMatch(section()?.textContent ?? '', /Native fixture decision/)
  assert.equal(f.initial.fullCalls.length, 1)
  assert.equal(composer.value, 'not sent')
  assert.strictEqual(f.container.querySelector('textarea'), composer)
  assert.strictEqual(composer.ownerDocument.activeElement, composer)
})
