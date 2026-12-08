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
      refreshing: 'Refreshing sign-in',
      'reset-unknown': 'Reset unknown',
      'reset-at': 'Resets {time}',
      'last-read': 'Last read {time}',
      details: 'Credit details',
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
      refreshing: '正在刷新登录',
      'reset-unknown': '重置时间未知',
      'reset-at': '{time} 重置',
      'last-read': '最近读取 {time}',
      details: '额度详情',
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
      const [status, setStatus] = useState({ phase: 'signed-out' })
      const [busy, setBusy] = useState(false)
      const [failed, setFailed] = useState(false)
      const statusRef = React.useRef(status)
      const misses = React.useRef(0)
      statusRef.current = status
      useEffect(() => {
        if (!active) return undefined
        let stopped = false
        let timer = 0
        const noteMiss = () => {
          if (statusRef.current.phase !== 'waiting') return
          misses.current += 1
          if (misses.current < 3) return
          const failed = { phase: 'error', message: '' }
          statusRef.current = failed
          setStatus(failed)
        }
        const schedule = () => {
          const current = statusRef.current
          const waiting = current.phase === 'waiting'
          const quiet = current.issue === 'quota-exhausted'
            || (typeof current.resetsAt === 'number' && current.resetsAt > Date.now())
          const used = typeof current.usedPercent === 'number' ? current.usedPercent : 0
          timer = window.setTimeout(read, waiting ? 2000 : quiet ? 300000 : used >= 80 ? 30000 : pollMs)
        }
        const read = () => {
          fetch(accountUrl('', '?refresh=1'), { headers: { accept: 'application/json' } })
            .then(response => response.json().then(body => ({ ok: response.ok, body })).catch(() => null))
            .then(result => {
              if (stopped || result === null) return noteMiss()
              const body = result.body
              if (result.ok && body && typeof body.phase === 'string') {
                misses.current = 0
                statusRef.current = body
                setStatus(body)
                setFailed(false)
                return
              }
              noteMiss()
            })
            .catch(() => { if (!stopped) noteMiss() })
            .finally(() => { if (!stopped) schedule() })
        }
        read()
        return () => { stopped = true; window.clearTimeout(timer) }
      }, [active, pollMs])
      const post = path => {
        setBusy(true)
        setFailed(false)
        fetch(accountUrl(path), {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: '{}',
        })
          .then(response => response.json().then(body => ({ ok: response.ok, body })))
          .then(result => {
            if (result.body && typeof result.body.phase === 'string') {
              statusRef.current = result.body
              setStatus(result.body)
            }
            setFailed(!result.ok)
          })
          .catch(() => setFailed(true))
          .finally(() => setBusy(false))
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
      const percent = formatPercent(status.remainingPercent)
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
      } else if (status.reauthorizationRequired) {
        children.push(
          h('p', { key: 'hint', style: hintStyle() }, t('reauthorize')),
          h('button', {
            key: 'start', type: 'button', style: buttonStyle(true), disabled: busy,
            onClick: () => post('/login'),
          }, busy ? t('signing-in') : t('reauthorize-action')),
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

    function formatClock(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return ''
      return new Intl.DateTimeFormat(undefined, { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(value)
    }

    function QuotaDock({ t, app, sessionId }) {
      const grokSelected = useGrokRoute(app, sessionId)
      const { status, post } = useAccount(60000, grokSelected)
      const [open, setOpen] = useState(false)
      if (!grokSelected) return null
      const percent = formatPercent(status.remainingPercent)
      const reset = typeof status.resetsAt === 'number' ? t('reset-at', { time: formatClock(status.resetsAt) }) : t('reset-unknown')
      const details = h('div', { key: 'details', style: { ...dockStyle(), marginLeft: 18, color: 'var(--dsw-alias-label-secondary)', background: 'transparent' } }, [
        status.plan || '',
        reset,
        typeof status.usageFetchedAt === 'number' ? t('last-read', { time: formatClock(status.usageFetchedAt) }) : '',
        status.issue === 'temporary-unavailable' ? t('usage-unavailable') : '',
      ].filter(Boolean).join(' · '))
      if (status.issue === 'quota-exhausted') {
        return h('div', {}, [
          h('button', { key: 'summary', type: 'button', style: dockStyle(), onClick: () => setOpen(value => !value) }, t('quota-exhausted')),
          open ? details : null,
        ])
      }
      if (status.phase === 'waiting') {
        return h('span', { role: 'status', style: dockStyle() }, t('dock-waiting'))
      }
      if (status.phase !== 'signed-in' || percent === '') {
        if (status.reauthorizationRequired || status.phase !== 'signed-in') {
          return h('button', {
            type: 'button', style: { ...dockStyle(), cursor: 'pointer' },
            onClick: () => post('/login'),
          }, status.reauthorizationRequired ? t('reauthorize-action') : t('dock-sign-in'))
        }
        return status.phase === 'signed-in' && status.usageUnavailable
          ? h('div', {}, [
            h('button', { key: 'summary', type: 'button', style: dockStyle(), onClick: () => setOpen(value => !value) }, t('usage-unavailable')),
            open ? details : null,
          ])
          : null
      }
      return h('div', {}, [
        h('button', {
          key: 'summary', type: 'button', role: 'status', style: dockStyle(),
          'aria-label': `${t('dock-label')} ${percent}%`,
          onClick: () => setOpen(value => !value),
        }, [
          h('span', { key: 'track', 'aria-hidden': true, style: trackStyle() }, h('span', { style: {
            display: 'block', height: '100%', width: `${Math.max(0, Math.min(100, status.remainingPercent))}%`,
            background: creditColor(status.remainingPercent),
          } })),
          h('span', { key: 'label' }, status.issue === 'refresh-succeeded'
            ? `${t('refresh-succeeded')} · ${t('remaining', { percent })}`
            : t('remaining', { percent })),
        ]),
        open ? details : null,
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
