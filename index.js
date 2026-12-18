/**
 * ApiPLUS - multiple API keys per provider, with automatic failover.
 *
 * Design (verified against DSH 0.3.0-rc.4):
 *  - A provider profile stores an `apiKeyEnv` *reference*, and the pi-ai adapter
 *    resolves that reference through `ctx.credentials` on every request. So the
 *    active key is whatever the credential store holds for that reference; this
 *    plugin never needs its own adapter or provider type.
 *  - Key VALUES live in the credential store under generated references. The
 *    pool (which references exist, in what order, and which are exhausted) holds
 *    no secret at all and is persisted as plain JSON in the profile directory.
 *  - Exhaustion is observed on the `llm/stream` waterfall, which wraps every
 *    model call. A terminal error that means "this key cannot pay" advances the
 *    pool and replays the request once on the next key - but only while nothing
 *    has been emitted yet, so a user never sees duplicated output.
 *  - An hourly probe (and an explicit "Refresh now") tests exhausted keys with a
 *    one-token request; the first key whose credential the provider accepts
 *    becomes active again, whether or not that one request itself succeeded.
 *  - The UI is a card extension under Settings > Models, served by a small
 *    same-origin JSON route. Every route guard is applied before any read.
 *
 * @module @local/api-plus
 */

import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'

/** Stable plugin id; also the route prefix and state directory name. */
const PLUGIN_ID = 'api-plus'

/** Upper bound on keys per provider; a longer list is a configuration mistake. */
const MAX_KEYS_PER_PROVIDER = 20
/** Upper bound on the accepted key length, in characters. */
const MAX_KEY_CHARS = 4096
/** Upper bound on the JSON body a mutating request may carry, in bytes. */
const MAX_BODY_BYTES = 16 * 1024
/** Hourly recovery probe interval. */
const PROBE_INTERVAL_MS = 60 * 60 * 1000
/**
 * How often a key set aside as limited is re-tested. A quota window is counted
 * per key and often reopens in under a minute, so waiting an hour would keep a
 * usable key idle while the pool drains.
 */
const LIMIT_SWEEP_MS = 60 * 1000
/**
 * How many quick sweeps one key may get before it falls back to the hourly pass.
 * A per-minute window reopens after one or two; a per-day cap would otherwise be
 * probed every minute for a day, spending the very quota it is waiting for.
 */
const LIMIT_SWEEP_TRIES = 10
/** One probe attempt may not outlive this, in milliseconds. */
const PROBE_TIMEOUT_MS = 20_000
/** Manual refreshes closer together than this are coalesced. */
const MANUAL_REFRESH_MIN_GAP_MS = 5_000
/** Delay before the first recovery probe after a session starts. */
const FIRST_PROBE_DELAY_MS = 60_000
/**
 * How long a spent-account verdict suppresses further key rotation. Every key of
 * one account shares the balance, so walking the pool would only spend requests
 * and retire healthy keys.
 */
const SHARED_BLOCK_MS = 10 * 60 * 1000
/** How many models one probe may try for one key before judging the credential. */
const PROBE_MODEL_TRIES = 3

/** Characters an HTTP header can carry and no provider issues beyond. */
const LEGAL_KEY = /^[\x21-\x7E]+$/

/** A credential reference name; the credential seam accepts only these. */
const LEGAL_REF = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * A provider route id this plugin will store. Route ids come from the wire, so
 * they are validated before they become state keys: the leading character is
 * alphanumeric, and the dangerous object-prototype names never reach a lookup.
 */
const SAFE_ROUTE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/
const RESERVED_ROUTES = new Set(['__proto__', 'constructor', 'prototype'])

/** Whether a route id may be used as a state key. */
function safeRoute(route) {
  return typeof route === 'string'
    && route.length > 0
    && route.length <= 200
    && SAFE_ROUTE.test(route)
    && !RESERVED_ROUTES.has(route)
}

/** A limit scoped to one model: another model still works on the same key. */
const MODEL_SCOPE = /per[\s._-]*model\b|\b(?:this|that|the|requested)\s+model\b|\bfor\s+model\b|\bmodel[\s_-]*(?:scoped|specific)\b/i

/**
 * A calendar window: day, week or month. Providers write it as "per day", "daily",
 * "RPD", or inside a CamelCase quota id such as `RequestsPerDayPerProjectPerModel`,
 * which is why the "per" here needs no word boundary in front of it.
 */
const CALENDAR_WINDOW = /\b(?:per|a|each)\s*(?:day|week|month)\b|\bdaily\b|\bweekly\b|\bmonthly\b|\brpd\b|\bdaily\s+(?:limit|quota|cap|allowance)\b|\b(?:requests?|tokens?|tpd)\s*per\s*(?:day|month)\b|per(?:day|week|month)/i

/** A sub-day window: the same key works again in seconds or minutes. */
const SHORT_WINDOW = /per[\s._-]*(?:second|sec|minute|min|hour)\b|\b(?:rps|rpm|tpm|tps)\b|\btoo\s+many\s+requests\b|\brequests?[\s_-]*per[\s_-]*(?:sec|min)\b|\bthrottl\w*\b|\brate[\s_-]*limit/i

/**
 * Words that make a message about an allowance rather than about the request's
 * shape. "This model" alone is not enough: providers say it in validation
 * errors too ("thinking level is not supported for this model"), which must
 * never cost a key.
 */
const QUOTA_WORDS = /\bquota\b|\ballowance\b|\bexceed(?:ed|s|ing)?\b|\blimit(?:ed|s)?\b|\brate\s*limit\b|\btoo\s+many\s+requests\b|\bthrottl/i

/** The secret itself is dead; no scope argument can rescue it. */
const KEY_DEAD = /(?:(?:api|subscription|secret|access)[\s_-]*key|credentials?|auth(?:entication)?\s+token)[\s\S]{0,32}?\b(?:invalid|incorrect|revoked|expired|disabled|deleted|malformed|unusable|not\s+(?:valid|found|active|authorized))\b|\b(?:invalid|incorrect|revoked|expired|disabled|deleted|malformed|unusable)\b[\s\S]{0,32}?\b(?:api|subscription|secret|access)[\s_-]*key\b|\bkey\b[\s\S]{0,24}?\b(?:invalid|revoked|expired|disabled|deleted|malformed)\b/i

/** A wall a different key cannot clear: network, region, policy. */
const NOT_KEY_SPECIFIC = /\b(?:firewall|virtual\s+network|vnet|ip\s+(?:address|allowlist|filter)|region|residency|country|territory|moderation)\b|\bcontent\s+(?:\w+\s+){0,2}?polic\w*|\bSERVICE_DISABLED\b|\b(?:api|service)\b[\s\S]{0,40}\b(?:has\s+not\s+been\s+(?:used|enabled)|not\s+enabled|is\s+disabled)\b|\bpermission\b[\s\S]{0,40}\b(?:denied|required|not\s+granted)\b|\bdoes\s+not\s+have\s+permission\b/i

/**
 * A spent balance. This is the one condition no other key of that account can
 * outlive, so it is matched on money words only - never on the words a provider
 * uses for a quota window ("exceeded your current quota" is both).
 */
const BALANCE_DEAD = /insufficient[\s._-]*(?:quota|credits?|balance|funds?|budget)|\bout\s+of\s+(?:credits?|funds?|balance)|\bcredits?\s+balance\b|\b(?:balance|credits?)\s+(?:is\s+|are\s+)?(?:too\s+low|exhausted|depleted|empty|zero|gone)\b|\bpayment\s+required\b|\bbilling[\s._-]*(?:hard[\s._-]*limit|not\s+active|disabled|required|unpaid)|\bbilling\b[\s\S]{0,24}\b(?:not\s+enabled|disabled|required|enable)\b|\bprepay\w*|\b(?:spend|spending)\s+limit\b/i

/**
 * A quota window, a free tier, or a per-project allowance. The key works again
 * when the window rolls over, and another account's key may work right now, so
 * the key is set aside without ever calling the account broke. Google names one
 * of these in every 429 body (`RESOURCE_EXHAUSTED`, quota ids such as
 * `GenerateRequestsPerDayPerProjectPerModel-FreeTier`).
 */
const WINDOW_QUOTA = /\bRESOURCE_EXHAUSTED\b|\bQuotaFailure\b|\bfree[\s._-]*tier\b|\bper[\s._-]*(?:second|minute|hour|day|week|month|model|project|request)\b|\bquot[\s_.-]*(?:id|metric)\b[\s\S]{0,200}?per(?:second|minute|hour|day|week|month|model|project|request)/i

/**
 * Loose quota wording. Both OpenAI and Google write "You exceeded your current
 * quota, please check your plan and billing details" - OpenAI when the balance is
 * spent (and then its body also says `insufficient_quota`, which is matched
 * above), Google when a free-tier or per-day window is used up. Without the money
 * words this is a window, so it retires the key as a limit and never claims the
 * account is broke.
 */
const QUOTA_LIMIT = /\bout\s+of\s+(?:quota|budget)\b|\bbilling[\s._-]*(?:quota|account|limit|details)\b|\bexceeded\s+your\s+current\s+quota\b|\b(?:quota|allowance)\b[\s\S]{0,32}\b(?:exceeded|exhausted|depleted|used\s+up|spent)\b/i

/** Money spent, in the wording providers use for a balance once no window fits. */
const SPENT = /\bused\s+(?:all|up)\b[\s\S]{0,24}\bcredits?\b|\b(?:spend|spending)\s+limit\b[\s\S]{0,20}\b(?:reached|breached|exceeded)\b|\b(?:account|organi[sz]ation|team|subscription)\b[\s\S]{0,32}\b(?:disabled|deactivated|suspended|out\s+of\s+credit)\b/i

/** An allowance attached to this key alone (per-key cap, trial key). */
const KEY_ALLOWANCE = /\b(?:key|token)\b[\s\S]{0,32}\b(?:limit|budget|allowance|quota)\b[\s\S]{0,32}\b(?:exceeded|reached|exhausted|used\s+up)\b|\btrial\s+key\b[\s\S]{0,64}\b(?:limit|limited|exceeded|reached|used\s+up)\b/i

/** A calendar cap: no service until it rolls over. */
const PERIOD_SPENT = /\b(?:daily|monthly|weekly)\s+(?:limit|quota|allowance|cap|budget)\b|\b(?:limit|quota|allowance)\s+(?:per|for\s+the)\s+(?:day|month|week)\b|\bper\s+(?:day|month)\b[\s\S]{0,24}\b(?:reached|exceeded|exhausted)\b/i

/** How a retired key should be treated by the recovery probe. */
const RETIRE_KEY = 'key'
const RETIRE_MONEY = 'money'
const RETIRE_LIMIT = 'limit'

/**
 * Decide whether a failure says anything about the key, and which kind of
 * condition it is.
 *
 * Rotating a key can only fix a condition of the secret itself (invalid,
 * revoked, a per-key cap). It cannot fix a shared account balance, a project
 * quota, a per-minute window, a per-model limit, or a network/region wall -
 * switching keys for those burns healthy keys and still fails.
 * @param failure - the terminal failure of a model call.
 * @returns undefined to keep the key, or the reason it should be retired.
 */
function classifyFailure(failure) {
  if (failure === undefined || failure === null) return undefined
  const message = typeof failure.message === 'string' ? failure.message : ''
  const code = typeof failure.code === 'string' ? failure.code : ''
  // Status may arrive as a number, as a numeric string, or only in an HTTP_<n> code.
  const numeric = typeof failure.status === 'number' && Number.isFinite(failure.status)
    ? failure.status
    : Number.parseInt(String(failure.status ?? ''), 10)
  const coded = /^HTTP_(\d{3})$/.exec(code)
  const status = Number.isFinite(numeric) && numeric > 0 ? numeric : coded !== null ? Number(coded[1]) : 0

  // 1. The secret is dead, in wording no scope can argue with.
  if (code === 'MISSING_CREDENTIAL') return RETIRE_KEY
  if (KEY_DEAD.test(message)) return RETIRE_KEY
  // 2. A spent balance outranks an AUTH/403 code, a quota word and every wall: it
  // is the
  // account's condition, not the secret's, and no other key of that account
  // outlives it. It comes first because the walls below also match the
  // `PERMISSION_DENIED` that carries a "billing is not enabled" verdict.
  if (BALANCE_DEAD.test(message)) return RETIRE_MONEY
  // DSH's account-quota code names the shared account allowance, not a per-key
  // window, so it outranks the loose quota wording the providers all reuse.
  if (code === 'ACCOUNT_QUOTA') return RETIRE_MONEY
  // 3. A firewall, region or policy wall: the key is fine, so retire nothing.
  if (NOT_KEY_SPECIFIC.test(message)) return undefined
  // 4. This request being too large is never the key's fault, whatever the code
  // or the scope words around it ("this model's maximum context length").
  if (/\bmax[_\s-]*tokens?\b|\bcontext\s+(?:length|window)\b|\btoo\s+(?:long|large)\b/i.test(message)) return undefined
  // 5. A calendar window is the case rotation exists for: today's allowance is
  // gone, another account still has one. It has to be read before the model and
  // sub-day scopes below, because providers say "per day per model" and put a
  // `RATE_LIMIT_EXCEEDED` next to a day-long quota id.
  if (CALENDAR_WINDOW.test(message)) return RETIRE_LIMIT
  // 6. A rate or quota wall, including one scoped to a single model. Quotas are
  // counted per key (per project), so another key usually has room right now -
  // which is exactly what a pool is for. The key is set aside and comes back on
  // the quick sweep, not on the hourly one. The scope word alone is not enough:
  // "this model" also appears in validation errors, which must never cost a key.
  if (SHORT_WINDOW.test(message)
    || (MODEL_SCOPE.test(message) && QUOTA_WORDS.test(message))) return RETIRE_LIMIT
  // 7. Any other quota window or tier: set the key aside (another account may
  // serve now) without calling the account broke - it rolls over by itself.
  if (WINDOW_QUOTA.test(message)) return RETIRE_LIMIT
  // 8. The loose quota wording every provider reuses ("You exceeded your current
  // quota"): a window, unless the money words above claimed it.
  if (QUOTA_LIMIT.test(message)) return RETIRE_LIMIT
  // 9. The looser money wording, now that no window or scope was named.
  if (SPENT.test(message)) return RETIRE_MONEY
  if (code === 'AUTH' || code === 'INVALID_CREDENTIAL') return RETIRE_KEY
  if (status === 401) return RETIRE_KEY
  // 10. 402 is a payment wall; the sizing case was returned above.
  if (status === 402) return RETIRE_MONEY
  // 11. A 403 is only a dead secret when it says so. Providers also use 403 for a
  // project that has no access to a model, or an API that was never enabled, and
  // those walls are already filtered above - what is left is a genuine refusal.
  if (status === 403) return RETIRE_KEY
  // 11b. DSH normalises provider failures to semantic codes and often drops the
  // HTTP status. RATE_LIMIT and QUOTA are quota windows; QUOTA is money only when
  // the balance wording above already claimed it. A bare 429 is a limit too.
  if (code === 'RATE_LIMIT' || code === 'QUOTA') return RETIRE_LIMIT
  if (status === 429) return RETIRE_LIMIT
  // 12. An allowance attached to the key alone (a per-key cap or trial key): the
  // secret is real, only its window is spent, so it rotates like any limit.
  if (KEY_ALLOWANCE.test(message)) return RETIRE_LIMIT
  // 13. A calendar cap that named no window word above still refills on its own.
  if (PERIOD_SPENT.test(message)) return RETIRE_LIMIT
  // 14. Google's generic 429 body is "Resource has been exhausted (e.g. check
  // quota)." - the same words for a per-minute window, a per-model daily cap and
  // a spent project balance. It says nothing about the *secret*, but it does say
  // this key cannot serve: the window is per project, so another key may.
  if (/resource\s+(?:has\s+been\s+|is\s+)?exhausted/i.test(message)) return RETIRE_LIMIT
  return undefined
}

/**
 * Whether a failure says the provider refused the request rather than the key:
 * a quota or rate wall means the credential was accepted and this call was
 * turned away for a reason that says nothing about it.
 * @param failure - the terminal failure of a model call.
 */
function quotaWall(failure) {
  if (failure === undefined || failure === null) return false
  // A rejection or a spent balance is a verdict on the key or the account; a
  // quota wall is a verdict on the request, which means the key was accepted.
  const verdict = classifyFailure(failure)
  if (verdict === RETIRE_KEY || verdict === RETIRE_MONEY) return false
  const status = Number.parseInt(String(failure.status ?? ''), 10)
  if (status === 429) return true
  return /\bquota\b|resource\s+(?:has\s+been\s+|is\s+)?exhausted|\brate\s*limit\b|too\s+many\s+requests|\bthrottl/i
    .test(String(failure.message ?? ''))
}

/**
 * Failure codes DSH's runtime or adapters produce before a provider answered.
 * DSH normalises every failure to an upper-case `LLM_FAILURE_CODES` code, so
 * "all caps" no longer distinguishes a provider reply from a local/transport
 * failure. These must never be read as proof that a credential was accepted.
 */
const NO_ANSWER_CODES = new Set([
  'ABORTED', 'CLIENT_UPGRADE_REQUIRED', 'DISCOVERY_FAILED', 'DISCOVERY_UNSUPPORTED',
  'DUPLICATE_ADAPTER', 'DUPLICATE_DIRECTORY', 'DUPLICATE_DISCOVERY', 'INVALID_ADAPTER',
  'INVALID_CATALOG', 'INVALID_CONFIG', 'INVALID_DIRECTORY', 'INVALID_DISCOVERY',
  'INVALID_MODEL_CONTEXT', 'INVALID_MODEL_INFO', 'INVALID_MODEL_MAX_TOKENS',
  'INVALID_MODEL_REASONING', 'INVALID_PREPARED_CALL', 'INVALID_REPLAY_STATE',
  'MISSING_CREDENTIAL', 'NO_ADAPTER', 'NO_CREDENTIAL_STORE', 'NO_DISCOVERY',
  'PI_AI_ERROR', 'REGISTRATION_DISPOSED', 'REQUEST_EXTENSION', 'REQUEST_HEADERS',
  'STREAM_CLOSED', 'TIMEOUT', 'TRANSPORT', 'UNKNOWN', 'UNSTORABLE_PROVIDER_ID',
])

/**
 * Whether a failure came back from the provider rather than from the call
 * failing outright.
 *
 * A provider's answer carries an HTTP status or one of its own error codes
 * (`INVALID_REQUEST`, `UNKNOWN_MODEL`, `HTTP_503`), and a provider only answers
 * a request it accepted the credential for. A transport, config or runtime
 * failure carries one of the {@link NO_ANSWER_CODES} and says nothing about the
 * key, even though DSH also spells those codes in upper case.
 * @param failure - the failure a probe request reported.
 */
function providerAnswered(failure) {
  if (failure === undefined || failure === null) return false
  const status = Number.parseInt(String(failure.status ?? ''), 10)
  if (Number.isFinite(status) && status > 0) return true
  if (typeof failure.code !== 'string') return false
  // Codes the runtime raises before the provider is reached are not answers.
  if (NO_ANSWER_CODES.has(failure.code)) return false
  // An all-caps token is a provider or adapter code; a JavaScript error name is
  // mixed case. DSH's HTTP_<n> codes also arrive here without a status.
  return /^[A-Z][A-Z0-9_]*$/.test(failure.code)
}

/** Mask a secret for display: enough to recognize, not enough to use. */
function mask(value) {
  const text = String(value ?? '')
  if (text.length === 0) return ''
  if (text.length <= 8) return '•'.repeat(text.length)
  return `${text.slice(0, 4)}••••${text.slice(-4)}`
}

/** Turn a provider route into the uppercase fragment of a credential reference. */
function routeSlug(route) {
  return String(route).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'PROVIDER'
}

/** The conventional reference the Models page writes for a route. */
function derivedRef(route) {
  return `${routeSlug(route)}_API_KEY`
}

/** A ping of the exact route for generated references; the slug alone is lossy. */
function routeHash(route) {
  return createHash('sha1').update(String(route)).digest('hex').slice(0, 8).toUpperCase()
}

/** A pasted NAME=value line or a quoted paste: the card refuses both. */
const ENV_LINE = /^[A-Z][A-Z0-9_]*=[^=]/

/** Whether the value is wrapped in one matching pair of quotes. */
function isQuotedValue(value) {
  const first = value[0]
  if (first !== '"' && first !== "'" && first !== '`') return false
  return value.length > 1 && value.endsWith(first)
}

/** Validate and trim one supplied key. */
function normalizeKey(raw) {
  if (typeof raw !== 'string') return { ok: false, reason: 'not-a-string' }
  const value = raw.trim()
  if (value.length === 0) return { ok: false, reason: 'blank' }
  if (value.length > MAX_KEY_CHARS) return { ok: false, reason: 'too-long' }
  // Mirror the Models card's judge, so the JSON route cannot store a paste the
  // card itself refuses.
  if (ENV_LINE.test(value) || isQuotedValue(value) || !LEGAL_KEY.test(value)) {
    return { ok: false, reason: 'illegal-characters' }
  }
  return { ok: true, value }
}

/** Validate a stored reference before it is handed to the credential seam. */
function legalRef(ref) {
  return typeof ref === 'string' && LEGAL_REF.test(ref)
}

/** Read one value out of a nested settings object. */
function atPath(root, path) {
  let node = root
  for (const segment of path ?? []) {
    if (node === null || typeof node !== 'object') return undefined
    node = node[segment]
  }
  return node
}

/** The profile directory this process writes plugin state into. */
function profileDirectory() {
  const explicit = process.env.DSH_PROFILE_DIR
  if (typeof explicit === 'string' && explicit.length > 0) return explicit
  const profile = process.env.DSH_PROFILE || 'desktop'
  return join(homedir(), '.dsh', 'profiles', profile)
}

/** Serialize async work per key so overlapping requests cannot interleave. */
function createLocks() {
  const tails = new Map()
  return async function withLock(name, operation) {
    const previous = tails.get(name) ?? Promise.resolve()
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const tail = previous.then(() => gate)
    tails.set(name, tail)
    await previous
    try {
      return await operation()
    } finally {
      release()
      if (tails.get(name) === tail) tails.delete(name)
    }
  }
}

/** The states a stored pool entry may have. */
const KEY_STATES = new Set(['active', 'ready', 'exhausted', 'missing'])
/** The reasons a stored pool entry may have been retired for. */
const RETIRED_FOR = new Set([RETIRE_KEY, RETIRE_MONEY, RETIRE_LIMIT])

/** Keep only the public shape of a stored probe record. */
function sanitizeProbe(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = {}
  for (const field of ['mode', 'model', 'reason', 'how', 'refusal']) {
    if (typeof value[field] === 'string') record[field] = value[field]
  }
  for (const field of ['at', 'checked', 'recovered']) {
    if (Number.isFinite(value[field])) record[field] = value[field]
  }
  return record
}

/**
 * Trust only the documented shape of one persisted pool. A hand-edited or
 * older entry must never reach a lookup and break a whole route.
 * @param raw - the pool object read from state.json.
 * @returns the cleaned pool, or undefined when the outer shape is wrong.
 */
function sanitizePool(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.keys)) return undefined
  const seen = new Set()
  const keys = []
  for (const key of raw.keys) {
    if (keys.length >= MAX_KEYS_PER_PROVIDER) break
    if (key === null || typeof key !== 'object' || Array.isArray(key)) continue
    if (typeof key.ref !== 'string' || !legalRef(key.ref) || seen.has(key.ref)) continue
    if (!KEY_STATES.has(key.state)) continue
    seen.add(key.ref)
    const clean = { ref: key.ref, state: key.state }
    if (Number.isFinite(key.addedAt)) clean.addedAt = key.addedAt
    if (Number.isFinite(key.exhaustedAt)) clean.exhaustedAt = key.exhaustedAt
    if (RETIRED_FOR.has(key.retiredFor)) clean.retiredFor = key.retiredFor
    if (Number.isInteger(key.sweeps) && key.sweeps >= 0) clean.sweeps = key.sweeps
    keys.push(clean)
  }
  const pool = { keys }
  if (typeof raw.activeRef === 'string' && legalRef(raw.activeRef)) pool.activeRef = raw.activeRef
  if (typeof raw.fieldKeyRef === 'string' && legalRef(raw.fieldKeyRef)) pool.fieldKeyRef = raw.fieldKeyRef
  if (raw.hasFieldKey === true) pool.hasFieldKey = true
  if (Number.isFinite(raw.lastProbeAt)) pool.lastProbeAt = raw.lastProbeAt
  const lastProbe = sanitizeProbe(raw.lastProbe)
  if (lastProbe !== undefined) pool.lastProbe = lastProbe
  const lastQuickProbe = sanitizeProbe(raw.lastQuickProbe)
  if (lastQuickProbe !== undefined) pool.lastQuickProbe = lastQuickProbe
  if (typeof raw.lastError === 'string') pool.lastError = raw.lastError
  if (raw.sharedBlock !== null && typeof raw.sharedBlock === 'object' && Number.isFinite(raw.sharedBlock.at)) {
    pool.sharedBlock = { at: raw.sharedBlock.at }
  }
  return pool
}

/**
 * The plugin's live state, storage, and operations.
 *
 * State shape (no secrets):
 *   { version: 1, providers: { [route]: { keys: [{ ref, state, addedAt, exhaustedAt? }], lastProbeAt?, lastError? } } }
 */
class ApiPlusRuntime {
  constructor(ctx) {
    this.ctx = ctx
    this.withLock = createLocks()
    /** Pool per provider route. A Map keeps a route id from ever reaching an object prototype. */
    this.pools = new Map()
    /** Shared first read, so concurrent callers cannot see an empty pool. */
    this.loadPromise = undefined
    this.saveQueue = Promise.resolve()
    /** Options objects belonging to this plugin's own probes; failover ignores them. */
    this.probeCalls = new WeakSet()
    /** Calls this plugin replays itself; the listener must pass them straight through. */
    this.selfCalls = new WeakSet()
    /** Per-route clock for coalescing rapid Refresh presses. */
    this.lastManualRefreshAt = new Map()
    /** Routes already warned about a missing settings namespace. */
    this.warnedRefs = new Set()
    /** Live model requests per route, so a second one can take its own key. */
    this.inFlight = new Map()
    this.file = join(profileDirectory(), PLUGIN_ID, 'state.json')
    this.logger = ctx.logger
  }

  /** The credential seam, when the composition mounts one. */
  get credentials() {
    return this.ctx.get('credentials')
  }

  /** The LLM registry, when the composition mounts one. */
  get llm() {
    return this.ctx.get('llm')
  }

  /** The settings seam, when the composition mounts one. */
  get settings() {
    return this.ctx.get('settings')
  }

  // ---------------------------------------------------------------- storage

  /** Read the state file once into memory. A corrupt file starts empty. */
  load() {
    // Every request path may call this; the read happens once and everyone waits
    // for the same result instead of racing an empty pool into a save.
    if (this.loadPromise === undefined) this.loadPromise = this.readState()
    return this.loadPromise
  }

  /** The one actual read behind {@link load}. */
  async readState() {
    try {
      const raw = await readFile(this.file, 'utf8')
      const parsed = JSON.parse(raw)
      const providers = parsed?.providers
      if (providers !== null && typeof providers === 'object') {
        for (const [route, pool] of Object.entries(providers)) {
          // A stored key that is not a legal route, or a pool of the wrong
          // shape, is dropped rather than trusted.
          if (!safeRoute(route)) continue
          const clean = sanitizePool(pool)
          if (clean !== undefined) this.pools.set(route, clean)
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.logger?.warn?.(`${PLUGIN_ID}: ignoring unreadable state file (${error?.code ?? error?.name ?? 'error'})`)
        if (error instanceof SyntaxError) {
          try {
            // Keep the unreadable file so its pool order can be recovered by hand
            // instead of the first save silently replacing it.
            await rename(this.file, `${this.file}.bad-${Date.now()}`)
          } catch {
            // Best effort: the warning above is still the only record if this fails.
          }
        }
      }
    }
  }

  /** Persist the pool, coalescing concurrent writers. */
  save() {
    this.saveQueue = this.saveQueue.then(async () => {
      const body = JSON.stringify({ version: 1, providers: Object.fromEntries(this.pools) }, null, 2)
      try {
        await mkdir(dirname(this.file), { recursive: true })
        const temporary = `${this.file}.${process.pid}.tmp`
        await writeFile(temporary, body, { encoding: 'utf8', mode: 0o600 })
        await rename(temporary, this.file)
      } catch (error) {
        this.logger?.warn?.(`${PLUGIN_ID}: could not persist state (${error?.code ?? 'error'})`)
      }
    })
    return this.saveQueue
  }

  // ------------------------------------------------------------- resolution

  /** The directory row that addresses one provider route. */
  entryOf(route) {
    const llm = this.llm
    if (llm === undefined) return undefined
    try {
      return llm.listConfigurableProviders().find((entry) => entry.provider === route)
    } catch {
      return undefined
    }
  }

  /**
   * The credential reference the provider adapter actually reads for a route:
   * the reference its resolved profile names, or the conventional one the
   * Models page writes when the profile names none.
   * @param route - provider route id.
   * @returns a legal credential reference name.
   */
  targetRef(route) {
    const entry = this.entryOf(route)
    const settings = this.settings
    if (entry !== undefined && settings !== undefined) {
      try {
        let namespaceSeen = false
        for (const descriptor of settings.describe()) {
          if (descriptor.ns !== entry.settingsNs) continue
          namespaceSeen = true
          const profile = atPath(descriptor.value, entry.settingsPath)
          const named = profile?.apiKeyEnv
          if (legalRef(named)) return named
        }
        // No descriptor carries this provider's namespace - it is dormant or its
        // settings entry is not live. The conventional name is a guess then, so say
        // so once instead of silently writing a reference the adapter never reads.
        if (!namespaceSeen && !this.warnedRefs.has(route)) {
          this.warnedRefs.add(route)
          this.logger?.warn?.(`${PLUGIN_ID}: no live settings entry for "${route}"; falling back to ${derivedRef(route)}`)
        }
      } catch {
        // Fall through to the conventional name.
      }
    }
    return derivedRef(route)
  }

  /** One pool entry, created on demand. */
  poolOf(route, create = false) {
    let pool = this.pools.get(route)
    if (pool === undefined && create) {
      pool = { keys: [] }
      this.pools.set(route, pool)
    }
    return pool
  }

  /** A generated credential reference not used by any key of this pool yet. */
  freshRef(route, pool) {
    const used = new Set(pool.keys.map((key) => key.ref))
    // The readable slug alone is lossy (`a.b` and `a-b` both become `A_B`), so
    // the exact route is digested too. A double underscore cannot occur in a
    // slug, so no reference generated in the old shape collides with this one.
    const tag = routeHash(route)
    for (let ordinal = 1; ordinal <= MAX_KEYS_PER_PROVIDER + 1; ordinal += 1) {
      const ref = `APIPLUS_${routeSlug(route)}__${tag}_K${ordinal}`
      if (!used.has(ref)) return ref
    }
    return undefined
  }

  /**
   * Copy the provider field's own key out of the provider reference.
   *
   * The key living in the provider field uses the reference the provider profile
   * names, which is exactly the slot another key must be written into. Before
   * that overwrite its value is copied to a reference of its own, so it can
   * still be retried later instead of being destroyed by the switch.
   * @param route - provider route id.
   * @param pool - that route's pool.
   * @returns whether the field is safe to overwrite: true when no pool key lives
   *   there or the copy succeeded, false when it needed to be copied and could not be.
   */
  async detachPrimary(route, pool) {
    const target = this.targetRef(route)
    const primary = pool.keys.find((key) => key.ref === target)
    if (primary === undefined) return true
    const credentials = this.credentials
    if (credentials === undefined) return false
    const value = await this.valueOf(primary)
    if (value === undefined) {
      // Nothing is stored at the field reference, so there is nothing to lose:
      // the entry is merely stale. Refusing here would block every switch and
      // drain the healthy part of the pool.
      this.markKey(route, pool.keys.indexOf(primary), 'missing')
      // No pool entry lives in the provider's own slot any more.
      if (pool.hasFieldKey === true) pool.hasFieldKey = false
      return true
    }
    const ref = this.freshRef(route, pool)
    if (ref === undefined) return false
    try {
      await credentials.set(ref, value)
    } catch {
      return false
    }
    primary.ref = ref
    if (pool.activeRef === target) pool.activeRef = ref
    if (pool.fieldKeyRef === target) pool.fieldKeyRef = ref
    // From here on no pool entry lives in the provider's own field: the field
    // mirrors whichever key is active, so the list is no longer "key 1 plus the rest".
    pool.hasFieldKey = false
    return true
  }

  /** Index of the key that currently serves requests, or -1 when none does. */
  activeIndexOf(pool) {
    if (pool === undefined || pool.keys.length === 0) return -1
    const recorded = pool.activeRef
    if (typeof recorded === 'string') {
      const index = pool.keys.findIndex((key) => key.ref === recorded)
      if (index >= 0 && pool.keys[index].state === 'active') return index
    }
    return pool.keys.findIndex((key) => key.state === 'active')
  }

  /**
   * Index of the key whose value the provider field is showing, or -1.
   *
   * The field is a single credential slot: whichever key was written into it
   * last is the one the card displays, and listing that key again would show the
   * same secret twice. A pool written before this was tracked records nothing,
   * so the value itself is the last word - it is the only thing the field and the
   * pool entry are guaranteed to share.
   * @param route - provider route id.
   * @param pool - that route's pool.
   */
  async fieldKeyIndex(route, pool) {
    if (pool === undefined || pool.keys.length === 0) return -1
    const active = this.activeIndexOf(pool)
    const fieldValue = await this.valueOf({ ref: this.targetRef(route) })
    // The Models page writes the field too, so an active entry counts only while
    // the field still holds that entry's value.
    if (active >= 0) {
      if (fieldValue !== undefined && await this.valueOf(pool.keys[active]) === fieldValue) return active
      if (fieldValue === undefined) return -1
    }
    const recorded = pool.fieldKeyRef
    if (typeof recorded === 'string') {
      const index = pool.keys.findIndex((key) => key.ref === recorded)
      // The field is the provider's own credential slot: the Models page writes
      // it too, so the recorded key counts only while it still holds that value.
      if (index >= 0 && fieldValue !== undefined && await this.valueOf(pool.keys[index]) === fieldValue) {
        return index
      }
    }
    if (fieldValue === undefined) return -1
    for (const [index, key] of pool.keys.entries()) {
      if (await this.valueOf(key) === fieldValue) return index
    }
    return -1
  }

  /**
   * Index of the key whose value is in the provider field right now, without
   * trusting the active pointer. A probe can put another key there temporarily,
   * and a failed request must be attributed to the key it actually resolved.
   * @param route - provider route id.
   * @param pool - that route's pool.
   * @returns the matching index, or -1 when the field holds no pool key.
   */
  async fieldRefIndexOf(route, pool) {
    if (pool === undefined || pool.keys.length === 0) return -1
    const fieldValue = await this.valueOf({ ref: this.targetRef(route) })
    if (fieldValue === undefined) return -1
    const active = this.activeIndexOf(pool)
    if (active >= 0 && await this.valueOf(pool.keys[active]) === fieldValue) return active
    for (const [index, key] of pool.keys.entries()) {
      if (index !== active && await this.valueOf(key) === fieldValue) return index
    }
    return -1
  }

  /**
   * The entry that already stores a value, if any.
   * @param pool - a route's pool.
   * @param value - the secret being added.
   * @param skipRef - a reference to leave out, when it is the one being replaced.
   */
  async duplicateOf(pool, value, skipRef) {
    for (const key of pool?.keys ?? []) {
      if (key.ref === skipRef) continue
      if (await this.valueOf(key) === value) return key.ref
    }
    return undefined
  }

  /**
   * Index that should serve the next request: the key already active, otherwise
   * the first one still able to work. Keys set aside as exhausted or missing
   * are never chosen, which is what makes a fresh pool usable and a fully spent
   * one fail loudly.
   */
  candidateIndexOf(pool) {
    const active = this.activeIndexOf(pool)
    if (active >= 0) return active
    if (pool === undefined) return -1
    return pool.keys.findIndex((key) => key.state === 'ready' || key.state === 'active')
  }

  /** The value of one key, or `undefined` when its credential is gone. */
  async valueOf(key) {
    const credentials = this.credentials
    if (credentials === undefined || !legalRef(key?.ref)) return undefined
    try {
      const resolved = await credentials.resolve(key.ref)
      const value = typeof resolved?.value === 'string' ? resolved.value : undefined
      return value !== undefined && value.length > 0 ? value : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Make the credential reference the adapter reads hold the active key.
   * @param route - provider route id.
   * @returns the index now active, or -1 when nothing could be written.
   */
  async activate(route) {
    const pool = this.poolOf(route)
    if (pool === undefined) return -1
    return this.activateIndex(route, this.candidateIndexOf(pool))
  }

  /**
   * Make the credential reference the adapter reads hold one chosen key.
   * @param route - provider route id.
   * @param index - position in the pool, or -1 to leave the reference alone.
   * @returns the index now active, or -1 when nothing could be written.
   */
  async activateIndex(route, index) {
    const pool = this.poolOf(route)
    const credentials = this.credentials
    if (pool === undefined || credentials === undefined || index < 0) return -1
    // Serving a key other than the one already in the provider field would
    // overwrite it, so the field's own key is preserved first.
    if (index > 0 && !(await this.detachPrimary(route, pool))) {
      this.logger?.warn?.(`${PLUGIN_ID}: could not preserve the key in the provider field for "${route}"`)
      return -1
    }
    const value = await this.valueOf(pool.keys[index])
    if (value === undefined) {
      this.markKey(route, index, 'missing')
      return this.activate(route)
    }
    const ref = this.targetRef(route)
    try {
      await credentials.set(ref, value)
      pool.keys.forEach((key, position) => {
        if (position === index) key.state = 'active'
        else if (key.state === 'active') key.state = 'ready'
        if (key.state === 'active' || key.state === 'ready') {
          delete key.exhaustedAt
          delete key.retiredFor
          delete key.sweeps
        }
      })
      pool.activeRef = pool.keys[index].ref
      // The field now shows this key, so its row would only repeat it.
      pool.fieldKeyRef = pool.keys[index].ref
      pool.lastError = undefined
      await this.save()
      return index
    } catch (error) {
      // Persist only the reference and an error code: a seam message may carry a
      // local path, and the card maps this prefix to its own copy.
      pool.lastError = `could not write credential ${ref} (${error?.code ?? error?.name ?? 'write failed'})`
      this.logger?.warn?.(`${PLUGIN_ID}: could not store the active key for "${route}" (${error?.code ?? 'write failed'})`)
      return -1
    }
  }

  /** Note that one model request for this route has started streaming. */
  requestStarted(route) {
    this.inFlight.set(route, (this.inFlight.get(route) ?? 0) + 1)
  }

  /** Note that one model request for this route has finished. */
  requestEnded(route) {
    const remaining = (this.inFlight.get(route) ?? 1) - 1
    if (remaining > 0) this.inFlight.set(route, remaining)
    else this.inFlight.delete(route)
  }

  /**
   * Which key should serve the request that is starting now.
   *
   * The first request on a route uses the key already in the reference. While
   * another request on the same route is still streaming, the next usable key
   * that is not the serving one takes over, so two agents of one provider do not
   * spend the same credential - and one rate limit does not stop both. Only a key
   * that is still `ready` is offered: an exhausted one has already been refused.
   * @param route - provider route id.
   * @returns the pool entry written for this request, or undefined to keep the current one.
   */
  async assignKeyFor(route) {
    const pool = this.poolOf(route)
    if (pool === undefined || pool.keys.length < 2) return undefined
    // One request in flight is this one; a higher count means another is busy.
    if ((this.inFlight.get(route) ?? 0) < 2) return undefined
    const active = this.activeIndexOf(pool)
    if (active < 0) return undefined
    for (let step = 1; step < pool.keys.length; step += 1) {
      const index = (active + step) % pool.keys.length
      if (pool.keys[index].state !== 'ready') continue
      const written = await this.activateIndex(route, index)
      if (written >= 0) {
        this.logger?.debug?.(`${PLUGIN_ID}: "${route}" is busy, key ${written + 1} serves this request`)
        // Return the entry, not its reference: the reference can be renamed by a
        // later activation while this request is still in flight.
        return pool.keys[written]
      }
    }
    return undefined
  }

  /**
   * Record one key's state and drop the active pointer when it leaves active.
   * @param route - provider route id.
   * @param index - position in the pool.
   * @param state - the new state.
   * @param reason - why it was retired, when it was.
   */
  markKey(route, index, state, reason) {
    const pool = this.poolOf(route)
    const key = pool?.keys?.[index]
    if (key === undefined) return
    key.state = state
    // The verdict always comes from the failure just seen: a stale "money" must
    // not survive into a later rate-limit retirement of the same key.
    if (reason === undefined) delete key.retiredFor
    else key.retiredFor = reason
    if (state === 'exhausted') {
      key.exhaustedAt = Date.now()
      // A fresh retirement starts its own quick-sweep budget.
      delete key.sweeps
    } else {
      delete key.exhaustedAt
      delete key.retiredFor
      delete key.sweeps
    }
    if (pool.activeRef === key.ref && state !== 'active') delete pool.activeRef
  }

  /**
   * Put one key's value into the provider field without changing any state.
   * Used when every remaining key is exhausted: the provider must still hold a
   * real secret rather than the reference of one that was just deleted.
   */
  async writeField(route, key) {
    const credentials = this.credentials
    if (credentials === undefined || key === undefined) return false
    const value = await this.valueOf(key)
    if (value === undefined) return false
    try {
      await credentials.set(this.targetRef(route), value)
      const pool = this.poolOf(route)
      if (pool !== undefined) pool.fieldKeyRef = key.ref
      return true
    } catch {
      return false
    }
  }

  /**
   * Mark the key this request used exhausted and make a usable key serve next.
   * @param route - provider route id.
   * @param onlyKey - the pool entry the failed request actually used, when known.
   *   Identity (not its reference string) is what counts: a concurrent activation
   *   can rename the entry's reference while the request is still in flight.
   * @returns whether a usable key is now serving.
   */
  async advance(route, onlyKey, reason) {
    return this.withLock(`pool:${route}`, async () => {
      const pool = this.poolOf(route)
      if (pool === undefined) return false
      let index
      if (onlyKey !== undefined) {
        // Attribute the failure to the key the request used, not to whichever
        // key a newer request has since made active. Object identity survives a
        // reference rename done by detachPrimary.
        index = pool.keys.indexOf(onlyKey)
        if (index < 0) return false
      } else {
        index = this.candidateIndexOf(pool)
        if (index < 0) return false
      }
      const key = pool.keys[index]
      // A key another request already retired keeps its verdict; this request
      // still gets to replay on whichever key is serving now.
      if (key.state !== 'exhausted') this.markKey(route, index, 'exhausted', reason)
      // A spent account allowance is shared by every key of that account: note
      // it so the rest of the pool is not spent proving the same thing.
      if (reason === RETIRE_MONEY) pool.sharedBlock = { at: Date.now() }
      const next = await this.activate(route)
      if (next < 0) {
        pool.lastError = 'every key is exhausted'
        await this.save()
        return false
      }
      this.logger?.info?.(`${PLUGIN_ID}: "${route}" switched to key ${next + 1}`)
      return true
    })
  }

  /**
   * Run the same model call again from inside the failover listener.
   *
   * The continuation cordis hands a hook (`next`) may be called **once** per
   * dispatch: a second call throws "next() called multiple times". So a retry
   * cannot reuse it — it opens a fresh `llm.stream()`, which is a new dispatch
   * and therefore also re-resolves the credential the switch has just written.
   * The call is marked beforehand so this listener lets it pass straight
   * through instead of rotating again.
   * @param options - the model call being replayed.
   */
  async *streamAgain(options) {
    const llm = this.llm
    if (llm === undefined) return
    // Re-entrancy is tracked per call, keyed by the options object: two
    // concurrent requests may each need a replay, so a process-global depth
    // would starve the second one into an empty stream. Marking the same object
    // still makes an accidental nest of one call terminate here.
    if (this.selfCalls.has(options)) return
    this.selfCalls.add(options)
    try {
      yield* llm.stream(options)
    } finally {
      this.selfCalls.delete(options)
    }
  }

  // ---------------------------------------------------------------- probing

  /**
   * Model ids worth testing for a route, cheapest first, caching the answer.
   *
   * `listModels` never contacts the provider: it reports the models the route is
   * configured to serve, or the installed catalog. A route with none of them
   * cannot be probed at all, which is a different answer from "the key is bad".
   * @param route - provider route id.
   * @returns up to {@link PROBE_MODEL_TRIES} model ids, possibly empty.
   */
  async probeModels(route) {
    if (this.probeModelCache === undefined) this.probeModelCache = new Map()
    const cached = this.probeModelCache.get(route)
    if (cached !== undefined) return cached
    try {
      const models = await this.llm.listModels(route)
      const ids = (models ?? [])
        .map((model) => model?.id)
        .filter((id) => typeof id === 'string' && id.length > 0)
        .slice(0, PROBE_MODEL_TRIES)
      if (ids.length > 0) {
        this.probeModelCache.set(route, ids)
        return ids
      }
    } catch {
      // A route without a catalog cannot be probed this way.
    }
    return []
  }

  /**
   * Run one minimal request.
   * @param route - provider route id.
   * @param model - model id to call.
   * @param signal - aborts the request at the probe's timeout.
   * @returns `{ accepted, failure }`: whether the endpoint served the call, and
   *   the provider's own failure when it did not.
   */
  async tinyRequest(route, model, signal) {
    const options = {
      provider: route,
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ok' }] }],
      maxTokens: 1,
      signal,
    }
    // Probes reuse the configured route, so the failover listener must not rotate mid-probe.
    this.probeCalls.add(options)
    try {
      for await (const chunk of this.llm.stream(options)) {
        if (chunk?.type === 'finish') {
          const kind = chunk.reason?.kind
          const failure = kind === 'error' ? chunk.reason.failure : undefined
          return { accepted: kind === 'stop' || kind === 'max-tokens' || kind === 'tool-calls', failure }
        }
      }
      return { accepted: false }
    } catch (error) {
      return { accepted: false, failure: { code: error?.name, message: String(error?.message ?? '') } }
    } finally {
      this.probeCalls.delete(options)
    }
  }

  /**
   * Test keys against a one-token request and adopt the first whose credential
   * the provider accepts.
   *
   * A probe asks whether the *credential* is accepted, not whether one model can
   * answer: a 400 that names a model or a thinking level means the request
   * reached the provider, so the key works and only that request was refused. A
   * quota wall says the account is alive with the window closed, and only an
   * authentication rejection or a spent balance is a verdict on the key.
   *
   * `manual` (the card's Refresh now) tests every key, in pool order, so the user
   * can ask whether the whole pool still works without waiting for a failure; a
   * rejection there sets that key aside. `hourly` revisits only the set-aside
   * keys, because a key already in use is proven by real traffic.
   * @param route - provider route id.
   * @param mode - `manual`, `hourly`, or `quick` (the short sweep for layers
   *   closed only by a quota window); recorded in `pool.lastProbe`, or in
   *   `pool.lastQuickProbe` so a sweep never overwrites a card result.
   * @returns the index adopted, or -1 when no key recovered.
   */
  async probe(route, mode) {
    return this.withLock(`pool:${route}`, async () => {
      const pool = this.poolOf(route)
      if (pool === undefined) return -1
      // A background sweep must not borrow the provider's live credential slot
      // while a real request is streaming on it.
      if (mode !== 'manual' && (this.inFlight.get(route) ?? 0) > 0) return -1
      /**
       * Record what this pass achieved. A refresh that changes no key state was
       * otherwise indistinguishable from a button that does nothing.
       */
      const finish = async (outcome) => {
        const at = Date.now()
        const record = { at, mode, ...outcome }
        pool.lastProbeAt = at
        // A background sweep must not overwrite what the card reports after a
        // press, so the quick cadence keeps its own record.
        if (mode === 'quick') pool.lastQuickProbe = record
        else pool.lastProbe = record
        await this.save()
        return typeof outcome.recovered === 'number' ? outcome.recovered : -1
      }
      const credentials = this.credentials
      // A pass that cannot run still has to say so, or the button looks dead.
      if (credentials === undefined || this.llm === undefined) {
        return finish({ checked: 0, reason: 'error' })
      }
      /**
       * Make one key serve again. This is the only state a probe changes: the key
       * becomes active, any other active key steps back to ready, and the chosen
       * key's retirement is forgotten.
       * @param index - position in the pool.
       * @param how - `served` or `accepted`, for the log line.
       */
      const adopt = (index, how) => {
        pool.keys.forEach((candidate, position) => {
          if (position === index) {
            candidate.state = 'active'
            delete candidate.exhaustedAt
            delete candidate.retiredFor
            delete candidate.sweeps
          } else if (candidate.state === 'active') {
            candidate.state = 'ready'
          }
        })
        pool.activeRef = pool.keys[index].ref
        // The field now shows this key, so its row would only repeat it.
        pool.fieldKeyRef = pool.keys[index].ref
        delete pool.lastError
        this.logger?.info?.(`${PLUGIN_ID}: "${route}" key ${index + 1} recovered (${mode}, ${how})`)
      }
      // Why the keys this pass could not adopt were refused, kept worst first: a
      // rejected key or a spent balance outranks a check that never reached the
      // provider, which itself outranks a quota wall - a wall is evidence the
      // credential was accepted and only the request was turned away.
      let refusal
      const note = (verdict) => {
        if (verdict === 'key') refusal = 'key'
        else if (verdict === 'money') {
          if (refusal !== 'key') refusal = 'money'
        } else if (verdict === 'error') {
          if (refusal !== 'key' && refusal !== 'money') refusal = 'error'
        } else if (refusal === undefined) {
          refusal = 'wall'
        }
      }
      // An explicit refresh asks about the whole pool, including the keys in use.
      // The background sweeps visit only set-aside keys, and never a spent
      // balance, which cannot recover on its own. `quick` is the short cadence
      // for quota windows: it skips a key retired moments ago, so a burst of
      // failures does not spend requests re-testing the same key immediately.
      const now = Date.now()
      const candidates = pool.keys
        .map((key, index) => ({ key, index }))
        .filter(({ key }) => {
          if (mode === 'manual') return true
          if (key.state !== 'exhausted' || key.retiredFor === RETIRE_MONEY) return false
          if (mode === 'quick') {
            return key.retiredFor === RETIRE_LIMIT
              && (key.sweeps ?? 0) < LIMIT_SWEEP_TRIES
              && now - (key.exhaustedAt ?? 0) >= LIMIT_SWEEP_MS
          }
          return true
        })
      if (candidates.length === 0) {
        // A background sweep with nothing eligible has nothing to report; only a
        // manual press should record a visible outcome.
        return mode === 'manual' ? finish({ checked: 0, reason: 'nothing-to-check' }) : -1
      }
      const models = await this.probeModels(route)
      // A provider with no model to call cannot be tested at all. Say so, rather
      // than returning as though the keys had been tried and refused.
      if (models.length === 0) return finish({ checked: 0, reason: 'no-model' })
      const target = this.targetRef(route)
      // A probe writes candidate secrets into the provider's own credential slot.
      // Preserve the key living there first, or adopting/restoring would destroy it.
      if (!(await this.detachPrimary(route, pool))) {
        return finish({ checked: 0, reason: 'error' })
      }
      /**
       * What the provider field held when the pass began. The field is the user's
       * own slot - the Models page writes it too - so a probe may only write
       * through it while it already holds a value some pool key owns. An empty
       * field, or a key just applied there, belongs to the user: leave both the
       * field and the pool alone instead of adopting a pool key over it.
       */
      const fieldBefore = await this.valueOf({ ref: target })
      /** The pool key whose value the field holds, or -1 when none does. */
      let restoreIndex = -1
      if (fieldBefore !== undefined) {
        for (const [index, key] of pool.keys.entries()) {
          if (await this.valueOf(key) === fieldBefore) {
            restoreIndex = index
            break
          }
        }
      }
      if (restoreIndex < 0) {
        return mode === 'manual' ? finish({ checked: 0, reason: 'field-held' }) : -1
      }
      /** The value every candidate write is undone with. */
      const restore = fieldBefore
      let checked = 0
      /** The key whose value the field holds when nothing is adopted. */
      let lastWritten = -1
      /** Keys this pass retired, so a pass never leaves the field on a dead key. */
      const retired = new Set()
      /**
       * The first usable key of a manual pass. It is adopted only after every
       * candidate has been checked, so Refresh now actually tests the whole pool.
       */
      let recoveredIndex = -1
      let recoveredHow
      let recoveredValue
      for (const { key, index } of candidates) {
        const value = await this.valueOf(key)
        if (value === undefined) {
          this.markKey(route, index, 'missing')
          retired.add(index)
          continue
        }
        checked += 1
        // Count the quick attempts on this key so a window that does not reopen
        // soon stops costing a probe every minute.
        if (mode === 'quick') key.sweeps = (key.sweeps ?? 0) + 1
        /** Whether some model actually served the one-token call. */
        let served = false
        /** A provider answer proving the credential was accepted, if any. */
        let accepted
        /** A verdict on the key itself, which no other model can change. */
        let rejected
        /** Whether some model answered with a quota wall. */
        let wall = false
        /** Whether a check threw before any provider answer. */
        let inconclusive = false
        /** Whether the candidate could not be put into the provider field. */
        let writeFailed = false
        for (const model of models) {
          // The adapter resolves the credential when a call starts, so the
          // candidate must be in the field for EACH model of its walk. The
          // restore below still puts the serving key back as soon as a call ends,
          // keeping the field's exposure to one request at a time.
          try {
            await credentials.set(target, value)
            lastWritten = index
          } catch {
            writeFailed = true
            break
          }
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
          let outcome
          try {
            outcome = await this.tinyRequest(route, model, controller.signal)
          } finally {
            clearTimeout(timer)
            // A probe must never let a live request run on the key it is only
            // testing: put the serving key back as soon as the test call ends,
            // so the candidate is in the reference only for that one request.
            try {
              await credentials.set(target, restore)
              lastWritten = restoreIndex
            } catch {
              // The reference already held this value; nothing to undo.
            }
          }
          // 1. Served: the endpoint answered, so this key works.
          if (outcome?.accepted === true) {
            served = true
            break
          }
          // 5. Inconclusive: the call threw before any provider answer, which says
          // nothing about the credential - and no other model will change that.
          if (!providerAnswered(outcome?.failure)) {
            inconclusive = true
            break
          }
          const verdict = classifyFailure(outcome.failure)
          // 4. Rejected: an authentication answer or a spent balance condemns the
          // key itself, so the walk ends here.
          if (verdict === RETIRE_KEY || verdict === RETIRE_MONEY) {
            rejected = verdict
            break
          }
          // 3. Limited: the account is alive and the window is closed, so this key
          // cannot serve now - but another model may, so keep walking.
          if (quotaWall(outcome.failure)) {
            wall = true
            continue
          }
          // 2. Accepted: the provider answered this request itself, so the
          // credential was accepted and only the request was refused. A served
          // call is better evidence, so keep walking for one.
          accepted = outcome.failure
        }
        if (writeFailed) {
          note('error')
          continue
        }
        // A rejection outranks everything; otherwise a served call wins, and an
        // "accepted" refusal still proves the credential works.
        if (rejected === undefined && (served || accepted !== undefined)) {
          const how = served ? 'served' : 'accepted'
          if (mode !== 'manual') {
            adopt(index, how)
            // The per-call restore above put the previous key back; the adopted
            // key is the one live requests now resolve, so it must own the field.
            try {
              await credentials.set(target, value)
              lastWritten = index
            } catch {
              // A write failure leaves the old value; the state still says active.
            }
            return finish({ checked, model: models[0], reason: 'recovered', how, recovered: index })
          }
          // Manual refresh checks every key; the first usable one is adopted
          // after the whole list has been walked.
          if (recoveredIndex < 0) {
            recoveredIndex = index
            recoveredHow = how
            recoveredValue = value
          }
          continue
        }
        // A key set aside as broke that now answers with a quota wall was never
        // broke: the account is alive and only the window is closed. That also
        // puts it back on the hourly sweep, which skips spent balances.
        if (rejected === undefined && wall && key.retiredFor === RETIRE_MONEY) {
          key.retiredFor = RETIRE_LIMIT
          this.logger?.info?.(`${PLUGIN_ID}: "${route}" key ${index + 1} is limited, not broke (${mode})`)
        }
        if (rejected !== undefined) {
          note(rejected)
          // A key the provider rejected is dead, and an explicit pass says so:
          // that is what lets the card stop offering it.
          if (mode === 'manual') {
            this.markKey(route, index, 'exhausted', rejected)
            retired.add(index)
          }
        } else if (inconclusive) {
          note('error')
        } else if (wall) {
          note('wall')
        } else {
          note('error')
        }
        this.logger?.debug?.(`${PLUGIN_ID}: "${route}" key ${index + 1} still unusable (${mode})`)
      }
      if (recoveredIndex >= 0) {
        adopt(recoveredIndex, recoveredHow)
        // The per-call restore put the old active key back; the adopted key must
        // now own the field for live requests.
        try {
          await credentials.set(target, recoveredValue)
          lastWritten = recoveredIndex
        } catch {
          // A write failure leaves the old value; the state still says active.
        }
        return finish({
          checked,
          model: models[0],
          reason: 'recovered',
          how: recoveredHow,
          recovered: recoveredIndex,
        })
      }
      // Nothing recovered: put the field back exactly as the pass found it. It is
      // the user's own slot, so a value that belongs to no pool key (a key just
      // applied in the Models page) must not be replaced by the pool's active key.
      if (restore !== undefined) {
        try {
          await credentials.set(target, restore)
          lastWritten = restoreIndex
        } catch {
          // The field already held this value; nothing to restore.
        }
      }
      // The field must never keep a retired key while another one can serve: a
      // pass that retired the key it was showing hands the field to the next one.
      if (retired.has(lastWritten)) {
        const next = await this.activate(route)
        if (next < 0) pool.lastError = 'every key is exhausted'
      }
      return finish({
        checked,
        model: models[0],
        reason: checked === 0 ? 'gone' : 'refused',
        ...(checked === 0 ? {} : { refusal: refusal ?? 'error' }),
      })
    })
  }

  /** Probe every provider that has at least one exhausted key. */
  async probeAll(reason) {
    for (const [route, pool] of this.pools) {
      if (!pool?.keys?.some((key) => key.state === 'exhausted')) continue
      // A provider the Models page no longer declares cannot be probed; its pool
      // stays visible so the user can still clear the remaining keys.
      if (this.entryOf(route) === undefined) continue
      try {
        await this.probe(route, reason)
      } catch (error) {
        this.logger?.warn?.(`${PLUGIN_ID}: probe of "${route}" failed (${error?.name ?? 'error'})`)
      }
    }
  }

  // -------------------------------------------------------------- mutations

  /**
   * Add one key for a route: store the secret, then append its reference.
   * @param route - provider route id.
   * @param draft - the raw key as typed.
   * @returns the public view of the pool.
   */
  async addKey(route, draft) {
    const checked = normalizeKey(draft)
    if (!checked.ok) throw new BadRequest(`the API key ${checked.reason.replaceAll('-', ' ')}`)
    if (!safeRoute(route)) throw new BadRequest('a provider route is required')
    // Only a route the Models page actually declares may be managed: an unknown
    // route would otherwise let a caller write into an arbitrary credential
    // reference through the derived name.
    if (this.entryOf(route) === undefined) throw new BadRequest('that provider is not configurable here')
    const credentials = this.credentials
    if (credentials === undefined) throw new BadRequest('the credential store is unavailable')

    return this.withLock(`pool:${route}`, async () => {
      const current = this.poolOf(route)
      // Work on a copy so a refused add (duplicate secret, no free slot) cannot
      // leave a materialised key or the field's adoption behind in the live pool.
      const pool = current === undefined ? { keys: [] } : { ...current, keys: [...current.keys] }
      if (pool.keys.length >= MAX_KEYS_PER_PROVIDER) {
        throw new BadRequest(`a provider holds at most ${MAX_KEYS_PER_PROVIDER} keys`)
      }
      // The first extra key adopts the key already in the provider field as
      // key 1, so the list under the field is "key 1, then these extras".
      if (pool.keys.length === 0) {
        const target = this.targetRef(route)
        try {
          const existing = await credentials.resolve(target)
          if (typeof existing?.value === 'string' && existing.value.length > 0) {
            pool.keys.push({ ref: target, state: 'ready', addedAt: Date.now() })
            // Key 1 is the card's own field; the rows the UI adds start at key 2.
            pool.hasFieldKey = true
          }
        } catch {
          // No existing credential to adopt; the extras stand alone.
        }
      }
      const ref = this.freshRef(route, pool)
      if (ref === undefined) throw new BadRequest('no free key slot is available')
      // Two entries holding the same secret would rotate onto the same key and,
      // worse, the card would show the field's key twice.
      if (await this.duplicateOf(pool, checked.value) !== undefined) {
        throw new BadRequest('that API key is already in the list')
      }

      await credentials.set(ref, checked.value)
      pool.keys.push({ ref, state: 'ready', addedAt: Date.now() })
      if (current === undefined) {
        this.pools.set(route, pool)
      } else {
        current.keys = pool.keys
        current.hasFieldKey = pool.hasFieldKey
      }
      if (this.activeIndexOf(pool) < 0) await this.activate(route)
      else await this.save()
      return this.view(route)
    })
  }

  /** Remove one key: forget the reference, unset the secret, then re-activate. */
  async removeKey(route, ref) {
    if (!safeRoute(route) || !legalRef(ref)) throw new BadRequest('a provider route and a key reference are required')
    return this.withLock(`pool:${route}`, async () => {
      const pool = this.poolOf(route)
      if (pool === undefined) throw new BadRequest('this provider has no keys')
      const index = pool.keys.findIndex((key) => key.ref === ref)
      if (index < 0) throw new BadRequest('that key is not in the pool')
      const target = this.targetRef(route)
      const removed = pool.keys[index]
      const livesInField = removed.ref === target
      const removedFieldKey = pool.hasFieldKey === true && index === 0
      // Read the value before dropping the entry: when this was the last key the
      // provider field still holds it, and the field must keep a real secret.
      const removedValue = await this.valueOf(removed)
      pool.keys.splice(index, 1)
      if (removedFieldKey) pool.hasFieldKey = false
      if (pool.activeRef === ref) delete pool.activeRef
      const credentials = this.credentials

      // Serve something real after the removal: the next usable key, otherwise
      // the first remaining key, otherwise the value just removed.
      const remaining = this.candidateIndexOf(pool)
      if (remaining >= 0) {
        await this.activate(route)
      } else if (pool.keys.length > 0) {
        await this.writeField(route, pool.keys[0])
      } else if (removedValue !== undefined && !livesInField) {
        try { await credentials?.set(target, removedValue) } catch {}
        // Nothing in the pool owns the field any more, so no row may hide behind it.
        delete pool.fieldKeyRef
      }

      if (pool.keys.length === 0) {
        // Drop the whole entry and persist the removal, so a deleted pool cannot
        // reappear on the next start as a ghost with no stored secret.
        this.pools.delete(route)
        this.lastManualRefreshAt.delete(route)
        this.probeModelCache?.delete(route)
      }
      await this.save()

      // Forget the stored secret last, and never the one the provider field
      // itself holds (key 1 lives there and is the user's own value).
      if (credentials !== undefined && !livesInField) {
        try {
          await credentials.unset(ref)
        } catch {
          // A refused unset must not strand the remaining keys.
        }
      }
      return this.view(route)
    })
  }

  /** Run the recovery probe on demand, coalescing rapid clicks on one route. */
  async manualRefresh(route) {
    if (!safeRoute(route)) throw new BadRequest('a provider route is required')
    if (this.poolOf(route) === undefined) return this.view(route)
    const now = Date.now()
    if (now - (this.lastManualRefreshAt.get(route) ?? 0) < MANUAL_REFRESH_MIN_GAP_MS) return this.view(route)
    this.lastManualRefreshAt.set(route, now)
    await this.probe(route, 'manual')
    return this.view(route)
  }

  /**
   * Replace one key's stored secret in place.
   * @param route - provider route id.
   * @param ref - the key's credential reference.
   * @param draft - the replacement key as typed.
   * @returns the public view of the pool.
   */
  async replaceKey(route, ref, draft) {
    const checked = normalizeKey(draft)
    if (!checked.ok) throw new BadRequest(`the API key ${checked.reason.replaceAll('-', ' ')}`)
    if (!safeRoute(route) || !legalRef(ref)) throw new BadRequest('a provider route and a key reference are required')
    if (this.entryOf(route) === undefined) throw new BadRequest('that provider is not configurable here')
    const credentials = this.credentials
    if (credentials === undefined) throw new BadRequest('the credential store is unavailable')
    return this.withLock(`pool:${route}`, async () => {
      const pool = this.poolOf(route)
      if (pool === undefined) throw new BadRequest('this provider has no keys')
      const index = pool.keys.findIndex((key) => key.ref === ref)
      if (index < 0) throw new BadRequest('that key is not in the pool')
      if (await this.duplicateOf(pool, checked.value, ref) !== undefined) {
        throw new BadRequest('another key already holds that secret')
      }
      await credentials.set(ref, checked.value)
      const key = pool.keys[index]
      // A replaced key is usable again, so it rejoins the rotation.
      if (key.state === 'missing' || key.state === 'exhausted') key.state = 'ready'
      delete key.exhaustedAt
      delete key.retiredFor
      delete key.sweeps
      // Keep the provider field in step when this key is the one being served.
      if (index === this.candidateIndexOf(pool)) {
        if (this.activeIndexOf(pool) < 0) {
          // A replaced key can be the only usable one: make it active, not just ready.
          await this.activate(route)
        } else {
          await credentials.set(this.targetRef(route), checked.value)
        }
      }
      await this.save()
      return this.view(route)
    })
  }

  // ------------------------------------------------------------------ views

  /** The client-safe view of one route's pool: references, states, masked previews. */
  async view(route) {
    const pool = this.poolOf(route)
    // Read a snapshot: the loop awaits credential previews, and a concurrent
    // mutation must not shift the indices reported for the list that was read.
    const snapshot = pool === undefined ? undefined : { ...pool, keys: [...pool.keys] }
    const active = this.activeIndexOf(snapshot)
    // The key whose value the card's own "API key?" field is showing: the
    // serving key, or the last one written there when no key can serve.
    const inField = await this.fieldKeyIndex(route, snapshot)
    const inFieldRef = inField >= 0 ? snapshot.keys[inField].ref : undefined
    const keys = []
    for (const [index, key] of (snapshot?.keys ?? []).entries()) {
      // The card shows the credential service's own preview, so ask for the same
      // one instead of formatting a preview of our own.
      let masked = ''
      try {
        const described = await this.credentials?.describe(key.ref)
        if (typeof described?.masked === 'string') masked = described.masked
      } catch {
        // A refused description falls back to the local preview below.
      }
      if (masked.length === 0) {
        const value = await this.valueOf(key)
        if (value !== undefined) masked = mask(value)
      }
      keys.push({
        ref: key.ref,
        index,
        state: key.state,
        primary: index === 0,
        ...key.retiredFor === undefined ? {} : { reason: key.retiredFor },
        masked,
        addedAt: key.addedAt ?? null,
        exhaustedAt: key.exhaustedAt ?? null,
        active: index === active,
        /** Already shown by the card's own field, so no row repeats it. */
        inField: index === inField,
      })
    }
    return {
      route,
      keys,
      activeIndex: active,
      /** The reference the card's own "API key?" field is currently showing. */
      fieldRef: this.targetRef(route),
      fieldKeyRef: inFieldRef ?? null,
      /** Whether the list starts with the card's own field as key 1. */
      hasFieldKey: snapshot?.hasFieldKey === true,
      lastProbeAt: snapshot?.lastProbeAt ?? null,
      /** The outcome of the last recovery probe, so a refresh is never silent. */
      lastProbe: snapshot?.lastProbe ?? null,
      error: snapshot?.lastError ?? null,
      maxKeys: MAX_KEYS_PER_PROVIDER,
    }
  }

  /** The client-safe view of every provider this plugin manages. */
  async viewAll() {
    const providers = {}
    for (const route of this.pools.keys()) {
      Object.defineProperty(providers, route, {
        value: await this.view(route),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    return { providers }
  }
}

/** A refusal caused by the caller's input rather than by the environment. */
class BadRequest extends Error {
  constructor(message) {
    super(message)
    this.name = 'BadRequest'
    this.status = 400
  }
}

// -------------------------------------------------------------------- HTTP

/** Whether the request authority is a loopback alias. */
function loopbackAuthority(authority) {
  try {
    const parsed = new URL(`http://${authority}`)
    const host = parsed.hostname.toLowerCase()
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]') return null
    return `loopback:${parsed.port === '' ? '80' : parsed.port}`
  } catch {
    return null
  }
}

/**
 * Same-origin gate for every mutating request. The server binds loopback only,
 * so a non-loopback Host also means a rewritten or rebound request. An Origin
 * that the browser sends must name the same loopback authority; the Desktop
 * shell's own scheme is admitted because only the shell can produce it.
 */
function sameOrigin(request) {
  const hostKey = loopbackAuthority(request.headers.host)
  if (hostKey === null) return false
  const origin = request.headers.origin
  if (origin === undefined || origin === '') return true
  try {
    const parsed = new URL(origin)
    if (parsed.protocol === 'dsh-app:') return true
    return loopbackAuthority(parsed.host) === hostKey
  } catch {
    return false
  }
}

/** Write one JSON response; never cached, never echoed to another origin. */
function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    ...headers,
  })
  response.end(JSON.stringify(value))
}

/** Read a bounded JSON body. */
async function readJson(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new BadRequest('request body too large')
    chunks.push(buffer)
  }
  if (size === 0) return {}
  let parsed
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new BadRequest('request body is not valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new BadRequest('a JSON object is required')
  return parsed
}

/** Register the plugin's same-origin JSON route once the web server exists. */
function registerRoutes(ctx, runtime) {
  const prefix = `/${PLUGIN_ID}`
  /**
   * Register one route, tolerating a leftover registration from a previous
   * instance of this plugin: a duplicate path must not fail the whole plugin.
   */
  const add = (path, handler) => ctx.inject(['webServer'], (host) => host.effect(() => {
    try {
      return host.webServer.register({ kind: 'exact', path, handler })
    } catch (error) {
      ctx.logger?.warn?.(`${PLUGIN_ID}: route ${path} was not registered (${error?.message ?? 'duplicate route'})`)
      return undefined
    }
  }, `${PLUGIN_ID}: ${path}`))

  add(`${prefix}/state`, async (request, response) => {
    if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted origin' })
    if (request.method !== 'GET') return sendJson(response, 405, { error: 'method not allowed' }, { allow: 'GET' })
    try {
      await runtime.load()
      const query = new URL(request.url ?? prefix, 'http://localhost').searchParams.get('route')
      if (query !== null) {
        if (!safeRoute(query)) return sendJson(response, 400, { error: 'a provider route is required' })
        return sendJson(response, 200, await runtime.view(query))
      }
      return sendJson(response, 200, await runtime.viewAll())
    } catch (error) {
      ctx.logger?.warn?.(`${PLUGIN_ID}: state read failed (${error?.name ?? 'error'})`)
      return sendJson(response, 500, { error: 'state read failed' })
    }
  })

  add(`${prefix}/keys`, async (request, response) => {
    if (!sameOrigin(request)) return sendJson(response, 403, { error: 'untrusted origin' })
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'method not allowed' }, { allow: 'POST' })
    try {
      const type = String(request.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
      if (type !== 'application/json') {
        return sendJson(response, 415, { error: 'application/json is required' })
      }
      const body = await readJson(request)
      await runtime.load()
      switch (body.action) {
        case 'add':
          return sendJson(response, 200, await runtime.addKey(body.route, body.key))
        case 'remove':
          return sendJson(response, 200, await runtime.removeKey(body.route, body.ref))
        case 'replace':
          return sendJson(response, 200, await runtime.replaceKey(body.route, body.ref, body.key))
        case 'refresh':
          return sendJson(response, 200, await runtime.manualRefresh(body.route))
        default:
          return sendJson(response, 400, { error: 'unknown action' })
      }
    } catch (error) {
      if (error instanceof BadRequest) return sendJson(response, 400, { error: error.message })
      ctx.logger?.warn?.(`${PLUGIN_ID}: key request failed (${error?.name ?? 'error'}${typeof error?.code === 'string' ? `: ${error.code}` : ''})`)
      return sendJson(response, 500, { error: 'request failed' })
    }
  })

}

// ------------------------------------------------------------------ plugin

/** Route of one call to the provider whose pool this plugin manages. */
function poolRoute(runtime, options) {
  const route = options?.provider
  if (typeof route !== 'string') return undefined
  const pool = runtime.pools.get(route)
  return pool !== undefined && pool.keys.length > 0 ? route : undefined
}

/**
 * Wrap one model call so a key-level failure replays it on the next key.
 *
 * Chunks pass through untouched. A terminal error finishes the attempt; the
 * plugin rotates only when nothing was emitted yet, because replaying after
 * partial output would duplicate the user's answer.
 */
async function* withFailover(runtime, options, next) {
  // A model call may be the first thing that happens after a start, before the
  // stored pool has been read.
  await runtime.load()
  const route = poolRoute(runtime, options)
  if (route === undefined || runtime.probeCalls.has(options) || runtime.selfCalls.has(options)) {
    yield* next()
    return
  }
  // A second agent on the same provider takes its own key when the pool has one
  // to spare, so two busy conversations cannot spend the same credential.
  runtime.requestStarted(route)
  let served
  try {
    served = await runtime.assignKeyFor(route)
  } catch {
    served = undefined
  }
  try {
    yield* failoverAttempts(runtime, route, options, next, served)
  } finally {
    runtime.requestEnded(route)
  }
}

/**
 * The attempt loop of one managed model call.
 * @param served - the reference this request was given, when it is not the active one.
 */
async function* failoverAttempts(runtime, route, options, next, served) {
  // At most one retry: one switch is enough to prove the failure was not a single
  // bad secret, and walking the whole pool turns one limit into a dead pool.
  const attempts = Math.min(2, runtime.pools.get(route)?.keys.length ?? 0)
  // The first attempt runs the caller's continuation. A retry cannot: cordis
  // forbids calling `next()` twice within one dispatch, and the second call
  // throws "next() called multiple times" instead of switching keys.
  const first = next()
  /** The failure to surface if the pool disappears before a scheduled retry. */
  let lastTerminal
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const pool = runtime.pools.get(route)
    if (pool === undefined) {
      if (attempt === 0) yield* first
      else if (lastTerminal !== undefined) yield lastTerminal
      return
    }
    // Attribute the attempt to the key whose value is in the provider field
    // right now: a probe can temporarily put another key there, and the active
    // pointer is then not what the adapter resolved. Fall back to the key this
    // request was assigned. Both are pool entries, held by identity so a
    // concurrent reference rename cannot detach the failure from its key.
    const usedIndex = await runtime.fieldRefIndexOf(route, pool)
    let inFlightKey = usedIndex >= 0 ? pool.keys[usedIndex] : undefined
    if (inFlightKey === undefined && attempt === 0 && served !== undefined) {
      inFlightKey = pool.keys.includes(served) ? served : undefined
    }
    /**
     * Whether the attempt can be charged to a key of this pool at all. The field
     * is the user's slot, so it may hold a secret the pool does not own (a key
     * just applied in the Models page, or a stale entry): retiring a pool key for
     * that failure would blame a credential the provider never saw.
     */
    const attributable = inFlightKey !== undefined
    // Chunks that carry no model output (usage, block starts, empty block ends)
    // are held back until the first real delta. A rate-limit response can arrive
    // after those, and discarding them is what lets the request move to another
    // key without the consumer ever seeing a partial attempt.
    const buffer = []
    let content = false
    let terminal
    try {
      // Attempt 0 consumes the continuation; every later attempt is a fresh
      // dispatch, which is the only way to replay on the key just activated.
      const source = attempt === 0 ? first : runtime.streamAgain(options)
      for await (const chunk of source) {
        if (chunk?.type === 'finish') {
          terminal = chunk
          break
        }
        if (content) {
          yield chunk
          continue
        }
        buffer.push(chunk)
        if (isModelOutput(chunk)) {
          content = true
          for (const held of buffer) yield held
          buffer.length = 0
        }
      }
    } catch (error) {
      if (terminal === undefined) throw error
    }
    if (terminal === undefined) {
      for (const held of buffer) yield held
      return
    }
    const retire = terminal.reason?.kind === 'error' ? classifyFailure(terminal.reason.failure) : undefined
    const failed = retire !== undefined
    if (!failed) {
      // A working call clears any account-level verdict recorded earlier.
      const pool = runtime.pools.get(route)
      if (pool !== undefined && pool.sharedBlock !== undefined) {
        delete pool.sharedBlock
        void runtime.save()
      }
    }
    if (!failed || content) {
      for (const held of buffer) yield held
      yield terminal
      return
    }
    // A spent account balance is shared by every key of that account: stop
    // rotating for a while instead of spending the rest of the pool on it.
    const blocked = runtime.pools.get(route)?.sharedBlock
    if (blocked !== undefined && typeof blocked.at === 'number' && Date.now() - blocked.at < SHARED_BLOCK_MS) {
      for (const held of buffer) yield held
      yield terminal
      return
    }
    if (!attributable) {
      // The provider refused a secret this pool does not own. Retire nothing:
      // put a key the pool does own back into the field, and spend a retry on it
      // when one is left. The reclaim alone heals the next request.
      const reclaimed = await runtime.activate(route).catch(() => -1)
      if (reclaimed < 0) {
        const current = runtime.pools.get(route)
        if (current !== undefined) {
          current.lastError = 'every key is exhausted'
          await runtime.save()
        }
        for (const held of buffer) yield held
        yield terminal
        return
      }
      if (attempt + 1 >= attempts) {
        for (const held of buffer) yield held
        yield terminal
        return
      }
      lastTerminal = terminal
      continue
    }
    const rotated = await runtime.advance(route, inFlightKey, retire).catch(() => false)
    // No key left to switch to, or no attempt left to spend on it: surface the
    // refusal. Ending here without a terminal chunk would hand the consumer an
    // empty turn, which the harness renders as an empty answer with no error.
    if (!rotated || attempt + 1 >= attempts) {
      for (const held of buffer) yield held
      yield terminal
      return
    }
    // The held chunks belong to the refused attempt and are dropped.
    lastTerminal = terminal
  }
}

/** Whether a chunk carries model output that a replay would duplicate. */
function isModelOutput(chunk) {
  switch (chunk?.type) {
    case 'text-delta':
    case 'reasoning-delta':
    case 'tool-call-delta':
      return typeof chunk.text === 'string' ? chunk.text.length > 0 : true
    case 'block-end':
      // Only a block with substance blocks a replay; an empty one is structural.
      if (chunk.block === undefined || chunk.block === null) return false
      if (chunk.block.type === 'text' || chunk.block.type === 'reasoning') {
        return typeof chunk.block.text === 'string' && chunk.block.text.length > 0
      }
      return chunk.block.type === 'tool-call'
    default:
      return false
  }
}

/** Register the failover listener when an LLM registry is mounted. */
function registerFailover(ctx, runtime) {
  ctx.inject(['llm'], (host) => host.effect(
    () => host.on('llm/stream', (options, next) => withFailover(runtime, options, next)),
    `${PLUGIN_ID}: failover`,
  ))
}

/**
 * Run the recovery probes for the lifetime of the plugin.
 *
 * Two cadences, because the two kinds of set-aside key recover on different
 * clocks: a spent quota window is per key and often reopens within a minute, so
 * it is swept every couple of minutes; a dead secret waits for the hourly pass.
 * @param ctx - the plugin's Cordis context.
 * @param runtime - the plugin runtime.
 */
function registerTimer(ctx, runtime) {
  ctx.effect(() => {
    let cancelled = false
    const timers = new Set()
    /** Run one probe loop; it reschedules itself after each pass. */
    const loop = (mode, firstDelay, interval) => {
      let handle
      let stopped = false
      const schedule = (delay) => {
        handle = setTimeout(() => {
          // The fired handle is dead; keep only the timer that will run next.
          timers.delete(handle)
          handle = undefined
          if (cancelled || stopped) return
          void runtime.probeAll(mode).catch(() => {}).finally(() => {
            if (!cancelled && !stopped) schedule(interval)
          })
        }, delay)
        handle?.unref?.()
        timers.add(handle)
      }
      schedule(firstDelay)
      return () => {
        stopped = true
        if (handle !== undefined) clearTimeout(handle)
      }
    }
    const stopHourly = loop('hourly', FIRST_PROBE_DELAY_MS, PROBE_INTERVAL_MS)
    const stopQuick = loop('quick', LIMIT_SWEEP_MS, LIMIT_SWEEP_MS)
    return () => {
      cancelled = true
      stopHourly()
      stopQuick()
      for (const handle of timers) clearTimeout(handle)
      timers.clear()
    }
  })
}

/**
 * Plugin entry.
 * @param ctx - the plugin's Cordis context.
 */
export function apply(ctx) {
  const runtime = new ApiPlusRuntime(ctx)
  // Loading is lazy and idempotent: the first read or model call triggers it.
  void runtime.load()
  registerFailover(ctx, runtime)
  registerTimer(ctx, runtime)
  registerRoutes(ctx, runtime)
}

export default apply
