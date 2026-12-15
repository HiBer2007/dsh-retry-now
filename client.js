// retry-now — browser half.
//
// Two surfaces, one operation:
//
//  - a round button in the composer tool row, immediately left of the model
//    selector (`conversation.input.right` renders just before
//    `conversation.input.model`), shown only while the Session is running;
//  - a failure banner above the composer card (`conversation.input.dock`) that
//    appears when the Host has PAUSED the Turn on a terminal model-request
//    failure — the "本轮运行失败" case — so the user can continue the very same
//    request instead of typing a new prompt.
//
// Neither surface owns state: a click runs `/retry-now` through the shipped
// commands Remote — the same plane a person typing the command uses. The banner
// reads the durable pause through the `retryNow` session projection. Both
// surfaces are registered inside `apply` and removed with it.
window.__ModuleLoader__.load({
  id: '@local/dsh-retry-now',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ID = '@local/dsh-retry-now'
    const NS = 'retryNow'

    /** The Host command a click runs; the Host half registers exactly this name. */
    const COMMAND = '/retry-now'

    // ── copy ────────────────────────────────────────────────────────────────
    const zh = {
      'button.label': '重试',
      'button.aria': '立即重试模型请求',
      'button.titleIdle':
        '模型一直没有回应？点这里立即重试：取消正在等待的这次模型请求，并在同一轮里立刻重新发送，不新增用户消息。',
      'button.titlePending': '正在请求重试…',
      'button.titleFailed': '重试没有生效：{detail}',
      'banner.title': '本轮运行失败',
      'banner.aria': '本轮运行失败，可以继续这个请求',
      'banner.hint': '点「继续请求」重发同一个请求：仍是同一轮，不会插入用户消息；点停止则结束本轮。',
      'banner.action': '继续请求',
      'banner.pending': '正在继续…',
      'auto.label': '自动重试',
      'auto.aria': '自动重试模型请求失败',
      'auto.titleOn': '自动重试已开启：任何模型请求失败后都会等待设定间隔再重试。',
      'auto.titleOff': '自动重试已关闭：失败后停在横幅里等你决定。',
      'auto.panel': '自动重试设置',
      'auto.enabled': '开启自动重试',
      'auto.delay': '等待间隔',
      'auto.seconds': '{seconds} 秒',
      'auto.hint': '模型请求失败后自动等待并重发同一请求；点停止仍会立即结束本轮。',
      'auto.saving': '保存中…',
      'auto.unavailable': '自动重试设置不可用',
      // Same wording the shipped turn-error row uses for these codes, so a
      // paused failure reads exactly like the failure it replaces.
      'failure.quota': '当前请求的额度已用尽',
      'failure.auth': 'API 密钥无效',
      'failure.accountSignedOut': '任务已因退出 DeepSeek 登录而停止。',
      'failure.accountSignInRequired': '请先登录 DeepSeek，并确认请求地址支持账号认证。',
    }
    const en = {
      'button.label': 'Retry',
      'button.aria': 'Retry the model request now',
      'button.titleIdle':
        'Model still not answering? Retry the request now: this cancels the model call being awaited and re-sends it inside the same turn, without adding a user message.',
      'button.titlePending': 'Requesting a retry…',
      'button.titleFailed': 'Retry did not take effect: {detail}',
      'banner.title': 'This turn failed',
      'banner.aria': 'This turn failed; you can continue the same request',
      'banner.hint':
        'Continue re-sends the same request inside this turn and inserts no user message; Stop closes the turn instead.',
      'banner.action': 'Continue',
      'banner.pending': 'Continuing…',
      'auto.label': 'Auto retry',
      'auto.aria': 'Automatically retry failed model requests',
      'auto.titleOn': 'Auto retry is on: a failed model request waits for the set interval and retries.',
      'auto.titleOff': 'Auto retry is off: a failed turn waits in the banner for your decision.',
      'auto.panel': 'Auto retry settings',
      'auto.enabled': 'Enable auto retry',
      'auto.delay': 'Wait interval',
      'auto.seconds': '{seconds}s',
      'auto.hint': 'A failed request is re-sent after the interval; Stop still ends the turn immediately.',
      'auto.saving': 'Saving…',
      'auto.unavailable': 'Auto retry settings are unavailable',
      'failure.quota': 'Request quota exhausted.',
      'failure.auth': 'API key is invalid',
      'failure.accountSignedOut': 'Stopped because you signed out of DeepSeek.',
      'failure.accountSignInRequired':
        'Sign in to DeepSeek and ensure the request destination supports account authentication.',
    }

    // ── styles ──────────────────────────────────────────────────────────────
    // The composer's own small control: a 28 px round button on the selector
    // surface. Only theme tokens, and the failure state swaps colour while the
    // glyph keeps its own shape, so it cannot become invisible in any theme.
    const CSS = [
      '.dshrn_button{corner-shape:round;box-sizing:border-box;display:grid;place-items:center;',
      'width:28px;height:28px;flex:none;padding:0;border:none;border-radius:999px;cursor:pointer;',
      'background:var(--dsw-specific-selector);color:var(--dsw-alias-label-primary);',
      'transition:background-color .12s ease,color .12s ease}',
      '.dshrn_button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-solid)}',
      '.dshrn_button:disabled{cursor:progress;opacity:.55}',
      '.dshrn_button[data-failed="true"]{color:var(--dsw-alias-state-error-primary)}',
      '.dshrn_button[data-failed="true"]:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.dshrn_button:focus-visible{outline:2px solid var(--dsw-alias-label-primary);outline-offset:1px}',
      '.dshrn_glyph{display:block;pointer-events:none}',
      // The paused-turn banner sits in the same column as the composer card and
      // borrows its width, so the row reads as part of the composer.
      '.dshrn_banner{box-sizing:border-box;display:flex;align-items:center;gap:10px;',
      'width:100%;max-width:var(--dsh-composer-card-max-width);margin:0 auto 6px;padding:8px 10px;',
      'border-radius:var(--dsw-radius-md);border:1px solid var(--dsw-alias-border-l2);',
      'background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);',
      'font-size:13px;line-height:18px}',
      '.dshrn_bannerDot{box-sizing:border-box;width:8px;height:8px;flex:none;border-radius:50%;',
      'background:var(--dsw-alias-state-warn-primary)}',
      '.dshrn_bannerCopy{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 auto}',
      '.dshrn_bannerTitle{font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.dshrn_bannerMessage{color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}',
      '.dshrn_bannerCode{flex:none;border-radius:var(--dsw-radius-sm);padding:0 6px;',
      'font-size:11px;line-height:18px;color:var(--dsw-alias-label-tertiary);',
      'background:var(--dsw-alias-interactive-bg-hover)}',
      '.dshrn_bannerAction{flex:none;height:26px;padding:0 12px;border-radius:999px;cursor:pointer;',
      'font:inherit;font-size:12px;font-weight:600;line-height:1;',
      'border:1px solid var(--dsw-alias-border-l2);background:transparent;',
      'color:var(--dsw-alias-label-primary);transition:background-color .12s ease}',
      '.dshrn_bannerAction:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-solid)}',
      '.dshrn_bannerAction:disabled{cursor:progress;opacity:.55}',
      '.dshrn_bannerAction:focus-visible{outline:2px solid var(--dsw-alias-label-primary);outline-offset:1px}',
      '.dshrn_banner[data-failed="true"] .dshrn_bannerAction{border-color:var(--dsw-alias-state-error-primary);',
      'color:var(--dsw-alias-state-error-primary)}',
      // Session-header switch: compact enough for the overflow-faded actions
      // row, but a real switch with a visible track and knob.
      '.dshrn_auto{display:inline-flex;align-items:center;gap:4px;flex:none}',
      '.dshrn_switch{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 8px;',
      'border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:transparent;',
      'color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}',
      '.dshrn_switch:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.dshrn_switch:disabled{cursor:progress;opacity:.55}',
      '.dshrn_switch:focus-visible,.dshrn_autoMore:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.dshrn_track{position:relative;display:inline-block;width:22px;height:13px;flex:none;border-radius:999px;',
      'background:var(--dsw-alias-interactive-bg-active);transition:background-color .12s ease}',
      '.dshrn_switch[data-on="true"] .dshrn_track{background:var(--dsw-alias-brand-primary)}',
      '.dshrn_knob{position:absolute;top:2px;left:2px;width:9px;height:9px;border-radius:50%;',
      'background:var(--dsw-alias-bg-layer-1);transition:transform .12s ease}',
      '.dshrn_switch[data-on="true"] .dshrn_knob{transform:translateX(9px)}',
      '.dshrn_autoMore{height:24px;padding:0 6px;border:none;border-radius:var(--dsw-radius-sm);',
      'background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;cursor:pointer}',
      '.dshrn_autoMore:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      // The header clips its own overflow, so the settings panel is portaled to
      // the document body and pinned near the top edge of the window.
      '.dshrn_autoPanel{position:fixed;top:64px;right:24px;z-index:2147483000;width:min(320px,calc(100vw - 32px));',
      'max-height:min(50vh,420px);overflow:auto;box-sizing:border-box;padding:14px 16px;',
      'border-radius:var(--dsw-radius-lg);border:1px solid var(--dsw-alias-border-l2);',
      'background:var(--dsw-specific-menu,var(--dsw-alias-bg-layer-1));',
      'color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-elevation-prominent);font-size:12px;line-height:1.6}',
      '.dshrn_autoPanelTitle{font-size:13px;font-weight:700;margin:0 0 10px}',
      '.dshrn_autoRow{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:6px 0}',
      '.dshrn_autoHint{color:var(--dsw-alias-label-secondary);font-size:11px;margin-top:8px}',
      '.dshrn_autoError{color:var(--dsw-alias-state-error-primary);font-size:11px;margin-top:8px;white-space:pre-wrap}',
      '.dshrn_slider{width:100%;margin:8px 0 2px;accent-color:var(--dsw-alias-brand-primary)}',
      '.dshrn_autoValue{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary)}',
    ].join('')

    /**
     * Run the Host retry once.
     * @param ctx - the plugin's client context.
     * @param sessionId - the Session whose awaited request should be retried.
     * @returns `null` when the Host accepted the retry, or the failure text.
     */
    async function runRetry(ctx, sessionId) {
      const commands = ctx.remote === undefined ? undefined : ctx.remote.commands
      if (commands === undefined || commands === null || typeof commands.execute !== 'function') {
        throw new Error('commands remote unavailable')
      }
      if (typeof sessionId !== 'string' || sessionId === '') throw new Error('no session')
      const execution = await commands.execute(sessionId, COMMAND, [])
      const result =
        execution !== null && typeof execution === 'object' && execution.result !== undefined
          ? execution.result
          : execution
      if (result !== null && typeof result === 'object' && result.kind === 'error') {
        return typeof result.text === 'string' && result.text !== '' ? result.text : 'command failed'
      }
      return null
    }

    /**
     * Readable text for one paused failure.
     *
     * The shipped turn-error row maps a few provider-neutral codes onto its own
     * copy (QUOTA is "当前请求的额度已用尽" long before this row existed); a paused
     * failure has to read the same, so the banner repeats that mapping and only
     * falls back to the provider's own message for everything else.
     * @param translate - the namespace-bound translator.
     * @param waiting - `{ code, message }` from the projection.
     * @returns the text to show.
     */
    function failureText(translate, waiting) {
      switch (waiting.code) {
        case 'QUOTA':
        case 'ACCOUNT_QUOTA':
          return translate('failure.quota')
        case 'AUTH':
          return translate('failure.auth')
        case 'ACCOUNT_SIGNED_OUT':
          return translate('failure.accountSignedOut')
        case 'ACCOUNT_SIGN_IN_REQUIRED':
          return translate('failure.accountSignInRequired')
        default:
          return typeof waiting.message === 'string' && waiting.message !== ''
            ? waiting.message
            : translate('banner.title')
      }
    }

    /** Required client services. */
    const inject = ['slots', 'locale', 'remote', 'remote.commands']

    /**
     * Install the dictionaries, the stylesheet, and the composer button.
     * @param ctx - client Cordis context.
     */
    function apply(ctx) {
      // The button's copy arrives through the slot kit: `locale: NS` on the
      // registration binds `t` for its occupant, so nothing to bind here.

      /**
       * What the running page actually did: registration flags, commit counts,
       * and the last commit time. It drives nothing — the read-only Inspect
       * Provider below reads it, so a DSH upgrade can be checked (seat renamed?
       * prop gone? projection still wired?) without a browser devtools session.
       */
      const evidence = {
        buttonRegistered: false,
        bannerRegistered: false,
        autoRegistered: false,
        autoLoaded: false,
        autoState: null,
        autoError: null,
        buttonCommits: 0,
        buttonVisibleCommits: 0,
        bannerCommits: 0,
        bannerWaitingCommits: 0,
        lastCommitAt: 0,
      }
      const markCommit = (kind, visible) => {
        evidence.lastCommitAt = Date.now()
        if (kind === 'button') {
          evidence.buttonCommits += 1
          if (visible) evidence.buttonVisibleCommits += 1
          return
        }
        evidence.bannerCommits += 1
        if (visible) evidence.bannerWaitingCommits += 1
      }

      // Defined here, not at factory scope: the button calls the commands
      // Remote, so it needs the client context that only `apply` receives.
      function RetryNowButton({ sessionId, useSession, t: translate }) {
        const running = useSession((snapshot) => snapshot?.running === true) === true
        const [pending, setPending] = React.useState(false)
        const [failure, setFailure] = React.useState(null)

        // Commit evidence, not a render-phase side effect: the button returns
        // null while idle, and this still records that it mounted and read props.
        React.useEffect(() => {
          markCommit('button', running)
        }, [running])

        // A failure is transient feedback, not state: clear it so the button
        // returns to its normal posture without a second click.
        React.useEffect(() => {
          if (failure === null) return undefined
          const timer = setTimeout(() => setFailure(null), 4000)
          return () => clearTimeout(timer)
        }, [failure])

        // A Session switch tears down this incarnation anyway; dropping a pending
        // flag on identity change keeps a stale spinner from surviving the switch.
        React.useEffect(() => {
          setPending(false)
          setFailure(null)
        }, [sessionId])

        if (!running) return null

        const fire = () => {
          if (pending) return
          setPending(true)
          setFailure(null)
          Promise.resolve()
            .then(() => runRetry(ctx, sessionId))
            .then((detail) => {
              if (detail !== null) setFailure(detail)
            })
            .catch((error) => setFailure(error instanceof Error ? error.message : String(error)))
            .finally(() => setPending(false))
        }

        const title = pending
          ? translate('button.titlePending')
          : failure === null
            ? translate('button.titleIdle')
            : translate('button.titleFailed', { detail: failure })

        return h(
          'button',
          {
            type: 'button',
            className: 'dshrn_button',
            'aria-label': translate('button.aria'),
            title,
            'data-testid': 'retry-now-button',
            'data-pending': pending ? 'true' : 'false',
            'data-failed': failure === null ? 'false' : 'true',
            disabled: pending,
            onMouseDown: (event) => event.preventDefault(),
            onClick: fire,
          },
          h(
            'svg',
            {
              className: 'dshrn_glyph',
              viewBox: '0 0 16 16',
              width: 15,
              height: 15,
              fill: 'none',
              'aria-hidden': true,
            },
            h('path', {
              d: 'M12 9A4 4 0 1 1 8 5',
              stroke: 'currentColor',
              strokeWidth: 1.6,
              strokeLinecap: 'round',
            }),
            h('path', {
              d: 'M8 2.6 11.2 5 8 7.4',
              stroke: 'currentColor',
              strokeWidth: 1.6,
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
            }),
          ),
        )
      }

      /**
       * The paused-turn banner. It carries the failure the Host is holding the
       * Turn open on and the one action that continues the same request, so a
       * failed turn needs no "继续" prompt typed into the conversation.
       */
      function ContinueBanner({ sessionId, useProjection, t: translate }) {
        const waiting = useProjection('retryNow', (view) =>
          view === null || view === undefined || view.waiting === null || view.waiting === undefined ? null : view.waiting,
        )
        const [pending, setPending] = React.useState(false)
        const [failure, setFailure] = React.useState(null)

        // Commit evidence for the banner path, mirroring the button's probe.
        React.useEffect(() => {
          markCommit('banner', waiting !== null && waiting !== undefined)
        }, [waiting])

        React.useEffect(() => {
          setPending(false)
          setFailure(null)
        }, [sessionId])

        React.useEffect(() => {
          if (failure === null) return undefined
          const timer = setTimeout(() => setFailure(null), 4000)
          return () => clearTimeout(timer)
        }, [failure])

        if (waiting === null || waiting === undefined) return null

        const resume = () => {
          if (pending) return
          setPending(true)
          setFailure(null)
          Promise.resolve()
            .then(() => runRetry(ctx, sessionId))
            .then((detail) => {
              if (detail !== null) setFailure(detail)
            })
            .catch((error) => setFailure(error instanceof Error ? error.message : String(error)))
            .finally(() => setPending(false))
        }

        const message = failureText(translate, waiting)
        const label = pending ? translate('banner.pending') : translate('banner.action')
        const title = failure === null ? `${translate('banner.title')} / ${waiting.code}\n${translate('banner.hint')}` : translate('button.titleFailed', { detail: failure })

        return h(
          'div',
          {
            className: 'dshrn_banner',
            role: 'status',
            'aria-label': translate('banner.aria'),
            title,
            'data-testid': 'retry-now-banner',
            'data-failed': failure === null ? 'false' : 'true',
          },
          h('span', { className: 'dshrn_bannerDot', 'aria-hidden': true }),
          h(
            'div',
            { className: 'dshrn_bannerCopy' },
            h('span', { className: 'dshrn_bannerTitle' }, translate('banner.title')),
            h('span', { className: 'dshrn_bannerMessage' }, message),
          ),
          waiting.code === '' ? null : h('code', { className: 'dshrn_bannerCode' }, waiting.code),
          h(
            'button',
            {
              type: 'button',
              className: 'dshrn_bannerAction',
              disabled: pending,
              onMouseDown: (event) => event.preventDefault(),
              onClick: resume,
            },
            label,
          ),
        )
      }

      /**
       * Session-header auto-retry switch. The pill itself is the switch; the
       * seconds button opens a small portaled settings card with the wait
       * interval slider. The panel scrolls when the window is short.
       */
      function AutoRetryControl({ sessionId, useDocumentPortal, t: translate }) {
        const Portal = typeof useDocumentPortal === 'function' ? useDocumentPortal() : null
        const [settings, setSettings] = React.useState(null)
        const [draftSeconds, setDraftSeconds] = React.useState(5)
        const [open, setOpen] = React.useState(false)
        const [saving, setSaving] = React.useState(false)
        const [error, setError] = React.useState(null)
        const timerRef = React.useRef(null)
        const aliveRef = React.useRef(true)
        const settingsRef = React.useRef(null)

        React.useEffect(() => { settingsRef.current = settings }, [settings])

        const load = React.useCallback(async () => {
          try {
            const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''
            const response = await fetch(`/retry-now/auto${query}`, {
              cache: 'no-store',
              credentials: 'same-origin',
              headers: { accept: 'application/json' },
            })
            const data = await response.json()
            if (!data?.ok) throw new Error(data?.error ?? `HTTP ${response.status}`)
            if (!aliveRef.current) return
            const next = {
              enabled: data.enabled === true,
              delayMs: Number.isFinite(data.delayMs) ? data.delayMs : 5000,
            }
            setSettings(next)
            settingsRef.current = next
            setDraftSeconds(Math.max(1, Math.round(next.delayMs / 1000)))
            evidence.autoState = { ...next }
            evidence.autoLoaded = true
          } catch (err) {
            if (!aliveRef.current) return
            setError(err instanceof Error ? err.message : String(err))
            evidence.autoError = err instanceof Error ? err.message : String(err)
          }
        }, [sessionId])

        React.useEffect(() => {
          aliveRef.current = true
          setSettings(null)
          setError(null)
          void load()
          return () => {
            aliveRef.current = false
            if (timerRef.current !== null) clearTimeout(timerRef.current)
          }
        }, [load, sessionId])

        React.useEffect(() => { setOpen(false) }, [sessionId])

        const save = React.useCallback(async (patch) => {
          const current = settingsRef.current
          if (current === null) return
          const next = {
            enabled: patch.enabled === undefined ? current.enabled : patch.enabled === true,
            delayMs: patch.delayMs === undefined ? current.delayMs : patch.delayMs,
          }
          settingsRef.current = next
          setSettings(next)
          setSaving(true)
          setError(null)
          try {
            const response = await fetch('/retry-now/auto', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json', accept: 'application/json' },
              body: JSON.stringify({ sessionId, ...next }),
            })
            const data = await response.json()
            if (!data?.ok) throw new Error(data?.error ?? `HTTP ${response.status}`)
            const saved = { enabled: data.enabled === true, delayMs: Number(data.delayMs) || 5000 }
            if (aliveRef.current) {
              settingsRef.current = saved
              setSettings(saved)
              setDraftSeconds(Math.max(1, Math.round(saved.delayMs / 1000)))
              evidence.autoState = { ...saved }
            }
          } catch (err) {
            if (!aliveRef.current) return
            setError(err instanceof Error ? err.message : String(err))
            evidence.autoError = err instanceof Error ? err.message : String(err)
            void load()
          } finally {
            if (aliveRef.current) setSaving(false)
          }
        }, [sessionId, load])

        const queueDelay = (value) => {
          const seconds = Math.min(60, Math.max(1, Math.round(Number(value) || 5)))
          setDraftSeconds(seconds)
          if (timerRef.current !== null) clearTimeout(timerRef.current)
          timerRef.current = setTimeout(() => {
            timerRef.current = null
            void save({ delayMs: seconds * 1000 })
          }, 250)
        }

        const enabled = settings?.enabled === true
        const unavailable = settings === null
        const busy = saving || unavailable
        const track = h('span', { className: 'dshrn_track', 'aria-hidden': true }, h('span', { className: 'dshrn_knob' }))
        const pill = h(
          'div',
          { className: 'dshrn_auto' },
          h(
            'button',
            {
              type: 'button',
              className: 'dshrn_switch',
              role: 'switch',
              'aria-checked': enabled ? 'true' : 'false',
              'aria-label': translate('auto.aria'),
              title: enabled ? translate('auto.titleOn') : translate('auto.titleOff'),
              'data-on': enabled ? 'true' : 'false',
              'data-testid': 'retry-now-auto-switch',
              disabled: busy,
              onClick: () => { if (!busy) void save({ enabled: !enabled }) },
            },
            track,
            h('span', null, translate('auto.label')),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dshrn_autoMore',
              title: translate('auto.panel'),
              'aria-haspopup': 'dialog',
              'aria-expanded': open ? 'true' : 'false',
              disabled: unavailable,
              onClick: () => setOpen((value) => !value),
            },
            translate('auto.seconds', { seconds: draftSeconds }),
          ),
        )

        if (!open) return pill
        const panel = h(
          'div',
          {
            className: 'dshrn_autoPanel',
            role: 'dialog',
            'aria-label': translate('auto.panel'),
            'data-testid': 'retry-now-auto-panel',
          },
          h('div', { className: 'dshrn_autoPanelTitle' }, translate('auto.panel')),
          h(
            'div',
            { className: 'dshrn_autoRow' },
            h('span', null, translate('auto.enabled')),
            h(
              'button',
              {
                type: 'button',
                className: 'dshrn_switch',
                role: 'switch',
                'aria-checked': enabled ? 'true' : 'false',
                disabled: busy,
                'data-on': enabled ? 'true' : 'false',
                title: enabled ? translate('auto.titleOn') : translate('auto.titleOff'),
                onClick: () => { if (!busy) void save({ enabled: !enabled }) },
              },
              track,
            ),
          ),
          h(
            'div',
            { className: 'dshrn_autoRow' },
            h('span', null, translate('auto.delay')),
            h('span', { className: 'dshrn_autoValue' }, translate('auto.seconds', { seconds: draftSeconds })),
          ),
          h('input', {
            type: 'range',
            className: 'dshrn_slider',
            min: 1,
            max: 60,
            step: 1,
            value: draftSeconds,
            'aria-label': translate('auto.delay'),
            disabled: unavailable,
            onChange: (event) => queueDelay(event.target.value),
          }),
          h('div', { className: 'dshrn_autoHint' }, translate('auto.hint')),
          error === null
            ? null
            : h('div', { className: 'dshrn_autoError' }, error),
        )
        return h(
          React.Fragment,
          null,
          pill,
          Portal !== null ? h(Portal, null, panel) : panel,
        )
      }

      ctx.effect(() => ctx.locale.register(NS, { zh, en }), ID + ': dictionaries')

      ctx.effect(() => {
        if (typeof document === 'undefined') return () => {}
        const marker = ID + '/retry-now.css'
        const selector = 'style[data-plugin-css=' + JSON.stringify(marker) + ']'
        if (document.querySelector(selector) !== null) return () => {}
        const tag = document.createElement('style')
        tag.dataset.plugin = ID
        tag.dataset.pluginCss = marker
        tag.textContent = CSS
        document.head.appendChild(tag)
        return () => tag.remove()
      }, ID + ': styles')

      ctx.effect(() => {
        const dispose = ctx.slots.inject('conversation.input.right', () =>
          ctx.slots.register(
            {
              name: 'conversation.input.right',
              id: 'retry-now',
              order: 1100,
              locale: NS,
            },
            RetryNowButton,
          ),
        )
        evidence.buttonRegistered = true
        return () => {
          evidence.buttonRegistered = false
          if (typeof dispose === 'function') dispose()
        }
      }, ID + ': composer button')

      ctx.effect(() => {
        const dispose = ctx.slots.inject('conversation.input.dock', () =>
          ctx.slots.register(
            {
              name: 'conversation.input.dock',
              id: 'retry-now-banner',
              order: -100,
              locale: NS,
            },
            ContinueBanner,
          ),
        )
        evidence.bannerRegistered = true
        return () => {
          evidence.bannerRegistered = false
          if (typeof dispose === 'function') dispose()
        }
      }, ID + ': paused-turn banner')

      ctx.effect(() => {
        const dispose = ctx.slots.inject('conversation.session.header.actions', () =>
          ctx.slots.register(
            {
              name: 'conversation.session.header.actions',
              id: 'retry-now-auto',
              order: 8,
              locale: NS,
            },
            AutoRetryControl,
          ),
        )
        evidence.autoRegistered = true
        return () => {
          evidence.autoRegistered = false
          if (typeof dispose === 'function') dispose()
        }
      }, ID + ': auto retry switch')

      // Read-only health probe. A DSH upgrade can rename a seat, change a slot
      // prop, or drop a projection; this reports what the running page really
      // has, so the check is one Inspect query instead of a devtools session.
      if (typeof ctx.inject === 'function') {
        ctx.inject(['cordisInspect'], (scope) => {
          scope.effect(() =>
            scope.cordisInspect.register({
              manifest: {
                id: 'RetryNow',
                description:
                  'Live retry-now status: the composer button and paused-turn banner seats, their dictionaries, and whether the running page rendered them.',
                methods: [
                  {
                    name: 'status',
                    description:
                      'Report both slot registrations, the stylesheet, the dictionaries, and the commit evidence each surface produced.',
                    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                    outputSchema: { description: 'JSON data owned by this inspect provider.' },
                  },
                ],
              },
              query(method) {
                if (method !== 'status') throw new Error(`unknown RetryNow inspect method "${method}"`)
                const rowOf = (slot, id) => {
                  try {
                    const slots = ctx.get('slots')
                    const rows = typeof slots?.entries === 'function' ? slots.entries(slot) ?? [] : []
                    const mine = rows.find(
                      (row) => row !== null && typeof row === 'object' && row.options?.id === id,
                    )
                    if (mine === undefined) return null
                    return {
                      id: mine.options.id,
                      order: typeof mine.options.order === 'number' ? mine.options.order : null,
                      locale: typeof mine.options.locale === 'string' ? mine.options.locale : null,
                    }
                  } catch {
                    return null
                  }
                }
                let styles = false
                try {
                  styles =
                    typeof document !== 'undefined' &&
                    document.querySelector('style[data-plugin-css=' + JSON.stringify(ID + '/retry-now.css') + ']') !== null
                } catch {
                  styles = false
                }
                return {
                  plugin: ID,
                  command: COMMAND,
                  slots: {
                    button: {
                      name: 'conversation.input.right',
                      registered: evidence.buttonRegistered,
                      row: rowOf('conversation.input.right', 'retry-now'),
                    },
                    banner: {
                      name: 'conversation.input.dock',
                      registered: evidence.bannerRegistered,
                      row: rowOf('conversation.input.dock', 'retry-now-banner'),
                    },
                    auto: {
                      name: 'conversation.session.header.actions',
                      registered: evidence.autoRegistered,
                      row: rowOf('conversation.session.header.actions', 'retry-now-auto'),
                      loaded: evidence.autoLoaded,
                      state: evidence.autoState,
                      error: evidence.autoError,
                    },
                  },
                  stylesheet: styles,
                  dictionaries: { zh: Object.keys(zh).length, en: Object.keys(en).length },
                  renders: {
                    buttonCommits: evidence.buttonCommits,
                    buttonVisibleCommits: evidence.buttonVisibleCommits,
                    bannerCommits: evidence.bannerCommits,
                    bannerWaitingCommits: evidence.bannerWaitingCommits,
                    lastCommitAt: evidence.lastCommitAt === 0 ? null : new Date(evidence.lastCommitAt).toISOString(),
                  },
                }
              },
            }),
          )
        })
      }
    }

    return { inject, apply }
  },
})
