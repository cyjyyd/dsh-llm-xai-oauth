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
      const misses = React.useRef(0)
      // Monotonic ordering: a response may only be applied while it is newer
      // than the last one applied, so a slow read can never overwrite a newer
      // action result.
      const issued = React.useRef(0)
      const applied = React.useRef(0)
      const pollRef = React.useRef({ stopped: true, timer: 0, read() {}, schedule() {} })
      statusRef.current = status
      const apply = body => {
        statusRef.current = body
        setStatus(body)
      }
      useEffect(() => {
        if (!active) return undefined
        const poll = pollRef.current
        poll.stopped = false
        const noteMiss = () => {
          // A transport failure is not an authorization error: keep the phase
          // the server last reported and surface the failure separately.
          if (statusRef.current.phase !== 'waiting') {
            setFailed(true)
            return
          }
          misses.current += 1
          if (misses.current < 3) return
          setFailed(true)
        }
        poll.schedule = () => {
          const current = statusRef.current
          const waiting = current.phase === 'waiting'
          const checking = current.phase === 'checking' || current.phase === 'unverified'
          const used = typeof current.usedPercent === 'number' ? current.usedPercent : 0
          poll.timer = window.setTimeout(poll.read, waiting || checking ? 2000 : used >= 80 ? 30000 : pollMs)
        }
        poll.read = () => {
          const ticket = ++issued.current
          fetch(accountUrl('', '?refresh=1'), { headers: { accept: 'application/json' } })
            .then(response => response.json().then(body => ({ ok: response.ok, body })).catch(() => null))
            .then(result => {
              if (poll.stopped || result === null) return noteMiss()
              const body = result.body
              if (result.ok && body && typeof body.phase === 'string') {
                if (ticket < applied.current) return
                applied.current = ticket
                misses.current = 0
                apply(body)
                setFailed(false)
                return
              }
              noteMiss()
            })
            .catch(() => { if (!poll.stopped) noteMiss() })
            .finally(() => { if (!poll.stopped) poll.schedule() })
        }
        poll.read()
        return () => { poll.stopped = true; window.clearTimeout(poll.timer) }
      }, [active, pollMs])
      const post = path => {
        const ticket = ++issued.current
        setBusy(true)
        setFailed(false)
        fetch(accountUrl(path), {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: '{}',
        })
          .then(response => response.json().then(body => ({ ok: response.ok, body })))
          .then(result => {
            // A user action outranks every read that was in flight before it.
            if (ticket < applied.current) return
            applied.current = ticket
            if (result.body && typeof result.body.phase === 'string') apply(result.body)
            setFailed(!result.ok)
          })
          .catch(() => setFailed(true))
          .finally(() => {
            setBusy(false)
            const poll = pollRef.current
            if (!poll.stopped) {
              window.clearTimeout(poll.timer)
              poll.schedule()
            }
          })
      }
      return { status, busy, failed, post }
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
      const { status, busy, failed, post } = useAccount(60000)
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
      } else if (phase === 'checking' || phase === 'unverified') {
        children.push(h('p', { key: 'hint', style: hintStyle() }, t(phase === 'unverified' ? 'reading-credit' : 'checking')))
      } else if (phase === 'signed-in') {
        const detail = percent === ''
          ? (status.usageUnavailable ? t('usage-unavailable') : '')
          : t('remaining', { percent }) + (status.plan ? ` · ${status.plan}` : '')
        children.push(h('p', { key: 'hint', style: hintStyle() }, `${t('signed-in')}${detail ? ` · ${detail}` : ''}`))
        // Always offer a fresh grant: a saved token the account no longer
        // honors would otherwise leave no way back in from this page.
        children.push(
          h('div', { key: 'actions', style: rowStyle() }, [
            h('button', {
              key: 'relogin', type: 'button', style: buttonStyle(false), disabled: busy,
              onClick: () => post('/login'),
            }, busy ? t('signing-in') : t('sign-in-again')),
          ]),
        )
      } else {
        children.push(
          h('p', { key: 'hint', style: hintStyle() }, failed ? t('login-failed') : phase === 'error' && status.message ? status.message : t('signed-out')),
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
      const { status, post } = useAccount(60000, grokSelected)
      if (!grokSelected) return null
      // A failed read leaves the last snapshot for context, but a stale percentage
      // must never be rendered as the current one.
      const percent = status.usageUnavailable === true ? '' : formatPercent(status.remainingPercent)
      // Authorization comes first: a signed-out or retired grant must surface
      // its sign-in action even when a stale percentage is still present.
      const needsAction = status.reauthorizationRequired === true
        || status.phase === 'signed-out'
        || status.phase === 'error'
      if (status.phase === 'checking' || status.phase === 'unverified') {
        return h('span', { role: 'status', style: dockStyle() }, t(status.phase === 'unverified' ? 'reading-credit' : 'checking'))
      }
      if (needsAction) {
        return h('button', {
          type: 'button', style: { ...dockStyle(), cursor: 'pointer' },
          onClick: () => post('/login'),
        }, status.reauthorizationRequired ? t('reauthorize-action') : t('dock-sign-in'))
      }
      if (status.phase === 'waiting') {
        return h('span', { role: 'status', style: dockStyle() }, t('dock-waiting'))
      }
      if (status.issue === 'quota-exhausted') {
        return h('span', { role: 'status', style: dockStyle() }, t('quota-exhausted'))
      }
      if (percent === '') {
        return status.usageUnavailable
          ? h('span', { style: dockStyle() }, t('usage-unavailable'))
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
