import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveModelChoice } from '../lib/domain/model-choice.js'
import { createModelAdapter } from '../lib/host/model-adapter.js'

const pairs = [
  ['zai-coding-cn', 'glm-5.4'],
  ['zai-coding-cn', 'glm-5.3'],
  ['zai-coding-cn', 'glm-5.3-flash'],
  ['local-ai', 'local-ai'],
  ['deepseek-official', 'deepseek-v4-pro'],
  ['deepseek-account', 'fixture-model'],
]
const catalog = {
  default: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
  groups: [...new Set(pairs.map(([provider]) => provider))].map(id => ({
    id,
    models: pairs.filter(([provider]) => provider === id).map(([, model]) => ({ id: model })),
  })),
}
const context = services => ({ get: name => services[name] })

test('legacy host supplies its catalog through the session controller', async () => {
  const sessionController = { catalog, modelCatalog() { return this.catalog } }
  const result = await createModelAdapter(context({ sessionController })).catalog()
  assert.equal(result.entries.length, pairs.length)
  assert.equal(result.dshDefault.model, 'glm-5.3-flash')
})

test('modern catalog selects an exact provider and model in the new session', async () => {
  const selections = []
  const modelController = { models: catalog, catalog() { return this.models } }
  const sessionController = {
    modelCatalog() { assert.fail('modern catalog should take precedence') },
    async resolveAgent(id) {
      assert.equal(id, 'test-session')
      return { agent: { model: { select: selection => selections.push(selection) } } }
    },
  }
  const adapter = createModelAdapter(context({ modelController, sessionController }))
  const { entries, dshDefault } = await adapter.catalog()
  for (const [provider, model] of pairs) {
    const choice = resolveModelChoice({ requested: { provider, model }, saved: null, catalog: entries, dshDefault })
    assert.equal(choice.ok, true)
    assert.equal(choice.view.source, 'request')
    await adapter.applySelection({ ...choice.view, sessionId: 'test-session' })
  }
  assert.deepEqual(selections, pairs.map(([provider, model]) => ({ provider, model })))
  const unavailable = resolveModelChoice({
    requested: { provider: 'local-ai', model: 'glm-5.4' }, saved: null, catalog: entries, dshDefault,
  })
  assert.equal(unavailable.failure, 'requested-model-unavailable')
})

test('missing catalog fails before model selection', async () => {
  await assert.rejects(createModelAdapter(context({ sessionController: {} })).catalog(), {
    code: 'host-capability-missing',
  })
})

test('a failing modern catalog is reported without silently consulting legacy state', async () => {
  const modelController = { catalog() { throw new Error('fixture catalog failure') } }
  let fallback = false
  const sessionController = { modelCatalog() { fallback = true; return catalog } }
  await assert.rejects(createModelAdapter(context({ modelController, sessionController })).catalog(), {
    code: 'model-unavailable',
  })
  assert.equal(fallback, false)
})
