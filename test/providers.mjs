/**
 * Cross-provider regression corpus for ApiPLUS's failure classifier.
 *
 * `classifyFailure` is module-private, so every verdict is checked through the
 * plugin's real behaviour: a model call whose terminal chunk is an error goes
 * through the `llm/stream` failover listener, and the listener either keeps the
 * key or retires it with `retiredFor` = 'key' | 'limit' | 'money'. A 'money'
 * verdict also has to raise the account-wide `sharedBlock`.
 *
 * The stubbing pattern is the one in harness.mjs (a fake credential store,
 * settings and `llm` around the real module, then state.json is inspected); it is
 * repeated here rather than imported so this file can vary the route per case and
 * never touches another agent's file.
 *
 * Each case: one pool of two keys. Key 1 settles with the body under test; key 2
 * answers normally, which is how the plugin tells a retired key from a kept one.
 * A `money` condition is the account's, so the stub answers it on key 2 as well -
 * a successful retry legitimately clears `sharedBlock` (index.js, "a working call
 * clears any account-level verdict"), and the point of that case is that the
 * plugin stops rotating instead of spending the rest of the pool.
 *
 * Bodies: where a provider's exact JSON is documented it is reproduced; where
 * only the documented message text is certain, the body is that text in the
 * provider's usual envelope and the case says so.
 *
 * Exit code is non-zero when any case or the provider-neutrality check fails.
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Resolved from this file so a clone runs anywhere, not only at the author's path.
const PLUGIN_FILE = fileURLToPath(new URL('../index.js', import.meta.url))
const PLUGIN_URL = new URL('../index.js', import.meta.url).href

/** Key 1 is the value the provider field holds when the call starts. */
const KEY_ONE = 'sk-first-key-0001'
/** Key 2 is the pool's second entry, written into the field by a rotation. */
const KEY_TWO = 'sk-second-key-0002'

/** Same rule as the plugin's `routeSlug`, so the pool looks like its own. */
const slugOf = (route) => route.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')
const json = (value) => JSON.stringify(value)

let moduleCounter = 0
let checkCount = 0
let failedCases = 0
const caseResults = []

/** Record one check; the caller decides whether the case as a whole passed. */
function check(ok, text, problems) {
  checkCount += 1
  if (!ok) problems.push(text)
}

/**
 * Boot the real plugin for one route with a two-key pool.
 * @param route - the provider route id the call is made under.
 * @returns the stub seams, the state file reader, and the field reference.
 */
async function boot(route) {
  const slug = slugOf(route)
  const dir = mkdtempSync(join(tmpdir(), `apiplus-prov-${slug.toLowerCase()}-`))
  process.env.DSH_PROFILE_DIR = dir
  const field = `${slug}_API_KEY`
  const second = `APIPLUS_${slug}_K1`
  mkdirSync(join(dir, 'api-plus'), { recursive: true })
  writeFileSync(join(dir, 'api-plus', 'state.json'), json({
    version: 1,
    providers: {
      [route]: {
        keys: [
          { ref: field, state: 'ready', addedAt: 1 },
          { ref: second, state: 'ready', addedAt: 2 },
        ],
        hasFieldKey: true,
      },
    },
  }))

  const values = new Map([[field, KEY_ONE], [second, KEY_TWO]])
  const credentials = {
    async resolve(ref) {
      if (!values.has(ref)) throw new Error(`no credential ${ref}`)
      return { value: values.get(ref) }
    },
    async describe(ref) {
      if (!values.has(ref)) throw new Error(`no credential ${ref}`)
      const value = values.get(ref)
      return { masked: `${value.slice(0, 4)}••••${value.slice(-4)}` }
    },
    async set(ref, value) { values.set(ref, value) },
    async unset(ref) { values.delete(ref) },
  }
  const listeners = []
  const holder = { answer: () => undefined }
  const llm = {
    listConfigurableProviders: () => [{ provider: route, settingsNs: 'providers', settingsPath: [route] }],
    listModels: async () => [{ id: 'test-model' }],
    /**
     * Every real stream reaches the registry this way: the plugin's probes, and
     * the fresh dispatch it opens to replay a refused call on the key it just
     * activated. `holder.answer` is the provider, so a replay meets the same one.
     */
    stream(request) {
      const next = singleUse(() => answerStream(values.get(field), holder.answer))
      return listeners[0] === undefined ? next() : listeners[0](request, next)
    },
  }
  const ctx = {
    logger: { warn() {}, info() {}, debug() {} },
    get: (name) => (name === 'credentials' ? credentials : name === 'llm' ? llm
      : name === 'settings' ? { describe: () => [{ ns: 'providers', value: { [route]: { apiKeyEnv: field } } }] }
        : undefined),
    inject(names, fn) {
      if (names.includes('llm')) {
        fn({ effect: (run) => { run(); return () => {} }, on: (_event, handler) => { listeners.push(handler); return () => {} } })
      } else if (names.includes('webServer')) {
        fn({ effect: (run) => { run(); return () => {} }, webServer: { register: () => () => {} } })
      }
      return {}
    },
    effect(fn) { try { fn() } catch {} return () => {} },
    on: () => () => {},
  }
  const { apply } = await import(`${PLUGIN_URL}?corpus=${moduleCounter++}`)
  apply(ctx)
  return {
    route,
    field,
    values,
    listeners,
    holder,
    stored: () => JSON.parse(readFileSync(join(dir, 'api-plus', 'state.json'), 'utf8')).providers[route],
  }
}

/** The provider refusing the call with the body under test. */
async function* refused(failure) {
  yield { type: 'finish', reason: { kind: 'error', failure } }
}

/** The provider serving the retry. */
async function* accepted() {
  yield { type: 'text-delta', text: 'ok' }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

/** The stand-in endpoint: answer(fieldValue) is the failure, or nothing at all. */
function answerStream(fieldValue, answer) {
  const failure = answer(fieldValue)
  return failure === undefined ? accepted() : refused(failure)
}

/**
 * Cordis gives a hook one continuation per dispatch: calling it twice throws
 * "next() called multiple times". Wrapping every continuation here means a
 * plugin that retries by re-calling `next()` fails this corpus rather than
 * passing on a stub that is more forgiving than the kernel.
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

/** How a key ended up, for the failure line. */
const stateOf = (key) => (key === undefined ? 'missing' : key.retiredFor ?? key.state)

// ------------------------------------------------------------------- corpus
// One row per provider body. `expect` is the verdict the provider's own
// documentation implies: keep | limit | money | key. `should` is printed only
// when the plugin disagrees, and says what it ought to have done instead.

const CASES = [
  // ---------------------------------------------------------------- OpenAI
  {
    provider: 'openai',
    label: 'spent balance: insufficient_quota (429)',
    failure: {
      code: 'HTTP_429',
      status: 429,
      message: json({
        error: {
          message: 'You exceeded your current quota, please check your plan and billing details. For more information on this error, read the docs: https://platform.openai.com/docs/guides/error-codes/api-errors.',
          type: 'insufficient_quota',
          param: null,
          code: 'insufficient_quota',
        },
      }),
    },
    expect: 'money',
    should: 'the account balance is gone, so no key of this account can serve and rotation must pause for the whole pool.',
  },
  {
    provider: 'openai',
    label: 'per-minute rate limit: rate_limit_exceeded (429)',
    failure: {
      code: 'HTTP_429',
      status: 429,
      message: json({
        error: {
          message: 'Rate limit reached for gpt-4o in organization org-abc123 on requests per min (RPM): Limit 500, Used 500. Please try again in 120ms.',
          type: 'rate_limit_exceeded',
          param: null,
          code: 'rate_limit_exceeded',
        },
      }),
    },
    expect: 'limit',
    should: 'a per-minute window is about this request; the same key serves again in milliseconds, so nothing is retired.',
  },
  {
    provider: 'openai',
    label: 'invalid_api_key (401)',
    failure: {
      code: 'HTTP_401',
      status: 401,
      message: json({
        error: {
          message: 'Incorrect API key provided: sk-proj-abc***xyz. You can find your API key at https://platform.openai.com/account/api-keys.',
          type: 'invalid_request_error',
          param: null,
          code: 'invalid_api_key',
        },
      }),
    },
    expect: 'key',
    should: 'the secret itself is dead, so it is retired as key and replaced by the next one.',
  },
  {
    provider: 'openai',
    label: 'context_length_exceeded (400)',
    failure: {
      code: 'HTTP_400',
      status: 400,
      message: json({
        error: {
          message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 210431 tokens. Please reduce the length of the messages.",
          type: 'invalid_request_error',
          param: 'messages',
          code: 'context_length_exceeded',
        },
      }),
    },
    expect: 'keep',
    should: 'the request is too large for the model; no key change can fix it, so the key keeps serving.',
  },
  {
    // Not in the required corpus: the other way OpenAI reports a money wall.
    provider: 'openai',
    label: 'billing_hard_limit_reached (429)',
    failure: {
      code: 'HTTP_429',
      status: 429,
      message: json({
        error: {
          message: 'Billing hard limit has been reached',
          type: 'insufficient_quota',
          param: null,
          code: 'billing_hard_limit_reached',
        },
      }),
    },
    expect: 'money',
    should: 'a hard billing limit is the account balance, not the secret, so it retires as money and blocks the pool.',
  },

  // ------------------------------------------------------------- Anthropic
  {
    provider: 'anthropic',
    label: 'overloaded_error (529)',
    failure: {
      code: 'HTTP_529',
      status: 529,
      message: json({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }),
    },
    expect: 'keep',
    should: 'the provider is busy, which says nothing about the key, so it keeps serving.',
  },
  {
    provider: 'anthropic',
    label: 'rate_limit_error per-minute (429)',
    failure: {
      code: 'HTTP_429',
      status: 429,
      message: json({
        type: 'error',
        error: {
          type: 'rate_limit_error',
          message: 'Number of request tokens has exceeded your per-minute rate limit (https://docs.anthropic.com/en/api/rate-limits); see the response headers for current usage. Please reduce the prompt length or the maximum tokens requested, or try again later.',
        },
      }),
    },
    expect: 'limit',
    should: 'a per-minute token window is scoped to this request, so the key is kept.',
  },
  {
    provider: 'anthropic',
    label: 'authentication_error: invalid x-api-key (401)',
    failure: {
      code: 'HTTP_401',
      status: 401,
      message: json({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }),
    },
    expect: 'key',
    should: 'the secret is rejected, so it retires as key.',
  },
  {
    provider: 'anthropic',
    label: 'credit balance too low (400)',
    failure: {
      code: 'HTTP_400',
      status: 400,
      message: json({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.',
        },
      }),
    },
    expect: 'money',
    should: 'the account credit balance is what ran out, so every key of the account stops and the pool is blocked.',
  },
  {
    provider: 'anthropic',
    label: 'permission_error region (403)',
    failure: {
      code: 'HTTP_403',
      status: 403,
      // Documented shape (403 permission_error); the message text is Anthropic's
      // region wording, which the docs quote as a region wall rather than a key.
      message: json({
        type: 'error',
        error: { type: 'permission_error', message: 'Your request is not allowed in your region. Please contact support.' },
      }),
    },
    expect: 'keep',
    should: 'a region wall cannot be cleared by another key, so nothing is retired.',
  },
  {
    // Not in the required corpus: the policy half of Anthropic's 403s.
    provider: 'anthropic',
    label: 'permission_error model policy (403)',
    failure: {
      code: 'HTTP_403',
      status: 403,
      message: json({
        type: 'error',
        error: { type: 'permission_error', message: 'Your API key does not have permission to use the specified model.' },
      }),
    },
    expect: 'keep',
    should: 'a permission/policy wall is a condition of the project, not a dead secret: another key of the same account is equally restricted, so it must not be retired as key.',
  },

  // ----------------------------------------------------------------- Google
  {
    provider: 'google',
    label: 'RESOURCE_EXHAUSTED per-minute quotaId',
    failure: {
      code: 'HTTP_429',
      status: 429,
      message: json({
        error: {
          code: 429,
          message: 'Resource has been exhausted (e.g. check quota).',
          status: 'RESOURCE_EXHAUSTED',
          details: [{
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason: 'RATE_LIMIT_EXCEEDED',
            domain: 'googleapis.com',
            metadata: {
              quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier',
              quotaMetric: 'generativelanguage.googleapis.com/generate_content_requests',
            },
          }],
        },
      }),
    },
    expect: 'limit',
    should: 'a per-minute quota is scoped to this request; the same key works again in seconds.',
  },
  {
    provider: 'google',
    label: 'free-tier per-day quota (quotaId ...PerDayPerProjectPerModel-FreeTier)',
    failure: {
      code: 'HTTP_429',
      status: 429,
      message: json({
        error: {
          code: 429,
          message: 'You exceeded your current quota, please check your plan and billing details.',
          status: 'RESOURCE_EXHAUSTED',
          details: [{
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason: 'RATE_LIMIT_EXCEEDED',
            domain: 'googleapis.com',
            metadata: {
              quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier',
              quotaMetric: 'generativelanguage.googleapis.com/generate_content_requests',
            },
          }],
        },
      }),
    },
    expect: 'limit',
    should: 'a per-day free-tier window is a spent quota window: the key is fine and another key of another project may serve now, so it retires as limit (the per-model part of the quotaId must not turn a calendar cap into a keep).',
  },
  {
    // The same documented shape with the synthesized quotaId Google uses for
    // endpoints without a model scope, to show which half of the verdict the
    // per-model suffix is responsible for.
    provider: 'google',
    label: 'free-tier per-day quota without a model scope',
    failure: {
      code: 'HTTP_429',
      status: 429,
      message: json({
        error: {
          code: 429,
          message: 'You exceeded your current quota, please check your plan and billing details.',
          status: 'RESOURCE_EXHAUSTED',
          details: [{
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason: 'RATE_LIMIT_EXCEEDED',
            domain: 'googleapis.com',
            metadata: { quotaId: 'GenerateRequestsPerDayPerProject' },
          }],
        },
      }),
    },
    expect: 'limit',
    should: 'a spent per-day window retires the key as limit and never claims the account is broke.',
  },
  {
    provider: 'google',
    label: 'exceeded-quota sentence with no money field',
    failure: {
      code: 'HTTP_429',
      status: 429,
      message: json({
        error: {
          code: 429,
          message: 'You exceeded your current quota, please check your plan and billing details.',
          status: 'RESOURCE_EXHAUSTED',
        },
      }),
    },
    expect: 'limit',
    should: 'the same sentence OpenAI uses for a spent balance, but with no money field, is a quota window: limit, not money.',
  },
  {
    provider: 'google',
    label: 'API key not valid (400 INVALID_ARGUMENT)',
    failure: {
      code: 'HTTP_400',
      status: 400,
      message: json({
        error: {
          code: 400,
          message: 'API key not valid. Please pass a valid API key.',
          status: 'INVALID_ARGUMENT',
          details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID', domain: 'googleapis.com' }],
        },
      }),
    },
    expect: 'key',
    should: 'the key is rejected outright, so it retires as key.',
  },
  {
    provider: 'google',
    label: 'unsupported thinking level (400)',
    failure: {
      code: 'HTTP_400',
      status: 400,
      message: json({
        error: {
          code: 400,
          message: 'Thinking level MINIMAL is not supported for this model. Supported thinking levels are HIGH and LOW.',
          status: 'INVALID_ARGUMENT',
        },
      }),
    },
    expect: 'keep',
    should: 'the request asked for a parameter the model rejects; no key change helps, so the key keeps serving.',
  },
  {
    provider: 'google',
    label: 'billing not enabled (403 PERMISSION_DENIED)',
    failure: {
      code: 'HTTP_403',
      status: 403,
      message: json({
        error: {
          code: 403,
          message: 'Billing is not enabled for this project. Please enable billing on the Google Cloud project and retry.',
          status: 'PERMISSION_DENIED',
          details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED', domain: 'googleapis.com' }],
        },
      }),
    },
    expect: 'money',
    should: 'a project without billing cannot serve any key of that account, so the pool is blocked as money.',
  },
  {
    // Not in the required corpus: the most common Google wall, and not billing.
    // The classifier's own NOT_KEY_SPECIFIC comment says a policy wall keeps the
    // key, but its alternation lists moderation/content-policy only - not a
    // disabled API or a missing permission - so the blanket 403 rule decides.
    provider: 'google',
    label: 'API not enabled (403 SERVICE_DISABLED)',
    failure: {
      code: 'HTTP_403',
      status: 403,
      message: json({
        error: {
          code: 403,
          message: 'Generative Language API has not been used in project 123456789 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/generativelanguage.googleapis.com/overview?project=123456789 then retry.',
          status: 'PERMISSION_DENIED',
          details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED', domain: 'googleapis.com' }],
        },
      }),
    },
    expect: 'keep',
    should: 'an API that is disabled on the project is a project wall, not a dead secret: rotating keys cannot clear it, so the key must keep serving.',
  },
  {
    // Not in the required corpus: a revoked key that still names the secret.
    provider: 'google',
    label: 'API key expired (400)',
    failure: {
      code: 'HTTP_400',
      status: 400,
      message: json({
        error: { code: 400, message: 'API key expired. Please renew the API key.', status: 'INVALID_ARGUMENT' },
      }),
    },
    expect: 'key',
    should: 'an expired secret is dead, so it retires as key.',
  },

  // ------------------------------------------------------------------ Azure
  {
    provider: 'azure',
    label: 'insufficient_quota (429)',
    failure: {
      code: 'HTTP_429',
      status: 429,
      message: json({
        error: {
          code: 'insufficient_quota',
          message: 'You exceeded your current quota, please check your plan and billing details.',
          type: 'insufficient_quota',
        },
      }),
    },
    expect: 'money',
    should: 'the balance is spent, so no key of the account helps and rotation pauses.',
  },
  {
    provider: 'azure',
    label: 'token rate limit per minute (429)',
    failure: {
      code: 'HTTP_429',
      status: 429,
      message: json({
        error: {
          code: '429',
          message: 'Requests to the ChatCompletions_Create Operation under Azure OpenAI API version 2024-06-01 have exceeded token rate limit of your current AOAICapacityAndRateLimit policy. Please retry after 21 seconds.',
        },
      }),
    },
    expect: 'limit',
    should: 'a per-minute token wall is about this request, so the key keeps serving.',
  },
  {
    provider: 'azure',
    label: 'APIM 401 invalid subscription key',
    failure: {
      code: 'HTTP_401',
      status: 401,
      message: json({
        statusCode: 401,
        message: 'Access denied due to invalid subscription key. Make sure to provide a valid key for an active subscription.',
      }),
    },
    expect: 'key',
    should: 'the gateway rejected the secret, so it retires as key.',
  },
  {
    provider: 'azure',
    label: 'region not supported (403)',
    failure: {
      code: 'HTTP_403',
      status: 403,
      message: json({ error: { code: 'RegionNotSupported', message: 'The model is not available in the requested region: swedencentral.' } }),
    },
    expect: 'keep',
    should: 'a region wall cannot be cleared by another key, so nothing is retired.',
  },
  {
    // Not in the required corpus: Azure's policy wall.
    provider: 'azure',
    label: 'content_filter (400)',
    failure: {
      code: 'HTTP_400',
      status: 400,
      message: json({
        error: {
          code: 'content_filter',
          message: "The response was filtered due to the prompt triggering Azure OpenAI's content management policy. Please modify your prompt and retry.",
        },
      }),
    },
    expect: 'keep',
    should: 'a moderation wall is the request, not the key, so the key keeps serving.',
  },

  // ------------------------------------------------------------- OpenRouter
  {
    provider: 'openrouter',
    label: '402 insufficient credits',
    failure: {
      code: 'HTTP_402',
      status: 402,
      message: json({
        error: {
          message: 'Insufficient credits. Add more using https://openrouter.ai/settings/credits',
          code: 402,
        },
      }),
    },
    expect: 'money',
    should: 'the credit balance is the account condition, so it retires as money and blocks the pool.',
  },
  {
    provider: 'openrouter',
    label: 'max_tokens is too large (400)',
    failure: {
      code: 'HTTP_400',
      status: 400,
      message: json({
        error: { message: 'max_tokens is too large: 1000000. This model supports at most 16384 completion tokens, whereas you provided 1000000.', code: 400 },
      }),
    },
    expect: 'keep',
    should: 'the request is mis-sized for the model, so no key is retired.',
  },
  {
    provider: 'openrouter',
    label: 'per-minute rate limit (429)',
    failure: {
      code: 'HTTP_429',
      status: 429,
      message: json({ error: { message: 'Rate limit exceeded: free-models-per-min. Please try again later.', code: 429 } }),
    },
    expect: 'limit',
    should: 'a per-minute window is about this request, so the key keeps serving.',
  },
  {
    provider: 'openrouter',
    label: 'No endpoints found (404)',
    failure: {
      code: 'HTTP_404',
      status: 404,
      message: json({ error: { message: 'No endpoints found that can handle the requested parameters. To learn more, see https://openrouter.ai/docs', code: 404 } }),
    },
    expect: 'keep',
    should: 'no route serves the request; that is a model/provider fact, not the key, so it keeps serving.',
  },
  {
    // Not in the required corpus: the free tier's daily cap. Like Groq's RPD this
    // cap is per account, not per key, so `limit` follows the brief's "a quota
    // window or free tier is used up"; `keep` would be defensible only if `limit`
    // are read as "another key of this same account serves right now".
    provider: 'openrouter',
    label: 'free-models-per-day cap (429)',
    failure: {
      code: 'HTTP_429',
      status: 429,
      message: json({
        error: {
          message: 'Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day',
          code: 429,
        },
      }),
    },
    expect: 'limit',
    should: 'a per-day free-tier cap cannot refill in seconds: it is a spent window, so the key retires as limit and another account may take over.',
  },

  // ------------------------------------------------------------------- Groq
  {
    provider: 'groq',
    label: 'invalid api key (401)',
    failure: {
      code: 'HTTP_401',
      status: 401,
      message: json({ error: { message: 'Invalid API Key', type: 'invalid_request_error', code: 'invalid_api_key' } }),
    },
    expect: 'key',
    should: 'the secret is rejected, so it retires as key.',
  },
  {
    provider: 'groq',
    label: 'tokens per minute (429)',
    failure: {
      code: 'HTTP_429',
      status: 429,
      message: json({
        error: {
          message: 'Rate limit reached for model llama-3.3-70b-versatile in organization org_01 on tokens per minute (TPM): Limit 6000, Used 6000, Requested 120. Please try again in 1.2s.',
          type: 'tokens',
          code: 'rate_limit_exceeded',
        },
      }),
    },
    expect: 'limit',
    should: 'a per-minute token window is about this request, so the key keeps serving.',
  },
  {
    // Not in the required corpus: Groq's free tier also caps requests per day.
    // The cap is per organization, so `limit` (a spent window, key still valid)
    // is the brief's reading; see the OpenRouter day cap for the same call.
    provider: 'groq',
    label: 'requests per day (429)',
    failure: {
      code: 'HTTP_429',
      status: 429,
      message: json({
        error: {
          message: 'Rate limit reached for model llama-3.3-70b-versatile in organization org_01 on requests per day (RPD): Limit 1000, Used 1000. Please try again in 7m20.64s.',
          type: 'requests',
          code: 'rate_limit_exceeded',
        },
      }),
    },
    expect: 'limit',
    should: 'a requests-per-day cap is a calendar window that no retry clears, so the key retires as limit while the secret stays valid.',
  },

  // --------------------------------------------------------------- Together
  {
    provider: 'together',
    label: 'invalid API key (401)',
    failure: {
      code: 'HTTP_401',
      status: 401,
      message: json({
        error: {
          message: 'Invalid API key provided. Please check your API key at https://api.together.ai/settings/api-keys',
          type: 'invalid_request_error',
        },
      }),
    },
    expect: 'key',
    should: 'the secret is rejected, so it retires as key.',
  },
  {
    provider: 'together',
    label: 'requests per minute (429)',
    failure: {
      code: 'HTTP_429',
      status: 429,
      message: json({
        error: { message: 'Requests per minute exceeded for this model. Please try again later.', type: 'rate_limit_exceeded' },
      }),
    },
    expect: 'limit',
    should: 'a per-minute window is about this request, so the key keeps serving.',
  },

  // -------------------------------------------------------------- Fireworks
  {
    provider: 'fireworks',
    label: 'UNAUTHORIZED invalid or missing credentials (401)',
    failure: {
      code: 'HTTP_401',
      status: 401,
      message: json({ error: { code: 'UNAUTHORIZED', message: 'Invalid or missing credentials' } }),
    },
    expect: 'key',
    should: 'the secret is rejected, so it retires as key.',
  },
  {
    provider: 'fireworks',
    label: 'RATE_LIMIT_EXCEEDED (429)',
    failure: {
      code: 'HTTP_429',
      status: 429,
      message: json({ error: { code: 'RATE_LIMIT_EXCEEDED', message: 'Rate limit exceeded for this endpoint. Please retry after a short wait.' } }),
    },
    expect: 'limit',
    should: 'a rate wall the same key clears in seconds is about this request, so the key keeps serving.',
  },

  // ---------------------------------------------------------------- Mistral
  {
    provider: 'mistral',
    label: 'Unauthorized (401)',
    failure: {
      code: 'HTTP_401',
      status: 401,
      message: json({ message: 'Unauthorized', request_id: '3fa85f64-5717-4562-b3fc-2c963f66afa6' }),
    },
    expect: 'key',
    should: 'the provider refused the credential, so it retires as key.',
  },
  {
    provider: 'mistral',
    label: 'rate limit exceeded (429)',
    failure: {
      code: 'HTTP_429',
      status: 429,
      message: json({ message: 'Requests rate limit exceeded', request_id: '3fa85f64-5717-4562-b3fc-2c963f66afa6' }),
    },
    expect: 'limit',
    should: 'a rate wall is about this request, so the key keeps serving.',
  },

  // ----------------------------------------------------------------- Cohere
  {
    provider: 'cohere',
    label: 'invalid api token (401)',
    failure: {
      code: 'HTTP_401',
      status: 401,
      message: json({ message: 'invalid api token' }),
    },
    expect: 'key',
    should: 'the secret is rejected, so it retires as key.',
  },
  {
    // Cohere's trial-key wording. Decision: limit, not key - the cap is a
    // calendar window that refills, so the secret is fine and another account
    // may serve now. Retiring as key would call a working secret dead.
    provider: 'cohere',
    label: 'trial key monthly call cap (429)',
    failure: {
      code: 'HTTP_429',
      status: 429,
      message: json({
        message: 'You are using a Trial key, which is limited to 1000 API calls per month. You will need to upgrade to a Production key to remove this limit.',
      }),
    },
    expect: 'limit',
    should: 'a monthly trial allowance is a calendar window on a valid secret: it retires as limit, not as key and not as money.',
  },

  // --------------------------------------------------------------- DeepSeek
  {
    provider: 'deepseek',
    label: 'authentication fails: api key invalid (401)',
    failure: {
      code: 'HTTP_401',
      status: 401,
      message: json({
        error: {
          message: 'Authentication Fails, Your api key: ****abcd is invalid',
          type: 'authentication_error',
          param: null,
          code: 'invalid_request_error',
        },
      }),
    },
    expect: 'key',
    should: 'the secret is rejected, so it retires as key.',
  },
  {
    // Not in the required corpus: DeepSeek reports a spent balance as 402.
    provider: 'deepseek',
    label: '402 Insufficient Balance',
    failure: {
      code: 'HTTP_402',
      status: 402,
      message: json({ error: { message: 'Insufficient Balance', type: 'unknown_error', param: null, code: 'invalid_request_error' } }),
    },
    expect: 'money',
    should: 'the account balance is empty, so the whole pool stops instead of being spent on the same wall.',
  },
  {
    provider: 'deepseek',
    label: 'rate limit reached (429)',
    failure: {
      code: 'HTTP_429',
      status: 429,
      message: json({
        error: { message: 'Rate limit reached for requests: 500 per minute. Please try again later.', type: 'rate_limit_exceeded' },
      }),
    },
    expect: 'limit',
    should: 'a per-minute window is about this request, so the key keeps serving.',
  },

  // -------------------------------------------------------------------- xAI
  {
    provider: 'xai',
    label: 'incorrect API key (401)',
    failure: {
      code: 'HTTP_401',
      status: 401,
      message: json({
        code: 'invalid_request_error',
        error: 'Incorrect API key provided: xai-abc***. You can obtain an API key from https://console.x.ai.',
      }),
    },
    expect: 'key',
    should: 'the secret is rejected, so it retires as key.',
  },
  {
    provider: 'xai',
    label: 'too many requests (429)',
    failure: {
      code: 'HTTP_429',
      status: 429,
      message: json({ code: 'rate_limit_exceeded', error: 'Too many requests. Please slow down and try again later.' }),
    },
    expect: 'limit',
    should: 'a throughput wall is about this request, so the key keeps serving.',
  },

  // ---------------------------------------------------------- Ollama (local)
  {
    provider: 'ollama',
    label: 'unauthorized (401)',
    failure: {
      code: 'HTTP_401',
      status: 401,
      message: json({ error: 'unauthorized' }),
    },
    expect: 'key',
    should: 'the local server refused the credential, so it retires as key.',
  },
  {
    // A local server has no quota; this is the body a proxy in front of it sends.
    provider: 'ollama',
    label: 'proxy 429 too many requests',
    failure: {
      code: 'HTTP_429',
      status: 429,
      message: json({ error: 'too many requests' }),
    },
    expect: 'limit',
    should: 'a proxy rate wall is about this request, so the key keeps serving.',
  },

  // ------------------------------------------------------------------- vLLM
  {
    provider: 'vllm',
    label: 'Unauthorized: Invalid API key (401)',
    failure: {
      code: 'HTTP_401',
      status: 401,
      message: json({ object: 'error', message: 'Unauthorized: Invalid API key', type: 'invalid_request_error', param: null, code: 401 }),
    },
    expect: 'key',
    should: 'the server rejected the secret, so it retires as key.',
  },
  {
    provider: 'vllm',
    label: 'rate limit exceeded per minute (429)',
    failure: {
      code: 'HTTP_429',
      status: 429,
      message: json({ object: 'error', message: 'Rate limit exceeded: 100 requests per minute', type: 'rate_limit_exceeded', code: 429 }),
    },
    expect: 'limit',
    should: 'a per-minute window is about this request, so the key keeps serving.',
  },

  // -------------------------------------------------- transport / framework
  {
    provider: 'openai',
    label: 'transport ECONNRESET',
    failure: { code: 'ECONNRESET', message: 'read ECONNRESET' },
    expect: 'keep',
    should: 'a dropped socket says nothing about the secret, so the key keeps serving.',
  },
  {
    provider: 'anthropic',
    label: 'transport AbortError',
    failure: { code: 'AbortError', message: 'The operation was aborted' },
    expect: 'keep',
    should: 'a cancelled request says nothing about the secret, so the key keeps serving.',
  },
  {
    provider: 'google',
    label: 'framework FETCH_ERROR',
    failure: { code: 'FETCH_ERROR', message: 'fetch failed' },
    expect: 'keep',
    should: 'a failed fetch says nothing about the secret, so the key keeps serving.',
  },
  {
    provider: 'azure',
    label: 'bare 500 with an HTML body',
    failure: {
      code: 'HTTP_500',
      status: 500,
      message: '<!DOCTYPE html><html><head><title>500 Internal Server Error</title></head><body><h1>Internal Server Error</h1></body></html>',
    },
    expect: 'keep',
    should: 'an upstream 500 is the service failing, not the key, so nothing is retired.',
  },

  // ------------------------------------------- DSH-normalised failure codes
  // DSH 0.3 normalises provider errors to semantic codes and often drops the
  // HTTP status. These rows are the shape the plugin really receives.
  {
    provider: 'openai',
    label: 'DSH QUOTA code with plain wording (429)',
    failure: { code: 'QUOTA', status: 429, message: 'You have exceeded your quota' },
    expect: 'limit',
    should: 'the QUOTA code names a quota window, so the next key must take over and the request be replayed.',
  },
  {
    provider: 'openai',
    label: 'DSH QUOTA code without a status',
    failure: { code: 'QUOTA', message: 'usage limit exceeded' },
    expect: 'limit',
    should: 'the semantic code alone names a quota window, so rotation must not depend on an HTTP status.',
  },
  {
    provider: 'anthropic',
    label: 'DSH RATE_LIMIT code with plain wording (429)',
    failure: { code: 'RATE_LIMIT', status: 429, message: 'Request limit reached' },
    expect: 'limit',
    should: 'the RATE_LIMIT code names a quota window, so the next key must take over.',
  },
  {
    provider: 'openai',
    label: 'DSH ACCOUNT_QUOTA code',
    failure: { code: 'ACCOUNT_QUOTA', status: 429, message: 'You have exceeded your quota' },
    expect: 'money',
    should: 'the account allowance is spent, so rotation must pause after the first switch.',
  },
  {
    provider: 'openai',
    label: 'DSH TRANSPORT code without a status',
    failure: { code: 'TRANSPORT', message: 'fetch failed: ECONNREFUSED' },
    expect: 'keep',
    should: 'the runtime failed before any provider answered, so the key keeps serving.',
  },
  {
    provider: 'anthropic',
    label: 'DSH TIMEOUT code without a status',
    failure: { code: 'TIMEOUT', message: 'pi-ai stream idle timeout after 120000ms' },
    expect: 'keep',
    should: 'an idle timeout is not a verdict on the secret, so the key keeps serving.',
  },
]

/**
 * Run one case through the real listener and score the pool it leaves behind.
 * @param spec - one row of {@link CASES}.
 * @returns the problems found, empty when the plugin agreed with the provider.
 */
async function runCase(spec) {
  const problems = []
  const env = await boot(spec.provider)
  // Key 1 always settles with the body under test. A money condition is shared
  // by every key of the account, so the stub answers it on key 2 as well.
  const answer = (value) => (spec.expect === 'money' || value === KEY_ONE ? spec.failure : undefined)
  // The replay meets the same provider, as the live adapter would.
  env.holder.answer = answer
  const chunks = []
  try {
    const next = singleUse(() => answerStream(env.values.get(env.field), answer))
    for await (const chunk of env.listeners[0]({ provider: spec.provider, model: 'test-model' }, next)) chunks.push(chunk)
  } catch (error) {
    problems.push(`the listener threw: ${error?.message ?? error}`)
  }

  const pool = env.stored()
  const [first, second] = pool.keys ?? []
  const failed = chunks.some((chunk) => chunk?.type === 'finish' && chunk.reason?.kind === 'error')
  const served = chunks.some((chunk) => chunk?.type === 'text-delta')

  if (spec.expect === 'keep') {
    check(first?.retiredFor === undefined, `key 1 was retired as ${stateOf(first)}`, problems)
    check(first?.state !== 'exhausted', `key 1 was marked "${first?.state}"`, problems)
    check(pool.sharedBlock === undefined, 'a kept failure raised an account-wide block', problems)
    check(env.values.get(env.field) === KEY_ONE, 'a kept failure rotated the field to the second key', problems)
    check(failed, 'a kept failure swallowed the provider error instead of passing it on', problems)
  } else if (spec.expect === 'money') {
    check(first?.retiredFor === 'money', `key 1 was ${stateOf(first)}, not retired as money`, problems)
    check(pool.sharedBlock !== undefined, 'a spent-balance verdict did not raise sharedBlock', problems)
    check(second?.retiredFor === undefined, 'rotation continued past a spent balance and spent the second key', problems)
    check(failed, 'a blocked balance swallowed the provider error instead of passing it on', problems)
  } else {
    check(first?.retiredFor === spec.expect, `key 1 was ${stateOf(first)}, not retired as ${spec.expect}`, problems)
    check(pool.sharedBlock === undefined, `a ${spec.expect} verdict wrongly blocked the whole account`, problems)
    check(env.values.get(env.field) === KEY_TWO, 'the next key never took over the provider field', problems)
    check(served, 'the request was not replayed on the second key', problems)
  }

  return { pool, problems }
}

// ------------------------------------------------- provider-neutrality grep
/**
 * Every provider route id worth proving the classifier never names. Generic
 * English words that are also provider names ('meta', 'writer') are left out:
 * in this file they would match ordinary identifiers and prove nothing.
 */
const PROVIDER_NAMES = [
  'openai', 'anthropic', 'google', 'gemini', 'vertex', 'azure', 'openrouter', 'groq',
  'together', 'fireworks', 'mistral', 'cohere', 'deepseek', 'xai', 'ollama', 'vllm',
  'llama', 'qwen', 'moonshot', 'zhipu', 'baidu', 'bedrock', 'perplexity', 'sambanova',
  'cerebras', 'cloudflare', 'replicate', 'hyperbolic', 'novita', 'ai21', 'upstage',
  'minimax', 'dashscope', 'alibaba', 'deepinfra',
]

/**
 * Blank out comments while keeping the text's shape, so a match inside a comment
 * can be told from a match in code. Quotes are tracked only so `https://` in a
 * string is not mistaken for a comment; an unterminated quote ends at the line.
 * @param text - the source file.
 * @returns the same text with every comment character replaced by a space.
 */
function maskComments(text) {
  const out = []
  let i = 0
  let state = 'code'
  while (i < text.length) {
    const ch = text[i]
    const two = text.slice(i, i + 2)
    if (state === 'code') {
      if (two === '//') { out.push(' ', ' '); i += 2; state = 'line'; continue }
      if (two === '/*') { out.push(' ', ' '); i += 2; state = 'block'; continue }
      if (ch === "'" || ch === '"' || ch === '`') state = ch
      out.push(ch)
      i += 1
      continue
    }
    if (state === 'line') {
      if (ch === '\n') { out.push('\n'); i += 1; state = 'code'; continue }
      out.push(' ')
      i += 1
      continue
    }
    if (state === 'block') {
      if (two === '*/') { out.push(' ', ' '); i += 2; state = 'code'; continue }
      out.push(ch === '\n' ? '\n' : ' ')
      i += 1
      continue
    }
    // Inside a quoted string: the characters are code, and only the quote closes it.
    if (ch === '\\') { out.push(ch, text[i + 1] ?? ''); i += 2; continue }
    if (ch === state || ch === '\n') state = 'code'
    out.push(ch)
    i += 1
  }
  return out.join('')
}

/** Provider names that appear in code, and those that appear only in comments. */
function providerNeutrality() {
  const raw = readFileSync(PLUGIN_FILE, 'utf8')
  const masked = maskComments(raw)
  const rawLines = raw.split('\n')
  const maskedLines = masked.split('\n')
  const violations = []
  const mentions = []
  rawLines.forEach((text, index) => {
    const code = maskedLines[index] ?? ''
    for (const name of PROVIDER_NAMES) {
      const inCode = new RegExp(`\\b${name}\\b`, 'i').test(code)
      const inRaw = new RegExp(`\\b${name}\\b`, 'i').test(text)
      if (inCode) violations.push({ line: index + 1, name, text: text.trim() })
      else if (inRaw) mentions.push({ line: index + 1, name })
    }
  })
  return { violations, mentions }
}

/** The names the scan sees as code in one snippet, used to test the scanner. */
function namesInCode(source) {
  const masked = maskComments(source)
  return PROVIDER_NAMES.filter((name) => new RegExp(`\\b${name}\\b`, 'i').test(masked))
}

/**
 * The neutrality grep must be able to fail: prove it finds a branch and a regex
 * alternation, ignores comments, and does not read a URL inside a string as a
 * comment (which would hide the host of a special case).
 */
const SCANNER_CASES = [
  { label: 'provider id in a branch', source: "if (route === 'google') return RETIRE_KEY", mustFind: true },
  { label: 'provider id in a regex alternation', source: 'const special = /openai|azure|groq/i', mustFind: true },
  { label: 'provider id in a line comment', source: '// Google names one of these in every 429 body', mustFind: false },
  { label: 'provider id in a block comment', source: '/**\n * OpenAI and Google both write this.\n */\nconst x = 1', mustFind: false },
  { label: 'provider host in a string literal', source: "const url = 'https://api.groq.com/openai/v1'", mustFind: true },
]

// ------------------------------------------------------------------- runner
const digest = createHash('sha256').update(readFileSync(PLUGIN_FILE)).digest('hex').slice(0, 12)
const stats = statSync(PLUGIN_FILE)
console.log(`plugin  ${PLUGIN_FILE}`)
console.log(`build   sha256:${digest}  ${stats.size} bytes  mtime ${stats.mtime.toISOString()}`)
console.log(`corpus  ${CASES.length} cases\n`)

for (const spec of CASES) {
  const { problems } = await runCase(spec)
  const ok = problems.length === 0
  if (!ok) failedCases += 1
  caseResults.push({ spec, problems })
  const head = `${ok ? 'ok  ' : 'FAIL'} ${spec.provider.padEnd(11)} ${spec.label}`
  console.log(`${head}${ok ? ` -> ${spec.expect}` : ''}`)
  if (!ok) {
    console.log(`       expected ${spec.expect}, ${problems.length} problem(s):`)
    for (const problem of problems) console.log(`       - ${problem}`)
    console.log(`       should: ${spec.should}`)
  }
}

const neutrality = providerNeutrality()
console.log('')
const scannerMisses = SCANNER_CASES.filter((probe) => (namesInCode(probe.source).length > 0) !== probe.mustFind)
if (scannerMisses.length === 0) {
  console.log(`ok   grep self-test  ${SCANNER_CASES.length}/${SCANNER_CASES.length} snippets classified correctly (branch, regex, comments, URL)`)
} else {
  failedCases += 1
  console.log(`FAIL grep self-test  ${scannerMisses.length} snippet(s) misclassified: ${scannerMisses.map((probe) => probe.label).join(', ')}`)
}
if (neutrality.violations.length === 0) {
  console.log(`ok   neutrality  no provider name outside a comment in index.js (${neutrality.mentions.length} comment mention(s))`)
} else {
  failedCases += 1
  console.log(`FAIL neutrality  ${neutrality.violations.length} provider name(s) in code, not comments:`)
  for (const hit of neutrality.violations) console.log(`       - line ${hit.line}: ${hit.name} in: ${hit.text.slice(0, 160)}`)
}
if (neutrality.mentions.length > 0) {
  const lines = [...new Set(neutrality.mentions.map((hit) => hit.line))].sort((a, b) => a - b)
  const names = [...new Set(neutrality.mentions.map((hit) => hit.name))].sort()
  console.log(`     provider names appear only in comments on line(s) ${lines.join(', ')} (${names.join(', ')})`)
}

const failedList = caseResults.filter((entry) => entry.problems.length > 0)
const failedChecks = failedList.reduce((total, entry) => total + entry.problems.length, 0)
console.log(`\n${CASES.length} cases: ${CASES.length - failedList.length} ok, ${failedList.length} failed;`
  + ` ${checkCount} checks, ${failedChecks} problem(s)`)
if (failedList.length > 0) {
  console.log(`failing providers: ${[...new Set(failedList.map((entry) => entry.spec.provider))].join(', ')}`)
}
process.exitCode = failedCases === 0 ? 0 : 1
