import assert from 'node:assert/strict'
import { after, test } from 'node:test'

const hostRoot = process.env.DSH_RECOVERY_HOST_ROOT ?? process.env.DSH_CONTROLS_HOST_ROOT
if (!hostRoot && process.env.DSH_RECOVERY_NATIVE_REQUIRED === '1') throw new Error('Native task progress requires an explicit DSH host')
const { React, mount, snapshot } = hostRoot ? await import('./fixtures/client-recovery-native.mjs') : {}
if (hostRoot) {
  const { closeFixture } = await import('./fixtures/client-recovery-native.mjs')
  after(closeFixture)
}
const native = { skip: !hostRoot ? 'No native SDK root; no substitute ran' : false }
const author = { kind: 'agent', principalId: 'marker-author', sessionId: 'marker-session' }
const recordedAt = 1_800_000_000_000
function row(workflowId, localTicketId, revision, status) {
  return { workflowId, localTicketId, revision, value: {
    label: 'Reference ' + localTicketId, source: { kind: 'unverified' }, locator: 'fixture/' + localTicketId,
    ...(status === undefined ? {} : { progress: { status, author, recordedAt } }),
  }, history: [] }
}
function withReferences(rows) {
  const view = snapshot()
  view.records.capabilities = { taskReferences: true, taskReferenceProgress: true, storageVersions: [1, 2, 3, 4, 5, 6] }
  view.records.taskReferences = rows
  view.records.summary.totalTaskReferences = rows.length
  return view
}
const workflowMarkers = (f, workflowId) => f.container.querySelector('[aria-label="' + workflowId + ' 任务标记"]')

test('native full input groups current reference markers separately from legacy reports and T/S', native, async t => {
  const view = withReferences([row('Primary', 'blank-a', 1), row('Primary', 'blank-b', 2),
    row('Primary', 'explicit-new', 3, 'not-started'), row('Primary', 'doing', 4, 'in-progress'),
    row('Primary', 'waiting', 5, 'blocked'), row('Primary', 'accepted', 6, 'delivered'),
    row('Secondary', 'side-a', 1, 'delivered'), row('Secondary', 'side-b', 2, 'delivered')])
  view.records.tickets = [{ workflowId: 'Primary', localTicketId: 'legacy-only', revision: 1, value: { title: 'Legacy report', statuses: { stage: ['waiting'] } }, history: [] }]
  view.records.summary.totalTickets = 1
  view.records.summary.statusCounts = [{ workflowId: 'Primary', axisKey: 'stage', label: 'Legacy phase', counting: 'exclusive', unreported: 0,
    statuses: [{ statusKey: 'waiting', label: '阻塞', count: 1 }] }]
  const f = await mount(t, { view, components: [0] })
  assert.match(workflowMarkers(f, 'Primary')?.textContent ?? '', /未开始 1 · 进行中 1 · 阻塞 1 · 已交付 1 · 未标记 2/)
  assert.match(workflowMarkers(f, 'Secondary')?.textContent ?? '', /^已交付 2$/)
  assert.match(f.container.querySelector('[aria-label="工作流进度"]').textContent, /旧票 1（业务报告）.*Legacy phase（互斥统计） · 阻塞 1/)
  assert.match(f.container.querySelector('[aria-label="查看 T 票窗口"]').textContent, /T 未知/)
  assert.match(f.container.querySelector('[aria-label="查看 S 在跑子代理"]').textContent, /S 未知/)
  assert.equal(f.initial.fullCalls.length, 1, 'only the established full seat read was used')
})
