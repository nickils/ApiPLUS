/**
 * Contract suite: the plugin against the DSH runtime shapes it actually meets.
 *
 * The behaviour suites stub the seams generously. This one stubs them the way
 * DSH 0.3.0-rc.3 does, so a permissive test double cannot hide a mismatch:
 *  - `credentials.resolve()` RETURNS `undefined` for an unconfigured reference
 *    and does not throw, and an empty stored value is absent;
 *  - `credentials.describe()` returns `{ configured, source?, writable, masked? }`;
 *  - `llm.listConfigurableProviders()` rows carry `displayName` and `settingsPath`;
 *  - a Loop-built `GenerateOptions` arrives DEEP-FROZEN and must never be mutated;
 *  - `StreamChunk` members carry `index`, and a cancelled call finishes with
 *    `kind: 'aborted'` rather than `kind: 'error'`.
 */
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const FIELD = 'GOOGLE_API_KEY'
const RATE = '{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota)."}}'

let failures = 0
function check(label, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok || detail === undefined ? '' : ` -> ${detail}`}`)
  if (!ok) failures += 1
}

function singleUse(produce) {
  let called = false
  return () => {
    if (called) throw new Error('next() called multiple times')
    called = true
    return produce()
  }
}

async function* accepted() {
  yield { type: 'text-delta', index: 0, text: 'ok' }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

function refused(status, message, code = `HTTP_${status}`) {
  return (async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure: { code, status, message } } }
  })()
}

/** A credential store with the real semantics: undefined, never a throw. */
function makeCredentials(initial) {
  const values = new Map(Object.entries(initial))
  return {
    values,
    async resolve(ref) {
      const value = values.get(ref)
      if (value === undefined || value === '') return undefined
      return { value, source: 'store' }
    },
    async describe(ref) {
      const value = values.get(ref)
      if (value === undefined || value === '') return { configured: false, writable: true }
      return { configured: true, source: 'store', writable: true, masked: `${value.slice(0, 4)}••••${value.slice(-4)}` }
    },
    async set(ref, value) {
      if (typeof value !== 'string' || value.length === 0) throw new Error('empty credential')
      values.set(ref, value)
    },
    async unset(ref) { values.delete(ref) },
  }
}

async function boot(name, initial, pool, options = {}, providers = undefined) {
  const dir = mkdtempSync(join(tmpdir(), `apiplus-contract-${name}-`))
  process.env.DSH_PROFILE_DIR = dir
  mkdirSync(join(dir, 'api-plus'), { recursive: true })
  writeFileSync(join(dir, 'api-plus', 'state.json'), JSON.stringify({ version: 1, providers: providers ?? { google: pool } }, null, 2))

  const credentials = makeCredentials(initial)
  const listeners = []
  const routes = new Map()
  const fields = options.fields ?? { google: FIELD }
  const llm = {
    listConfigurableProviders: () => Object.keys(fields).map((provider) => ({
      provider,
      displayName: provider.toUpperCase(),
      settingsNs: 'providers',
      settingsPath: [provider],
      declared: true,
    })),
    listModels: async () => options.listModels ?? [{ id: 'gemini-test', provider: 'google', name: 'Gemini Test' }],
    stream(request) {
      const next = singleUse(() => (typeof options.stream === 'function'
        ? options.stream(request, credentials.values)
        : accepted()))
      return listeners[0] === undefined ? next() : listeners[0](request, next)
    },
  }
  const settings = {
    describe: () => [{
      ns: 'providers',
      autoGenerate: false,
      schema: {},
      revision: 1,
      applies: 'live',
      value: Object.fromEntries(Object.entries(fields).map(([provider, ref]) => [provider, { apiKeyEnv: ref }])),
    }],
  }
  const ctx = {
    logger: { warn() {}, info() {}, debug() {} },
    get: (name) => (name === 'credentials' ? credentials : name === 'llm' ? llm : name === 'settings' ? settings : undefined),
    inject(names, fn) {
      if (names.includes('llm')) {
        fn({ effect: (run) => { run(); return () => {} }, on: (_e, handler) => { listeners.push(handler); return () => {} } })
      } else if (names.includes('webServer')) {
        fn({
          effect: (run) => { run(); return () => {} },
          webServer: { register: (route) => { routes.set(route.path, route.handler); return () => {} } },
        })
      }
      return {}
    },
    effect(fn) { const disposer = fn(); return typeof disposer === 'function' ? disposer : () => {} },
    on: () => () => {},
  }
  const { apply } = await import(`${new URL('../index.js', import.meta.url).href}?contract-${name}`)
  apply(ctx)
  const stored = (route = 'google') => JSON.parse(readFileSync(join(dir, 'api-plus', 'state.json'), 'utf8')).providers[route]
  const view = async (route = 'google') => {
    const handler = routes.get('/api-plus/state')
    let body = ''
    await handler({
      headers: { host: '127.0.0.1:64924' },
      method: 'GET',
      url: `/api-plus/state?route=${encodeURIComponent(route)}`,
    }, { writeHead() {}, end(chunk) { body = String(chunk) } })
    return JSON.parse(body)
  }
  const post = async (body) => {
    const handler = routes.get('/api-plus/keys')
    let text = ''
    await handler({
      headers: { host: '127.0.0.1:64924', 'content-type': 'application/json' },
      method: 'POST',
      url: '/api-plus/keys',
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) },
    }, { writeHead() {}, end(chunk) { text = String(chunk) } })
    try { return JSON.parse(text) } catch { return { raw: text } }
  }
  return { credentials, listeners, stored, view, post }
}

/** A model call whose request object is frozen, as the runtime delivers one. */
async function call(env, answer) {
  const chunks = []
  const options = Object.freeze({
    provider: 'google',
    model: 'gemini-test',
    messages: Object.freeze([{ role: 'user', content: Object.freeze([{ type: 'text', text: 'hi' }]) }]),
  })
  for await (const chunk of env.listeners[0](options, singleUse(() => (answer === undefined ? accepted() : answer())))) {
    chunks.push(chunk)
  }
  return chunks
}

// 1. A reference with no stored value resolves to undefined, not a rejection.
{
  const env = await boot('missing-cred', { [FIELD]: 'AIza-live' }, {
    keys: [
      { ref: FIELD, state: 'active', addedAt: 1 },
      { ref: 'APIPLUS_GOOGLE_K1', state: 'ready', addedAt: 2 },
    ],
    hasFieldKey: true,
  })
  const payload = await env.view()
  check('view survives a ref the store answers undefined for', payload.keys.length === 2, JSON.stringify(payload.keys))
  const chunks = await call(env, undefined)
  check('a model call works while another key has no value', chunks.some((chunk) => chunk.type === 'text-delta'), JSON.stringify(chunks))
}

// 2. A deep-frozen request object must not be mutated by failover.
{
  const env = await boot('frozen', { [FIELD]: 'AIza-first', APIPLUS_GOOGLE_K1: 'AIza-second' }, {
    keys: [
      { ref: FIELD, state: 'ready', addedAt: 1 },
      { ref: 'APIPLUS_GOOGLE_K1', state: 'ready', addedAt: 2 },
    ],
    hasFieldKey: true,
  }, {
    stream: (_request, values) => (values.get(FIELD) === 'AIza-first' ? refused(429, RATE) : accepted()),
  })
  let threw
  try {
    await call(env, undefined)
  } catch (error) {
    threw = error
  }
  check('a deep-frozen GenerateOptions is never mutated', threw === undefined, threw?.message)
}

// 3. describe() reporting unconfigured falls back to the local mask.
{
  const env = await boot('describe', { APIPLUS_GOOGLE_K1: 'sk-secret-value' }, {
    keys: [{ ref: 'APIPLUS_GOOGLE_K1', state: 'active', addedAt: 1 }],
    hasFieldKey: false,
  })
  const payload = await env.view()
  check('an unconfigured describe() does not blank the row', payload.keys[0]?.masked?.length > 0, JSON.stringify(payload.keys))
  check('the local mask keeps four characters at each end', payload.keys[0]?.masked === 'sk-s••••alue', payload.keys[0]?.masked)
}

// 4. A cancelled call finishes as 'aborted' and retires nothing.
{
  const env = await boot('aborted', { [FIELD]: 'AIza-abort' }, {
    keys: [{ ref: FIELD, state: 'active', addedAt: 1 }],
    hasFieldKey: true,
  })
  const chunks = await call(env, () => (async function* () {
    yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'cancelled' } } }
  })())
  check('an aborted call ends with the aborted finish', chunks.find((chunk) => chunk.type === 'finish')?.reason?.kind === 'aborted', JSON.stringify(chunks))
  check('an aborted call retires nothing', env.stored().keys[0].state === 'active', JSON.stringify(env.stored().keys))
}

// 5. A fully exhausted pool still hands the consumer a terminal chunk.
{
  const env = await boot('all-spent', { [FIELD]: 'AIza-dead', APIPLUS_GOOGLE_K1: 'AIza-dead2' }, {
    keys: [
      { ref: FIELD, state: 'exhausted', retiredFor: 'limit', addedAt: 1 },
      { ref: 'APIPLUS_GOOGLE_K1', state: 'exhausted', retiredFor: 'limit', addedAt: 2 },
    ],
    hasFieldKey: true,
  }, { stream: () => refused(429, RATE) })
  const chunks = await call(env, () => refused(429, RATE))
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  check('an exhausted pool still hands the consumer a terminal chunk', finish !== undefined, JSON.stringify(chunks))
  check('the terminal chunk carries the provider failure', finish?.reason?.kind === 'error', JSON.stringify(finish))
}

// 6. Replacing the serving key keeps the provider field in step.
{
  const env = await boot('replace-active', { [FIELD]: 'AIza-old' }, {
    keys: [{ ref: FIELD, state: 'active', addedAt: 1 }],
    hasFieldKey: true,
  })
  const payload = await env.post({ action: 'replace', route: 'google', ref: FIELD, key: 'AIza-new' })
  check('replace on the serving key updates the stored value', env.credentials.values.get(FIELD) === 'AIza-new', env.credentials.values.get(FIELD))
  check('replace on the serving key keeps it active', payload.keys[0]?.state === 'active', JSON.stringify(payload.keys))
}

// 7. An unknown route yields an empty legal view instead of a fabricated one.
{
  const env = await boot('dormant', { [FIELD]: 'sk-x' }, { keys: [], hasFieldKey: false })
  const payload = await env.view('not-configured')
  check('an unknown route yields an empty legal view',
    payload.route === 'not-configured' && Array.isArray(payload.keys) && payload.keys.length === 0,
    JSON.stringify(payload))
}

// 8. Two routes with set-aside keys refresh independently in one instance.
{
  const env = await boot('two-routes', {
    GOOGLE_API_KEY: 'sk-g',
    APIPLUS_GOOGLE_K1: 'sk-g',
    OTHER_API_KEY: 'sk-o',
    APIPLUS_OTHER_K1: 'sk-o',
  }, undefined, {
    fields: { google: 'GOOGLE_API_KEY', other: 'OTHER_API_KEY' },
    stream: () => refused(429, RATE),
  }, {
    google: { keys: [{ ref: 'APIPLUS_GOOGLE_K1', state: 'exhausted', retiredFor: 'limit', exhaustedAt: 0 }], hasFieldKey: false },
    other: { keys: [{ ref: 'APIPLUS_OTHER_K1', state: 'exhausted', retiredFor: 'limit', exhaustedAt: 0 }], hasFieldKey: false },
  })
  const first = await env.post({ action: 'refresh', route: 'google' })
  const second = await env.post({ action: 'refresh', route: 'other' })
  check('each route records its own manual probe',
    first.lastProbe?.mode === 'manual' && second.lastProbe?.mode === 'manual',
    JSON.stringify({ first: first.lastProbe, second: second.lastProbe }))
}

console.log(failures === 0 ? '\nall contract checks passed' : `\n${failures} contract check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1
