/**
 * ApiPLUS - Client half.
 *
 * Adds one row per extra API key to a provider card in Settings > Models.
 *
 * Placement: the section declares one seat for adapter plugins
 * (`settings.models.provider-card`), rendered as a `display:contents` sibling of
 * the card's whole editor, while the "API key?" field lives inside that editor.
 * No seat exists between the two, so the rows are portaled into a host element
 * inside the credential field block, immediately under the key control and
 * above that field's own hint and error text.
 *
 * Appearance: the row is the card's own construction - the Harness design
 * primitives supply the tooltip and the icon components, and the section's class
 * names are read off the live card for the row, its masked value, its icon
 * buttons, the editing field, the reveal toggle and the action row. Nothing is
 * drawn by hand; a local style is used only for a property the card has not
 * revealed yet.
 */
window.__ModuleLoader__.load({
  id: 'dsh-apiplus',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    /** The same-origin route the Host half serves. */
    const ENDPOINT = '/api-plus'

    /** Auto-saved drafts the host refused, kept for the next visit to that provider. */
    const PARKED = new Map()

    /** How often an open card re-reads the pool, in milliseconds. */
    const POLL_INTERVAL_MS = 4000

    /** Copy in the two shipped languages; anything else reads English. */
    const COPY = {
      en: {
        add: 'Add another key',
        addPlaceholder: 'Enter your API key',
        replacePlaceholder: 'Enter a new API key',
        edit: 'Replace API key',
        remove: 'Clear API key',
        refresh: 'Refresh now',
        reveal: 'Show secret',
        hide: 'Hide secret',
        busy: 'Working…',
        active: 'in use',
        exhausted: 'exhausted',
        noFunds: 'no funds',
        limitReached: 'limit reached',
        missing: 'unavailable',
        order: 'Tried in order after the key above. Limited keys are rechecked every minute, dead keys every hour; a no-funds key is only rechecked by Refresh now.',
        blank: 'API key is blank',
        illegal: 'API key contains characters that cannot be sent',
        tooLong: 'That API key is too long',
        quoted: 'Paste the key itself, not it wrapped in quotes',
        assigned: 'Paste the key itself, not a NAME=value line',
        failed: 'Could not reach the key manager',
        writeFailed: 'Could not save a key. Check the credential store.',
        duplicateKey: 'That API key is already in the list.',
        missingKey: 'That key is no longer in the list.',
        keyLimit: 'This provider already holds the maximum number of keys.',
        allExhausted: 'No key can answer right now. Limited keys are rechecked automatically, dead keys hourly; a no-funds key waits for Refresh now.',
        nothingToCheck: 'Nothing to check: every key is in use in the field above.',
        refusalWall: 'Checked {count} with {model} - the provider accepted those keys; that model is out of quota.',
        refusalKey: 'Checked {count} with {model} - the provider rejected those keys.',
        refusalMoney: 'Checked {count} with {model} - the account has no balance.',
        refusalError: 'Checked {count} with {model} - the check did not finish.',
        probeNoModel: 'Nothing to test with: this provider has no model to call.',
        probeGone: 'Nothing could be tested: those keys are no longer stored.',
        probeFieldHeld: 'The provider\'s API key field is empty or holds a key that is not in the pool. Refresh now left the field and the pool alone.',
        probeUnavailable: 'The key manager is not available right now.',
      },
      ru: {
        add: 'Добавить ещё ключ',
        addPlaceholder: 'Введите ключ API',
        replacePlaceholder: 'Введите новый ключ API',
        edit: 'Заменить ключ API',
        remove: 'Очистить ключ API',
        refresh: 'Обновить сейчас',
        reveal: 'Показать ключ',
        hide: 'Скрыть ключ',
        busy: 'Работаю…',
        active: 'активный',
        exhausted: 'исчерпан',
        noFunds: 'нет средств на счёте',
        limitReached: 'лимит исчерпан',
        missing: 'недоступен',
        order: 'Используются по порядку после ключа выше. Ключи с лимитом проверяются каждую минуту, отозванные — каждый час; ключ без средств — только по кнопке «Обновить сейчас».',
        blank: 'Ключ API пуст',
        illegal: 'Ключ API содержит недопустимые символы',
        tooLong: 'Ключ API слишком длинный',
        quoted: 'Вставьте сам ключ, без кавычек',
        assigned: 'Вставьте сам ключ, а не строку NAME=value',
        failed: 'Не удалось связаться с менеджером ключей',
        writeFailed: 'Не удалось сохранить ключ. Проверьте хранилище учётных данных.',
        duplicateKey: 'Этот ключ API уже есть в списке.',
        missingKey: 'Этого ключа больше нет в списке.',
        keyLimit: 'У этого провайдера уже максимальное число ключей.',
        allExhausted: 'Ни один ключ сейчас не может ответить. Ключи с лимитом проверяются автоматически, отозванные — раз в час; ключ без средств ждёт нажатия «Обновить сейчас».',
        nothingToCheck: 'Проверять нечего: все ключи уже в работе.',
        refusalWall: 'Проверено {count} с {model} - провайдер принял эти ключи, но у этой модели закончилась квота.',
        refusalKey: 'Проверено {count} с {model} - провайдер отклонил эти ключи.',
        refusalMoney: 'Проверено {count} с {model} - на счёте нет средств.',
        refusalError: 'Проверено {count} с {model} - проверка не завершилась.',
        probeNoModel: 'Нечего проверять: у этого провайдера нет модели для теста.',
        probeGone: 'Проверить не удалось: этих ключей больше нет в хранилище.',
        probeFieldHeld: 'Поле ключа API у провайдера пустое или содержит ключ не из пула. «Обновить сейчас» не тронуло ни поле, ни пул.',
        probeUnavailable: 'Менеджер ключей сейчас недоступен.',
      },
    }

    /** The client locale preference, when the service is mounted. */
    function detectLanguage(ctx) {
      try {
        const snapshot = ctx?.locale?.getLocale?.()
        // DSH's LocaleSnapshot exposes `active`; the fallback keeps an older
        // snapshot shape working without making it the primary read.
        const active = typeof snapshot?.active === 'string'
          ? snapshot.active
          : typeof snapshot?.id === 'string' ? snapshot.id : ''
        const id = active.toLowerCase()
        return id.startsWith('ru') ? 'ru' : 'en'
      } catch {
        return 'en'
      }
    }

    /** Host refusals translated to local copy, keyed by their stable English text. */
    const HOST_ERRORS = {
      'that API key is already in the list': 'duplicateKey',
      'another key already holds that secret': 'duplicateKey',
      'that key is not in the pool': 'missingKey',
      'this provider has no keys': 'missingKey',
      'a provider holds at most 20 keys': 'keyLimit',
      'the credential store is unavailable': 'writeFailed',
      'request failed': 'writeFailed',
      'state read failed': 'failed',
    }

    /** Show a host refusal in the reader's language when it is a known one. */
    function hostError(message, t) {
      if (typeof message !== 'string') return t('failed')
      // Own keys only: a message such as "constructor" must not resolve a prototype.
      const key = Object.hasOwn(HOST_ERRORS, message) ? HOST_ERRORS[message] : undefined
      if (key !== undefined) return t(key)
      if (message.startsWith('the API key ')) {
        if (message.includes('blank')) return t('blank')
        if (message.includes('too long')) return t('tooLong')
        return t('illegal')
      }
      return message
    }

    // The card judges a typed key in `apiKey.ts`; these mirror it exactly so a
    // bad paste is caught before a round trip.
    const LEGAL_KEY = /^[\x21-\x7E]+$/
    const ENV_LINE = /^[A-Z][A-Z0-9_]*=[^=]/

    /** Whether the value is wrapped in one matching pair of quotes. */
    function isQuoted(value) {
      const first = value[0]
      if (first !== '"' && first !== "'" && first !== '`') return false
      return value.length > 1 && value.endsWith(first)
    }

    /**
     * Judge a draft the way the card does.
     * @param draft - the field's current value, untrimmed.
     * @param t - copy lookup.
     * @returns the message to show, or undefined when the draft may be saved.
     */
    function draftFailure(draft, t) {
      if (draft.length === 0) return undefined
      const value = draft.trim()
      if (value.length === 0) return t('blank')
      if (ENV_LINE.test(value)) return t('assigned')
      if (isQuoted(value)) return t('quoted')
      if (!LEGAL_KEY.test(value)) return t('illegal')
      if (value.length > 4096) return t('tooLong')
      return undefined
    }

    /**
     * What the last press of Refresh now achieved, as a sentence to append to the
     * pool's own message. A pass that changes no key state would otherwise look
     * exactly like a button that does nothing.
     * @param pool - the Host's view of one route.
     * @param t - copy lookup.
     * @returns the sentence, ending with the time of the check, or ''.
     */
    function probeNote(pool, t) {
      const probe = pool?.lastProbe
      if (probe === null || typeof probe !== 'object' || probe.mode !== 'manual') return ''
      // A restored key shows itself: it becomes the field's key and its row goes
      // away, so a sentence would only repeat what the list already says.
      if (probe.reason === 'recovered') return ''
      const count = String(typeof probe.checked === 'number' ? probe.checked : 0)
      const model = typeof probe.model === 'string' && probe.model.length > 0 ? probe.model : '-'
      const reason = probe.reason === 'refused'
        ? (probe.refusal === 'key' ? 'refusalKey'
          : probe.refusal === 'money' ? 'refusalMoney'
            : probe.refusal === 'wall' ? 'refusalWall' : 'refusalError')
        : probe.reason === 'no-model' ? 'probeNoModel'
          : probe.reason === 'gone' ? 'probeGone'
            : probe.reason === 'field-held' ? 'probeFieldHeld'
              : probe.reason === 'error' ? 'probeUnavailable'
                : 'nothingToCheck'
      const sentence = t(reason).replace('{count}', count).replace('{model}', model)
      if (typeof probe.at !== 'number') return sentence
      const clock = new Date(probe.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
      return `${sentence} (${clock})`
    }

    /** One same-origin JSON call; every failure becomes a message, never a throw. */
    async function request(path, init) {
      let response
      try {
        response = await fetch(`${ENDPOINT}${path}`, {
          cache: 'no-store',
          credentials: 'same-origin',
          headers: init?.body === undefined ? { accept: 'application/json' } : {
            accept: 'application/json',
            'content-type': 'application/json',
          },
          ...init,
        })
      } catch {
        return { ok: false, error: 'network' }
      }
      let payload
      try {
        payload = await response.json()
      } catch {
        payload = undefined
      }
      if (!response.ok) {
        return { ok: false, error: typeof payload?.error === 'string' ? payload.error : `http ${response.status}` }
      }
      return { ok: true, value: payload }
    }

    /** Host context, captured at apply time (locale reads only). */
    let ctxRef = { current: null }

    /** The portal renderer, when the runtime exposes one. */
    const createPortal = (() => {
      try {
        const dom = require('react-dom')
        return typeof dom?.createPortal === 'function' ? dom.createPortal : null
      } catch {
        return null
      }
    })()

    /**
     * The Harness design primitives, used exactly as the card uses them.
     *
     * The credential row's buttons are a `Tooltip` around a plain `<button>`
     * holding an icon component, so hover only matches when the real components
     * are used. Resolved defensively: a profile without the package still gets
     * plain buttons.
     */
    const primitives = (() => {
      try {
        return require('@deepseek-ai/dsh-client-ui-primitives/client')
      } catch {
        return null
      }
    })()

    /** Read one element's class attribute. */
    function clsOf(element) {
      const value = element?.getAttribute?.('class')
      return typeof value === 'string' && value.length > 0 ? value : undefined
    }

    /** The first matching element under `root` whose class satisfies `test`. */
    function classWhere(root, test) {
      for (const element of root?.querySelectorAll?.('[class]') ?? []) {
        const value = clsOf(element)
        if (value !== undefined && test(value)) return value
      }
      return undefined
    }

    /**
     * The section's own control classes, read from the card being opened.
     *
     * The stylesheet is a CSS module with build-specific names, so these cannot
     * be imported; reading them off the rendered card keeps the rows identical
     * to the built-in ones and lets them follow DSH when it restyles. An editing
     * field only exists while this card's own key is being typed, so a class that
     * has not appeared yet is simply absent and a local style covers it.
     * @param card - the provider card element.
     * @param field - its credential field block.
     * @returns class names per control, omitting anything not rendered.
     */
    function templatesOf(card, field) {
      const ourHost = '[data-apiplus-keys]'
      const keyRow = field?.querySelector('[class*="keyDisplay"]') ?? null
      const rowButtons = keyRow === null ? [] : [...keyRow.querySelectorAll('button')]
      const firstCardButton = (pattern) => [...card.querySelectorAll('button')]
        .find((button) => pattern.test(clsOf(button) ?? '')) ?? null
      // The built-in input is the one outside our own portaled host.
      const input = [...(field?.querySelectorAll('input') ?? [])]
        .find((element) => element.closest(ourHost) === null) ?? null
      // The filled modifier reserves room for the reveal button only while the
      // field holds text, so it is kept apart from the input's base class.
      const inputTokens = (clsOf(input) ?? '').split(/\s+/).filter((token) => token.length > 0)
      const filledClass = inputTokens.find((token) => /Filled/i.test(token))
      const inputClass = inputTokens.filter((token) => !/Filled/i.test(token)).join(' ')
      const templates = {
        keyRow: clsOf(keyRow),
        keyValue: clsOf(field?.querySelector('[class*="keyDisplayValue"]') ?? null),
        icon: clsOf(rowButtons.find((button) => !/danger/i.test(clsOf(button) ?? ''))),
        iconDanger: clsOf(rowButtons.find((button) => /danger/i.test(clsOf(button) ?? ''))),
        keyInput: classWhere(field, (value) => /keyInput/.test(value) && !/Filled/i.test(value)),
        keyToggle: classWhere(field, (value) => /keyToggle/.test(value)),
        input: inputClass.length > 0 ? inputClass : undefined,
        keyInputFilled: filledClass,
        secondary: clsOf(firstCardButton(/secondaryButton/)),
        editorActions: clsOf(card.querySelector('[class*="editorActions"]')),
        rowTag: clsOf(card.querySelector('[class*="rowTag"]')),
      }
      for (const key of Object.keys(templates)) {
        if (templates[key] === undefined) delete templates[key]
      }
      return templates
    }

    /** Classes learned once stay available for later cards and card modes. */
    const templateCache = { value: {} }

    /** Merge a fresh set over the remembered one. */
    function rememberTemplates(next) {
      if (Object.keys(next).length > 0) templateCache.value = { ...templateCache.value, ...next }
      return templateCache.value
    }

    /** A cheap identity for a template set, so the component re-renders only on change. */
    function signatureOf(templates) {
      return ['keyRow', 'keyValue', 'icon', 'iconDanger', 'keyInput', 'keyToggle', 'input', 'keyInputFilled',
        'secondary', 'editorActions', 'rowTag']
        .map((name) => templates[name] ?? '-')
        .join('|')
    }

    /** Follow one card and keep a mount point under its key control. */
    function followCard(root, onState) {
      let host = null
      let lastOpen = null
      let lastSignature = ''
      const detach = () => {
        if (host === null) return
        host.remove()
        host = null
      }
      const tick = () => {
        // Edit cards are list rows; the add-provider draft is a plain div.
        const card = root.closest('li, [class*="addCard"]')
        const name = card === null || typeof card.className !== 'string' ? '' : card.className
        const opened = card !== null && /rowCardOpen|setupCard|addCard/.test(name)
        if (!opened) {
          detach()
          if (lastOpen !== false) { lastOpen = false; onState(false, null, templateCache.value) }
          return
        }
        const control = card.querySelector('input[autocomplete="new-password"], [class*="keyDisplay"]')
        const field = control?.closest('[class*="_field"]') ?? null
        if (field === null) {
          detach()
          if (lastOpen !== true) { lastOpen = true; onState(true, null, templateCache.value) }
          return
        }
        const templates = rememberTemplates(templatesOf(card, field))
        // Directly under the key control, above the field's hint and error text.
        const block = control.parentElement === field ? control : control.parentElement
        if (host === null || !host.isConnected || host.previousElementSibling !== block) {
          detach()
          host = document.createElement('div')
          host.setAttribute('data-apiplus-keys', '')
          host.style.display = 'contents'
          field.insertBefore(host, block.nextSibling)
        }
        const signature = signatureOf(templates)
        if (lastOpen !== true || signature !== lastSignature) {
          lastOpen = true
          lastSignature = signature
          onState(true, host, templates)
        }
      }
      tick()
      const timer = setInterval(tick, 400)
      return () => {
        clearInterval(timer)
        detach()
      }
    }

    // Local styles, used only for a property the card has not revealed yet.
    const groupStyle = { display: 'flex', flexDirection: 'column', gap: '6px' }
    const actionsFallbackStyle = { display: 'flex', alignItems: 'center', gap: '8px', justifyContent: 'flex-end' }
    const rowFallbackStyle = { display: 'flex', alignItems: 'center', gap: '4px', minHeight: '32px' }
    const valueFallbackStyle = {
      minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      fontSize: '14px', lineHeight: '22px', color: 'var(--dsw-alias-label-primary)',
    }
    const tagFallbackStyle = {
      flex: 'none', padding: '1px 6px', border: '0.5px solid var(--dsw-alias-border-l3)',
      borderRadius: 'var(--dsw-radius-xs, 4px)', fontSize: '11px', lineHeight: '16px',
      color: 'var(--dsw-alias-label-secondary)',
    }
    const errorStyle = {
      fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-state-error-primary)',
      margin: 0,
    }
    const iconFallbackStyle = {
      flex: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
      width: '28px', height: '28px', padding: 0, background: 'transparent',
      border: 'none', borderRadius: 'var(--dsw-radius-sm, 6px)',
      color: 'var(--dsw-alias-label-tertiary)', cursor: 'pointer',
    }
    const buttonFallbackStyle = {
      height: '28px', padding: '0 10px', fontSize: '12px', lineHeight: '18px', cursor: 'pointer',
      color: 'var(--dsw-alias-label-primary)', background: 'transparent',
      border: '0.5px solid var(--dsw-alias-border-l3)', borderRadius: 'var(--dsw-radius-sm, 6px)',
    }
    const keyInputFallbackStyle = { position: 'relative' }
    const inputFallbackStyle = {
      boxSizing: 'border-box', width: '100%', height: '32px', padding: '0 10px',
      border: '0.5px solid var(--dsw-alias-border-l4)', borderRadius: 'var(--dsw-radius-md, 8px)',
      font: 'inherit', fontSize: '14px', lineHeight: '22px',
      background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
    }
    const keyToggleFallbackStyle = {
      position: 'absolute', inset: '1px 1px 1px auto',
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
      width: '32px', padding: 0, border: 'none', borderRadius: 'var(--dsw-radius-md, 8px)',
      background: 'none', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer',
    }

    /** The pencil, used only when the primitives package is unavailable. */
    function DrawnEdit() {
      return h('svg', {
        width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true,
      }, h('path', { d: 'M10.4 2.9l2.7 2.7M2.5 13.5l.5-3 7.4-7.4 2.7 2.7-7.4 7.4-3 .3Z' }))
    }

    /** The bin, used only when the primitives package is unavailable. */
    function DrawnTrash() {
      return h('svg', {
        width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true,
      }, h('path', { d: 'M3 4.5h10M6.5 2.5h3M4.5 4.5l.6 8.2h5.8l.6-8.2M6.7 7v3.2M9.3 7v3.2' }))
    }

    /** The eye the card draws to reveal a key, with its exact contours. */
    const EYE_CONTOUR = 'M1.5 8C2.9 5.25 5.25 3.5 8 3.5C10.75 3.5 13.1 5.25 14.5 8C13.1 10.75 10.75 12.5 8 12.5C5.25 12.5 2.9 10.75 1.5 8Z'
    const EYE_PATH = `${EYE_CONTOUR}M10 8C10 9.1 9.1 10 8 10C6.9 10 6 9.1 6 8C6 6.9 6.9 6 8 6C9.1 6 10 6.9 10 8Z`
    const EYE_OFF_PATH = `${EYE_CONTOUR}M2.5 2.5L13.5 13.5`

    /** Wrap a control in the host's tooltip when that component is available. */
    function MaybeTooltip({ label, children }) {
      const Tooltip = primitives?.Tooltip
      if (typeof Tooltip !== 'function' || typeof label !== 'string' || label.length === 0) return children
      return h(Tooltip, { label, side: 'top', portal: true }, children)
    }

    /**
     * The state word for one key.
     *
     * Three conditions are worded apart because they behave differently: a spent
     * balance belongs to the whole account, a quota window rolls over by itself,
     * and a dead secret stays dead until it is replaced.
     * @param entry - one key from the Host's view.
     * @param t - copy lookup.
     * @returns the word to show, or null when the key has nothing to report.
     */
    function stateLabel(entry, t) {
      if (entry.state === 'active') return t('active')
      if (entry.state === 'exhausted') {
        return t(entry.reason === 'money' ? 'noFunds' : entry.reason === 'limit' ? 'limitReached' : 'exhausted')
      }
      if (entry.state === 'missing') return t('missing')
      return null
    }

    /** One masked key row, built the way the card builds its own. */
    function KeyRow({ entry, templates, busy, t, onEdit, onRemove }) {
      const EditIcon = primitives?.IconEditOutlineRegular
      const TrashIcon = primitives?.IconTrashOutlineRegular
      const note = stateLabel(entry, t)
      return h('div', {
        className: templates.keyRow,
        style: templates.keyRow === undefined ? rowFallbackStyle : undefined,
      },
      h('span', {
        className: templates.keyValue,
        style: templates.keyValue === undefined ? valueFallbackStyle : undefined,
      }, entry.masked.length > 0 ? entry.masked : '••••••••'),
      note === null ? null : h('span', {
        className: templates.rowTag,
        style: templates.rowTag === undefined ? tagFallbackStyle : undefined,
      }, note),
      h(MaybeTooltip, { label: t('edit') },
        h('button', {
          type: 'button',
          className: templates.icon,
          style: templates.icon === undefined ? iconFallbackStyle : undefined,
          disabled: busy,
          'aria-label': t('edit'),
          onClick: () => { onEdit(entry.ref) },
        }, typeof EditIcon === 'function' ? h(EditIcon, { size: 14 }) : h(DrawnEdit))),
      h(MaybeTooltip, { label: t('remove') },
        h('button', {
          type: 'button',
          className: templates.iconDanger ?? templates.icon,
          style: (templates.iconDanger ?? templates.icon) === undefined ? iconFallbackStyle : undefined,
          disabled: busy,
          'aria-label': t('remove'),
          onClick: () => { onRemove(entry.ref) },
        }, typeof TrashIcon === 'function' ? h(TrashIcon, { size: 14 }) : h(DrawnTrash))))
    }

    /**
     * One key being typed, shaped like the card's own field: the input is the
     * section's `.input`, the reveal toggle appears only once there is something
     * to reveal and reserves its own 40px, and Enter or a blur commits.
     */
    function KeyInputRow({ templates, t, value, placeholder, busy, revealed, invalid, onChange, onReveal, onCommit, onCancel, errorId }) {
      const canReveal = value.length > 0 && busy !== true
      const inputClass = [templates.input, canReveal ? templates.keyInputFilled : undefined]
        .filter((token) => typeof token === 'string').join(' ')
      return h('div', {
        className: templates.keyInput,
        style: templates.keyInput === undefined ? keyInputFallbackStyle : undefined,
        onBlur: (event) => {
          // A deactivated window keeps the draft: a key copied in another window
          // can be pasted on return. Focus staying in the row or the card (the
          // reveal toggle, the card's own Cancel) does not commit either.
          if (!document.hasFocus()) return
          const next = event.relatedTarget
          if (next !== null && next !== undefined && typeof next.nodeType === 'number') {
            if (event.currentTarget.contains(next)) return
            const card = event.currentTarget.closest('li, [class*="addCard"]')
            if (card !== null && card.contains(next)) return
          }
          onCommit()
        },
      },
      h('input', {
        type: revealed ? 'text' : 'password',
        className: inputClass.length > 0 ? inputClass : undefined,
        style: templates.input === undefined
          ? { ...inputFallbackStyle, ...(canReveal ? { paddingRight: '40px' } : {}) }
          : undefined,
        autoComplete: 'new-password',
        spellCheck: false,
        autoFocus: true,
        placeholder,
        value,
        disabled: busy,
        'aria-label': placeholder,
        'aria-invalid': invalid === true,
        'aria-describedby': errorId,
        onChange: (event) => { onChange(event.target.value) },
        onKeyDown: (event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault()
            onCommit()
          } else if (event.key === 'Escape') {
            event.preventDefault()
            onCancel()
          }
        },
      }),
      canReveal ? h('button', {
        type: 'button',
        className: templates.keyToggle,
        style: templates.keyToggle === undefined ? keyToggleFallbackStyle : undefined,
        disabled: busy,
        'aria-label': t(revealed ? 'hide' : 'reveal'),
        'aria-pressed': revealed,
        // Safari gives a clicked button no focus, which would blur the field.
        onMouseDown: (event) => { event.preventDefault() },
        onClick: onReveal,
      }, h('svg', {
        width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', 'aria-hidden': true,
      }, h('path', { d: revealed ? EYE_OFF_PATH : EYE_PATH }))) : null)
    }

    /** One labelled text button using the section's own button class. */
    function Action({ templates, label, disabled, onClick }) {
      return h('button', {
        type: 'button',
        className: templates.secondary,
        style: templates.secondary === undefined ? buttonFallbackStyle : undefined,
        disabled,
        onClick,
      }, label)
    }

    /** The extension itself. */
    function ExtraKeys({ provider }) {
      const route = typeof provider?.provider === 'string' ? provider.provider : ''
      const dict = COPY[detectLanguage(ctxRef.current)]
      const t = useCallback((key) => dict[key] ?? COPY.en[key] ?? key, [dict])
      const rootRef = useRef(null)
      // A closed card must not paint its controls: the first followCard tick opens it.
      const [open, setOpen] = useState(false)
      const [host, setHost] = useState(null)
      const [templates, setTemplates] = useState(templateCache.value)
      const [pool, setPool] = useState(null)
      const [error, setError] = useState(null)
      const [busy, setBusy] = useState(false)
      const [draft, setDraft] = useState('')
      const [revealed, setRevealed] = useState(false)
      /** `null` when idle, otherwise the key reference being replaced, or '' for a new key. */
      const [editing, setEditing] = useState(null)
      /** Guards against a blur commit racing an Enter commit. */
      const committing = useRef(false)
      /** Ordering for polls versus mutations: only the latest view may be applied. */
      const pollEpoch = useRef(0)
      const busyRef = useRef(false)
      /** Rerender when the locale service announces a language change. */
      const [, setLocaleRevision] = useState(0)
      /** Which call produced the visible error: a poll must not erase a refusal. */
      const errorSource = useRef(null)
      /** The live editing state, so a card close can flush a valid draft. */
      const pending = useRef({ route: null, editing: null, draft: '', text: null })
      /** The draft text the host already refused; closing must not retry it silently. */
      const refused = useRef(null)
      /** One id per mounted seat: the same route can be dispatched twice. */
      const instance = useRef(`i${Math.random().toString(36).slice(2, 8)}`)
      const errorId = `apiplus-error-${route === '' ? 'x' : route}-${instance.current}`

      useEffect(() => {
        const root = rootRef.current
        if (root === null) return undefined
        return followCard(root, (nextOpen, nextHost, nextTemplates) => {
          setOpen(nextOpen)
          setHost(nextHost)
          setTemplates(nextTemplates)
        })
      }, [route])

      useEffect(() => {
        const locale = ctxRef.current?.locale
        if (typeof locale?.subscribe !== 'function') return undefined
        return locale.subscribe(() => { setLocaleRevision((revision) => revision + 1) })
      }, [])

      const load = useCallback(async () => {
        if (route.length === 0) return
        const epoch = pollEpoch.current
        const result = await request(`/state?route=${encodeURIComponent(route)}`)
        // A poll that started before a mutation, or while one is running, must
        // not overwrite the newer pool state.
        if (epoch !== pollEpoch.current || busyRef.current) return
        if (result.ok) {
          // Only a poll's own error is cleared by a later poll: a refusal of the
          // key the user is typing must stay on screen.
          if (errorSource.current === 'load') {
            errorSource.current = null
            setError(null)
          }
          setPool(result.value ?? null)
        } else {
          errorSource.current = 'load'
          setError(result.error === 'network' ? t('failed') : hostError(result.error, t))
        }
      }, [route, t])

      // A route change is not an unmount: drop the old provider's UI state
      // instead of saving its draft to the route now being left. A draft parked
      // by a failed auto-save on this provider comes back to the editor.
      useEffect(() => {
        committing.current = false
        busyRef.current = false
        pollEpoch.current += 1
        refused.current = null
        errorSource.current = null
        setBusy(false)
        setEditing(null)
        setDraft('')
        setRevealed(false)
        setError(null)
        setPool(null)
        // No draft from the old route may survive this reset (even if the seat
        // unmounts again before React applies the state updates above).
        pending.current = { route, editing: null, draft: '', text: t }
        const parked = PARKED.get(route)
        if (parked !== undefined) {
          PARKED.delete(route)
          refused.current = parked.draft
          pending.current = { route, editing: parked.editing, draft: parked.draft, text: t }
          setEditing(parked.editing)
          setDraft(parked.draft)
          errorSource.current = 'action'
          setError(parked.error === 'network' ? t('failed') : hostError(parked.error, t))
        }
      }, [route])

      useEffect(() => {
        if (!open || route.length === 0) return undefined
        void load()
        // A key can be retired and replaced while this card is open: the plugin
        // switches keys under a running conversation. The card therefore keeps
        // reading the pool, and reads it again the moment the window is back.
        const timer = setInterval(() => { void load() }, POLL_INTERVAL_MS)
        const wake = () => { if (document.hidden !== true) void load() }
        window.addEventListener('focus', wake)
        document.addEventListener('visibilitychange', wake)
        return () => {
          clearInterval(timer)
          window.removeEventListener('focus', wake)
          document.removeEventListener('visibilitychange', wake)
        }
      }, [open, route, load])

      const send = useCallback(async (body) => {
        const epoch = pollEpoch.current + 1
        pollEpoch.current = epoch
        busyRef.current = true
        setBusy(true)
        setError(null)
        const result = await request('/keys', { method: 'POST', body: JSON.stringify(body) })
        // A route reset or a newer action superseded this one: drop its result so
        // the old provider's view never lands in the card now showing another one.
        if (epoch !== pollEpoch.current) return false
        busyRef.current = false
        setBusy(false)
        if (!result.ok) {
          errorSource.current = 'action'
          setError(result.error === 'network' ? t('failed') : hostError(result.error, t))
          return false
        }
        errorSource.current = null
        setPool(result.value ?? null)
        // Any poll that began before or during this mutation is now stale.
        pollEpoch.current += 1
        return true
      }, [t])

      /** Leave the editing surface without changing anything. */
      const cancel = useCallback(() => {
        committing.current = false
        refused.current = null
        errorSource.current = null
        setEditing(null)
        setDraft('')
        setRevealed(false)
        setError(null)
      }, [])

      /**
       * Commit the draft the way the card's field does: an empty draft means
       * "keep what is stored", an invalid one keeps the input open, and a
       * rejection leaves it open for another try.
       */
      const commit = useCallback(async () => {
        if (committing.current) return
        const failure = draftFailure(draft, t)
        if (failure !== undefined) {
          errorSource.current = 'action'
          setError(failure)
          return
        }
        const value = draft.trim()
        if (value.length === 0) { cancel(); return }
        committing.current = true
        const replacing = typeof editing === 'string' && editing.length > 0
        const done = await send(replacing
          ? { action: 'replace', route, ref: editing, key: value }
          : { action: 'add', route, key: value })
        // A failed commit stays open; a successful one keeps the guard set so the
        // unmount's blur cannot post the same key twice.
        if (!done) {
          committing.current = false
          refused.current = draft
          return
        }
        refused.current = null
        setEditing(null)
        setDraft('')
        setRevealed(false)
      }, [cancel, draft, editing, route, send, t])

      /** Typing again clears a refusal: closing may save the changed draft. */
      const changeDraft = useCallback((value) => {
        refused.current = null
        setDraft(value)
      }, [])

      const keys = Array.isArray(pool?.keys) ? pool.keys : []
      // The card's own "API key?" field shows one key, so no row repeats it. The
      // Host names that key (the serving one, or the last one written there when
      // none can serve). An active key the field is NOT showing - because the field
      // is empty or holds a key the pool does not own - must still appear as a row.
      const extras = keys.filter((entry) => entry.inField !== true)
      const atLimit = keys.length >= (pool?.maxKeys ?? 20)

      // The draft and the text function are needed by the unmount flush, which runs
      // after the last render.
      pending.current = { route, editing, draft, text: t }

      useEffect(() => {
        if (typeof editing !== 'string' || editing.length === 0) return
        if (pool === null) return
        // A key that merely became the serving or field key is still being edited:
        // only an entry that left the pool entirely closes the editor.
        if (keys.some((entry) => entry.ref === editing)) return
        committing.current = false
        setEditing(null)
        setDraft('')
        setRevealed(false)
        setError(null)
      }, [editing, keys, pool])

      /**
       * The card can be closed (its own Apply or Cancel) while a key is typed here.
       * Nothing else would save it, so a valid non-empty draft is committed as the
       * seat unmounts; Escape already cleared it for a user who meant to discard.
       */
      useEffect(() => () => {
        const state = pending.current
        // A draft typed under one provider is not saved to the previous provider
        // when the add-provider card switches its selection.
        if (state.route !== route) return
        if (state.editing === null || committing.current) return
        // Closing after the host already refused this exact draft must not retry it.
        if (refused.current !== null && refused.current === state.draft) return
        const value = state.draft.trim()
        if (value.length === 0 || draftFailure(state.draft, state.text) !== undefined) return
        committing.current = true
        const replacing = typeof state.editing === 'string' && state.editing.length > 0
        void request('/keys', {
          method: 'POST',
          body: JSON.stringify(replacing
            ? { action: 'replace', route, ref: state.editing, key: value }
            : { action: 'add', route, key: value }),
        }).then((result) => {
          // The seat is gone, so a refusal is parked for the next visit instead
          // of being dropped; the draft comes back with the message.
          if (!result.ok) PARKED.set(route, { editing: state.editing, draft: state.draft, error: result.error })
        })
      }, [route])

      const body = []
      // The card's own field has no room for a tag, so the state of the key it is
      // showing - the one case the row list cannot cover - gets a chip of its own
      // directly under it.
      const fieldEntry = keys.find((entry) => entry.inField === true)
      const fieldLabel = fieldEntry === undefined ? null : stateLabel(fieldEntry, t)
      if (fieldLabel !== null && fieldLabel !== t('active')) {
        body.push(h('div', { key: 'fieldState', style: { display: 'flex' } },
          h('span', {
            className: templates.rowTag,
            style: templates.rowTag === undefined ? tagFallbackStyle : undefined,
          }, fieldLabel)))
      }
      for (const entry of extras) {
        // The editor is rendered once, below: the entry being replaced may stop
        // being an extra row (it became the serving or field key) while it is open.
        if (typeof editing === 'string' && editing === entry.ref) continue
        body.push(h(KeyRow, {
          key: entry.ref,
          entry,
          templates,
          busy,
          t,
          onEdit: (ref) => {
            committing.current = false
            refused.current = null
            setEditing(ref)
            setDraft('')
            setRevealed(false)
            setError(null)
          },
          onRemove: (ref) => { void send({ action: 'remove', route, ref }) },
        }))
      }

      const editingEntry = typeof editing === 'string' && editing.length > 0
        ? keys.find((entry) => entry.ref === editing)
        : undefined
      if (editing !== null && (editing === '' || editingEntry !== undefined)) {
        body.push(h(KeyInputRow, {
          key: editingEntry === undefined ? 'new' : editingEntry.ref,
          templates,
          t,
          value: draft,
          placeholder: t(editing === '' ? 'addPlaceholder' : 'replacePlaceholder'),
          busy,
          revealed,
          invalid: error !== null,
          errorId: error === null ? undefined : errorId,
          onChange: changeDraft,
          onReveal: () => { setRevealed((current) => !current) },
          onCommit: () => { void commit() },
          onCancel: cancel,
        }))
      }

      body.push(h('div', {
        key: 'actions',
        className: templates.editorActions,
        style: templates.editorActions === undefined ? actionsFallbackStyle : undefined,
      },
      h(MaybeTooltip, { label: t('order') },
        h(Action, {
          templates,
          label: t('add'),
          disabled: busy || atLimit || typeof editing === 'string',
          onClick: () => {
            committing.current = false
            refused.current = null
            setEditing('')
            setDraft('')
            setRevealed(false)
            setError(null)
          },
        })),
      h(Action, {
        templates,
        label: busy ? t('busy') : t('refresh'),
        // Always pressable: a manual check tests every key, so it is the way to
        // ask "are these keys still good?" without waiting for a failure.
        disabled: busy,
        onClick: () => { void send({ action: 'refresh', route }) },
      })))

      if (error !== null) {
        body.push(h('p', { key: 'error', id: errorId, style: errorStyle }, error))
      } else {
        // The Host reports a pool-wide problem, such as every key being spent, and
        // what the last manual check achieved. Either alone is worth a line.
        const problem = typeof pool?.error === 'string' ? pool.error : ''
        const base = problem === 'every key is exhausted'
          ? t('allExhausted')
          : problem.startsWith('could not write credential')
            ? t('writeFailed')
            : problem.length > 0 ? t('failed') : ''
        const text = [base, probeNote(pool, t)].filter((part) => part.length > 0).join(' ')
        if (text.length > 0) body.push(h('p', { key: 'poolError', id: errorId, style: errorStyle }, text))
      }

      // The seat's own element stays mounted (it is how the card is found) and
      // renders nothing visible: the rows live in the host under the key field.
      if (!open) return h('div', { ref: rootRef, style: { display: 'none' } })
      if (createPortal !== null && host !== null) {
        return h('div', { ref: rootRef, style: { display: 'none' } }, createPortal(
          h('div', { style: groupStyle }, ...body),
          host,
        ))
      }
      return h('div', { ref: rootRef, style: groupStyle }, ...body)
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctxRef = { current: ctx }
        try {
          ctx.slots.inject('settings.models.provider-card', () => ctx.slots.register({
            name: 'settings.models.provider-card',
            key: 'llm-pi-ai',
          }, ExtraKeys))
        } catch (error) {
          throw error
        }
      },
    }
  },
})
