import assert from 'node:assert/strict'
import test from 'node:test'
import { attachSession } from '../lib/app/attach-session.js'
import { createAppDeps } from '../lib/app/deps.js'
import { sendTask } from '../lib/app/send-task.js'
import { waitTask } from '../lib/app/wait-task.js'
import { createSessionAdapter } from '../lib/host/session-adapter.js'
import { TOOLS } from '../lib/mcp/tools/index.js'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSessionRegistry } from '../lib/host/registry-adapter.js'
import { fileURLToPath } from 'node:url'

const sessionId = 'session-manual-a'
const cwd = fileURLToPath(new URL('.', import.meta.url))
const input = { sessionId, cwd, provider: 'local-ai', model: 'local-ai' }
const queue = { sessionId, requestId: 'probe-01', text: 'synthetic only', mode: 'queue' }

function fixture() {
  let state = { active: true, running: false, queued: false, pendingInput: [],
    openTurnStartSeq: null, lastTurn: 1, cursor: 21 }
  let selection = { provider: 'local-ai', model: 'local-ai', reasoningEffort: null }
  let binding = { workspaceId: 'w', canonicalCwd: cwd }
  const records = new Map()
  const prompts = []
  const deps = createAppDeps({
    session: {
      async identify(i) { assert.equal(i.sessionId, sessionId); assert.equal(i.cwd, cwd); return binding },
      async readState(i) { assert.equal(i.sessionId, sessionId); return { ...state } },
      async prompt(i) { prompts.push(i); return { accepted: true } },
      async createSession() { assert.fail('attach must not create a session') },
    },
    model: {
      async currentSelection() { return selection },
      async applySelection() { assert.fail('attach must not change model') },
    },
    permission: {
      async currentPreset() { return 'workspace-write' },
      async applyPreset() { assert.fail('attach must not change permissions') },
    },
    registry: {
      async get(id) { return records.get(id) ?? null },
      async list() { return [...records.values()] },
      async upsert(record) { records.set(record.sessionId, structuredClone(record)) },
    },
  })
  return { deps, records, prompts, state: patch => { state = { ...state, ...patch } },
    model: v => { selection = v }, workspace: v => { binding = v } }
}

test('MCP catalog exposes the explicit attach tool and its required identity fields', () => {
  const tool = TOOLS.find(t => t.name === 'dsh_attach')
  assert.deepEqual(tool.inputSchema.required, ['sessionId', 'cwd', 'provider', 'model'])
})

test('host reads actual directory and rejects missing ID and wrong directory', async () => {
  const canonical = await realpath(cwd)
  const record = { id: sessionId }
  const services = {
    sessions: { get: id => id === sessionId ? record : undefined },
    workingDirectory: { host: () => undefined, get(s) { assert.equal(s, record); return canonical } },
    workspaceRegistry: { list: () => [{ id: 'w', path: canonical }] },
  }
  const adapter = createSessionAdapter({ get: name => services[name] })
  assert.deepEqual(await adapter.identify({ sessionId, cwd }), { workspaceId: 'w', canonicalCwd: canonical })
  await assert.rejects(adapter.identify({ sessionId: 'session-missing', cwd }), { code: 'session-not-found' })
  await assert.rejects(adapter.identify({ sessionId, cwd: fileURLToPath(new URL('..', import.meta.url)) }),
    { code: 'workspace-rejected' })
  services.workingDirectory.host = () => ({ remote: true })
  await assert.rejects(adapter.identify({ sessionId, cwd }), { code: 'workspace-rejected' })
})

test('manual Local AI session is explicitly attached then queued without replacement or permission changes', async () => {
  const f = fixture()
  await assert.rejects(sendTask(f.deps, queue), { code: 'session-not-found' })
  const tool = TOOLS.find(t => t.name === 'dsh_attach')
  const result = await tool.run(f.deps, input)
  assert.equal(result.status, 'attached')
  assert.equal(result.lastTurn, 1)
  assert.equal(f.prompts.length, 0)
  const queued = await sendTask(f.deps, queue)
  assert.deepEqual(f.prompts, [{ sessionId, requestId: 'probe-01', text: 'synthetic only', mode: 'queue' }])
  assert.equal(queued.cursor, 21)
  assert.equal(queued.model.model, 'local-ai')
  f.state({ cursor: 29, lastTurn: 2 })
  f.deps.ports.session.wait = async () => ({
    reason: 'idle', state: await f.deps.ports.session.readState({ sessionId }), truncated: false,
    records: [{ kind: 'assistant', seq: 28, text: 'synthetic result' }],
  })
  f.deps.ports.session.readProgress = async args => {
    assert.equal(args.afterSeq, 21)
    assert.equal(args.sinceTurn, 1)
    return { targetTurn: 2, admitted: true, startedTurn: 2, ends: [
      { turn: 2, kind: 'completed' },
    ], truncated: false }
  }
  const waited = await waitTask(f.deps, { sessionId, requestId: queue.requestId, cursor: queued.cursor })
  assert.equal(waited.status, 'completed')
  assert.equal(waited.turn.turn, 2)
  assert.equal(waited.output[0].text, 'synthetic result')
  assert.equal((await attachSession(f.deps, input)).alreadyAttached, true)
  assert.equal(f.records.get(sessionId).lastRequestId, 'probe-01')
})

test('busy, open, queued, pending input and inactive states all prevent attachment', async () => {
  for (const patch of [{ running: true }, { openTurnStartSeq: 9 }, { queued: true },
    { pendingInput: ['question'] }, { active: false }]) {
    const f = fixture()
    f.state(patch)
    await assert.rejects(attachSession(f.deps, input), { code: 'workspace-busy' })
    assert.equal(f.records.size, 0)
  }
})

test('a cursor change during verification prevents attachment', async () => {
  const f = fixture()
  const identify = f.deps.ports.session.identify
  f.deps.ports.session.identify = async args => { f.state({ cursor: 22 }); return identify(args) }
  await assert.rejects(attachSession(f.deps, input), { code: 'workspace-busy' })
  assert.equal(f.records.size, 0)
})

test('model drift, workspace drift and permission changes never submit a queued prompt', async () => {
  const f = fixture()
  f.model({ provider: 'local-ai', model: 'other' })
  await assert.rejects(attachSession(f.deps, input), { code: 'model-unavailable' })
  f.model({ provider: 'local-ai', model: 'local-ai' })
  await attachSession(f.deps, input)
  await assert.rejects(sendTask(f.deps, { ...queue, mode: 'steer' }), { code: 'invalid-argument' })
  await assert.rejects(sendTask(f.deps, { ...queue, sourcePermission: 'full' }), { code: 'invalid-argument' })
  f.workspace({ workspaceId: 'new', canonicalCwd: cwd })
  await assert.rejects(sendTask(f.deps, queue), { code: 'workspace-rejected' })
  f.workspace({ workspaceId: 'w', canonicalCwd: cwd })
  f.model(null)
  await assert.rejects(sendTask(f.deps, queue), { code: 'model-unavailable' })
  assert.equal(f.prompts.length, 0)
})

test('attachment and its restrictions survive registry reload', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dispatch-attach-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const context = { logger: { warn(message) { assert.fail(message) } } }
  const f = fixture()
  f.deps.ports.registry = createSessionRegistry(context, home)
  await attachSession(f.deps, input)
  f.deps.ports.registry = createSessionRegistry(context, home)
  assert.deepEqual((await f.deps.ports.registry.get(sessionId)).attachedModel,
    { provider: 'local-ai', model: 'local-ai' })
  await assert.rejects(sendTask(f.deps, { ...queue, mode: 'steer' }), { code: 'invalid-argument' })
  assert.equal(f.prompts.length, 0)
  assert.equal((await sendTask(f.deps, queue)).status, 'accepted')
  assert.equal(f.prompts.length, 1)
})
