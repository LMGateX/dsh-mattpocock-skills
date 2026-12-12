import assert from 'node:assert/strict'
import { test } from 'node:test'
import { actualAgent, caller, mountedFixture, operator, policy, sdk, signal, teamFixture, ticket, workflow } from './fixtures/runtime-host.mjs'
import { createTestSession } from './fixtures/session-sdk.mjs'

const factsMarker = 'Current runtime facts (null means unavailable/unknown, not zero):\n'
const owned = decision => decision.messages.filter(message => message.source.kind === 'mattpocock-controls')
const body = message => message.content[0].text
const facts = message => JSON.parse(body(message).split(factsMarker)[1])
const propose = (f, step, messages = [], agent = f.root) => f.ctx.waterfall('agent/pre-step',
  { agent, messages, turn: 1, step, signal: signal() }, async () => ({ kind: 'enter', messages }))
const confirm = (f, message) => f.root.session.append('user/message', message, { surfaceOp: 'append' })

async function ready(t, lister = { async listDescendants() { return [] } }, configureTeam) {
  const f = await mountedFixture(t, { delegate: true, async configureBeforeMount({ ctx, agents, root, child }) {
    const sibling = actualAgent('sibling', { parent: 'root', managed: true })
    const spare = actualAgent('spare', { parent: 'root', managed: true })
    agents.set(sibling.id, sibling); agents.set(spare.id, spare)
    for (const agent of [root, child, sibling, spare]) {
      const descriptor = agent.session.ownEvents()[0]
      agent.session = createTestSession(agent.id, [], agent.session.header)
      if (descriptor !== undefined) agent.session.append(descriptor.type, descriptor.data)
      agent.status = agent === child ? 'running' : 'idle'
    }
    if (lister !== null) ctx.provide('subagents', lister)
    configureTeam?.({ ctx, agents, root, child })
  } })
  await f.saveEnabledFixturePolicy(configureTeam === undefined ? policy() : policy(undefined, { display: { inputSummary: true } }))
  const root = caller('root')
  const write = (expectedRevision, command) => f.runtime.applyInstrument(root, 'root', { workflowId: 'flow', expectedRevision, ...command }, signal())
  await write(0, { action: 'put-workflow', operationId: 'flow', value: workflow })
  for (const [index, localTicketId] of ['A', 'B'].entries()) {
    await write(index + 1, { action: 'put-ticket', operationId: 'ticket-' + localTicketId, localTicketId, value: ticket() })
    await f.runtime.applyTicketWindow(root, 'root', { operationId: 'hold-' + localTicketId, workflowId: 'flow', action: 'reserve', localTicketId }, signal())
  }
  await f.runtime.assign(root, { sessionId: 'child', workflowId: 'flow', ticketIds: ['A'] }, signal())
  await f.runtime.assign(root, { sessionId: 'sibling', workflowId: 'flow', ticketIds: ['B'] }, signal())
  return f
}

const dispatchRows = message => facts(message).ticketCloseout.rows.map(row => [row.workflowId, row.localTicketId, row.generation, row.runningCoverage])

test('Team v1 counts distinct responsible members and refreshes same-count reassignments', async t => {
  const task = (id, ownerId, status = 'in_progress') => ({ id, ownerId, status, revision: 1, description: 'do not copy this task body' })
  let board
  const firstTasks = [task('task-1', 'child'), task('task-2', 'child'), task('task-3', 'sibling'), task('task-4', 'root'), task('task-5', 'spare', 'completed')]
  const f = await ready(t, null, host => { board = teamFixture(host, { tasks: firstTasks }) })
  const read = () => f.runtime.readInputProgress(operator, 'root', signal())
  const [first] = owned(await propose(f, 1))
  assert.deepEqual(facts(first).team, { role: 'lead', used: 2 })
  assert.equal(facts(first).windows.runningDiagnostic.count, 1)
  assert.deepEqual(dispatchRows(first).find(row => row[1] === 'B'), ['flow', 'B', 1, 'unknown'])
  assert.doesNotMatch(body(first), /do not copy this task body|Root closeout:/)
  assert.deepEqual((await read()).team, { role: 'lead', used: 2 })
  const detail = await f.runtime.readSession(operator, 'root', signal())
  assert.deepEqual(detail.team.members.map(row => [row.ownerId, row.taskIds]), [['child', ['task-1', 'task-2']], ['sibling', ['task-3']]])
  confirm(f, first)
  const sameCount = firstTasks.map(row => row.id === 'task-3' ? { ...row, ownerId: 'spare', revision: 2 } : row)
  board.setTasks(sameCount)
  const [changed] = owned(await propose(f, 2))
  assert.notEqual(changed?.id, undefined, 'the same M with a different assignee delivers once')
  assert.equal(facts(changed).team.used, 2)
  confirm(f, changed)
  board.setTasks(sameCount.map(row => ({ ...row, revision: row.revision + 1 })))
  assert.deepEqual(owned(await propose(f, 3)), [], 'revision-only changes do not redeliver')
  board.setTasks([])
  assert.equal((await read()).team.used, 0)
  const [empty] = owned(await propose(f, 4))
  assert.equal(facts(empty).team.used, 0); confirm(f, empty)
  board.unavailable = true
  board.setTasks([])
  const [unknown] = owned(await propose(f, 5))
  assert.deepEqual(facts(unknown).team, { role: 'lead', used: null })
  const unavailable = await read()
  assert.equal(unavailable.team.used, null)
  assert.equal(unavailable.windows.T.used, 2)
  confirm(f, unknown)
  board.unavailable = false; board.setTasks(firstTasks)
  const peer = sdk.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Preserve this message.' }] })
  t.after(f.ctx.on('agent/pre-step', async ({ step }, next) => {
    const decision = await next()
    if (step !== 6) return decision
    const messages = decision.messages.slice()
    assert.equal(messages.length, 2)
    board.setTasks(sameCount)
    return { ...decision, messages }
  }, { prepend: true }))
  assert.deepEqual([...((await propose(f, 6, [peer])).messages)], [peer], 'late same-count reassignment fences the candidate, not native input')
  assert.equal(owned(await propose(f, 7)).length, 1, 'the next request can publish the new board')
})

test('the admitted native settlement prioritizes a same-count change in per-ticket running coverage', async t => {
  const f = await ready(t)
  const first = owned(await propose(f, 1))
  assert.equal(first.length, 1)
  assert.equal(facts(first[0]).windows.S.used, 1)
  assert.deepEqual(dispatchRows(first[0]), [['flow', 'B', 1, 'none'], ['flow', 'A', 1, 'running']])
  confirm(f, first[0])

  f.child.status = 'idle'
  f.agents.get('sibling').status = 'running'
  const settled = sdk.createUserMessage({ source: { kind: 'subagent-settled', form: 'notice', senderSessionId: 'child', stopReason: 'completed', summary: 'Settled' },
    content: [{ type: 'text', text: 'A validation slice returned.' }] })
  const peer = sdk.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Keep native order.' }] })
  const decision = await propose(f, 2, [settled, peer])
  assert.equal(decision.messages[0], settled)
  assert.equal(decision.messages[1], peer)
  const changed = owned(decision)
  assert.equal(changed.length, 1)
  assert.equal(facts(changed[0]).windows.S.used, 1)
  assert.deepEqual(dispatchRows(changed[0]), [['flow', 'A', 1, 'none'], ['flow', 'B', 1, 'running']])
  assert.match(body(changed[0]), /Root closeout:.*independent.*do not release T to open a new ticket/i)
  confirm(f, changed[0])
  assert.equal(owned(await propose(f, 3)).length, 0, 'the equivalent effective snapshot is visible')
})

test('a legal outer copy retains the publication check when the live roster changes', async t => {
  const f = await ready(t)
  const [first] = owned(await propose(f, 1))
  confirm(f, first)
  const sibling = f.agents.get('sibling')
  f.child.status = 'idle'; sibling.status = 'running'
  const settled = sdk.createUserMessage({ source: { kind: 'subagent-settled', form: 'notice', senderSessionId: 'child', stopReason: 'completed', summary: 'Settled' },
    content: [{ type: 'text', text: 'A settlement must still reach root.' }] })
  t.after(f.ctx.on('agent/pre-step', async ({ step }, next) => {
    const decision = await next()
    if (step !== 2) return decision
    const messages = decision.messages.slice()
    assert.equal(messages.length, 2, 'candidate is initially admissible')
    f.child.status = 'running'; sibling.status = 'idle'
    return { ...decision, messages }
  }, { prepend: true }))
  const accepted = []
  for (const message of (await propose(f, 2, [settled])).messages) { confirm(f, message); accepted.push(message) }
  assert.deepEqual(accepted, [settled], 'only the native message remains eligible at append')
  assert.equal(owned(await propose(f, 3)).length, 0, 'the fresh equivalent baseline needs no replacement')
})

test('known running members without an association preserve unknown; authorized continuation shares that cut', async t => {
  const f = await ready(t)
  f.agents.get('spare').status = 'running'
  const [partial] = owned(await propose(f, 1))
  assert.equal(facts(partial).windows.S.countKnown, true)
  assert.equal(facts(partial).windows.S.used, 2)
  assert.deepEqual(dispatchRows(partial), [['flow', 'B', 1, 'unknown'], ['flow', 'A', 1, 'running']])
  const locator = facts(partial).ticketCloseout.query
  const read = agent => f.execute(locator.tool, { request: { action: locator.action, query: locator.query } }, agent)
  const rootRead = await read(f.root)
  assert.notEqual(rootRead.isError, true, rootRead.error?.message)
  assert.deepEqual(rootRead.value.rows.map(row => [row.localTicketId, row.runningCoverage]).sort(), [['A', 'running'], ['B', 'unknown']])
  const workerRead = await read(f.child)
  assert.notEqual(workerRead.isError, true, workerRead.error?.message)
  assert.deepEqual(workerRead.value.rows.map(row => [row.localTicketId, row.runningCoverage]), [['A', undefined]])
  const [worker] = await f.runtime.preStep(caller('child'), signal(), [], 'direct:1')
  assert.doesNotMatch(body(worker), /Root closeout|ticketCloseout|runningCoverage/)

  confirm(f, partial)
  f.child.status = f.agents.get('spare').status = 'idle'
  const [zero] = owned(await propose(f, 2))
  assert.equal(facts(zero).windows.S.used, 0)
  assert.equal(facts(zero).windows.S.countKnown, true)
  assert.deepEqual(dispatchRows(zero), [['flow', 'A', 1, 'none'], ['flow', 'B', 1, 'none']])
})

test('unproved zero is unknown, and release/reacquire changes the held generation', async t => {
  const f = await ready(t, null)
  f.child.status = 'idle'
  const [initial] = owned(await propose(f, 1))
  assert.equal(facts(initial).windows.S.used, 0)
  assert.equal(facts(initial).windows.S.countKnown, false)
  assert.deepEqual(dispatchRows(initial), [['flow', 'A', 1, 'unknown'], ['flow', 'B', 1, 'unknown']])
  confirm(f, initial)
  for (const action of ['release', 'reacquire']) await f.runtime.applyTicketWindow(caller('root'), 'root',
    { action, workflowId: 'flow', localTicketId: 'A', generation: 1, operationId: 'A-' + action }, signal())
  const [reacquired] = owned(await propose(f, 2))
  assert.equal(facts(reacquired).windows.T.used, 2)
  assert.deepEqual(dispatchRows(reacquired), [['flow', 'A', 2, 'unknown'], ['flow', 'B', 1, 'unknown']])
})

test('budget omissions retain a real owner continuation and full per-ticket refresh semantics', async t => {
  const f = await ready(t)
  const who = caller('root')
  // Ensure enough exact opaque handles to exceed only the closeout page, not the native message budget.
  const ids = Array.from({ length: 8 }, (_, index) => String(index) + '-extra-ticket'.repeat(16))
  for (const [index, localTicketId] of ids.entries()) {
    await f.runtime.applyInstrument(who, 'root', { action: 'put-ticket', workflowId: 'flow', localTicketId, expectedRevision: index + 3,
      operationId: 'extra-ref-' + index, value: ticket() }, signal())
    await f.runtime.applyTicketWindow(who, 'root', { action: 'reserve', workflowId: 'flow', localTicketId, operationId: 'extra-hold-' + index }, signal())
  }
  const [initial] = owned(await propose(f, 1))
  confirm(f, initial)
  const page = facts(initial).ticketCloseout
  assert.equal(page.total, 10)
  assert.equal(page.more, true)
  const omitted = ids.find(id => !page.rows.some(row => row.localTicketId === id))
  assert.ok(omitted)
  const loc = page.query
  const recovered = await f.execute(loc.tool, { request: { action: loc.action, query: { ...loc.query, target: { workflowId: 'flow', localTicketId: omitted } } } })
  assert.notEqual(recovered.isError, true, recovered.error?.message)
  assert.deepEqual(recovered.value.rows.map(row => [row.recordId, row.generation, row.runningCoverage]), [[JSON.stringify(['flow', omitted]), 1, 'none']])
  for (const action of ['release', 'reacquire']) await f.runtime.applyTicketWindow(who, 'root',
    { action, workflowId: 'flow', localTicketId: omitted, generation: 1, operationId: 'omitted-' + action }, signal())
  const [changed] = owned(await propose(f, 2))
  assert.deepEqual(facts(changed).ticketCloseout.rows, page.rows, 'same visible prefix after the hidden generation advances')
  assert.notEqual(facts(changed).ticketCloseout.currentFactsSignature, page.currentFactsSignature)
})

async function delegateBeforeRun(f, ticketIds) {
  f.child.status = 'idle'
  f.mounted.ports.flushSession = async () => true
  f.mounted.ports.createContinuable = async (_, request) => {
    const child = actualAgent(request.childId, { parent: 'root', managed: true })
    const descriptor = child.session.ownEvents()[0]
    child.session = createTestSession(child.id, [], child.session.header)
    child.session.append(descriptor.type, descriptor.data)
    child.status = 'idle'
    f.agents.set(child.id, child)
    await f.runtime.created(caller(child.id), signal(), child)
    return { childId: child.id, messageId: 'accepted-for-later' }
  }
  const dispatched = await f.execute('mattpocock_delegate', { request: { description: 'Two ticket slice', prompt: 'Work across both assigned tasks.',
    operationId: 'multi-closeout', workflowId: 'flow', ticketIds } })
  assert.notEqual(dispatched.isError, true, dispatched.error?.message)
  assert.equal(dispatched.value.assignment, 'granted')
  return f.agents.get(dispatched.value.childId)
}

test('one accepted multi-ticket delegate covers both current held handles before its first run', async t => {
  const f = await ready(t)
  const live = await delegateBeforeRun(f, ['A', 'B'])
  const [beforeRun] = owned(await propose(f, 1))
  assert.equal(facts(beforeRun).windows.S.used, 0)
  assert.equal(facts(beforeRun).windows.S.byState.accepted, 1)
  assert.equal(facts(beforeRun).ticketCloseout.nativePendingCoverage, 'unknown')
  assert.deepEqual(facts(beforeRun).ticketCloseout.rows.map(row => [row.localTicketId, row.runningCoverage, row.pendingDispatches]), [['A', 'none', 1], ['B', 'none', 1]])
  confirm(f, beforeRun)
  for (const action of ['release', 'reacquire']) await f.runtime.applyTicketWindow(caller('root'), 'root',
    { action, workflowId: 'flow', localTicketId: 'A', generation: 1, operationId: 'pending-' + action }, signal())
  const [reacquired] = owned(await propose(f, 2))
  assert.deepEqual(facts(reacquired).ticketCloseout.rows.map(row => [row.localTicketId, row.generation, row.pendingDispatches]), [['A', 2, 1], ['B', 1, 1]])
  confirm(f, reacquired)
  await f.runtime.assign(caller('root'), { sessionId: live.id, workflowId: 'flow', ticketIds: ['B'] }, signal())
  const [changedGrant] = owned(await propose(f, 3))
  assert.deepEqual(facts(changedGrant).ticketCloseout.rows.map(row => [row.localTicketId, row.generation, row.pendingDispatches]), [['A', 2, null], ['B', 1, null]])
})

test('a regrant cannot relabel the same exact running managed dispatch', async t => {
  const f = await ready(t)
  const live = await delegateBeforeRun(f, ['A'])
  live.status = 'running'
  await f.runtime.observe({ kind: 'agent-status', status: 'running', actualAgent: live, sessionId: live.id })
  await f.runtime.assign(caller('root'), { sessionId: live.id, workflowId: 'flow', ticketIds: ['B'] }, signal())
  const [snapshot] = owned(await propose(f, 1))
  assert.equal(facts(snapshot).windows.S.used, 1)
  assert.equal(facts(snapshot).windows.S.byState.running, 1)
  assert.deepEqual(dispatchRows(snapshot), [['flow', 'A', 1, 'unknown'], ['flow', 'B', 1, 'unknown']])
})
