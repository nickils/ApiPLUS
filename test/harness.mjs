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
    listConfigurableProviders: () => [{ provider: 'google', settingsNs: 'providers', settingsPath: ['google'] }],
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
  const settings = { describe: () => [{ ns: 'providers', value: { google: { apiKeyEnv: FIELD } } }] }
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

async function boot(name, initial, pool, options) {
  const dir = mkdtempSync(join(tmpdir(), `apiplus-${name}-`))
  process.env.DSH_PROFILE_DIR = dir
  mkdirSync(join(dir, 'api-plus'), { recursive: true })
  writeFileSync(join(dir, 'api-plus', 'state.json'), JSON.stringify({ version: 1, providers: { google: pool } }, null, 2))
  const env = makeContext(initial, pool, options)
  const { apply } = await import(`${new URL('../index.js', import.meta.url).href}?${name}`)
  apply(env.ctx)
  const stored = () => JSON.parse(readFileSync(join(dir, 'api-plus', 'state.json'), 'utf8')).providers.google
  /** Read the payload exactly as the settings card does. */
  const view = async () => {
    const handler = env.routes.get('/api-plus/state')
    let body = ''
    const response = { writeHead() {}, end(chunk) { body = String(chunk) } }
    await handler({ headers: { host: '127.0.0.1:65131' }, method: 'GET', url: '/api-plus/state?route=google' }, response)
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
  return { ...env, stored, view, post }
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
  const env = await boot('probe-accepted', { [FIELD]: 'AIza-stale-field', APIPLUS_GOOGLE_K1: k1 }, oneSetAside(), {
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
  const env = await boot('probe-served', { [FIELD]: 'AIza-stale-field', APIPLUS_GOOGLE_K1: k1 }, oneSetAside(), {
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
  check('the rejected key is still a row in the card', rowsOf(payload).some((row) => row.ref === 'APIPLUS_GOOGLE_K1'), JSON.stringify(rowsOf(payload)))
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

console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1
