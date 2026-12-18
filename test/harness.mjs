/**
 * Drive the real plugin host module with a stubbed Cordis context, so the
 * failover path and the payload the settings card reads can be checked without
 * the running app. Each scenario gets its own profile directory.
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const FIELD = 'GOOGLE_API_KEY'
// Google's free-tier body: the words OpenAI also uses for a spent balance, but
// with no money field - a quota window, which retires the key as a limit.
const LIMIT_QUOTA = '{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details."}}'
// OpenAI's spent balance: the same sentence plus the money field that names it.
const BALANCE = '{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota","code":"insufficient_quota"}}'
const KEYDEAD = '{"error":{"code":400,"message":"API key not valid. Please pass a valid API key."}}'
const RATE = '{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota)."}}'
// The provider accepted the credential and then rejected the request itself: a
// one-token probe with an unsupported thinking level. Nothing here says the key
// is bad, which is exactly the answer the old probe misread as a dead key.
const THINKING = '{"error":{"code":400,"message":"Thinking level MINIMAL is not supported for this model.","status":"INVALID_ARGUMENT"}}'
// The same sentence behind a 401: this one is a verdict on the secret.
const KEYDEAD_401 = '{"error":{"code":401,"message":"API key not valid. Please pass a valid API key.","status":"UNAUTHENTICATED"}}'
const TRANSPORT = 'socket hang up'

let failures = 0
function check(label, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok || detail === undefined ? '' : ` -> ${detail}`}`)
  if (!ok) failures += 1
}

/** What the card renders as a row: entries its own field does not already show. */
function rowsOf(view) {
  return view.keys.filter((key) => key.inField !== true && key.state !== 'active')
}

/** The live pool that exposed the duplicate row: both keys spent, nothing recorded. */
function spentPool(extra = {}) {
  return {
    keys: [
      { ref: 'APIPLUS_GOOGLE_K1', state: 'exhausted', retiredFor: 'money' },
      { ref: 'APIPLUS_GOOGLE_K2', state: 'exhausted', retiredFor: 'money' },
    ],
    hasFieldKey: false,
    ...extra,
  }
}

/** The one-token probe answer when the endpoint refuses the key. */
async function* refusedProbe() {
  yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_429', status: 429, message: RATE } } }
}

/** The one-token probe answer when the endpoint accepts the key. */
async function* acceptedProbe() {
  yield { type: 'text-delta', text: 'ok' }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

/** A one-token answer that ends with the provider's own failure. */
async function* refusedWith(status, message, code = `HTTP_${status}`) {
  yield { type: 'finish', reason: { kind: 'error', failure: { code, status, message } } }
}

/** The stream dying with nothing the provider said: no status, so no verdict. */
async function* brokenStream() {
  await Promise.resolve()
  throw new Error(TRANSPORT)
}

/**
 * A provider stand-in that answers by model id and records the walk, so a pass
 * can be shown to have tried the models it claims.
 * @param table - model id -> factory returning that model's answer.
 * @param seen - receives the model id of every call, in order.
 */
function perModel(table, seen) {
  return (request) => {
    seen.push(request.model)
    const make = table[request.model]
    if (make === undefined) return brokenStream()
    return make()
  }
}

/** The fields a `lastProbe` may carry; anything else is outside the contract. */
const PROBE_FIELDS = ['at', 'mode', 'checked', 'model', 'reason', 'how', 'recovered', 'refusal']

/** Fields found on a probe outcome that the contract does not define. */
function probeExtras(probe) {
  return Object.keys(probe ?? {}).filter((field) => !PROBE_FIELDS.includes(field))
}

/** One set-aside key alone in a pool whose own field held something stale. */
function oneSetAside(ref = 'APIPLUS_GOOGLE_K1', retiredFor = 'limit') {
  return { keys: [{ ref, state: 'exhausted', retiredFor, addedAt: 1 }], hasFieldKey: false, lastError: 'every key is exhausted' }
}

/**
 * Build a stubbed context around one pool.
 * @param initial - credential values by reference.
 * @param pool - the stored pool.
 * @param options - `listModels` and/or `stream` stand-ins for one scenario.
 */
function makeContext(initial, pool, options = {}) {
  const values = new Map(Object.entries(initial))
  // The credential reference each route's provider profile names. One provider
  // keeps the historical GOOGLE_API_KEY; multi-route cases supply their own map.
  const fields = options.fields ?? { google: FIELD }
  /** Current field value -> the reference it came from, so a stand-in can answer per key. */
  const origin = new Map()
  /** The provider answer for the call in progress, so a replay meets the same provider. */
  const answerBox = { current: undefined }
  const credentials = {
    async resolve(ref) {
      if (!values.has(ref)) throw new Error(`no credential ${ref}`)
      return { value: values.get(ref) }
    },
    async describe(ref) {
      if (!values.has(ref)) throw new Error(`no credential ${ref}`)
      const v = values.get(ref)
      return { masked: `${v.slice(0, 4)}••••${v.slice(-4)}` }
    },
    async set(ref, value) { values.set(ref, value); origin.set(value, ref) },
    async unset(ref) { values.delete(ref) },
  }
  const llm = {
    listConfigurableProviders: () => Object.keys(fields).map((provider) => ({
      provider,
      settingsNs: 'providers',
      settingsPath: [provider],
    })),
    // A route with no catalog cannot be probed at all; a scenario may say so.
    listModels: async () => {
      const models = typeof options.listModels === 'function' ? await options.listModels() : options.listModels
      return models ?? [{ id: 'gemini-test' }]
    },
    /**
     * Every real stream goes through the `llm/stream` waterfall, so this does
     * too: the plugin's own probes, and — the case that matters here — the fresh
     * dispatch it opens to replay a refused call on the key it just activated.
     * A scenario's `stream` override wins; otherwise the answer function the
     * scenario passed to `call()` supplies the provider, exactly as the live
     * adapter would.
     */
    stream(request) {
      const next = singleUse(() => {
        if (typeof options.stream === 'function') return options.stream(request, values)
        const answer = answerBox.current
        return answer === undefined ? refusedProbe() : provider({ values }, answer)()
      })
      return listeners[0] === undefined ? next() : listeners[0](request, next)
    },
  }
  const settings = {
    describe: () => [{
      ns: 'providers',
      value: Object.fromEntries(Object.entries(fields).map(([provider, ref]) => [provider, { apiKeyEnv: ref }])),
    }],
  }
  const listeners = []
  const routes = new Map()
  const ctx = {
    logger: { warn() {}, info() {}, debug() {} },
    get: (name) => (name === 'credentials' ? credentials : name === 'llm' ? llm : name === 'settings' ? settings : undefined),
    inject(names, fn) {
      if (names.includes('llm')) {
        fn({ effect: (run) => { run(); return () => {} }, on: (_event, handler) => { listeners.push(handler); return () => {} } })
      } else if (names.includes('webServer')) {
        fn({ effect: (run) => { run(); return () => {} }, webServer: { register: (route) => { routes.set(route.path, route.handler); return () => {} } } })
      }
      return {}
    },
    effect(fn) { try { fn() } catch {} return () => {} },
    on: () => () => {},
  }
  return { ctx, values, origin, listeners, routes, answerBox }
}

async function boot(name, initial, pool, options = {}, stateProviders = undefined) {
  const dir = mkdtempSync(join(tmpdir(), `apiplus-${name}-`))
  process.env.DSH_PROFILE_DIR = dir
  mkdirSync(join(dir, 'api-plus'), { recursive: true })
  const providers = stateProviders ?? { google: pool }
  writeFileSync(join(dir, 'api-plus', 'state.json'), JSON.stringify({ version: 1, providers }, null, 2))
  const env = makeContext(initial, pool, options)
  const { apply } = await import(`${new URL('../index.js', import.meta.url).href}?${name}`)
  apply(env.ctx)
  const stored = (route = 'google') => JSON.parse(readFileSync(join(dir, 'api-plus', 'state.json'), 'utf8')).providers[route]
  /** Read the payload exactly as the settings card does. */
  const view = async (route = 'google') => {
    const handler = env.routes.get('/api-plus/state')
    let body = ''
    const response = { writeHead() {}, end(chunk) { body = String(chunk) } }
    await handler({
      headers: { host: '127.0.0.1:65131' },
      method: 'GET',
      url: `/api-plus/state?route=${encodeURIComponent(route)}`,
    }, response)
    return JSON.parse(body)
  }
  /** Press one of the card's buttons through the captured mutating route. */
  const post = async (body) => {
    const handler = env.routes.get('/api-plus/keys')
    let text = ''
    const response = { writeHead() {}, end(chunk) { text = String(chunk) } }
    const request = {
      headers: { host: '127.0.0.1:65131', 'content-type': 'application/json' },
      method: 'POST',
      url: '/api-plus/keys',
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) },
    }
    await handler(request, response)
    try {
      return JSON.parse(text)
    } catch {
      return { raw: text }
    }
  }
  /** One raw route call, capturing the status and headers the handlers choose. */
  const http = async ({ path = '/api-plus/keys', method = 'POST', headers = {}, body } = {}) => {
    const handler = env.routes.get(path.split('?')[0])
    let status
    let responseHeaders = {}
    let text = ''
    const response = {
      writeHead(code, chosen) { status = code; responseHeaders = chosen ?? {} },
      end(chunk) { text = chunk === undefined ? '' : String(chunk) },
    }
    const request = {
      headers: { host: '127.0.0.1:65131', ...headers },
      method,
      url: path,
      async *[Symbol.asyncIterator]() {
        if (body !== undefined) yield Buffer.isBuffer(body) ? body : Buffer.from(String(body))
      },
    }
    await handler(request, response)
    let json
    try { json = JSON.parse(text) } catch { json = undefined }
    return { status, headers: responseHeaders, text, json }
  }
  return { ...env, stored, view, post, http }
}

/**
 * Cordis hands a hook one continuation per dispatch, and calling it twice
 * throws "next() called multiple times". Every listener invocation here goes
 * through this wrapper so a plugin that retries by calling `next()` again fails
 * the suite instead of passing on a stub that was more forgiving than the kernel.
 * @param produce - builds the async iterable for one call.
 * @returns a zero-argument continuation that may be used once.
 */
function singleUse(produce) {
  let called = false
  return () => {
    if (called) throw new Error('next() called multiple times')
    called = true
    return produce()
  }
}

/** The provider stand-in: answers according to the value the field holds. */
function provider(env, answer) {
  return async function* call() {
    const body = answer(env.values.get(FIELD))
    if (body === undefined) {
      yield { type: 'text-delta', text: 'hello' }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    yield { type: 'block-start', block: { type: 'text' } }
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_429', status: 429, message: body } } }
  }
}

async function call(env, answer) {
  const chunks = []
  env.answerBox.current = answer
  const next = singleUse(provider(env, answer))
  for await (const chunk of env.listeners[0]({ provider: 'google', model: 'gemini-test' }, next)) chunks.push(chunk)
  return chunks
}

const twoKeys = {
  keys: [{ ref: FIELD, state: 'ready', addedAt: 1 }, { ref: 'APIPLUS_GOOGLE_K1', state: 'ready', addedAt: 2 }],
  hasFieldKey: true,
}

// 1. Key 1 is the card's own field and runs out of quota for the day.
{
  const env = await boot('first-spent', { [FIELD]: 'AIza-first-key', APIPLUS_GOOGLE_K1: 'AIza-second-key' }, twoKeys)
  const chunks = await call(env, (value) => (value === 'AIza-first-key' ? LIMIT_QUOTA : undefined))
  const pool = env.stored()
  const view = await env.view()
  const rows = view.keys.filter((key) => key.inField !== true && key.state !== 'active')
  check('first key retired as a limit, not as broke', pool.keys.some((k) => k.state === 'exhausted' && k.retiredFor === 'limit'), JSON.stringify(pool.keys))
  check('a limit sets no account-wide block', pool.sharedBlock === undefined, JSON.stringify(pool.sharedBlock))
  check('second key took the field', env.values.get(FIELD) === 'AIza-second-key', env.values.get(FIELD))
  check('request still answered', chunks.some((c) => c.type === 'text-delta'))
  check('retired key is a marked row', rows.length === 1 && rows[0].reason === 'limit', JSON.stringify(rows))
  check('field key is not repeated as a row', rows.every((row) => row.inField !== true))
}

// 1b. A real spent balance: the same sentence, plus the money field.
{
  const env = await boot('balance-spent', { [FIELD]: 'AIza-first-key', APIPLUS_GOOGLE_K1: 'AIza-second-key' }, twoKeys)
  const chunks = await call(env, (value) => (value === 'AIza-first-key' ? BALANCE : undefined))
  const pool = env.stored()
  check('a spent balance retires as money', pool.keys.some((k) => k.state === 'exhausted' && k.retiredFor === 'money'), JSON.stringify(pool.keys))
  check('a spent balance blocks the rest of the pool', pool.sharedBlock !== undefined)
  check('the retry still answers once', chunks.some((c) => c.type === 'text-delta'))
}

// 2. A quota window rotates: another key is a different project with its own
//    allowance. Both walled is the provider's answer, not a missing rotation.
{
  const env = await boot('rate-limited', { [FIELD]: 'AIza-first-key', APIPLUS_GOOGLE_K1: 'AIza-second-key' }, twoKeys)
  const chunks = await call(env, () => RATE)
  const pool = env.stored()
  const view = await env.view()
  check('a wall sets the serving key aside', pool.keys[0]?.state === 'exhausted'
    && pool.keys[0]?.retiredFor === 'limit', JSON.stringify(pool.keys))
  check('the wall switches to the next key', chunks.some((chunk) => chunk.type === 'finish'))
  check('both keys walled are both set aside', pool.keys.every((k) => k.retiredFor === 'limit'), JSON.stringify(pool.keys))
  check('a wall is not an account-wide block', pool.sharedBlock === undefined)
  check('the card marks both as limited', view.keys.filter((key) => key.state === 'exhausted' && key.reason === 'limit').length === 2)
}

// 3. Every key is dead: the last one stays in the field, the rest are rows.
{
  const env = await boot('all-dead', { [FIELD]: 'AIza-first-key', APIPLUS_GOOGLE_K1: 'AIza-second-key' }, twoKeys)
  await call(env, () => KEYDEAD)
  const pool = env.stored()
  const view = await env.view()
  check('both keys retired', pool.keys.every((k) => k.state === 'exhausted'), JSON.stringify(pool.keys))
  check('reasons are key failures', pool.keys.every((k) => k.retiredFor === 'key'))
  check('card reports no usable key', view.error === 'every key is exhausted', JSON.stringify(view.error))
  check('exactly one row, no duplicate of the field', view.keys.filter((k) => k.inField !== true).length === 1)
}

// 4. A pool written before the field's key was tracked: the field holds K2, so
// listing both spent keys would show K2 twice (in the field and as its row).
{
  const env = await boot('field-duplicate', {
    [FIELD]: 'AIza-still-in-field',
    APIPLUS_GOOGLE_K1: 'AIza-other-key',
    APIPLUS_GOOGLE_K2: 'AIza-still-in-field',
  }, spentPool({ lastError: 'every key is exhausted' }))
  const view = await env.view()
  const byRef = new Map(view.keys.map((key) => [key.ref, key]))
  const rows = rowsOf(view)
  check('field key K2 is marked inField', byRef.get('APIPLUS_GOOGLE_K2')?.inField === true, JSON.stringify(view.keys))
  check('K1 is not the field key', byRef.get('APIPLUS_GOOGLE_K1')?.inField === false, JSON.stringify(view.keys))
  check('only the non-field key is a row', rows.length === 1 && rows[0].ref === 'APIPLUS_GOOGLE_K1', JSON.stringify(rows))
  check('view names the field key', view.fieldKeyRef === 'APIPLUS_GOOGLE_K2', JSON.stringify(view.fieldKeyRef))
}

// 5. A manual refresh on a route with no model to test says so, instead of
// returning as though nothing had been pressed.
{
  const env = await boot('probe-no-model', {
    [FIELD]: 'AIza-first-key',
    APIPLUS_GOOGLE_K1: 'AIza-first-key',
    APIPLUS_GOOGLE_K2: 'AIza-second-key',
  }, spentPool({ lastError: 'every key is exhausted' }), { listModels: [] })
  const payload = await env.post({ action: 'refresh', route: 'google' })
  const pool = env.stored()
  check('refresh with no model records no-model', payload.lastProbe?.reason === 'no-model', JSON.stringify(payload.lastProbe))
  check('no-model refresh checked nothing', payload.lastProbe?.checked === 0, JSON.stringify(payload.lastProbe))
  check('refresh outcome is labelled manual', pool.lastProbe?.mode === 'manual', JSON.stringify(pool.lastProbe))
  check('probe time is persisted with the probe', typeof pool.lastProbeAt === 'number' && pool.lastProbe?.at === pool.lastProbeAt, JSON.stringify({ at: pool.lastProbe?.at, lastProbeAt: pool.lastProbeAt }))
}

// 6. Every key refused the one-token request: the pass is recorded as refused,
// with the number of keys it actually tried.
{
  const env = await boot('probe-refused', {
    [FIELD]: 'AIza-first-key',
    APIPLUS_GOOGLE_K1: 'AIza-first-key',
    APIPLUS_GOOGLE_K2: 'AIza-second-key',
  }, spentPool({ lastError: 'every key is exhausted' }), { stream: () => refusedProbe() })
  const payload = await env.post({ action: 'refresh', route: 'google' })
  check('refused refresh records refused', payload.lastProbe?.reason === 'refused', JSON.stringify(payload.lastProbe))
  check('every spent key was tried', payload.lastProbe?.checked === 2, JSON.stringify(payload.lastProbe))
  check('refused refresh recovers nothing', payload.lastProbe?.recovered === undefined && payload.keys.every((key) => key.state !== 'active'), JSON.stringify(payload.keys))
  check('refused refresh is still a manual one', payload.lastProbe?.mode === 'manual', JSON.stringify(payload.lastProbe))
}

// 7. Only the second spent key still works: the pass walks past K1, adopts K2,
// writes it into the field, and clears the pool's error.
{
  const k1 = 'AIza-first-key'
  const k2 = 'AIza-second-key'
  const env = await boot('probe-recovered', { [FIELD]: k1, APIPLUS_GOOGLE_K1: k1, APIPLUS_GOOGLE_K2: k2 },
    spentPool({ lastError: 'every key is exhausted' }), {
      // The stub answers for whichever key is in the field, so the walk is real.
      stream: (_request, values) => (values.get(FIELD) === k2 ? acceptedProbe() : refusedProbe()),
    })
  const payload = await env.post({ action: 'refresh', route: 'google' })
  const pool = env.stored()
  const byRef = new Map(payload.keys.map((key) => [key.ref, key]))
  const rows = rowsOf(payload)
  check('recovered key is reported', payload.lastProbe?.recovered === 1 && payload.lastProbe?.checked === 2, JSON.stringify(payload.lastProbe))
  check('recovered key is active', byRef.get('APIPLUS_GOOGLE_K2')?.state === 'active', JSON.stringify(payload.keys))
  check('recovered key is written into the field', env.values.get(FIELD) === k2, env.values.get(FIELD))
  check('recovery clears lastError', payload.error === null && pool.lastError === undefined, JSON.stringify({ error: payload.error, stored: pool.lastError }))
  check('recovered key is not repeated as a row', rows.length === 1 && rows[0].ref === 'APIPLUS_GOOGLE_K1', JSON.stringify(rows))
}

// 8. The provider accepted the credential and refused the request: a 400 naming
// a thinking level proves the key is good, so the pass adopts it without ever
// being served. The card must stop showing it as a row.
{
  const k1 = 'AIza-set-aside'
  const seen = []
  const env = await boot('probe-accepted', { [FIELD]: k1, APIPLUS_GOOGLE_K1: k1 }, oneSetAside(), {
    listModels: [{ id: 'gemini-a' }],
    stream: perModel({ 'gemini-a': () => refusedWith(400, THINKING) }, seen),
  })
  const payload = await env.post({ action: 'refresh', route: 'google' })
  const pool = env.stored()
  const probe = payload.lastProbe
  const key = payload.keys.find((each) => each.ref === 'APIPLUS_GOOGLE_K1')
  check('a 400 that is not about the key still proves it accepted', probe?.reason === 'recovered' && probe?.how === 'accepted', JSON.stringify(probe))
  check('accepted key is adopted at index 0 after one check', probe?.recovered === 0 && probe?.checked === 1 && probe?.mode === 'manual', JSON.stringify(probe))
  check('accepted key records the model it tried', probe?.model === 'gemini-a', JSON.stringify(probe))
  check('accepted key becomes active with no reason', key?.state === 'active' && key?.reason === undefined, JSON.stringify(payload.keys))
  check('accepted key is written into the field', env.values.get(FIELD) === k1, env.values.get(FIELD))
  check('adoption clears the pool error', payload.error === null && pool.lastError === undefined, JSON.stringify({ error: payload.error, stored: pool.lastError }))
  check('accepted key is no row: the field shows it', key?.inField === true && rowsOf(payload).length === 0, JSON.stringify(rowsOf(payload)))
  check('recovered probe carries no field outside the contract', probeExtras(probe).length === 0, JSON.stringify(probeExtras(probe)))
  check('the view exposes the stored probe verbatim', JSON.stringify(probe) === JSON.stringify(pool.lastProbe), JSON.stringify(pool.lastProbe))
}

// 9. The first model refuses the request, the second one serves it: "served" is
// the better evidence, so the pass must walk past the accepted refusal.
{
  const k1 = 'AIza-set-aside'
  const seen = []
  const env = await boot('probe-served', { [FIELD]: k1, APIPLUS_GOOGLE_K1: k1 }, oneSetAside(), {
    listModels: [{ id: 'gemini-a' }, { id: 'gemini-b' }],
    stream: perModel({ 'gemini-a': () => refusedWith(400, THINKING), 'gemini-b': () => acceptedProbe() }, seen),
  })
  const payload = await env.post({ action: 'refresh', route: 'google' })
  const probe = payload.lastProbe
  check('a later model that serves is reported as served', probe?.reason === 'recovered' && probe?.how === 'served', JSON.stringify(probe))
  check('a served key is adopted at index 0 after one check', probe?.recovered === 0 && probe?.checked === 1, JSON.stringify(probe))
  check('the pass names the first model it tried', probe?.model === 'gemini-a', JSON.stringify(probe))
  check('the pass tried both models in order', seen.length === 2 && seen[0] === 'gemini-a' && seen[1] === 'gemini-b', JSON.stringify(seen))
  check('a served key is written into the field', env.values.get(FIELD) === k1, env.values.get(FIELD))
}

// 10. A quota wall answers every model: the keys are alive, so nothing is
// adopted, but a key set aside as broke is relabelled as merely limited.
{
  const k1 = 'AIza-spent-balance'
  const k2 = 'AIza-window-closed'
  const env = await boot('probe-wall', { [FIELD]: k1, APIPLUS_GOOGLE_K1: k1, APIPLUS_GOOGLE_K2: k2 }, {
    keys: [
      { ref: 'APIPLUS_GOOGLE_K1', state: 'exhausted', retiredFor: 'money', addedAt: 1 },
      { ref: 'APIPLUS_GOOGLE_K2', state: 'exhausted', retiredFor: 'limit', addedAt: 2 },
    ],
    hasFieldKey: false,
    lastError: 'every key is exhausted',
  }, {
    listModels: [{ id: 'gemini-a' }, { id: 'gemini-b' }],
    stream: perModel({ 'gemini-a': () => refusedWith(429, RATE), 'gemini-b': () => refusedWith(429, RATE) }, []),
  })
  const payload = await env.post({ action: 'refresh', route: 'google' })
  const pool = env.stored()
  const probe = payload.lastProbe
  const byRef = new Map(payload.keys.map((key) => [key.ref, key]))
  check('a wall over every model is refused as a wall', probe?.reason === 'refused' && probe?.refusal === 'wall', JSON.stringify(probe))
  check('a wall adopts nothing', probe?.how === undefined && probe?.recovered === undefined && payload.keys.every((key) => key.state !== 'active'), JSON.stringify(probe))
  check('both set-aside keys were tried', probe?.checked === 2, JSON.stringify(probe))
  check('a wall leaves every set-aside key set aside', rowsOf(payload).every((row) => row.state === 'exhausted') && byRef.get('APIPLUS_GOOGLE_K2')?.state === 'exhausted', JSON.stringify(payload.keys))
  check('a wall relabels a money key as limited', pool.keys.find((key) => key.ref === 'APIPLUS_GOOGLE_K1')?.retiredFor === 'limit', JSON.stringify(pool.keys))
  check('a wall still records the pass for the card', typeof pool.lastProbeAt === 'number' && pool.lastProbe?.at === pool.lastProbeAt, JSON.stringify({ at: pool.lastProbe?.at, lastProbeAt: pool.lastProbeAt }))
}

// 11. A 401 on the secret is a rejection: nothing is adopted, the key keeps its
// place in the pool, and that rejection outranks the quota wall another model
// answered for the same key.
{
  const k1 = 'AIza-revoked'
  const k2 = 'AIza-limited'
  const seen = []
  const env = await boot('probe-rejected', { [FIELD]: k1, APIPLUS_GOOGLE_K1: k1, APIPLUS_GOOGLE_K2: k2 }, {
    keys: [
      { ref: 'APIPLUS_GOOGLE_K1', state: 'exhausted', retiredFor: 'key', addedAt: 1 },
      { ref: 'APIPLUS_GOOGLE_K2', state: 'exhausted', retiredFor: 'limit', addedAt: 2 },
    ],
    hasFieldKey: false,
    lastError: 'every key is exhausted',
  }, {
    // The wall is answered first, so only a sweep that keeps walking past it can
    // ever see the rejection - which is what makes the ranking observable.
    listModels: [{ id: 'gemini-a' }, { id: 'gemini-b' }],
    stream: perModel({ 'gemini-a': () => refusedWith(429, RATE), 'gemini-b': () => refusedWith(401, KEYDEAD_401) }, seen),
  })
  const payload = await env.post({ action: 'refresh', route: 'google' })
  const probe = payload.lastProbe
  const byRef = new Map(payload.keys.map((key) => [key.ref, key]))
  check('a dead secret is refused as a key rejection', probe?.reason === 'refused' && probe?.refusal === 'key', JSON.stringify(probe))
  check('a rejection outranks the wall another model answered', seen.join(',') === 'gemini-a,gemini-b,gemini-a,gemini-b', JSON.stringify(seen))
  check('a rejected pass adopts nothing', probe?.how === undefined && probe?.recovered === undefined && payload.keys.every((key) => key.state !== 'active'), JSON.stringify(probe))
  check('the rejected key stays set aside with its reason', byRef.get('APIPLUS_GOOGLE_K1')?.state === 'exhausted' && byRef.get('APIPLUS_GOOGLE_K1')?.reason === 'key', JSON.stringify(payload.keys))
// The field is the user's own slot: a pass restores whatever it held, so a
// rejected key is visible either as the field's key or as a row - never gone.
check('the rejected key is still shown in the card',
  byRef.get('APIPLUS_GOOGLE_K1')?.inField === true
    || rowsOf(payload).some((row) => row.ref === 'APIPLUS_GOOGLE_K1'),
  JSON.stringify(payload.keys))
}

// 12. The stream dies with no provider status: nothing was proven, so nothing is
// adopted and the pass says the probe was inconclusive.
{
  const k1 = 'AIza-unreachable'
  const seen = []
  const env = await boot('probe-inconclusive', { [FIELD]: k1, APIPLUS_GOOGLE_K1: k1 }, oneSetAside(), {
    listModels: [{ id: 'gemini-a' }, { id: 'gemini-b' }],
    // The second model would answer, so only a pass that stops on the transport
    // error leaves it untried.
    stream: perModel({ 'gemini-a': () => brokenStream(), 'gemini-b': () => acceptedProbe() }, seen),
  })
  const payload = await env.post({ action: 'refresh', route: 'google' })
  const probe = payload.lastProbe
  check('a transport failure is refused as an error', probe?.reason === 'refused' && probe?.refusal === 'error', JSON.stringify(probe))
  check('an inconclusive pass adopts nothing', probe?.how === undefined && probe?.recovered === undefined && payload.keys.every((key) => key.state !== 'active'), JSON.stringify(probe))
  check('a transport failure ends the pass instead of guessing', seen.length === 1 && seen[0] === 'gemini-a', JSON.stringify(seen))
  check('an inconclusive key is left set aside', payload.keys.length === 1 && payload.keys[0].state === 'exhausted' && payload.keys[0].reason === 'limit', JSON.stringify(payload.keys))
  check('an error pass still counts the key it tried', probe?.checked === 1, JSON.stringify(probe))
}

// 13. A refresh on a pool with no keys at all is the only case left with nothing
// to check now that a manual pass walks the whole pool.
{
  const env = await boot('probe-nothing', { [FIELD]: 'AIza-live' }, { keys: [], hasFieldKey: false }, {
    listModels: [{ id: 'gemini-a' }],
    stream: () => { throw new Error('a refresh with nothing to check must not call the provider') },
  })
  const payload = await env.post({ action: 'refresh', route: 'google' })
  const pool = env.stored()
  const probe = payload.lastProbe
  check('a pool with no keys records nothing-to-check', probe?.reason === 'nothing-to-check', JSON.stringify(probe))
  check('nothing-to-check counts no key and is manual', probe?.checked === 0 && probe?.mode === 'manual', JSON.stringify(probe))
  check('nothing-to-check names no model and adopts nothing', probe?.model === undefined && probe?.how === undefined && probe?.recovered === undefined && probe?.refusal === undefined, JSON.stringify(probe))
  check('a no-op refresh changes no key state', pool.keys.length === 0, JSON.stringify(pool.keys))
  check('a no-op refresh leaves the field alone', env.values.get(FIELD) === 'AIza-live', env.values.get(FIELD))
}

// 14. A healthy pool where the provider answers a quota wall for both keys: the
// button must report that it tested two keys, instead of looking dead.
{
  const k1 = 'AIza-active'
  const k2 = 'AIza-ready'
  const env = await boot('refresh-healthy-wall', { [FIELD]: k1, APIPLUS_GOOGLE_K1: k1, APIPLUS_GOOGLE_K2: k2 }, {
    keys: [
      { ref: 'APIPLUS_GOOGLE_K1', state: 'active', addedAt: 1 },
      { ref: 'APIPLUS_GOOGLE_K2', state: 'ready', addedAt: 2 },
    ],
    hasFieldKey: false,
  }, { listModels: [{ id: 'gemini-a' }], stream: () => refusedWith(429, RATE) })
  const payload = await env.post({ action: 'refresh', route: 'google' })
  const probe = payload.lastProbe
  const byRef = new Map(payload.keys.map((key) => [key.ref, key]))
  check('a healthy pool refresh tests every key', probe?.checked === 2, JSON.stringify(probe))
  check('a healthy pool refresh is refused as a wall', probe?.reason === 'refused' && probe?.refusal === 'wall', JSON.stringify(probe))
  check('a healthy pool is no longer nothing-to-check', probe?.reason !== 'nothing-to-check' && (probe?.checked ?? 0) > 0, JSON.stringify(probe))
  check('a wall on a healthy pool adopts nothing', probe?.how === undefined && probe?.recovered === undefined, JSON.stringify(probe))
  check('a wall keeps the active key active', byRef.get('APIPLUS_GOOGLE_K1')?.state === 'active' && byRef.get('APIPLUS_GOOGLE_K1')?.active === true, JSON.stringify(payload.keys))
  check('a wall keeps the ready key ready', byRef.get('APIPLUS_GOOGLE_K2')?.state === 'ready' && byRef.get('APIPLUS_GOOGLE_K2')?.active === false, JSON.stringify(payload.keys))
  check('a wall leaves the field on the active key', env.values.get(FIELD) === k1, env.values.get(FIELD))
}

// 15. The serving key itself is dead and the spare works: the pass retires the
// first with its reason, adopts the second, and clears the pool error.
{
  const k1 = 'AIza-revoked-active'
  const k2 = 'AIza-working-spare'
  const env = await boot('refresh-active-dead', { [FIELD]: k1, APIPLUS_GOOGLE_K1: k1, APIPLUS_GOOGLE_K2: k2 }, {
    keys: [
      { ref: 'APIPLUS_GOOGLE_K1', state: 'active', addedAt: 1 },
      { ref: 'APIPLUS_GOOGLE_K2', state: 'ready', addedAt: 2 },
    ],
    hasFieldKey: false,
    lastError: 'every key is exhausted',
  }, {
    // The stub answers for whichever key the pass wrote into the field.
    stream: (_request, values) => (values.get(FIELD) === k1 ? refusedWith(401, KEYDEAD_401) : acceptedProbe()),
  })
  const payload = await env.post({ action: 'refresh', route: 'google' })
  const pool = env.stored()
  const probe = payload.lastProbe
  const byRef = new Map(payload.keys.map((key) => [key.ref, key]))
  check('the dead serving key is retired for its secret', byRef.get('APIPLUS_GOOGLE_K1')?.state === 'exhausted' && byRef.get('APIPLUS_GOOGLE_K1')?.reason === 'key', JSON.stringify(payload.keys))
  check('the spare key is adopted as recovered', probe?.reason === 'recovered' && probe?.how === 'served' && probe?.recovered === 1, JSON.stringify(probe))
  check('the pass counted both keys it walked', probe?.checked === 2 && probe?.mode === 'manual', JSON.stringify(probe))
  check('the spare key is now the active one', byRef.get('APIPLUS_GOOGLE_K2')?.state === 'active', JSON.stringify(payload.keys))
  check('the spare key is written into the field', env.values.get(FIELD) === k2, env.values.get(FIELD))
  check('adoption after a dead active key clears lastError', payload.error === null && pool.lastError === undefined, JSON.stringify({ error: payload.error, stored: pool.lastError }))
}

// 16. A spent balance is the account's condition, not a window: the manual pass
// retires the key as broke and reports that verdict, not a wall.
{
  const k1 = 'AIza-broke'
  const env = await boot('probe-money', { [FIELD]: k1, APIPLUS_GOOGLE_K1: k1 }, oneSetAside(), {
    listModels: [{ id: 'gemini-a' }],
    stream: () => refusedWith(429, BALANCE),
  })
  const payload = await env.post({ action: 'refresh', route: 'google' })
  const probe = payload.lastProbe
  check('a spent balance is refused as money', probe?.reason === 'refused' && probe?.refusal === 'money', JSON.stringify(probe))
  check('a spent balance adopts nothing', probe?.how === undefined && probe?.recovered === undefined && payload.keys.every((key) => key.state !== 'active'), JSON.stringify(probe))
  check('a spent balance retires the key as broke', payload.keys.length === 1 && payload.keys[0].state === 'exhausted' && payload.keys[0].reason === 'money', JSON.stringify(payload.keys))
}

// 17. Two agents on one provider: while the first request is still streaming,
// the second one is given a different key, so one conversation cannot spend the
// credential the other is already using.
{
  const k1 = 'AIza-busy-first'
  const k2 = 'AIza-busy-second'
  /** Released once both requests are inside the provider stub. */
  let release
  const gate = new Promise((resolve) => { release = resolve })
  /** The field value each request started with, in start order. */
  const seen = []
  const stream = async function* (_request, values) {
    seen.push(values.get(FIELD))
    await gate
    yield { type: 'text-delta', text: 'ok' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const env = await boot('concurrent', { [FIELD]: k1, APIPLUS_GOOGLE_K1: k1, APIPLUS_GOOGLE_K2: k2 }, {
    keys: [
      { ref: 'APIPLUS_GOOGLE_K1', state: 'active', addedAt: 1 },
      { ref: 'APIPLUS_GOOGLE_K2', state: 'ready', addedAt: 2 },
    ],
    hasFieldKey: false,
    fieldKeyRef: 'APIPLUS_GOOGLE_K1',
  }, { stream })
  const llm = env.ctx.get('llm')
  const first = llm.stream({ provider: 'google', model: 'gemini-test' })[Symbol.asyncIterator]()
  const firstPending = first.next()
  // Let the first request reach the provider stub and hold it there.
  await new Promise((resolve) => setTimeout(resolve, 25))
  const second = llm.stream({ provider: 'google', model: 'gemini-test' })[Symbol.asyncIterator]()
  const secondPending = second.next()
  await new Promise((resolve) => setTimeout(resolve, 25))
  const during = env.values.get(FIELD)
  release()
  await firstPending
  await secondPending
  check('both requests reached the provider', seen.length === 2, JSON.stringify(seen))
  check('the first request keeps the key it started with', seen[0] === k1, JSON.stringify(seen))
  check('a second agent on the same provider is given another key', seen[1] === k2, JSON.stringify(seen))
  check('the reference holds the second request key while it runs', during === k2, during)
  check('the pool shows the key that is being used', env.stored().keys.find((key) => key.state === 'active')?.ref === 'APIPLUS_GOOGLE_K2', JSON.stringify(env.stored().keys))
}

// 18. Refresh now adopts a spare key: the key that lived in the provider field
// must be copied to a private reference before that field is overwritten.
{
  const k1 = 'AIza-field-key'
  const k2 = 'AIza-extra-key'
  const env = await boot('probe-detach', { [FIELD]: k1, APIPLUS_GOOGLE_K1: k2 }, {
    keys: [
      { ref: FIELD, state: 'active', addedAt: 1 },
      { ref: 'APIPLUS_GOOGLE_K1', state: 'ready', addedAt: 2 },
    ],
    hasFieldKey: true,
    fieldKeyRef: FIELD,
  }, {
    listModels: [{ id: 'gemini-a' }],
    stream: (_request, values) => (values.get(FIELD) === k1 ? refusedWith(429, RATE) : acceptedProbe()),
  })
  const payload = await env.post({ action: 'refresh', route: 'google' })
  const pool = env.stored()
  const first = pool.keys[0]
  check('probe adoption preserves the field key under a private reference',
    first.ref !== FIELD && env.values.get(first.ref) === k1, JSON.stringify({ ref: first.ref, value: env.values.get(first.ref) }))
  check('probe adoption makes the served key active in the field',
    env.values.get(FIELD) === k2 && pool.keys.find((key) => key.ref === 'APIPLUS_GOOGLE_K1')?.state === 'active',
    JSON.stringify(pool.keys))
  check('probe recovery still reports the recovered key',
    payload.lastProbe?.reason === 'recovered' && payload.lastProbe?.recovered === 1, JSON.stringify(payload.lastProbe))
}

// 19. A request already in flight keeps failover after a newer request moved
// the active pointer to another key.
{
  const k1 = 'AIza-inflight-first'
  const k2 = 'AIza-inflight-second'
  let releaseFirst
  const gate = new Promise((resolve) => { releaseFirst = resolve })
  const seen = []
  const stream = async function* (_request, values) {
    const start = values.get(FIELD)
    seen.push(start)
    if (start === k1) {
      await gate
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_401', status: 401, message: KEYDEAD_401 } } }
      return
    }
    yield { type: 'text-delta', text: 'ok' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const env = await boot('inflight-failover', { [FIELD]: k1, APIPLUS_GOOGLE_K1: k1, APIPLUS_GOOGLE_K2: k2 }, {
    keys: [
      { ref: 'APIPLUS_GOOGLE_K1', state: 'active', addedAt: 1 },
      { ref: 'APIPLUS_GOOGLE_K2', state: 'ready', addedAt: 2 },
    ],
    hasFieldKey: false,
    fieldKeyRef: 'APIPLUS_GOOGLE_K1',
  }, { stream })
  const llm = env.ctx.get('llm')
  const firstChunks = []
  const firstRun = (async () => {
    for await (const chunk of llm.stream({ provider: 'google', model: 'gemini-test' })) firstChunks.push(chunk)
  })()
  await new Promise((resolve) => setTimeout(resolve, 25))
  for await (const chunk of llm.stream({ provider: 'google', model: 'gemini-test' })) void chunk
  releaseFirst()
  await firstRun
  const finish = firstChunks.find((chunk) => chunk.type === 'finish')
  const pool = env.stored()
  check('an in-flight request retries after a newer request moved the active key',
    finish?.reason?.kind === 'stop' && firstChunks.some((chunk) => chunk.type === 'text-delta'),
    JSON.stringify(firstChunks))
  check('the failed request retires the key it actually used',
    pool.keys.find((key) => key.ref === 'APIPLUS_GOOGLE_K1')?.state === 'exhausted'
      && pool.keys.find((key) => key.ref === 'APIPLUS_GOOGLE_K1')?.retiredFor === 'key',
    JSON.stringify(pool.keys))
  check('the replay used the active key the other request moved to',
    seen.join(',') === [k1, k2, k2].join(','), JSON.stringify(seen))
}

// 20. A one-key pool can make progress: its only refused key is set aside, and
// a manual probe can bring it back.
{
  const k1 = 'AIza-alone'
  const env = await boot('single-retire', { [FIELD]: k1, APIPLUS_GOOGLE_K1: k1 }, {
    keys: [{ ref: 'APIPLUS_GOOGLE_K1', state: 'active', addedAt: 1 }],
    hasFieldKey: false,
    fieldKeyRef: 'APIPLUS_GOOGLE_K1',
  }, {
    stream: (request) => (request.maxTokens === 1 ? acceptedProbe() : refusedWith(429, RATE)),
  })
  for await (const chunk of env.ctx.get('llm').stream({ provider: 'google', model: 'gemini-test' })) void chunk
  const stored = env.stored()
  check('a refused only key is set aside as a limit',
    stored.keys[0]?.state === 'exhausted' && stored.keys[0]?.retiredFor === 'limit', JSON.stringify(stored.keys))
  check('a refused only key records the exhausted pool',
    stored.lastError === 'every key is exhausted', stored.lastError)
  const payload = await env.post({ action: 'refresh', route: 'google' })
  check('a manual probe can restore the only key',
    payload.lastProbe?.reason === 'recovered' && payload.keys[0]?.state === 'active' && payload.error === null,
    JSON.stringify({ probe: payload.lastProbe, keys: payload.keys, error: payload.error }))
}

// 21. A transport or runtime failure in a probe is not a provider answer, so it
// must not reactivate a set-aside key.
{
  const env = await boot('probe-timeout', { [FIELD]: 'AIza-set-aside', APIPLUS_GOOGLE_K1: 'AIza-set-aside' }, oneSetAside(), {
    listModels: [{ id: 'gemini-a' }],
    stream: () => (async function* () {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'pi-ai stream idle timeout after 120000ms' } } }
    })(),
  })
  const payload = await env.post({ action: 'refresh', route: 'google' })
  check('a transport failure is not taken as proof the credential works',
    payload.lastProbe?.reason === 'refused' && payload.lastProbe?.refusal === 'error', JSON.stringify(payload.lastProbe))
  check('a transport failure leaves the key set aside',
    payload.keys.length === 1 && payload.keys[0].state === 'exhausted' && payload.keys[0].reason === 'limit',
    JSON.stringify(payload.keys))
}

// 22. DSH normalises quota failures to semantic codes; those codes must rotate
// even when the provider message uses wording the regexes do not know.
{
  const k1 = 'sk-quota-first'
  const k2 = 'sk-quota-second'
  const seen = []
  const stream = async function* (_request, values) {
    const start = values.get(FIELD)
    seen.push(start)
    if (start === k1) {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', status: 429, message: 'You have exceeded your quota' } } }
      return
    }
    yield { type: 'text-delta', text: 'ok' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const env = await boot('semantic-quota', { [FIELD]: k1, APIPLUS_GOOGLE_K1: k2 }, twoKeys, { stream })
  const chunks = []
  for await (const chunk of env.ctx.get('llm').stream({ provider: 'google', model: 'gemini-test' })) chunks.push(chunk)
  const stored = env.stored()
  check('a DSH QUOTA failure with plain wording rotates to the next key',
    stored.keys[0]?.state === 'exhausted' && stored.keys[0]?.retiredFor === 'limit' && stored.keys[1]?.state === 'active',
    JSON.stringify(stored.keys))
  check('the replay after a semantic quota failure answers',
    chunks.some((chunk) => chunk.type === 'text-delta') && chunks.find((chunk) => chunk.type === 'finish')?.reason?.kind === 'stop',
    JSON.stringify(chunks))
  check('the semantic quota replay used both keys', seen.length === 2 && seen[0] === k1 && seen[1] === k2, JSON.stringify(seen))
}

// 23. A malformed stored key entry is dropped on load instead of breaking the
// route's state and model calls.
{
  const env = await boot('bad-state', { [FIELD]: 'AIza-field', APIPLUS_GOOGLE_K1: 'AIza-live' }, {
    keys: [
      null,
      { ref: 'APIPLUS_GOOGLE_K1', state: 'ready', addedAt: 1 },
      { ref: 'not a ref', state: 'active' },
      { ref: 'APIPLUS_GOOGLE_K2', state: 'weird' },
    ],
    hasFieldKey: false,
  })
  const payload = await env.view()
  check('malformed stored key entries are dropped on load',
    payload.keys.length === 1 && payload.keys[0].ref === 'APIPLUS_GOOGLE_K1', JSON.stringify(payload.keys))
  let threw
  try {
    for await (const chunk of env.ctx.get('llm').stream({ provider: 'google', model: 'gemini-test' })) void chunk
  } catch (error) {
    threw = error
  }
  check('a route with malformed stored entries still serves model calls', threw === undefined, threw?.message)
}

// 24. A refused add must not leave the field's key adopted in the runtime pool,
// and the JSON route must refuse values the card refuses.
{
  const env = await boot('add-refused', { [FIELD]: 'AIza-already-there' }, { keys: [], hasFieldKey: false })
  const duplicate = await env.post({ action: 'add', route: 'google', key: 'AIza-already-there' })
  const after = await env.view()
  check('adding the field key again is refused as a duplicate', duplicate.error === 'that API key is already in the list', JSON.stringify(duplicate))
  check('a refused duplicate add leaves no key in the runtime pool',
    after.keys.length === 0 && env.stored().keys.length === 0, JSON.stringify(after.keys))
  const nonString = await env.post({ action: 'add', route: 'google', key: true })
  check('a non-string key is refused', nonString.error === 'the API key not a string', JSON.stringify(nonString))
  const quoted = await env.post({ action: 'add', route: 'google', key: '"AIza-quoted"' })
  check('a quoted paste is refused the way the card refuses it', quoted.error === 'the API key illegal characters', JSON.stringify(quoted))
  const envLine = await env.post({ action: 'add', route: 'google', key: 'GOOGLE_API_KEY=AIza-line' })
  check('a NAME=value paste is refused the way the card refuses it', envLine.error === 'the API key illegal characters', JSON.stringify(envLine))
}

// 25. Refresh now is a whole-pool check: every key is tested even when the
// first one answers.
{
  const calls = []
  const env = await boot('refresh-all', { [FIELD]: 'AIza-one', APIPLUS_GOOGLE_K1: 'AIza-two' }, twoKeys, {
    listModels: [{ id: 'gemini-a' }],
    stream: (request, values) => {
      if (request.maxTokens === 1) calls.push(values.get(FIELD))
      return acceptedProbe()
    },
  })
  const payload = await env.post({ action: 'refresh', route: 'google' })
  check('Refresh now checks every key of a healthy pool',
    payload.lastProbe?.checked === 2 && calls.length === 2, JSON.stringify({ probe: payload.lastProbe, calls }))
  check('the first usable key is adopted and the rest stay available',
    payload.keys.filter((key) => key.state === 'active').length === 1
      && payload.keys.some((key) => key.state === 'ready'),
    JSON.stringify(payload.keys))
}

// 26. A live request that starts while a probe is testing a set-aside key runs
// on that key, fails, and is replayed on the healthy active key.
{
  const k1 = 'AIza-race-live'
  const k2 = 'AIza-race-dead'
  let releaseProbe
  const gate = new Promise((resolve) => { releaseProbe = resolve })
  let signalProbe
  const inProbe = new Promise((resolve) => { signalProbe = resolve })
  let signalLive
  const liveEntered = new Promise((resolve) => { signalLive = resolve })
  const starts = []
  const stream = (request, values) => {
    const value = values.get(FIELD)
    if (request.maxTokens === 1) {
      if (value === k2) {
        return (async function* () {
          signalProbe()
          await gate
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_401', status: 401, message: KEYDEAD_401 } } }
        })()
      }
      return refusedWith(429, RATE)
    }
    starts.push(value)
    signalLive()
    return value === k2 ? refusedWith(401, KEYDEAD_401) : acceptedProbe()
  }
  const env = await boot('probe-live-race', { [FIELD]: k1, APIPLUS_GOOGLE_K1: k1, APIPLUS_GOOGLE_K2: k2 }, {
    keys: [
      { ref: 'APIPLUS_GOOGLE_K1', state: 'active', addedAt: 1 },
      { ref: 'APIPLUS_GOOGLE_K2', state: 'exhausted', retiredFor: 'key', addedAt: 2 },
    ],
    hasFieldKey: false,
    fieldKeyRef: 'APIPLUS_GOOGLE_K1',
  }, { listModels: [{ id: 'gemini-a' }], stream })
  const refresh = env.post({ action: 'refresh', route: 'google' })
  await inProbe
  const live = []
  const liveRun = (async () => {
    for await (const chunk of env.ctx.get('llm').stream({ provider: 'google', model: 'gemini-test' })) live.push(chunk)
  })()
  await liveEntered
  releaseProbe()
  await liveRun
  await refresh
  const stored = env.stored()
  const finish = live.find((chunk) => chunk.type === 'finish')
  check('a live request during a probe retries on the active key',
    finish?.reason?.kind === 'stop' && live.some((chunk) => chunk.type === 'text-delta'), JSON.stringify(live))
  check('the probe key, not the healthy active key, is attributed the failure',
    starts.join(',') === [k2, k1].join(','), JSON.stringify(starts))
  check('the healthy active key survives a probe race',
    stored.keys.find((key) => key.ref === 'APIPLUS_GOOGLE_K1')?.state === 'active'
      && stored.keys.find((key) => key.ref === 'APIPLUS_GOOGLE_K2')?.state === 'exhausted',
    JSON.stringify(stored.keys))
}

// 27. Refresh is coalesced per route, not for the whole plugin.
{
  const calls = []
  const stream = (request, values) => {
    const ref = request.provider === 'google' ? 'GOOGLE_API_KEY' : 'OTHER_API_KEY'
    calls.push(values.get(ref))
    return refusedWith(429, RATE)
  }
  const env = await boot('refresh-two-routes', {
    GOOGLE_API_KEY: 'sk-google',
    APIPLUS_GOOGLE_K1: 'sk-google',
    OTHER_API_KEY: 'sk-other',
    APIPLUS_OTHER_K1: 'sk-other',
  }, undefined, {
    fields: { google: 'GOOGLE_API_KEY', other: 'OTHER_API_KEY' },
    listModels: [{ id: 'm1' }],
    stream,
  }, {
    google: { keys: [{ ref: 'APIPLUS_GOOGLE_K1', state: 'exhausted', retiredFor: 'limit', exhaustedAt: 0 }], hasFieldKey: false },
    other: { keys: [{ ref: 'APIPLUS_OTHER_K1', state: 'exhausted', retiredFor: 'limit', exhaustedAt: 0 }], hasFieldKey: false },
  })
  const first = await env.post({ action: 'refresh', route: 'google' })
  const second = await env.post({ action: 'refresh', route: 'other' })
  check('refresh records a manual outcome for each route',
    first.lastProbe?.mode === 'manual' && second.lastProbe?.mode === 'manual',
    JSON.stringify({ first: first.lastProbe, second: second.lastProbe }))
  check('refreshing one route does not silence the next route',
    calls.length === 2 && env.stored('other')?.lastProbe?.mode === 'manual', JSON.stringify({ calls }))
}

// 28. Two route ids that share a slug still get distinct generated references.
{
  const env = await boot('slug-collision', {
    DOT_API_KEY: 'sk-dot-active',
    DASH_API_KEY: 'sk-dash-active',
  }, undefined, {
    fields: { 'a.b': 'DOT_API_KEY', 'a-b': 'DASH_API_KEY' },
  }, {
    'a.b': { keys: [{ ref: 'DOT_API_KEY', state: 'active', addedAt: 1 }], hasFieldKey: false },
    'a-b': { keys: [{ ref: 'DASH_API_KEY', state: 'active', addedAt: 1 }], hasFieldKey: false },
  })
  const first = await env.post({ action: 'add', route: 'a.b', key: 'sk-dot-extra' })
  const second = await env.post({ action: 'add', route: 'a-b', key: 'sk-dash-extra' })
  const dotRef = first.keys[1]?.ref
  const dashRef = second.keys[1]?.ref
  check('two route ids with the same slug get distinct generated references',
    dotRef !== undefined && dashRef !== undefined && dotRef !== dashRef, JSON.stringify({ dotRef, dashRef }))
  check('the two colliding routes store their own extra keys',
    env.values.get(dotRef) === 'sk-dot-extra' && env.values.get(dashRef) === 'sk-dash-extra',
    JSON.stringify({ dot: env.values.get(dotRef), dash: env.values.get(dashRef) }))
  check('the field credentials of both routes survive',
    env.values.get('DOT_API_KEY') === 'sk-dot-active' && env.values.get('DASH_API_KEY') === 'sk-dash-active',
    JSON.stringify([...env.values.entries()]))
}

// 29. HTTP guards: malformed JSON is a caller error, the media type is exact,
// a 405 names its allowed method, and an unsafe route is refused.
{
  const env = await boot('http-guards', { [FIELD]: 'AIza-first', APIPLUS_GOOGLE_K1: 'AIza-second' }, twoKeys)
  const badJson = await env.http({ path: '/api-plus/keys', method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })
  check('malformed JSON is a 400', badJson.status === 400 && badJson.json?.error === 'request body is not valid JSON', JSON.stringify(badJson))
  const mediaType = await env.http({
    path: '/api-plus/keys',
    method: 'POST',
    headers: { 'content-type': 'text/plain; x=application/json' },
    body: '{"action":"nope"}',
  })
  check('a non-JSON media type is refused as 415', mediaType.status === 415, JSON.stringify(mediaType))
  const wrongMethod = await env.http({ path: '/api-plus/state', method: 'POST' })
  check('a wrong method sends Allow on its 405', wrongMethod.status === 405 && wrongMethod.headers.allow === 'GET', JSON.stringify(wrongMethod))
  const badRoute = await env.http({ path: '/api-plus/state?route=__proto__', method: 'GET' })
  check('an unsafe route is a 400, not a fabricated view', badRoute.status === 400, JSON.stringify(badRoute))
}

// 30. The pool lists a key for the provider field, but the store no longer holds
// it. That must not block the switch: the stale entry is marked and a healthy
// key takes over.
{
  const env = await boot('missing-field-key', {
    APIPLUS_GOOGLE_K1: 'sk-one',
    APIPLUS_GOOGLE_K2: 'sk-two',
  }, {
    keys: [
      { ref: FIELD, state: 'active', addedAt: 1 },
      { ref: 'APIPLUS_GOOGLE_K1', state: 'ready', addedAt: 2 },
      { ref: 'APIPLUS_GOOGLE_K2', state: 'ready', addedAt: 3 },
    ],
    hasFieldKey: true,
  }, {
    // The field's own reference is empty, so the adapter reports a missing
    // credential; every pool key serves.
    stream: (_request, values) => (values.get(FIELD) === undefined
      ? (async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MISSING_CREDENTIAL', message: 'no credential' } } }
      })()
      : acceptedProbe()),
  })
  const chunks = []
  for await (const chunk of env.ctx.get('llm').stream({ provider: 'google', model: 'gemini-test' })) chunks.push(chunk)
  const pool = env.stored()
  check('a key the store lost is marked missing instead of blocking the switch',
    pool.keys[0]?.state === 'missing', JSON.stringify(pool.keys))
  check('a healthy key serves the request after the stale entry is dropped',
    chunks.find((chunk) => chunk.type === 'finish')?.reason?.kind === 'stop'
      && pool.keys.some((key) => key.state === 'active'),
    JSON.stringify({ chunks, keys: pool.keys }))
}

// 31. The provider field holds a secret no pool entry owns (a key just applied in
// the Models page). The failure belongs to that secret, so no pool key may be
// retired for it, and the pool must reclaim the field.
{
  const seen = []
  const env = await boot('foreign-field-key', {
    [FIELD]: 'sk-pasted-dead',
    APIPLUS_GOOGLE_K1: 'sk-one',
    APIPLUS_GOOGLE_K2: 'sk-two',
  }, {
    keys: [
      { ref: 'APIPLUS_GOOGLE_K1', state: 'active', addedAt: 1 },
      { ref: 'APIPLUS_GOOGLE_K2', state: 'ready', addedAt: 2 },
    ],
    hasFieldKey: false,
    fieldKeyRef: 'APIPLUS_GOOGLE_K1',
  }, {
    stream: (_request, values) => {
      const value = values.get(FIELD)
      seen.push(value)
      return value === 'sk-two' ? acceptedProbe() : refusedWith(401, KEYDEAD_401)
    },
  })
  const chunks = []
  for await (const chunk of env.ctx.get('llm').stream({ provider: 'google', model: 'gemini-test' })) chunks.push(chunk)
  const pool = env.stored()
  check('a failure of the field\'s own secret retires no pool key before it is tried',
    pool.keys[0]?.retiredFor !== 'key' || seen.includes('sk-one'),
    JSON.stringify({ keys: pool.keys, seen }))
  check('the pool reclaims the provider field after a foreign secret fails',
    env.values.get(FIELD) !== 'sk-pasted-dead', env.values.get(FIELD))
}

// 32. Refresh now must leave the user's own field value untouched, even when it
// belongs to no pool key.
{
  const env = await boot('user-field-value', {
    [FIELD]: 'sk-user-applied',
    APIPLUS_GOOGLE_K1: 'sk-active',
    APIPLUS_GOOGLE_K2: 'sk-limited',
  }, {
    keys: [
      { ref: 'APIPLUS_GOOGLE_K1', state: 'active', addedAt: 1 },
      { ref: 'APIPLUS_GOOGLE_K2', state: 'exhausted', retiredFor: 'limit', exhaustedAt: 0 },
    ],
    hasFieldKey: false,
    fieldKeyRef: 'APIPLUS_GOOGLE_K1',
  }, {
    listModels: [{ id: 'gemini-a' }],
    stream: () => refusedWith(429, RATE),
  })
  await env.post({ action: 'refresh', route: 'google' })
  check('a refresh leaves a key the user applied in the card\'s own field alone',
    env.values.get(FIELD) === 'sk-user-applied', env.values.get(FIELD))
}

// 33. A probe that WOULD recover a set-aside key must still leave a field key
// that belongs to no pool entry alone: the user's key is not a probe's to swap.
{
  const env = await boot('foreign-field-no-adopt', {
    [FIELD]: 'sk-user-applied',
    APIPLUS_GOOGLE_K1: 'sk-recovers',
    APIPLUS_GOOGLE_K2: 'sk-active',
  }, {
    keys: [
      { ref: 'APIPLUS_GOOGLE_K1', state: 'exhausted', retiredFor: 'limit', exhaustedAt: 0 },
      { ref: 'APIPLUS_GOOGLE_K2', state: 'active', addedAt: 1 },
    ],
    hasFieldKey: false,
    activeRef: 'APIPLUS_GOOGLE_K2',
    fieldKeyRef: 'APIPLUS_GOOGLE_K2',
  }, {
    listModels: [{ id: 'gemini-a' }],
    // Every probe would be served, so the old code would adopt K1 over the field.
    stream: () => acceptedProbe(),
  })
  const payload = await env.post({ action: 'refresh', route: 'google' })
  check('a probe leaves a field key no pool entry owns alone',
    env.values.get(FIELD) === 'sk-user-applied', env.values.get(FIELD))
  check('the skipped probe records that the field holds the check back',
    payload.lastProbe?.reason === 'field-held' && payload.lastProbe?.checked === 0,
    JSON.stringify(payload.lastProbe))
  check('the skipped probe adopts nothing',
    payload.keys.find((key) => key.ref === 'APIPLUS_GOOGLE_K1')?.state === 'exhausted'
      && payload.keys.find((key) => key.ref === 'APIPLUS_GOOGLE_K2')?.state === 'active',
    JSON.stringify(payload.keys))
}

// 34. An empty provider field is the user's too: a probe must not repopulate it
// from the pool behind the user's back.
{
  const env = await boot('empty-field-no-adopt', {
    APIPLUS_GOOGLE_K1: 'sk-recovers',
    APIPLUS_GOOGLE_K2: 'sk-active',
  }, {
    keys: [
      { ref: 'APIPLUS_GOOGLE_K1', state: 'exhausted', retiredFor: 'limit', exhaustedAt: 0 },
      { ref: 'APIPLUS_GOOGLE_K2', state: 'active', addedAt: 1 },
    ],
    hasFieldKey: false,
    activeRef: 'APIPLUS_GOOGLE_K2',
    fieldKeyRef: 'APIPLUS_GOOGLE_K2',
  }, {
    listModels: [{ id: 'gemini-a' }],
    stream: () => acceptedProbe(),
  })
  const payload = await env.post({ action: 'refresh', route: 'google' })
  check('an empty field is not repopulated by a probe',
    env.values.get(FIELD) === undefined, env.values.get(FIELD))
  check('an empty field records that the check was held back',
    payload.lastProbe?.reason === 'field-held' && payload.lastProbe?.checked === 0,
    JSON.stringify(payload.lastProbe))
  check('the set-aside key stays set aside behind an empty field',
    payload.keys.find((key) => key.ref === 'APIPLUS_GOOGLE_K1')?.state === 'exhausted',
    JSON.stringify(payload.keys))
}

// 35. Every candidate model must be presented with the candidate key: the field
// is restored after each one tiny request, so it has to be re-written before the
// next model of the same key. A healthy spare was otherwise judged by the old
// active key on the second model and retired as dead.
{
  const healthy = 'sk-healthy-spare'
  const revoked = 'sk-revoked-active'
  const seenByModel = []
  const env = await boot('multi-model-candidate', {
    [FIELD]: revoked,
    APIPLUS_GOOGLE_K1: healthy,
    APIPLUS_GOOGLE_K2: revoked,
  }, {
    keys: [
      { ref: 'APIPLUS_GOOGLE_K1', state: 'ready', addedAt: 1 },
      { ref: 'APIPLUS_GOOGLE_K2', state: 'active', addedAt: 2 },
    ],
    hasFieldKey: false,
    activeRef: 'APIPLUS_GOOGLE_K2',
    fieldKeyRef: 'APIPLUS_GOOGLE_K2',
  }, {
    listModels: [{ id: 'gemini-a' }, { id: 'gemini-b' }],
    stream: (request, values) => {
      const value = values.get(FIELD)
      seenByModel.push([request.model, value])
      if (value === revoked) return refusedWith(401, KEYDEAD_401)
      if (request.model === 'gemini-a') return refusedWith(400, THINKING)
      return acceptedProbe()
    },
  })
  const payload = await env.post({ action: 'refresh', route: 'google' })
  const pool = env.stored()
  check('every model of a candidate tests that candidate key',
    seenByModel.some(([model, value]) => model === 'gemini-b' && value === healthy),
    JSON.stringify(seenByModel))
  check('a healthy spare is adopted instead of being retired by the old field key',
    pool.keys.find((key) => key.ref === 'APIPLUS_GOOGLE_K1')?.state === 'active'
      && payload.lastProbe?.reason === 'recovered' && payload.lastProbe?.how === 'served',
    JSON.stringify({ keys: pool.keys, probe: payload.lastProbe }))
  check('the revoked key is still retired as dead',
    pool.keys.find((key) => key.ref === 'APIPLUS_GOOGLE_K2')?.state === 'exhausted'
      && pool.keys.find((key) => key.ref === 'APIPLUS_GOOGLE_K2')?.retiredFor === 'key',
    JSON.stringify(pool.keys))
}

// 36. The field's own key is renamed to a private reference by a concurrent
// request's switch. The request that was already using it must still retire the
// same pool entry and replay on the key the other request made active.
{
  const FIELD_DEAD = 'sk-first-dead'
  const SPARE = 'sk-second-live'
  let releaseFirst
  const gate = new Promise((resolve) => { releaseFirst = resolve })
  let enteredFirst
  const entered = new Promise((resolve) => { enteredFirst = resolve })
  const stream = (_request, values) => {
    if (values.get(FIELD) === FIELD_DEAD) {
      return (async function* () {
        enteredFirst()
        await gate
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_401', status: 401, message: KEYDEAD_401 } } }
      })()
    }
    return acceptedProbe()
  }
  const env = await boot('detach-rename-race', { [FIELD]: FIELD_DEAD, APIPLUS_GOOGLE_K1: SPARE }, {
    keys: [
      { ref: FIELD, state: 'active', addedAt: 1 },
      { ref: 'APIPLUS_GOOGLE_K1', state: 'ready', addedAt: 2 },
    ],
    hasFieldKey: true,
    activeRef: FIELD,
  }, { stream })
  const llm = env.ctx.get('llm')
  const firstChunks = []
  const firstRun = (async () => {
    for await (const chunk of llm.stream({ provider: 'google', model: 'gemini-test' })) firstChunks.push(chunk)
  })()
  await entered
  for await (const chunk of llm.stream({ provider: 'google', model: 'gemini-test' })) void chunk
  releaseFirst()
  await firstRun
  const finish = firstChunks.find((chunk) => chunk.type === 'finish')
  const pool = env.stored()
  check('a concurrent reference rename does not detach an in-flight failure from its key',
    finish?.reason?.kind === 'stop' && firstChunks.some((chunk) => chunk.type === 'text-delta'),
    JSON.stringify(firstChunks))
  check('the renamed key is retired by its identity, not its old reference',
    pool.keys[0]?.state === 'exhausted' && pool.keys[0]?.retiredFor === 'key' && pool.keys[0]?.ref !== FIELD,
    JSON.stringify(pool.keys))
  check('the other request\'s active key serves the replay',
    pool.keys[1]?.state === 'active' && env.values.get(FIELD) === SPARE,
    JSON.stringify({ keys: pool.keys, field: env.values.get(FIELD) }))
}

// 37. When a failure belongs to no pool entry and the reclaim finds no usable
// key, the pool must say so instead of leaving the card on a stale active key.
{
  const env = await boot('unattributable-empty', { APIPLUS_GOOGLE_K1: 'sk-lost' }, {
    keys: [{ ref: 'APIPLUS_GOOGLE_K1', state: 'active', addedAt: 1 }],
    hasFieldKey: false,
  }, {
    stream: () => refusedWith(401, KEYDEAD_401),
  })
  env.values.delete('APIPLUS_GOOGLE_K1')
  for await (const chunk of env.ctx.get('llm').stream({ provider: 'google', model: 'gemini-test' })) void chunk
  const payload = await env.view()
  check('a failed reclaim records the exhausted pool',
    env.stored().lastError === 'every key is exhausted' && payload.error === 'every key is exhausted',
    JSON.stringify({ error: payload.error, stored: env.stored().lastError }))
  check('the key whose value was gone is marked missing',
    payload.keys[0]?.state === 'missing', JSON.stringify(payload.keys))
}

// 38. A field key whose value is gone is marked missing; once another key takes
// the field, the stale "field key is key 1" flag must be cleared too.
{
  const env = await boot('missing-field-flag', { APIPLUS_GOOGLE_K1: 'sk-healthy' }, {
    keys: [
      { ref: FIELD, state: 'active', addedAt: 1 },
      { ref: 'APIPLUS_GOOGLE_K1', state: 'ready', addedAt: 2 },
    ],
    hasFieldKey: true,
  }, {
    stream: (_request, values) => (values.get(FIELD) === undefined
      ? (async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MISSING_CREDENTIAL', message: 'no credential' } } }
      })()
      : acceptedProbe()),
  })
  const chunks = []
  for await (const chunk of env.ctx.get('llm').stream({ provider: 'google', model: 'gemini-test' })) chunks.push(chunk)
  const payload = await env.view()
  check('the request recovers after its field key turned out to be missing',
    chunks.find((chunk) => chunk.type === 'finish')?.reason?.kind === 'stop'
      && payload.keys.find((key) => key.ref === 'APIPLUS_GOOGLE_K1')?.state === 'active',
    JSON.stringify({ chunks, keys: payload.keys }))
  check('the lost field key is marked missing and no longer claims to be the field key',
    payload.keys.find((key) => key.ref === FIELD)?.state === 'missing' && payload.hasFieldKey === false,
    JSON.stringify({ keys: payload.keys, hasFieldKey: payload.hasFieldKey }))
}

console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1
