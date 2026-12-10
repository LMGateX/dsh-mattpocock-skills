import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture, mountedFixture, loadSDK, sdk, core, caller, operator, signal, deferred, policy, workflow, ticket } from './fixtures/runtime-host.mjs'

test('independent Runtime input progress reads work and T/S without returning record bodies', async t => {
  const f = await fixture(t, { initialPolicy: policy(undefined, { display: { inputSummary: true } }) })
  await f.apply('put-workflow', { value: workflow })
  await f.apply('put-ticket', { localTicketId: 'A', value: ticket('partial', 'ticket-body-only') })
  await f.window('reserve', 'A')
  const progress = await f.runtime.readInputProgress(operator, 'root', signal())
  assert.deepEqual(progress.caller, operator)
  assert.deepEqual(progress.scope, { kind: 'coordinator' })
  assert.deepEqual(progress.records.summary, { countingScope: 'instance', totalTickets: 1, totalTaskReferences: 0, pendingUserDecisionCount: 0, awaitingImplementationCount: 0 })
  assert.equal(progress.records.workflows[0].ticketCount, 1)
  assert.deepEqual(progress.records.workflows[0].axes[0].statuses, [{ statusKey: 'partial', label: '部分', count: 1 }, { statusKey: 'repair', label: '回访', count: 0 }])
  assert.equal(progress.windows.T.used, 1)
  assert.equal(progress.windows.S.used, 0)
  assert.equal(progress.windows.S.countKnown, false, 'zero observed is not a known zero total')
  assert.deepEqual(progress.health, [])
  assert(!JSON.stringify(progress).includes('ticket-body-only'))
})
