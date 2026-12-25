window.__ModuleLoader__.load({
  id: 'dsh-llm-xai-oauth',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState } = React
    const NS = 'llm-xai-oauth'
    const GROK_ICON = '<svg viewBox="0 0 36 36" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M18 8.2c1.7 0 3.2.5 4.4 1.3-1.6.4-3 1.4-4 2.6-.9-1.4-2.3-2.5-4-3.1 1.1-.5 2.3-.8 3.6-.8Z"/><path fill="currentColor" d="M11.2 12.4c2.2 1.2 3.8 3.4 4.3 5.9-1.5.2-3.1-.1-4.5-.9-1.4-.8-2.4-2-3-3.5.8-.8 1.9-1.3 3.2-1.5Z"/><path fill="currentColor" d="M24.8 12.4c1.3.2 2.4.7 3.2 1.5-.6 1.5-1.6 2.7-3 3.5-1.4.8-3 .1-4.5.9.5-2.5 2.1-4.7 4.3-5.9Z"/><path fill="currentColor" d="M18 16.2c1.6 0 3 1.2 3.2 2.8-.9 1.6-2 2.9-3.2 4-1.2-1.1-2.3-2.4-3.2-4 .2-1.6 1.6-2.8 3.2-2.8Z"/><path fill="currentColor" d="M12.4 20.6c1.5.6 2.7 1.7 3.4 3.1-1.8.7-3.2 2-4.1 3.6-.7-1.6-.8-3.4-.2-5.1.2-.5.5-1.1.9-1.6Z"/><path fill="currentColor" d="M23.6 20.6c.4.5.7 1.1.9 1.6.6 1.7.5 3.5-.2 5.1-.9-1.6-2.3-2.9-4.1-3.6.7-1.4 1.9-2.5 3.4-3.1Z"/></svg>'

    const EN = {
      title: 'SuperGrok',
      'signed-out': 'Sign in with a SuperGrok or X Premium subscription. No xAI API key.',
      'sign-in': 'Sign in to SuperGrok',
      'signing-in': 'Starting…',
      waiting: 'Confirm this code on the authorization page.',
      'dock-waiting': 'Confirm the SuperGrok code in Models settings.',
      checking: 'Checking the saved sign-in…',
      'verify-failed': 'Could not confirm the saved sign-in.',
      'retry-check': 'Check again',
      'reading-credit': 'Signed in · reading credit',
      open: 'Open authorization page',
      copy: 'Copy code',
      copied: 'Copied',
      cancel: 'Cancel',
      'signed-in': 'Signed in',
      'sign-in-again': 'Sign in again',
      remaining: '{percent}%',
      'usage-unavailable': 'Credit is temporarily unavailable.',
      'refresh-succeeded': 'Sign-in refreshed',
      'quota-exhausted': 'Credit is exhausted.',
      refreshing: 'Refreshing sign-in',
      'reset-unknown': 'Reset unknown',
      'reset-at': 'Resets {time}',
      'last-read': 'Last read {time}',
      used: 'Used',
      period: 'Period',
      weekly: 'Weekly',
      monthly: 'Monthly',
      'period-start': 'Period start',
      prepaid: 'Prepaid balance',
      'monthly-used': 'Monthly used',
      'monthly-limit': 'Monthly limit',
      'on-demand-used': 'On-demand used',
      'on-demand-cap': 'On-demand cap',
      'unified-billing': 'Unified billing',
      yes: 'Yes',
      no: 'No',
      details: 'Credit details',
      'reauthorize': 'The saved sign-in expired. Sign in again to restore credit.',
      'reauthorize-action': 'Sign in again',
      retry: 'Try again',
      'dock-label': 'SuperGrok credit remaining',
      'dock-sign-in': 'Sign in',
      'login-failed': 'Sign-in did not start. Try again.',
      'proxy-label': 'Outbound proxy URL',
      'proxy-placeholder': 'http://127.0.0.1:7897 (empty uses environment proxy)',
      'proxy-desc': 'Used only by Grok / xAI requests. Enter direct to bypass any proxy.',
      'proxy-save': 'Save',
      'proxy-saving': 'Saving…',
      'proxy-saved': 'Proxy setting saved',
      'proxy-loading': 'Loading proxy setting…',
      'proxy-readonly': 'Settings are read-only.',
      'proxy-load-failed': 'Could not load proxy setting.',
      'proxy-save-failed': 'Could not save proxy setting.',
    }
    const ZH = {
      title: 'SuperGrok',
      'signed-out': '使用 SuperGrok 或 X Premium 订阅登录，不需要 xAI API key。',
      'sign-in': '登录 SuperGrok',
      'signing-in': '正在开始…',
      waiting: '在授权页面确认这个设备码。',
      'dock-waiting': '请到模型设置页确认 SuperGrok 设备码。',
      checking: '正在确认已保存的登录…',
      'verify-failed': '无法确认已保存的登录。',
      'retry-check': '重新确认',
      'reading-credit': '已登录 · 读取额度中',
      open: '打开授权页面',
      copy: '复制设备码',
      copied: '已复制',
      cancel: '取消',
      'signed-in': '已登录',
      'sign-in-again': '重新登录',
      remaining: '{percent}%',
      'usage-unavailable': '额度暂时无法读取。',
      'refresh-succeeded': '登录已刷新',
      'quota-exhausted': '额度已用完。',
      refreshing: '正在刷新登录',
      'reset-unknown': '重置时间未知',
      'reset-at': '{time} 重置',
      'last-read': '最近读取 {time}',
      used: '已用',
      period: '周期',
      weekly: '每周',
      monthly: '每月',
      'period-start': '周期开始',
      prepaid: '预付余额',
      'monthly-used': '本月已用',
      'monthly-limit': '本月额度',
      'on-demand-used': '按量已用',
      'on-demand-cap': '按量上限',
      'unified-billing': '统一计费',
      yes: '是',
      no: '否',
      details: '额度详情',
      'reauthorize': '保存的登录已失效，重新登录后才能读取额度。',
      'reauthorize-action': '重新登录',
      retry: '重试',
      'dock-label': 'SuperGrok 剩余额度',
      'dock-sign-in': '去登录',
      'login-failed': '登录没有开始，请重试。',
      'proxy-label': '出站代理地址',
      'proxy-placeholder': 'http://127.0.0.1:7897（留空则沿用环境变量代理）',
      'proxy-desc': '仅 Grok / xAI 请求使用此代理；填写 direct 可强制直连。',
      'proxy-save': '保存',
      'proxy-saving': '正在保存…',
      'proxy-saved': '代理设置已保存',
      'proxy-loading': '正在读取代理设置…',
      'proxy-readonly': '当前设置为只读。',
      'proxy-load-failed': '无法读取代理设置。',
      'proxy-save-failed': '无法保存代理设置。',
    }

    function accountUrl(path, query) {
      return new URL(`api/llm-xai-oauth/account${path}${query || ''}`, document.baseURI).href
    }

    function formatPercent(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return ''
      const rounded = Math.round(value * 10) / 10
      return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
    }

    function errorMessage(error) {
      if (error instanceof Error) return error.message
      if (typeof error === 'string') return error
      if (error && typeof error.message === 'string') return error.message
      return ''
    }

    function unwrapSettingsEnvelope(result) {
      if (result !== null && typeof result === 'object' && typeof result.ok === 'boolean') {
        if (result.ok) return result.value
        const message = result.error && typeof result.error.message === 'string' ? result.error.message : ''
        const error = new Error(message || 'Settings request failed')
        if (result.error && result.error.code) error.code = result.error.code
        throw error
      }
      return result
    }

    function matchSettingsNamespace(namespaces) {
      if (!Array.isArray(namespaces)) return undefined
      return namespaces.find(item => item && item.ns === NS)
        ?? namespaces.find(item => item && typeof item.ns === 'string' && item.ns.endsWith(`:${NS}`))
    }

    function matchesSettingsEvent(arg) {
      if (arg === undefined || arg === null) return true
      const ns = typeof arg === 'string'
        ? arg
        : arg && (typeof arg.ns === 'string' ? arg.ns : typeof arg.namespace === 'string' ? arg.namespace : undefined)
      if (typeof ns !== 'string' || ns === '') return true
      return ns === NS || ns.endsWith(`:${NS}`)
    }

    function isSettingsFace(value) {
      return value !== null && typeof value === 'object'
        && typeof value.describe === 'function' && typeof value.mutate === 'function'
    }

    function readSettingsFace(ctx) {
      if (!ctx) return undefined
      if (typeof ctx.get === 'function') {
        for (const key of ['remote.settings', 'remote:settings']) {
          let candidate
          try { candidate = ctx.get(key) } catch { candidate = undefined }
          if (isSettingsFace(candidate)) return candidate
        }
      }
      try {
        const direct = ctx.remote && ctx.remote.settings
        if (isSettingsFace(direct)) return direct
      } catch {}
      return undefined
    }

    function createSettingsBridge(ctx) {
      return {
        available() {
          return readSettingsFace(ctx) !== undefined
        },
        async describe() {
          const face = readSettingsFace(ctx)
          if (!face) throw new Error('Settings service is unavailable')
          return face.describe()
        },
        async mutate(ns, ops, revision) {
          const face = readSettingsFace(ctx)
          if (!face) throw new Error('Settings service is unavailable')
          return face.mutate(ns, ops, revision)
        },
        subscribe(listener) {
          const disposers = []
          let remote
          try { remote = typeof ctx.get === 'function' ? ctx.get('remote') : undefined } catch { remote = undefined }
          if (!remote) {
            try { remote = ctx.remote } catch { remote = undefined }
          }
          if (remote && typeof remote.$on === 'function') {
            try {
              const off = remote.$on('settings/document-updated', listener)
              if (typeof off === 'function') disposers.push(off)
            } catch {}
          }
          if (typeof ctx.on === 'function') {
            try {
              const off = ctx.on('connection/reset', listener)
              if (typeof off === 'function') disposers.push(off)
            } catch {}
          }
          return () => {
            for (const dispose of disposers.splice(0)) {
              try { dispose() } catch {}
            }
          }
        },
      }
    }

    // One shared account snapshot per page. The Models card and the composer
    // dock are two consumers of the same Host/browser-client state, so they
    // read the same accepted snapshot and share one poll loop. An accepted
    // login/cancel result, or a later terminal read, reaches every mounted
    // consumer without waiting for that surface's own 60/300 s timer. No
    // upstream traffic is added: N consumers still produce one read per tick.
    const account = {
      snapshot: { phase: 'checking' },
      failed: false,
      subscribers: new Set(),
      consumers: 0,
      pollMs: 60000,
      timer: 0,
      controller: null,
      readToken: 0,
      issued: 0,
      applied: 0,
      mutation: 0,
      mutationApplied: 0,
      posting: 0,
      failures: 0,
      shortPolls: 0,
    }

    function accountNotify() {
      for (const notify of account.subscribers) notify()
    }

    function accountClearTimer() {
      if (account.timer !== 0) {
        window.clearTimeout(account.timer)
        account.timer = 0
      }
    }

    function accountDelay(body, failed) {
      if (failed) return Math.min(30000, 5000 * 2 ** Math.min(account.failures, 3))
      if (body.phase === 'waiting') return 2000
      if (body.phase === 'checking' || body.phase === 'reading-credit') {
        // Bounded: a short poll only while real progress is pending.
        account.shortPolls += 1
        return account.shortPolls <= 15 ? 2000 : 10000
      }
      account.shortPolls = 0
      if (body.phase === 'unverified') {
        if (typeof body.retryAfterMs === 'number') return Math.min(300000, body.retryAfterMs)
        return Math.min(30000, 5000 * 2 ** Math.min(account.failures, 3))
      }
      if (body.phase === 'signed-in') {
        if (body.usageUnavailable === true) return 15000
        const used = typeof body.usedPercent === 'number' ? body.usedPercent : 0
        const quiet = body.issue === 'quota-exhausted'
          || (typeof body.resetsAt === 'number' && body.resetsAt > Date.now())
        return quiet ? 300000 : used >= 80 ? 30000 : account.pollMs
      }
      return 60000
    }

    // One timer for the page, independent of how many surfaces are mounted.
    function accountSetTimer(ms) {
      accountClearTimer()
      if (account.consumers === 0 || account.posting > 0) return
      account.timer = window.setTimeout(() => {
        account.timer = 0
        accountRead(false)
      }, Math.max(250, ms))
    }

    function accountApply(body, failed) {
      if (body !== undefined) account.snapshot = body
      account.failed = failed
      accountNotify()
    }

    function accountRead(manual) {
      if (account.consumers === 0 || account.posting > 0) return
      accountClearTimer()
      if (account.controller !== null) {
        account.controller.abort()
        account.controller = null
      }
      const ticket = ++account.issued
      const token = ++account.readToken
      const attempt = new AbortController()
      account.controller = attempt
      let failed = false
      const url = manual ? accountUrl('', '?refresh=1&retry=1') : accountUrl('')
      fetch(url, { headers: { accept: 'application/json' }, signal: attempt.signal })
        .then(response => response.json().then(body => ({ ok: response.ok, body })).catch(() => null))
        .then(result => {
          if (token !== account.readToken || attempt.signal.aborted) return
          if (result === null || !result.ok || !result.body || typeof result.body.phase !== 'string') {
            account.failures += 1
            failed = true
            accountApply(undefined, true)
            return
          }
          if (result.body.phase !== 'unverified') account.failures = 0
          if (ticket < account.applied) return
          account.applied = ticket
          accountApply(result.body, false)
        })
        .catch(() => {
          if (token !== account.readToken || attempt.signal.aborted) return
          account.failures += 1
          failed = true
          accountApply(undefined, true)
        })
        .finally(() => {
          if (account.controller === attempt) account.controller = null
          if (token === account.readToken) accountSetTimer(accountDelay(account.snapshot, failed))
        })
    }

    function accountPost(path) {
      const mutation = ++account.mutation
      account.posting += 1
      accountClearTimer()
      // A mutation owns the transition: cancel and fence any read already in
      // flight, and keep the poll loop paused until the POST settles so a GET
      // cannot take a newer ticket and discard the action result.
      if (account.controller !== null) {
        account.controller.abort()
        account.controller = null
      }
      account.readToken += 1
      accountApply(undefined, false)
      return fetch(accountUrl(path), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: '{}',
      })
        .then(response => response.json().then(body => ({ ok: response.ok, body })))
        .then(result => {
          if (mutation < account.mutationApplied) return
          account.mutationApplied = mutation
          if (result.body && typeof result.body.phase === 'string') accountApply(result.body, !result.ok)
          else accountApply(undefined, !result.ok)
        })
        .catch(() => {
          if (mutation >= account.mutationApplied) accountApply(undefined, true)
        })
        .finally(() => {
          account.posting = Math.max(0, account.posting - 1)
          if (account.posting === 0 && account.consumers !== 0) {
            accountSetTimer(accountDelay(account.snapshot, false))
          }
        })
    }

    function accountAcquire(pollMs) {
      if (account.consumers === 0) {
        account.pollMs = pollMs
        account.failures = 0
        account.shortPolls = 0
        account.consumers = 1
        accountRead(false)
      } else {
        account.consumers += 1
      }
      return () => {
        account.consumers -= 1
        if (account.consumers > 0) return
        account.consumers = 0
        accountClearTimer()
        if (account.controller !== null) {
          account.controller.abort()
          account.controller = null
        }
        // Fence any completion that is still queued for this teardown.
        account.readToken += 1
      }
    }

    function useAccount(pollMs, active = true) {
      const [state, setState] = useState(() => ({ status: account.snapshot, failed: account.failed }))
      const [busy, setBusy] = useState(false)
      const mounted = React.useRef(true)
      const actions = React.useRef(0)
      useEffect(() => () => { mounted.current = false }, [])
      useEffect(() => {
        if (!active) return undefined
        const listener = () => {
          if (!mounted.current) return
          setState({ status: account.snapshot, failed: account.failed })
        }
        listener()
        account.subscribers.add(listener)
        const release = accountAcquire(pollMs)
        return () => {
          account.subscribers.delete(listener)
          release()
        }
      }, [active, pollMs])
      const post = path => {
        if (!mounted.current) return
        const ticket = ++actions.current
        setBusy(true)
        accountPost(path).finally(() => {
          if (mounted.current && actions.current === ticket) setBusy(false)
        })
      }
      const retry = () => {
        account.failures = 0
        account.shortPolls = 0
        accountClearTimer()
        accountRead(true)
      }
      return { status: state.status, busy, failed: state.failed, post, retry }
    }

    function buttonStyle(primary) {
      return {
        appearance: 'none',
        border: primary ? '1px solid transparent' : '1px solid var(--dsw-alias-border-l2)',
        background: primary ? 'var(--dsw-alias-button-primary-fill)' : 'transparent',
        color: primary ? 'var(--dsw-alias-label-primary-foreground)' : 'var(--dsw-alias-label-primary)',
        borderRadius: 8,
        padding: '6px 12px',
        font: 'inherit',
        fontSize: 13,
        cursor: 'pointer',
      }
    }

    // Per-plugin outbound proxy setting, stored in the `llm-xai-oauth` settings
    // namespace and applied only to xAI traffic by the Host. The editor is
    // optional: when the Host exposes no settings service the section is hidden
    // and the rest of the card keeps working.
    function useProxySettings(settings, t) {
      const initiallyAvailable = Boolean(settings && (typeof settings.available !== 'function' || settings.available()))
      const [draft, setDraftState] = useState('')
      const [baseline, setBaselineState] = useState('')
      const [writable, setWritableState] = useState(false)
      const [loading, setLoadingState] = useState(initiallyAvailable)
      const [saving, setSavingState] = useState(false)
      const [loaded, setLoadedState] = useState(false)
      const [status, setStatus] = useState(null)
      const aliveRef = React.useRef(true)
      const draftRef = React.useRef('')
      const baselineRef = React.useRef('')
      const metaRef = React.useRef({ ns: null, revision: null, writable: false })
      const loadSeqRef = React.useRef(0)
      const savingRef = React.useRef(false)
      const loadRef = React.useRef(null)

      useEffect(() => {
        aliveRef.current = true
        return () => { aliveRef.current = false }
      }, [])

      const updateDraft = value => {
        draftRef.current = value
        setDraftState(value)
      }

      loadRef.current = async () => {
        if (!settings || (typeof settings.available === 'function' && !settings.available())) return
        const sequence = ++loadSeqRef.current
        try {
          const documentView = unwrapSettingsEnvelope(await settings.describe())
          if (!aliveRef.current || sequence !== loadSeqRef.current) return
          const namespaceView = matchSettingsNamespace(documentView && documentView.namespaces)
          const ns = namespaceView && typeof namespaceView.ns === 'string' ? namespaceView.ns : null
          const revision = namespaceView && typeof namespaceView.revision === 'number' ? namespaceView.revision : null
          const nextWritable = Boolean(documentView && documentView.writable === true && ns !== null && revision !== null)
          metaRef.current = { ns, revision, writable: nextWritable }
          const value = namespaceView && namespaceView.value && typeof namespaceView.value.proxyUrl === 'string'
            ? namespaceView.value.proxyUrl
            : ''
          const previousBaseline = baselineRef.current
          baselineRef.current = value
          setBaselineState(value)
          setWritableState(nextWritable)
          if (draftRef.current === previousBaseline) {
            draftRef.current = value
            setDraftState(value)
          }
          setLoadedState(true)
          setLoadingState(false)
          setStatus(current => current && current.kind === 'load-error' ? null : current)
        } catch (error) {
          if (!aliveRef.current || sequence !== loadSeqRef.current) return
          setLoadingState(false)
          setStatus({ kind: 'load-error', message: errorMessage(error) || t('proxy-load-failed') })
        }
      }

      useEffect(() => {
        if (!settings) return undefined
        if (typeof settings.available === 'function' && !settings.available()) return undefined
        let disposed = false
        const onEvent = arg => {
          if (disposed || !matchesSettingsEvent(arg)) return
          if (loadRef.current) loadRef.current()
        }
        let off
        if (typeof settings.subscribe === 'function') {
          try { off = settings.subscribe(onEvent) } catch { off = undefined }
        }
        if (loadRef.current) loadRef.current()
        return () => {
          disposed = true
          if (typeof off === 'function') {
            try { off() } catch {}
          }
        }
      }, [settings])

      const refresh = async () => {
        if (loadRef.current) await loadRef.current()
      }

      const mutateWithRevisionRetry = async ops => {
        let attempts = 0
        while (attempts < 2) {
          const meta = metaRef.current
          if (!meta.writable || meta.ns === null || meta.revision === null) throw new Error(t('proxy-readonly'))
          try {
            const result = await settings.mutate(meta.ns, ops, meta.revision)
            unwrapSettingsEnvelope(result)
            metaRef.current = { ns: meta.ns, revision: meta.revision + 1, writable: meta.writable }
            return
          } catch (error) {
            attempts += 1
            if (attempts >= 2) throw error
            await refresh()
            if (!aliveRef.current) throw error
            const next = metaRef.current
            if (!next.writable || next.ns === null || next.revision === null) throw error
          }
        }
      }

      const save = async () => {
        if (!settings || savingRef.current) return
        const value = draftRef.current.trim()
        if (value === baselineRef.current.trim()) return
        if (!metaRef.current.writable || metaRef.current.ns === null || metaRef.current.revision === null) {
          setStatus({ kind: 'error', message: t('proxy-readonly') })
          return
        }
        savingRef.current = true
        setSavingState(true)
        setStatus({ kind: 'busy', message: t('proxy-saving') })
        try {
          await mutateWithRevisionRetry([{ op: 'set', path: ['proxyUrl'], value }])
          if (!aliveRef.current) return
          baselineRef.current = value
          draftRef.current = value
          setBaselineState(value)
          setDraftState(value)
          await refresh()
          if (!aliveRef.current) return
          setStatus({ kind: 'ok', message: t('proxy-saved') })
        } catch (error) {
          if (!aliveRef.current) return
          setStatus({ kind: 'error', message: errorMessage(error) || t('proxy-save-failed') })
          await refresh()
        } finally {
          savingRef.current = false
          if (aliveRef.current) setSavingState(false)
        }
      }

      return {
        visible: initiallyAvailable,
        draft,
        baseline,
        writable,
        loading,
        saving,
        loaded,
        dirty: draft.trim() !== baseline.trim(),
        status,
        setDraft: updateDraft,
        save,
      }
    }

    function renderProxySettings(t, proxy) {
      if (!proxy.visible) return null
      const locked = !proxy.writable || proxy.loading || proxy.saving
      const saveDisabled = locked || !proxy.dirty
      const status = proxy.status
      const error = status && (status.kind === 'error' || status.kind === 'load-error')
      const nodes = [
        h('label', { key: 'label', htmlFor: 'llm-xai-oauth-proxy-url', style: { fontSize: 13, fontWeight: 600 } }, t('proxy-label')),
        h('div', { key: 'row', style: { ...rowStyle(), alignItems: 'center', width: '100%' } }, [
          h('input', {
            key: 'input', id: 'llm-xai-oauth-proxy-url', type: 'text',
            value: proxy.draft, placeholder: t('proxy-placeholder'), 'aria-label': t('proxy-label'),
            disabled: locked, autoComplete: 'off', spellCheck: false,
            onChange: event => proxy.setDraft(event.target.value),
            onKeyDown: event => {
              if (event.key === 'Enter' && !saveDisabled) {
                if (typeof event.preventDefault === 'function') event.preventDefault()
                proxy.save()
              }
            },
            style: proxyInputStyle(),
          }),
          h('button', {
            key: 'save', type: 'button', style: buttonStyle(true), disabled: saveDisabled,
            onClick: () => proxy.save(),
          }, proxy.saving ? t('proxy-saving') : t('proxy-save')),
        ]),
        h('p', { key: 'desc', style: proxyHintStyle() }, t('proxy-desc')),
      ]
      if (proxy.loading) nodes.push(h('p', { key: 'loading', style: proxyHintStyle() }, t('proxy-loading')))
      if (!proxy.loading && proxy.loaded && !proxy.writable) {
        nodes.push(h('p', { key: 'readonly', style: proxyHintStyle() }, t('proxy-readonly')))
      }
      if (status && status.message) {
        nodes.push(h('p', {
          key: 'status', role: error ? 'alert' : 'status',
          style: { ...proxyHintStyle(), color: error ? 'var(--dsw-alias-label-error, #c0392b)' : 'var(--dsw-alias-label-secondary)' },
        }, status.message))
      }
      return h('div', { key: 'proxy', style: proxyPanelStyle() }, nodes)
    }

    function LoginCard({ t, settings }) {
      const { status, busy, failed, post, retry } = useAccount(60000)
      const [copied, setCopied] = useState(false)
      const proxy = useProxySettings(settings, t)
      const phase = status.phase || 'signed-out'
      // A failed read leaves the last snapshot for context, but a stale percentage
      // must never be rendered as the current one.
      const percent = status.usageUnavailable === true ? '' : formatPercent(status.remainingPercent)
      const children = [h('strong', { key: 'title', style: { fontSize: 14 } }, t('title'))]
      if (phase === 'waiting') {
        children.push(
          h('p', { key: 'hint', style: hintStyle() }, t('waiting')),
          h('code', { key: 'code', style: codeStyle() }, status.userCode || ''),
          h('div', { key: 'actions', style: rowStyle() }, [
            h('button', {
              key: 'open', type: 'button', style: buttonStyle(true),
              onClick: () => { if (status.verificationUri) window.open(status.verificationUri, '_blank', 'noopener') },
            }, t('open')),
            h('button', {
              key: 'copy', type: 'button', style: buttonStyle(false),
              onClick: () => {
                const code = status.userCode || ''
                const done = () => { setCopied(true); window.setTimeout(() => setCopied(false), 1500) }
                if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(code).then(done, done)
                else done()
              },
            }, copied ? t('copied') : t('copy')),
            h('button', {
              key: 'cancel', type: 'button', style: buttonStyle(false), disabled: busy,
              onClick: () => post('/cancel'),
            }, t('cancel')),
          ]),
        )
      } else if (status.reauthorizationRequired) {
        // A retirement outranks a displayable credit figure: the page must
        // offer the new authorization instead of looking healthy.
        children.push(
          h('p', { key: 'hint', style: hintStyle() }, t('reauthorize')),
          h('button', {
            key: 'start', type: 'button', style: buttonStyle(true), disabled: busy,
            onClick: () => post('/login'),
          }, busy ? t('signing-in') : t('reauthorize-action')),
        )
      } else if (phase === 'checking') {
        children.push(h('p', { key: 'hint', style: hintStyle() }, failed ? t('verify-failed') : t('checking')))
        if (failed) {
          children.push(h('button', {
            key: 'check', type: 'button', style: buttonStyle(true), disabled: busy,
            onClick: () => retry(),
          }, t('retry-check')))
        }
      } else if (phase === 'reading-credit') {
        children.push(h('p', { key: 'hint', style: hintStyle() }, t('reading-credit')))
      } else if (phase === 'unverified') {
        children.push(
          h('p', { key: 'hint', style: hintStyle() }, t('verify-failed')),
          h('div', { key: 'actions', style: rowStyle() }, [
            h('button', {
              key: 'check', type: 'button', style: buttonStyle(true), disabled: busy,
              onClick: () => retry(),
            }, t('retry-check')),
            h('button', {
              key: 'relogin', type: 'button', style: buttonStyle(false), disabled: busy,
              onClick: () => post('/login'),
            }, busy ? t('signing-in') : t('sign-in-again')),
          ]),
        )
      } else if (phase === 'signed-in') {
        const detail = percent === ''
          ? (status.usageUnavailable ? t('usage-unavailable') : '')
          : t('remaining', { percent }) + (status.plan ? ` · ${status.plan}` : '')
        children.push(h('p', { key: 'hint', style: hintStyle() }, `${t('signed-in')}${detail ? ` · ${detail}` : ''}`))
        // Always offer a fresh grant: a saved token the account no longer
        // honors would otherwise leave no way back in from this page.
        children.push(
          h('div', { key: 'actions', style: rowStyle() }, [
            ...status.usageUnavailable === true
              ? [h('button', {
                key: 'check', type: 'button', style: buttonStyle(false), disabled: busy,
                onClick: () => retry(),
              }, t('retry-check'))]
              : [],
            h('button', {
              key: 'relogin', type: 'button', style: buttonStyle(false), disabled: busy,
              onClick: () => post('/login'),
            }, busy ? t('signing-in') : t('sign-in-again')),
          ]),
        )
      } else {
        children.push(
          h('p', { key: 'hint', style: hintStyle() }, failed && phase === 'checking' ? t('verify-failed') : failed ? t('login-failed') : phase === 'error' && status.message ? status.message : t('signed-out')),
          h('button', {
            key: 'start', type: 'button', style: buttonStyle(true), disabled: busy,
            onClick: () => post('/login'),
          }, busy ? t('signing-in') : phase === 'error' || failed ? t('retry') : t('sign-in')),
        )
      }
      const proxyNode = renderProxySettings(t, proxy)
      if (proxyNode !== null) children.push(proxyNode)
      return h('section', { 'aria-label': t('title'), style: cardStyle() }, children)
    }

    function useGrokRoute(app, sessionId) {
      const [selected, setSelected] = useState(false)
      useEffect(() => {
        let directory
        try {
          directory = app.modelDirectories.directoryFor(sessionId)
        } catch {
          setSelected(false)
          return undefined
        }
        const read = () => {
          const current = directory.store.getSnapshot().current
          setSelected(current !== null && current.provider === 'xai')
        }
        read()
        return directory.store.subscribe(read)
      }, [app, sessionId])
      return selected
    }

    function formatClock(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return ''
      return new Intl.DateTimeFormat(undefined, { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(value)
    }

    function QuotaDock({ t, app, sessionId }) {
      const grokSelected = useGrokRoute(app, sessionId)
      const { status, failed, post, retry } = useAccount(60000, grokSelected)
      const [open, setOpen] = useState(false)
      const rootRef = React.useRef(null)
      useEffect(() => {
        if (!open) return undefined
        const close = event => {
          if (rootRef.current !== null && rootRef.current.contains(event.target)) return
          setOpen(false)
        }
        const escape = event => { if (event.key === 'Escape') setOpen(false) }
        document.addEventListener('pointerdown', close)
        document.addEventListener('keydown', escape)
        return () => {
          document.removeEventListener('pointerdown', close)
          document.removeEventListener('keydown', escape)
        }
      }, [open])
      if (!grokSelected) return null
      // A failed read leaves the last snapshot for context, but a stale percentage
      // must never be rendered as the current one.
      const percent = status.usageUnavailable === true ? '' : formatPercent(status.remainingPercent)
      const reset = typeof status.resetsAt === 'number' ? t('reset-at', { time: formatClock(status.resetsAt) }) : ''
      // Authorization comes first: a signed-out or retired grant must surface
      // its sign-in action even when a stale percentage is still present.
      const needsAction = status.reauthorizationRequired === true
        || status.phase === 'signed-out'
        || status.phase === 'error'
      const summary = status.phase === 'checking'
        ? (failed ? t('verify-failed') : t('checking'))
        : status.phase === 'reading-credit'
          ? t('reading-credit')
          : status.phase === 'unverified'
            ? t('retry-check')
            : needsAction
              ? (status.reauthorizationRequired ? t('reauthorize-action') : t('dock-sign-in'))
              : status.phase === 'waiting'
                ? t('dock-waiting')
                : status.issue === 'quota-exhausted'
                  ? t('quota-exhausted')
                  : percent !== ''
                    ? t('remaining', { percent })
                    : status.usageUnavailable ? t('usage-unavailable') : ''
      if (summary === '') return null
      const rows = [
        ['plan', t('title'), status.plan],
        ['used', t('used'), typeof status.usedPercent === 'number' ? `${formatPercent(status.usedPercent)}%` : ''],
        ['period', t('period'), status.period === 'weekly' ? t('weekly') : status.period === 'monthly' ? t('monthly') : ''],
        ['start', t('period-start'), formatClock(status.periodStart)],
        ['reset', t('reset-at', { time: '' }).replace(/\s+$/u, ''), formatClock(status.resetsAt)],
        ['prepaid', t('prepaid'), money(status.prepaidCents)],
        ['monthly-used', t('monthly-used'), money(status.monthlyUsedCents)],
        ['monthly-limit', t('monthly-limit'), money(status.monthlyLimitCents)],
        ['on-demand-used', t('on-demand-used'), money(status.onDemandUsedCents)],
        ['on-demand-cap', t('on-demand-cap'), money(status.onDemandCapCents)],
        ['unified', t('unified-billing'), typeof status.unifiedBilling === 'boolean' ? t(status.unifiedBilling ? 'yes' : 'no') : ''],
        ['read', t('last-read', { time: '' }).replace(/\s+$/u, ''), formatClock(status.usageFetchedAt)],
      ].filter(row => row[2] !== '')
      return h('span', { ref: rootRef, style: { position: 'relative', display: 'inline-flex', minWidth: 0 } }, [
        h('button', {
          key: 'pill', type: 'button', style: dockStyle(open),
          'aria-haspopup': 'dialog', 'aria-expanded': open,
          'aria-label': `${t('dock-label')} ${summary}${reset === '' ? '' : ` · ${reset}`}`,
          onClick: () => {
            if (status.phase === 'unverified' || status.usageUnavailable === true || (failed && status.phase === 'checking')) retry()
            else if (needsAction) post('/login')
            else setOpen(value => !value)
          },
        }, [
          h('span', { key: 'icon', 'aria-hidden': true, style: { display: 'inline-flex', width: 14, height: 14, flex: 'none' }, dangerouslySetInnerHTML: { __html: GROK_ICON } }),
          percent === '' ? null : h('span', { key: 'track', 'aria-hidden': true, style: trackStyle() }, h('span', { style: {
            display: 'block', height: '100%', width: `${Math.max(0, Math.min(100, status.remainingPercent))}%`,
            background: creditColor(status.remainingPercent),
          } })),
          h('span', { key: 'label', style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } }, summary),
        ]),
        open ? h('div', { key: 'dialog', role: 'dialog', 'aria-label': t('details'), style: dialogStyle() }, [
          h('div', { key: 'title', style: dialogTitleStyle() }, [
            h('span', { key: 'name', style: { display: 'inline-flex', alignItems: 'center', gap: 6 } }, [
              h('span', { key: 'icon', 'aria-hidden': true, style: { display: 'inline-flex', width: 14, height: 14 }, dangerouslySetInnerHTML: { __html: GROK_ICON } }),
              t('details'),
            ]),
            h('span', { key: 'value' }, summary),
          ]),
          h('div', { key: 'rule', style: { marginBottom: 10, borderTop: '0.5px solid var(--dsw-alias-border-l2)' } }),
          h('dl', { key: 'rows', style: dialogRowsStyle() }, rows.flatMap(row => [
            h('dt', { key: `${row[0]}-label` }, row[1]),
            h('dd', { key: `${row[0]}-value`, style: { margin: 0, color: 'var(--dsw-alias-label-secondary)', textAlign: 'right' } }, row[2]),
          ])),
        ]) : null,
      ])
    }

    function cardStyle() {
      return {
        display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 8,
        marginTop: 12, padding: 14, borderRadius: 12,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
      }
    }
    function hintStyle() {
      return { margin: 0, color: 'var(--dsw-alias-label-secondary)', fontSize: 13, lineHeight: 1.45 }
    }
    function codeStyle() {
      return {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: 20, letterSpacing: '0.12em', fontWeight: 650,
      }
    }
    function rowStyle() {
      return { display: 'flex', gap: 8, flexWrap: 'wrap' }
    }
    function proxyPanelStyle() {
      return {
        display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: 6,
        width: '100%', boxSizing: 'border-box', marginTop: 6, paddingTop: 10,
        borderTop: '0.5px solid var(--dsw-alias-border-l2)',
      }
    }
    function proxyHintStyle() {
      return { ...hintStyle(), fontSize: 12 }
    }
    function proxyInputStyle() {
      return {
        flex: '1 1 200px', minWidth: 0, boxSizing: 'border-box', padding: '6px 10px', borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-layer-2))',
        color: 'var(--dsw-alias-label-primary)', font: 'inherit', fontSize: 13,
      }
    }
    function dockStyle(open) {
      return {
        display: 'inline-flex', alignItems: 'center', gap: 6, boxSizing: 'border-box',
        maxWidth: '100%', padding: '1px 8px', border: 'none', borderRadius: 'var(--dsw-radius-sm)',
        background: open ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent',
        color: open ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-label-tertiary)',
        font: 'inherit', fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
        lineHeight: 'calc(20px + var(--dsh-content-font-delta-secondary, 0px))',
        fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', cursor: 'pointer',
      }
    }
    function dialogStyle() {
      return {
        position: 'absolute', zIndex: 1100, right: 0, bottom: 'calc(100% + 8px)',
        boxSizing: 'border-box', width: 'max-content', minWidth: 260, maxWidth: 'min(440px, calc(100vw - 24px))',
        padding: 16, borderRadius: 'var(--dsw-radius-lg)', background: 'var(--dsw-specific-menu)',
        backdropFilter: 'var(--dsw-menu-backdrop-filter)', boxShadow: 'var(--dsw-elevation-prominent)',
        color: 'var(--dsw-alias-label-secondary)', fontSize: 12, lineHeight: '18px',
      }
    }
    function dialogTitleStyle() {
      return { display: 'flex', justifyContent: 'space-between', gap: 16, marginBottom: 8, color: 'var(--dsw-alias-label-primary)', fontWeight: 500 }
    }
    function dialogRowsStyle() {
      return { display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', gap: '6px 16px', margin: 0, color: 'var(--dsw-alias-label-tertiary)' }
    }
    function money(cents) {
      if (typeof cents !== 'number' || !Number.isFinite(cents)) return ''
      return new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' }).format(cents / 100)
    }
    function creditColor(remaining) {
      const value = Math.max(0, Math.min(100, remaining))
      const hue = Math.round(value * 1.25)
      return `hsl(${hue} 62% 42%)`
    }
    function trackStyle() {
      return {
        width: 42, height: 4, borderRadius: 999, overflow: 'hidden', flex: 'none',
        background: 'var(--dsw-alias-border-l3)',
      }
    }

    return {
      inject: ['slots', 'locale', 'modelDirectories'],
      apply(ctx) {
        const settings = createSettingsBridge(ctx)
        ctx.effect(() => ctx.locale.register(NS, { en: EN, zh: ZH }), 'llm-xai-oauth: dictionaries')
        ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
          name: 'settings.models.footer', id: 'llm-xai-oauth-login', order: 20, locale: NS,
          inject: () => ({ settings }),
        }, LoginCard))
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'llm-xai-oauth-quota', order: 30, locale: NS,
          inject: sessionId => ({ app: ctx, sessionId }),
        }, QuotaDock))
      },
    }
  },
})
