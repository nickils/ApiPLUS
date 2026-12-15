# ApiPLUS

Multiple API keys per provider for [DeepSeek Harness](https://deepseek.ai), with
automatic failover and hourly recovery.

## What it does

1. Open a provider card in **Settings > Models** with **Edit**. Under the
   built-in *API key?* field, **Add another key** appends a row to that same
   list (key 2, key 3, ...). The extra rows exist only while the card is open,
   and the card looks untouched when it is closed.
2. Requests use the active key. When the provider refuses it, that key is set
   aside, the next key takes over, and the request is retried transparently, as
   long as no output had been shown yet. At most one switch is made per request.
3. A **quota wall rotates** - per minute, per day, per model, or `Resource has
   been exhausted`. These are counted per key (per project), so another key
   usually has room right now; that is what the pool is for. Validation errors
   (a request that is too large, an unsupported option, a region or content
   policy) never cost a key, and a spent **account balance** never rotates,
   because every key of that account shares it.
4. Set-aside keys are marked in the card: **no funds** when the account behind
   them is out of money, **limit reached** when a quota window is used up, and
   **exhausted** when the secret itself is dead. A spent balance is shared by
   every key of that account, so it also pauses rotation for a few minutes
   instead of burning the rest of the list on the same refusal.
5. Once an hour, and whenever you press **Refresh now**, each set-aside key gets
   one tiny request, and the answer is read for what it proves about the
   *credential* - not about the model: a call that is served, or a provider reply
   that is not an authentication rejection and not an empty balance (a quota wall,
   a "that thinking level is unsupported" 400, an unknown model), proves the key
   was accepted, so the key becomes active again. Only a rejection or a spent
   balance keeps it set aside. The first key that is accepted restores the pool.
   The hourly sweep skips **no funds** keys, because a balance does not refill on
   its own; **Refresh now** tries them too, and downgrades one to **limit
   reached** if it answers with a quota wall instead of a balance.

   A key set aside as **limit reached** is re-tested every minute instead of
   waiting for the hourly pass, so a per-minute window comes back on its own; a
   window that stays closed gets a bounded number of those quick attempts and
   then falls back to the hourly one, so a per-day cap is not probed all day.

   **Refresh now** is always pressable and tests *every* key, not only the
   set-aside ones, so it doubles as "are these keys still good?" on a healthy
   pool. A key it finds dead is retired, a key it finds accepted is made active,
   and the result is reported under the button together with the model tested.
6. Removing a key forgets its reference and deletes the stored secret.

## How it works

The built-in provider flow already resolves the credential reference named by a
provider profile on every request, so this plugin does not add an adapter or a
provider type: it keeps the pool, and writes the active key into the reference
the provider already reads.

```
Settings > Models card          Host
   add key ──────────────────►  credential store  (secret, generated reference)
   pool order/state ─────────►  profile/api-plus/state.json (no secrets)
   llm/stream ───────────────►  key-level refusal detected → next key → retry
   Refresh now ──────────────►  one-token probe per key, judged on the credential

The card re-reads the pool every few seconds while it is open, so a switch that
happened mid-conversation shows up as a marked row instead of a stale list.
```

The replay after a switch opens a **new** `llm.stream()` rather than reusing the
continuation the caller handed the listener: Cordis allows a hook to call
`next()` once per dispatch and throws `next() called multiple times` on a second
call. A fresh call is also what re-resolves the credential the switch just wrote.

## Security notes

- Key values live in the Harness credential store. The plugin's own state file
  holds only credential reference names, states, and timestamps.
- No key is ever written to the plugin log; the UI shows masked previews only
  (first four and last four characters, as the Models page does).
- Supplied keys are validated before storage: printable ASCII without spaces,
  at most 4096 characters, at most 20 keys per provider.
- The small JSON route the UI calls is same-origin only: loopback `Host`
  required (which also defeats DNS rebinding), a browser `Origin` must name the
  same loopback authority or the Desktop shell's own scheme, mutating requests
  must be `application/json`, bodies are capped at 16 KiB, and no CORS headers
  are ever returned.
- Probes are bounded to one token, one model call per candidate model (at most
  three models), and a 20 s timeout, and they restore the previously active key
  if nothing is adopted.

## Layout

| Path | Purpose |
|---|---|
| `package.json` | Bundle manifest: patch, `dsh.client`, exports, `files` |
| `cordis.patch.yml` | Loader patch inserting the `api-plus` row |
| `index.js` | Host half: pool, failover, probe, JSON route |
| `client.js` | Client half: the provider-card extension |
| `locale/en.json`, `locale/ru.json` | Display metadata |
| `icon.svg` | Plugin icon |
| `test/harness.mjs` | Behaviour suite: drives the real host module and reads the card's payload |
| `test/providers.mjs` | Cross-provider failure corpus (54 cases over 13 providers) |

Both suites run on plain Node with no dependencies: `node test/harness.mjs` and
`node test/providers.mjs`.

## Limitations

- Failover is a retry, not a resume: if a key dies after output has already
  streamed, the error is shown rather than replaying a partial answer.
- Only one switch is attempted per request, so a pool of badly configured keys
  reports the provider's error instead of walking the whole list.
- Concurrent requests share one active key. A request that starts while a
  rotation is happening may still use the previous key; it is retried on the
  next one when that key refuses.
- The card is keyed to the `llm-pi-ai` adapter, which serves Custom
  (OpenAI-compatible) providers. A provider served by another adapter is not
  managed by this plugin.
- Requires DSH `^0.3.0-rc.1`.
