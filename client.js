window.__ModuleLoader__.load({
  id: 'dsh-llm-xai-oauth',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState } = React
    const NS = 'llm-xai-oauth'

    const EN = {
      title: 'SuperGrok',
      'signed-out': 'Sign in with a SuperGrok or X Premium subscription. No xAI API key.',
      'sign-in': 'Sign in to SuperGrok',
      'signing-in': 'Starting…',
      waiting: 'Confirm this code on the authorization page.',
      'dock-waiting': 'Confirm the SuperGrok code in Models settings.',
      checking: 'Checking the saved sign-in…',
      'reading-credit': 'Signed in · reading credit',
      'verify-failed': 'Could not confirm the saved sign-in.',
      'retry-check': 'Check again',
      open: 'Open authorization page',
      copy: 'Copy code',
      copied: 'Copied',
      cancel: 'Cancel',
      'signed-in': 'Signed in',
      'sign-in-again': 'Sign in again',
      remaining: '{percent}% remaining',
      'usage-unavailable': 'Credit is temporarily unavailable.',
      'refresh-succeeded': 'Sign-in refreshed',
      'quota-exhausted': 'Credit is exhausted.',
      'reauthorize': 'The saved sign-in expired. Sign in again to restore credit.',
      'reauthorize-action': 'Sign in again',
      retry: 'Try again',
      'dock-label': 'SuperGrok credit remaining',
      'dock-sign-in': 'Sign in',
      'login-failed': 'Sign-in did not start. Try again.',
    }
    const ZH = {
      title: 'SuperGrok',
      'signed-out': '使用 SuperGrok 或 X Premium 订阅登录，不需要 xAI API key。',
      'sign-in': '登录 SuperGrok',
      'signing-in': '正在开始…',
      waiting: '在授权页面确认这个设备码。',
      'dock-waiting': '请到模型设置页确认 SuperGrok 设备码。',
      checking: '正在确认已保存的登录…',
      'reading-credit': '已登录 · 读取额度中',
      'verify-failed': '无法确认已保存的登录。',
      'retry-check': '重新确认',
      open: '打开授权页面',
      copy: '复制设备码',
      copied: '已复制',
      cancel: '取消',
      'signed-in': '已登录',
      'sign-in-again': '重新登录',
      remaining: '剩余 {percent}%',
      'usage-unavailable': '额度暂时无法读取。',
      'refresh-succeeded': '登录已刷新',
      'quota-exhausted': '额度已用完。',
      'reauthorize': '保存的登录已失效，重新登录后才能读取额度。',
      'reauthorize-action': '重新登录',
      retry: '重试',
      'dock-label': 'SuperGrok 剩余额度',
      'dock-sign-in': '去登录',
      'login-failed': '登录没有开始，请重试。',
    }

    function accountUrl(path, query) {
      return new URL(`api/llm-xai-oauth/account${path}${query || ''}`, document.baseURI).href
    }

    function formatPercent(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return ''
      const rounded = Math.round(value * 10) / 10
      return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
    }

    function useAccount(pollMs, active = true) {
      const [status, setStatus] = useState({ phase: 'checking' })
      const [busy, setBusy] = useState(false)
      const [failed, setFailed] = useState(false)
      const statusRef = React.useRef(status)
      // Monotonic ordering: a response may only be applied while it is newer
      // than the last one applied, so a slow read can never overwrite a newer
      // action result.
      const issued = React.useRef(0)
      const applied = React.useRef(0)
      const pollRef = React.useRef(null)
      const mountGeneration = React.useRef(0)
      const busyGeneration = React.useRef(0)
      statusRef.current = status
      const apply = body => {
        statusRef.current = body
        setStatus(body)
      }
      useEffect(() => {
        if (!active) return undefined
        let stopped = false
        let timer = 0
        let controller = null
        let readToken = 0
        let failures = 0
        let shortPolls = 0
        const state = { stopped: false, generation: ++mountGeneration.current }
        if (busyGeneration.current !== state.generation) setBusy(false)
        pollRef.current = state
        const isCurrent = () => !stopped && pollRef.current === state
        const clearTimer = () => {
          if (timer !== 0) {
            window.clearTimeout(timer)
            timer = 0
          }
        }
        const abortRead = () => {
          if (controller !== null) {
            controller.abort()
            controller = null
          }
        }
        // One timer per mount generation: a late completion can never leave a
        // second polling chain behind, which is what made the page freeze.
        const setTimer = ms => {
          clearTimer()
          if (!isCurrent()) return
          timer = window.setTimeout(() => { timer = 0; runRead(false) }, Math.max(250, ms))
        }
        const delayFor = (body, failed) => {
          if (failed) return Math.min(30000, 5000 * 2 ** Math.min(failures, 3))
          if (body.phase === 'waiting') return 2000
          if (body.phase === 'checking' || body.phase === 'reading-credit') {
            // Bounded: a short poll only while real progress is pending.
            shortPolls += 1
            return shortPolls <= 15 ? 2000 : 10000
          }
          shortPolls = 0
          if (body.phase === 'unverified') {
            if (typeof body.retryAfterMs === 'number') return Math.min(300000, body.retryAfterMs)
            return Math.min(30000, 5000 * 2 ** Math.min(failures, 3))
          }
          if (body.phase === 'signed-in') {
            if (body.usageUnavailable === true) return 15000
            const used = typeof body.usedPercent === 'number' ? body.usedPercent : 0
            const quiet = body.issue === 'quota-exhausted'
              || (typeof body.resetsAt === 'number' && body.resetsAt > Date.now())
            return quiet ? 300000 : used >= 80 ? 30000 : pollMs
          }
          return 60000
        }
        function runRead(manual) {
          if (!isCurrent()) return
          abortRead()
          const ticket = ++issued.current
          const token = ++readToken
          const attempt = new AbortController()
          controller = attempt
          let failed = false
          const url = manual ? accountUrl('', '?refresh=1&retry=1') : accountUrl('')
          fetch(url, { headers: { accept: 'application/json' }, signal: attempt.signal })
            .then(response => response.json().then(body => ({ ok: response.ok, body })).catch(() => null))
            .then(result => {
              if (!isCurrent() || token !== readToken || attempt.signal.aborted) return
              if (result === null || !result.ok || !result.body || typeof result.body.phase !== 'string') {
                failures += 1
                failed = true
                setFailed(true)
                return
              }
              if (result.body.phase !== 'unverified') failures = 0
              if (ticket < applied.current) return
              applied.current = ticket
              apply(result.body)
              setFailed(false)
            })
            .catch(() => {
              if (!isCurrent() || token !== readToken || attempt.signal.aborted) return
              failures += 1
              failed = true
              setFailed(true)
            })
            .finally(() => {
              if (controller === attempt) controller = null
              if (isCurrent() && token === readToken) setTimer(delayFor(statusRef.current, failed))
            })
        }
        Object.assign(state, {
          retry: () => { failures = 0; shortPolls = 0; clearTimer(); runRead(true) },
          reschedule: () => setTimer(delayFor(statusRef.current, false)),
        })
        runRead(false)
        return () => {
          stopped = true
          if (pollRef.current === state) pollRef.current = null
          clearTimer()
          abortRead()
        }
      }, [active, pollMs])
      const post = path => {
        const ticket = ++issued.current
        const state = pollRef.current
        const generation = state === null ? -1 : state.generation
        busyGeneration.current = generation
        setBusy(true)
        setFailed(false)
        fetch(accountUrl(path), {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: '{}',
        })
          .then(response => response.json().then(body => ({ ok: response.ok, body })))
          .then(result => {
            const current = pollRef.current
            if (current === null || current.generation !== generation) return
            if (ticket < applied.current) return
            applied.current = ticket
            if (result.body && typeof result.body.phase === 'string') apply(result.body)
            setFailed(!result.ok)
          })
          .catch(() => {
            const current = pollRef.current
            if (current !== null && current.generation === generation) setFailed(true)
          })
          .finally(() => {
            const current = pollRef.current
            if (current === null || current.generation !== generation) return
            setBusy(false)
            current.reschedule()
          })
      }
      const retry = () => {
        const state = pollRef.current
        if (state !== null && !state.stopped) state.retry()
      }
      return { status, busy, failed, post, retry }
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

    function LoginCard({ t }) {
      const { status, busy, failed, post, retry } = useAccount(60000)
      const [copied, setCopied] = useState(false)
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
        // A transport loss while the first check is pending is a failed check,
        // not an endless spinner and not a login.
        children.push(h('p', { key: 'hint', style: hintStyle() }, failed ? t('verify-failed') : t('checking')))
        if (failed) {
          children.push(h('button', {
            key: 'check', type: 'button', style: buttonStyle(true), disabled: busy,
            onClick: () => retry(),
          }, t('retry-check')))
        }
      } else if (phase === 'reading-credit') {
        // The server accepted the grant; the quota read is still pending.
        children.push(h('p', { key: 'hint', style: hintStyle() }, t('reading-credit')))
      } else if (phase === 'unverified') {
        // A failed check, not a missing login: retry the check, keep manual
        // re-sign-in available for a grant the user no longer trusts.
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

    function QuotaDock({ t, app, sessionId }) {
      const grokSelected = useGrokRoute(app, sessionId)
      const { status, failed, post, retry } = useAccount(60000, grokSelected)
      if (!grokSelected) return null
      // A failed read leaves the last snapshot for context, but a stale percentage
      // must never be rendered as the current one.
      const percent = status.usageUnavailable === true ? '' : formatPercent(status.remainingPercent)
      // Authorization comes first: a retired grant must surface its reauth action
      // even when a stale percentage is still present.
      if (status.reauthorizationRequired === true) {
        return h('button', {
          type: 'button', style: { ...dockStyle(), cursor: 'pointer' },
          onClick: () => post('/login'),
        }, t('reauthorize-action'))
      }
      if (status.phase === 'waiting') {
        return h('span', { role: 'status', style: dockStyle() }, t('dock-waiting'))
      }
      // No server answer yet: neutral, never a login prompt.
      if (status.phase === 'checking') {
        return failed
          ? h('button', {
            type: 'button', style: { ...dockStyle(), cursor: 'pointer' },
            onClick: () => retry(),
          }, `${t('verify-failed')} ${t('retry-check')}`)
          : h('span', { role: 'status', style: dockStyle() }, t('checking'))
      }
      // Server accepted the grant; the quota read is still in flight.
      if (status.phase === 'reading-credit') {
        return h('span', { role: 'status', style: dockStyle() }, t('reading-credit'))
      }
      // A failed check is recoverable: offer a check retry, never a login.
      if (status.phase === 'unverified') {
        return h('button', {
          type: 'button', style: { ...dockStyle(), cursor: 'pointer' },
          onClick: () => retry(),
        }, t('retry-check'))
      }
      if (status.phase === 'signed-out' || status.phase === 'error') {
        return h('button', {
          type: 'button', style: { ...dockStyle(), cursor: 'pointer' },
          onClick: () => post('/login'),
        }, t('dock-sign-in'))
      }
      if (status.issue === 'quota-exhausted') {
        return h('span', { role: 'status', style: dockStyle() }, t('quota-exhausted'))
      }
      if (percent === '') {
        return status.usageUnavailable
          ? h('button', {
            type: 'button', style: { ...dockStyle(), cursor: 'pointer' },
            onClick: () => retry(),
          }, t('usage-unavailable'))
          : null
      }
      return h('div', {
        role: 'status',
        'aria-label': `${t('dock-label')} ${percent}%`,
        title: status.plan || t('dock-label'),
        style: dockStyle(),
      }, [
        h('span', { key: 'track', 'aria-hidden': true, style: trackStyle() }, h('span', { style: {
          display: 'block', height: '100%', width: `${Math.max(0, Math.min(100, status.remainingPercent))}%`,
          background: creditColor(status.remainingPercent),
        } })),
        h('span', { key: 'label' }, status.issue === 'refresh-succeeded'
          ? `${t('refresh-succeeded')} · ${t('remaining', { percent })}`
          : t('remaining', { percent })),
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
    function dockStyle() {
      return {
        display: 'flex', alignItems: 'center', gap: 8, margin: '4px 2px 0',
        color: 'var(--dsw-alias-label-secondary)', fontSize: 12, lineHeight: 1.2,
      }
    }
    function creditColor(remaining) {
      const value = Math.max(0, Math.min(100, remaining))
      const hue = Math.round(value * 1.25)
      return `hsl(${hue} 62% 42%)`
    }
    function trackStyle() {
      return {
        width: 168, height: 6, borderRadius: 999, overflow: 'hidden',
        background: 'var(--dsw-alias-border-l3)',
      }
    }

    return {
      inject: ['slots', 'locale', 'modelDirectories'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en: EN, zh: ZH }), 'llm-xai-oauth: dictionaries')
        ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
          name: 'settings.models.footer', id: 'llm-xai-oauth-login', order: 20, locale: NS,
        }, LoginCard))
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'llm-xai-oauth-quota', order: 30, locale: NS,
          inject: sessionId => ({ app: ctx, sessionId }),
        }, QuotaDock))
      },
    }
  },
})
