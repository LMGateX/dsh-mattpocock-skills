import assert from 'node:assert/strict'
import { after, test } from 'node:test'

const hostRoot = process.env.DSH_RECOVERY_HOST_ROOT ?? process.env.DSH_CONTROLS_HOST_ROOT
if (!hostRoot && process.env.DSH_RECOVERY_NATIVE_REQUIRED === '1') throw new Error('Native input progress requires an explicit DSH host')
const { React, activation, mount, snapshot, summary, ok, window, closeFixture } = hostRoot ? await import('./fixtures/client-recovery-native.mjs') : {}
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

test('input opened from the compact projection survives three verified outages without replaying old detail', { skip: !hostRoot }, async t => {
  const { createRoot } = await import('react-dom/client')
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 })
  const current = snapshot(), compactCalls = []
  const app = await activation(current, { readInputProgress: async id => { compactCalls.push(id); return ok(progress(current)) } })
  app.summaryMode = 'pending'
  const box = window.document.createElement('div'); window.document.body.append(box)
  const root = createRoot(box), seat = app.seats[0], sessionId = current.sessionId
  t.after(async () => { await React.act(async () => root.unmount()); await app.dispose(); box.remove(); t.mock.timers.reset() })
  const act = fn => React.act(async () => { fn(); await new Promise(resolve => setImmediate(resolve)) })
  const advance = at => act(() => { t.mock.timers.setTime(at); t.mock.timers.tick(0) })
  const answer = row => act(() => app.pendingSummaries.at(-1).resolve(ok({ rows: [row ?? { sessionId, status: 'current',
    version: app.view.records.businessRevision.toString(16).padStart(64, '0'), summary: summary(app.view) }] })))
  const section = () => box.querySelector('[aria-label="协作进度摘要"]')
  const detail = () => box.querySelector('[aria-label="待你裁决详情"]')
  await act(() => root.render(React.createElement(React.Fragment, null, React.createElement(seat.component, { sessionId, ...seat.inject(sessionId) }), React.createElement('textarea'))))
  const composer = box.querySelector('textarea'); composer.value = 'draft'; composer.focus()
  await advance(0); await answer()
  assert.deepEqual(compactCalls, [sessionId]); assert.equal(app.fullCalls.length, 0)
  await act(() => section().querySelector('[aria-label="查看待你裁决事项"]').click())
  assert.match(detail()?.textContent ?? '', /Native fixture decision/)
  await act(() => detail().querySelector('[data-decision-item] summary').click())
  await act(() => { detail().scrollTop = 87; detail().dispatchEvent(new window.Event('scroll')) })
  for (let i = 1; i <= 3; i++) {
    await advance(i * 10_000 - 5_000); await answer({ sessionId, status: 'unavailable', reason: 'summary-policy-unavailable' })
    assert.equal(section(), null)
    const next = structuredClone(app.view)
    next.records.businessRevision++; next.records.decisions[0].value.question = 'Latest detail ' + i
    app.view = next
    await advance(i * 10_000); await answer()
    assert.match(detail()?.textContent ?? '', new RegExp('Latest detail ' + i))
    assert.equal(detail().querySelector('[data-decision-item]').open, true)
    assert.equal(detail().scrollTop, 87)
    assert.strictEqual(window.document.activeElement, composer)
    assert.equal(composer.value, 'draft')
  }
  assert.deepEqual(compactCalls, [sessionId], 'open details do not add a competing compact poll')
})
