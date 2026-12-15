/** Reproduce scenario 1 with logging, to see why the rotation does not take. */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const FIELD = 'GOOGLE_API_KEY'
const MONEY = '{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details."}}'

const dir = mkdtempSync(join(tmpdir(), 'apiplus-debug-'))
process.env.DSH_PROFILE_DIR = dir
mkdirSync(join(dir, 'api-plus'), { recursive: true })
writeFileSync(join(dir, 'api-plus', 'state.json'), JSON.stringify({
  version: 1,
  providers: {
    google: {
      keys: [{ ref: FIELD, state: 'ready', addedAt: 1 }, { ref: 'APIPLUS_GOOGLE_K1', state: 'ready', addedAt: 2 }],
      hasFieldKey: true,
    },
  },
}))

const values = new Map([[FIELD, 'AIza-first-key'], ['APIPLUS_GOOGLE_K1', 'AIza-second-key']])
const credentials = {
  async resolve(ref) { if (!values.has(ref)) throw new Error(`no credential ${ref}`); return { value: values.get(ref) } },
  async describe(ref) { const v = values.get(ref); return { masked: `${v.slice(0, 4)}••••${v.slice(-4)}` } },
  async set(ref, value) { values.set(ref, value) },
  async unset(ref) { values.delete(ref) },
}
const llm = {
  listConfigurableProviders: () => [{ provider: 'google', settingsNs: 'providers', settingsPath: ['google'] }],
  listModels: async () => [{ id: 'gemini-test' }],
  /** A replay re-enters the waterfall through this, as the real adapter does. */
  stream(request) {
    return listeners[0] === undefined ? next() : listeners[0](request, () => next())
  },
}
const settings = { describe: () => [{ ns: 'providers', value: { google: { apiKeyEnv: FIELD } } }] }
const listeners = []
const ctx = {
  logger: {
    warn: (...args) => console.log('WARN', ...args),
    info: (...args) => console.log('INFO', ...args),
    debug: (...args) => console.log('DEBUG', ...args),
  },
  get: (name) => (name === 'credentials' ? credentials : name === 'llm' ? llm : name === 'settings' ? settings : undefined),
  inject(names, fn) {
    if (names.includes('llm')) fn({ effect: (run) => { run(); return () => {} }, on: (_e, handler) => { listeners.push(handler); return () => {} } })
    return {}
  },
  effect(fn) { try { fn() } catch {} return () => {} },
  on: () => () => {},
}

const { apply } = await import(`${new URL('../index.js', import.meta.url).href}?debug`)
apply(ctx)

async function* next() {
  const value = values.get(FIELD)
  console.log('  call with field =', value)
  if (value === 'AIza-first-key') {
    yield { type: 'block-start', block: { type: 'text' } }
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_429', status: 429, message: MONEY } } }
    return
  }
  yield { type: 'text-delta', text: 'hello' }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

const chunks = []
for await (const chunk of listeners[0]({ provider: 'google', model: 'gemini-test' }, next)) chunks.push(chunk.type)
console.log('chunks', chunks)
console.log('values', [...values.entries()])
console.log('state', readFileSync(join(dir, 'api-plus', 'state.json'), 'utf8'))
