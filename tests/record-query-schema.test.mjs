import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadSDK, mountedFixture, policy, sdk } from './fixtures/runtime-host.mjs'

test('mounted record machine schema accepts only one matching selector form', async t => {
  const f = await mountedFixture(t)
  await f.saveEnabledFixturePolicy(policy())
  const toolStep = sdk.ToolStep.capture(f.ctx.tools, f.root)
  const assembled = await f.ctx.systemPrompt.assemble({ scope: f.root, toolStep })
  const schema = assembled.tools.find(tool => tool.name === 'mattpocock_record')
  assert.ok(schema, 'the admitted record tool advertises the machine schema')
  if (process.env.DSH_CONTROLS_HOST_ROOT) {
    const { renderToolsSdk } = await loadSDK('@deepseek-ai/dsh-tool-registry-ptc')
    t.diagnostic('Record PTC SDK bytes: ' + Buffer.byteLength(renderToolsSdk([schema])))
    t.diagnostic('Record parameter JSON bytes: ' + Buffer.byteLength(JSON.stringify(schema.parameters)))
  }
  const validate = query => sdk.validateJsonSchemaValue(schema.parameters, { request: { action: 'read', query } })
  for (const query of [
    { kind: 'workflow' },
    { kind: 'resource', workflowId: 'flow', recordId: 'legacy-reference', limit: null },
    { kind: 'ticket', workflowId: 'flow', recordId: '["flow","ticket"]', cursor: 'opaque' },
    { kind: 'workflow', target: { workflowId: 'flow' } },
    ...['ticket', 'task-reference', 'window-ticket', 'pending-release'].map(kind => ({ kind, target: { workflowId: 'flow', localTicketId: 'ticket' } })),
    { kind: 'decision', limit: null, target: { workflowId: 'flow', decisionId: 'decision' } },
    { kind: 'status-count', limit: 20, cursor: 'opaque', target: { workflowId: 'flow', axisKey: 'axis' } },
  ]) assert.deepEqual(validate(query), [], JSON.stringify(query))

  for (const [query, repair] of [
    [{ kind: 'decision', recordId: 'legacy', target: { workflowId: 'flow', decisionId: 'decision' } }, /cannot be combined/u],
    [{ kind: 'workflow', workflowId: 'legacy', target: { workflowId: 'flow' } }, /cannot be combined/u],
    [{ kind: 'decision', target: { workflowId: 'flow', localTicketId: 'ticket' } }, /matching kind-specific field/u],
    [{ kind: 'workflow', target: { workflowId: 'flow', axisKey: 'axis' } }, /matching kind-specific field/u],
    [{ kind: 'ticket', target: { workflowId: 'flow' } }, /request[.]query[.]target[.]localTicketId/u],
    [{ kind: 'window-execution', target: { workflowId: 'flow' } }, /target is supported for/u],
  ]) {
    assert.notEqual(validate(query).length, 0, JSON.stringify(query))
    const result = await f.execute('mattpocock_record', { request: { action: 'read', query } })
    assert.equal(result.isError, true)
    assert.match(result.error.message, repair)
  }
})
