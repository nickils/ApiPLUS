# ApiPLUS

Several API keys per provider in [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness):
when a key is refused, the request is retried on the next one without you lifting a finger, and a
key whose quota window reopens is re-admitted on its own.

## Install

```bash
dsh plugin --profile web add dsh-apiplus
```

For the desktop profile use the app's **Plugins** page, or its Desktop-installed `dsh` command with
`--profile desktop` (the npm-installed CLI rejects plugin operations on the reserved `desktop`
profile). Then open **Settings > Models**, press **Edit** on a provider, and the extra keys appear
under its *API key?* field.

To install from source instead:

```bash
dsh plugin --profile web add github:nickils/ApiPLUS
```

## What it does

1. Open a provider card in **Settings > Models** with **Edit**. Under the built-in *API key?* field,
   **Add another key** appends a row to that same list (key 2, key 3, ...). The extra rows exist only
   while the card is open, and the card looks untouched when it is closed.

   The first key of a provider that has none yet is written into the *API key?* field itself, so it
   shows there rather than as a row; rows start with the second key.

2. Requests use the active key. When the provider refuses it, that key is set aside, the next key
   takes over, and the request is retried transparently, as long as no output had been shown yet. At
   most one switch is made per request.

   While a request is still streaming, a **second request for the same provider takes the next ready
   key**, so two busy agents do not spend the same credential and one key's per-minute window does not
   stop both conversations. The card follows whichever key the running request was given.

3. A **quota wall rotates** - per minute, per day, per model, or `Resource has been exhausted`. These
   are counted per key (per project), so another key usually has room right now; that is what the pool
   is for. Validation errors (a request that is too large, an unsupported option, a region or content
   policy) never cost a key, and a spent **account balance** switches once and then pauses rotation,
   because every key of that account shares it.

4. Set-aside keys are marked in the card: **no funds** when the account behind them is out of money,
   **limit reached** when a quota window is used up, and **exhausted** when the secret itself is dead.
   A spent balance is shared by every key of that account, so it also pauses rotation for **10
   minutes** instead of burning the rest of the list on the same refusal.

5. Once an hour, a set-aside key is retried with one tiny request per candidate model (at most three
   models), stopping as soon as a key recovers; **Refresh now** runs the same check on every key.
   The answer is read for what it proves about the *credential* - not about the model. A call that is
   served, a 400 that is not about the credential ("that thinking level is unsupported for this
   model"), or an unknown model proves the key is accepted, so the key becomes active again.

   A **quota wall proves the credential but not the model**: the key is accepted, that model is out of
   quota, so the key stays set aside as **limit reached** and keeps its place. Only a credential
   rejection, a spent balance, or a wall keeps a key out of the active slot.

   The hourly sweep skips **no funds** keys, because a balance does not refill on its own; **Refresh
   now** tries them too, and downgrades one to **limit reached** if it answers with a quota wall
   instead of a balance.

   A key set aside as **limit reached** is re-tested every minute instead of waiting for the hourly
   pass, so a per-minute window comes back on its own; a window that stays closed gets a bounded
   number of those quick attempts and then falls back to the hourly one, so a per-day cap is not
   probed all day.

   **Refresh now** is always pressable and, while the provider field holds one of the pool's keys,
   tests *every* key, not only the set-aside ones, so it doubles as "are these keys still good?" on
   a healthy pool. A key it finds dead is retired, the first key it finds accepted is made active
   after the whole pool has been checked, and the outcome is reported under the button together with
   the first model tried (`PROBE_MODEL_TRIES`). The one silent case is a full recovery, where the
   recovered key simply becomes the provider's own key and its row disappears. If the provider field
   is empty or holds a key no pool entry owns, the pass leaves both the field and the pool alone and
   says so instead.

6. Removing a key forgets its reference and deletes the stored secret, with two deliberate exceptions:
   the key that lives in the provider's *API key?* field is never deleted, and removing the last
   remaining key writes its value back into that field so the provider still holds a working secret.

## Screenshots

![A provider card in Settings > Models, with the Add another key and Refresh now controls](docs/card-pool.png)

## How it works

The built-in provider flow already resolves the credential reference named by a provider profile on
every request, so this plugin does not add an adapter or a provider type: it keeps the pool, and
writes the active key into the reference the provider already reads.

```
Settings > Models card          Host
   add key ──────────────────►  credential store  (secret, generated reference)
   pool order/state ─────────►  profile/api-plus/state.json (no secrets)
   llm/stream ───────────────►  key-level refusal detected → next key → retry
   Refresh now ──────────────►  one-token probe per key, judged on the credential

The card re-reads the pool every few seconds while it is open, so a switch that
happened mid-conversation shows up as a marked row instead of a stale list.
```

The replay after a switch opens a **new** `llm.stream()` rather than reusing the continuation the
caller handed the listener: Cordis allows a hook to call `next()` once per dispatch and throws
`next() called multiple times` on a second call. A fresh call is also what re-resolves the credential
the switch just wrote.

## Security notes

- Key values live in the Harness credential store. The plugin's own state file holds no secret: it
  keeps credential reference names, per-key states and timestamps, the active and field references,
  the per-key sweep counters, the last probe record (mode, model id, counts, reason), the
  account-wide `sharedBlock` timestamp, and the last error flag (the exhausted-pool marker, or a
  credential reference plus an error code when a key could not be written).
- No key is ever written to the plugin log; the UI shows the credential service's own masked preview,
  falling back to a mask of its own (all bullets for values of eight characters or fewer).
- Supplied keys are validated before storage the way the Models card validates them: printable ASCII
  without spaces, no quoted paste or `NAME=value` line, at most 4096 characters, at most 20 keys per
  provider.
- The small JSON route the UI calls is same-origin only: loopback `Host` required (which also defeats
  DNS rebinding), a browser `Origin` must name the same loopback authority or the Desktop shell's own
  scheme, mutating requests must be `application/json`, bodies are capped at 16 KiB, and no CORS
  headers are ever returned.
- Probes are bounded to one token, one model call per candidate model (at most three models), and a
  20 s timeout, and they restore the previously active key if nothing is adopted.

## Permissions and external services

ApiPLUS adds no network destination of its own: the only traffic is the one-token probe, which goes
to the provider base URL you already configured. It reads and writes the Harness credential store
through the public `credentials` service, listens on the `llm/stream` waterfall, and serves one
loopback JSON route (`/api-plus/state`, `/api-plus/keys`) for the card. It needs no account, no
telemetry endpoint, and no API key of its own.

## Layout

| Path | Purpose |
|---|---|
| `package.json` | Bundle manifest: patch, `dsh.client`, exports, `files` |
| `cordis.patch.yml` | Loader patch inserting the `api-plus` row |
| `index.js` | Host half: pool, failover, probe, JSON route |
| `client.js` | Client half: the provider-card extension |
| `locale/en.json`, `locale/ru.json` | Display metadata (title and description) |
| `icon.svg` | Plugin icon |
| `test/harness.mjs` | Behaviour suite: drives the real host module and reads the card's payload |
| `test/providers.mjs` | Cross-provider failure corpus (60 cases over 14 providers) |
| `test/contract.mjs` | Contract suite: the runtime shapes DSH actually hands the plugin (undefined resolve, frozen requests, aborted finishes) |
| `test/debug.mjs` | Manual probe against a live provider profile |

All three suites run on plain Node with no dependencies: `node test/harness.mjs`,
`node test/providers.mjs` and `node test/contract.mjs`. They resolve `index.js` relative to the
test file, so a clone runs anywhere.

## Limitations

- Failover is a retry, not a resume: if a key dies after output has already streamed, the error is
  shown rather than replaying a partial answer.
- Only one switch is attempted per request, so a pool of badly configured keys reports the provider's
  error instead of walking the whole list.
- Requests that start together may still share a key: the second is assigned another one only as long
  as a key is ready to take, and two requests starting in the same millisecond can read the same
  reference before either switch lands.
- While a probe tests one key it briefly writes it into the provider's own credential field. A
  request that resolves the credential in that window can fail once on the tested key; it is then
  replayed on the active key. Background sweeps only visit exhausted keys.
- A key typed into an extra-key row is saved when the card closes, whether it was closed with
  **Apply** or **Cancel**: the row is not the card's own field, and nothing else would store it.
  Press **Escape** in the row to discard the draft deliberately. If that closing save is refused,
  the secret and the host's message come back the next time the provider's card is opened.
  Changing the provider in the add-provider selector is not a close: the draft is dropped instead
  of being written to either provider.
- The provider's field belongs to the user as much as to this plugin: if it is empty or holds a
  secret no pool entry owns (a key just applied in **Settings > Models**), neither **Refresh now**
  nor a background sweep writes to it. A model call made with that secret is still protected: its
  failure is never charged to a pool key, and the pool then reclaims the field with one of its keys.
- A provider whose settings entry is not live has no readable `apiKeyEnv`, so the plugin falls back
  to the conventional `<ROUTE>_API_KEY` name and logs a warning when that happens.
- The card is keyed to the `llm-pi-ai` adapter, which serves Custom (OpenAI-compatible) providers. A
  provider served by another adapter is not managed by this plugin.
- Requires DSH `^0.3.0-rc.2`; verified on DSH 0.3.0-rc.2, 0.3.0-rc.3 and 0.3.0-rc.4.

## Contributing

Issues and pull requests are welcome at <https://github.com/nickils/ApiPLUS>. All three test suites
are dependency-free, so `node test/harness.mjs`, `node test/providers.mjs` and
`node test/contract.mjs` are the whole test story.

## License

MIT - see [LICENSE](LICENSE).

## Listing

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.
