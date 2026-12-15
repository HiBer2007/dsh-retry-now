/**
 * retry-now — a composer button that retries the model request the Session is
 * waiting for, without interrupting the Turn and without adding a user message.
 *
 * WHY NOT "stop, then send 继续": a stop closes the Turn (the log records an
 * interrupted assistant attempt) and the human's follow-up becomes a new
 * user message in the model-visible history. This row instead turns the
 * in-flight request into a retryable model-request failure at the agent loop's
 * open-step boundary, so the loop re-runs the same step over the same durable
 * history: one new provider request, no new user message, same Turn.
 *
 * HOW THE ABORT REACHES THE LOOP: `llm/stream` is the shipped waterfall around
 * every streaming model call. For the request the loop is awaiting, this row
 * returns a wrapper that forwards chunks unchanged until `/retry-now` stops it,
 * then yields the one synthetic terminal failure chunk the loop routes through
 * `agent/request-error`. Returning `{ kind: 'retry' }` there is the shipped
 * extension point that makes the loop `continue` into a fresh attempt.
 *
 * WHY THE REQUEST IS FOUND BY ITS SIGNAL: the request object carries
 * `sessionId` for more than the agent loop — session titles and compaction log
 * one too — so a session id alone cannot decide which stream the button may
 * abort. The `agent/request` waterfall fires immediately before every attempt
 * and carries the exact signal the loop then puts on the request, so this row
 * maps signal → Agent exactly instead of guessing from the options shape.
 *
 * WHEN A TURN FAILS: a terminal request failure is HELD OPEN instead of closing
 * the Turn, because a closed Turn can only be resumed by a new user message —
 * the prompt this row exists to avoid. A root Session waits for its human behind
 * the composer banner (`/retry-now`). A DELEGATED Session never waits silently:
 * its parent is the only one who can decide, and a parent blocked on a child
 * that never settles is a hang, so the child tells its parent at once, the pause
 * is time-bounded, and the parent continues it with the `subagent_retry` tool —
 * same request, same context, no prompt written into the child.
 *
 * The button is user-owned on purpose: the agent cannot ask for its own request
 * to be retried, because the condition this row treats is an agent that is not
 * answering.
 *
 * @module @local/dsh-retry-now
 */

import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import { dirname, join } from 'node:path'

/** Plugin name shown by loader diagnostics. */
export const name = 'retry-now'

/** Host services this row needs before it activates. */
export const inject = ['commands', 'llm', 'sessionProjections', 'webServer']

/** The `/retry-now` command name; the browser half calls exactly this line. */
const COMMAND = 'retry-now'

/**
 * Failure code carried by the synthetic terminal chunk. It is deliberately
 * outside the provider-neutral codes a route can produce, so a listener that
 * only handles real provider failures never mistakes it for one.
 */
const RETRY_NOW = 'RETRY_NOW'

/** Policy key recorded on the durable retry markers; separate from any route's own policy. */
const POLICY_KEY = 'retry-now'

/** Failure text stored in the synthetic chunk and in the durable retry marker. */
const FAILURE_MESSAGE = 'Model request retried at the user request.'

/** Command result text for "there is nothing to retry". */
const NOTHING_WAITING =
  'No model request is waiting right now: the Session may be idle, or a tool call may be running.'

/** Command result text for a request that has been stopped. */
const RETRYING = 'Retrying the model request now.'

/** Command result text for a paused turn the user chose to continue. */
const CONTINUING = 'Continuing the failed model request now.'

/** Model-facing tool that continues or stops a paused subagent. */
const TOOL = 'subagent_retry'

/**
 * How long a delegated Session's failed request waits for its parent before the
 * row lets the loop close the Turn the ordinary way. A parent that answers
 * continues in place; one that never answers must not leave the child resident.
 */
const DEFAULT_SUBAGENT_PAUSE_MS = 10 * 60 * 1000

/** Default wait between automatic retries when the switch is on. */
const DEFAULT_AUTO_RETRY_DELAY_MS = 5000

/** Bounds for the automatic-retry wait interval. */
const AUTO_RETRY_MIN_MS = 1000
const AUTO_RETRY_MAX_MS = 60000

/** Bound one failure message before it enters a parent's context. */
const MAX_FAILURE_CHARS = 300

/**
 * Session-projection key for the paused-failure view the composer banner reads.
 * One entry per Session: the terminal request failure the Turn is waiting on.
 */
const KEY = 'retryNow'

/**
 * Projection state shape: `{ waiting: null | { turn, step, code, message } }`.
 * Plain JSON, and the same reference for every event it ignores.
 */
const stateSchema = {
  parse(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('retryNow state must be an object')
    }
    const waiting = value.waiting
    if (waiting === null || waiting === undefined) return { waiting: null }
    if (typeof waiting !== 'object' || Array.isArray(waiting)) throw new Error('retryNow waiting must be an object or null')
    return {
      waiting: {
        turn: Number(waiting.turn),
        step: Number(waiting.step),
        code: typeof waiting.code === 'string' ? waiting.code : '',
        message: typeof waiting.message === 'string' ? waiting.message : '',
      },
    }
  },
}

/** The one view object published while nothing is paused. */
const IDLE_VIEW = Object.freeze({ waiting: null })

/**
 * Read the terminal failure out of one settled assistant attempt.
 * @param stream - the compact `assistant/attempt` stream records.
 * @returns the failure of an error finish, or `undefined` for any other outcome.
 */
function failureOf(stream) {
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record === null || typeof record !== 'object' || record.type !== 'chunk') continue
    const chunk = record.chunk
    if (chunk === null || typeof chunk !== 'object' || chunk.type !== 'finish') continue
    const reason = chunk.reason
    if (reason === null || typeof reason !== 'object' || reason.kind !== 'error') return undefined
    const failure = reason.failure
    return failure !== null && typeof failure === 'object' ? failure : undefined
  }
  return undefined
}

/**
 * Mint the one terminal chunk that ends an abandoned attempt.
 * @returns a `finish` chunk whose reason is a retryable failure.
 */
function retryFinishChunk() {
  return {
    type: 'finish',
    reason: { kind: 'error', failure: { code: RETRY_NOW, message: FAILURE_MESSAGE } },
  }
}

/**
 * Register the request tracking, the failure pause, and the `/retry-now` command.
 * @param ctx - host context the bundle row is mounted in.
 * @param config - optional `parkFailures: false` closes failed turns the shipped way.
 */
export function apply(ctx, config) {
  const options = config !== null && typeof config === 'object' ? config : {}
  /** Whether a terminal model-request failure waits for the human instead of closing the Turn. */
  const parkFailures = options.parkFailures !== false
  /** How long a delegated Session's paused request waits for its parent before it closes. */
  const subagentPauseMs =
    Number.isFinite(options.subagentPauseMs) && options.subagentPauseMs > 0
      ? Math.floor(options.subagentPauseMs)
      : DEFAULT_SUBAGENT_PAUSE_MS

  /**
   * Per-Session automatic-retry settings. The file is deliberately small and
   * local: it is user-owned state, not Session history. A Session without an
   * entry is off with a five-second wait.
   */
  const settingsPath = () => {
    const home = process.env.DSH_HOME && process.env.DSH_HOME.length > 0 ? process.env.DSH_HOME : join(os.homedir(), '.dsh')
    return join(home, 'retry-now.json')
  }
  let autoSettings = loadAutoSettings()

  function normalizeDelay(value) {
    const number = Number(value)
    if (!Number.isFinite(number)) return DEFAULT_AUTO_RETRY_DELAY_MS
    return Math.min(AUTO_RETRY_MAX_MS, Math.max(AUTO_RETRY_MIN_MS, Math.floor(number)))
  }

  function loadAutoSettings() {
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsPath(), 'utf8'))
      const sessions = parsed?.sessions
      return sessions !== null && typeof sessions === 'object' && !Array.isArray(sessions) ? { ...sessions } : {}
    } catch {
      return {}
    }
  }

  function settingsFor(sessionId) {
    const entry = typeof sessionId === 'string' ? autoSettings[sessionId] : undefined
    return {
      enabled: entry?.enabled === true,
      delayMs: normalizeDelay(entry?.delayMs),
    }
  }

  function saveSettings() {
    try {
      const file = settingsPath()
      fs.mkdirSync(dirname(file), { recursive: true })
      fs.writeFileSync(file, JSON.stringify({ version: 1, sessions: autoSettings, updatedAt: new Date().toISOString() }, null, 2))
    } catch {
      /* settings are optional; a read-only home keeps the in-memory value */
    }
  }

  function setSettingsFor(sessionId, patch) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new Error('automatic retry settings need a Session id')
    }
    const current = settingsFor(sessionId)
    const next = {
      enabled: patch?.enabled === undefined ? current.enabled : patch.enabled === true,
      delayMs: patch?.delayMs === undefined ? current.delayMs : normalizeDelay(patch.delayMs),
    }
    autoSettings = { ...autoSettings, [sessionId]: next }
    saveSettings()
    return next
  }

  /** Wait for the interval, returning false when the Turn was stopped first. */
  function waitForAutoRetry(delayMs, signal) {
    return new Promise((resolve) => {
      if (signal?.aborted === true) {
        resolve(false)
        return
      }
      let done = false
      let timer
      const finish = (waited) => {
        if (done) return
        done = true
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener?.('abort', onAbort)
        resolve(waited)
      }
      const onAbort = () => finish(false)
      timer = setTimeout(() => finish(true), delayMs)
      signal?.addEventListener?.('abort', onAbort, { once: true })
    })
  }

  /**
   * Signals the loop is about to dispatch a request under. `agent/request` runs
   * immediately before every attempt (retries included) and hands over the exact
   * AbortSignal that later appears on the request, so this is an exact map.
   * A WeakMap keeps finished Turns, which abandon their phase signal, collectable.
   */
  const attempts = new WeakMap()

  /** Live streams per Session, newest last: at most one per running step. */
  const streams = new Map()

  /** Durable retry chain per Session: one chain per (turn, step), `retry` counting up. */
  const chains = new Map()

  /** Turns paused on a terminal request failure, waiting for the human's decision. */
  const parks = new Map()

  /**
   * Read (or start) the retry chain of one step.
   * @param sessionId - Session owning the chain.
   * @param turn - durable turn number.
   * @param step - durable step number.
   * @returns the chain with its next `retry` value.
   */
  function chainFor(sessionId, turn, step) {
    const previous = chains.get(sessionId)
    if (previous !== undefined && previous.turn === turn && previous.step === step) {
      previous.retry += 1
      return previous
    }
    const next = { turn, step, retry: 1, retryId: randomUUID() }
    chains.set(sessionId, next)
    return next
  }

  /**
   * Record that this step is being re-attempted, in the shipped retry vocabulary.
   * @param agent - Agent whose Session log records the attempt.
   * @param step - the durable turn/step being retried and the failure that caused it.
   */
  function appendRetryMarkers(agent, { turn, step, provider, failure }, delayMs = 0) {
    if (agent === undefined || agent === null || agent.session === undefined) return
    const chain = chainFor(agent.id, turn, step)
    // The loop re-runs the step either way; the two markers are what the Chat
    // view and the `llmRetry` projection fold into "重试模型请求" + its attempt count.
    agent.session.append('llm/retry', {
      retryId: chain.retryId,
      turn,
      step,
      provider,
      mode: 'always',
      policyKey: POLICY_KEY,
      retry: chain.retry,
      delayMs,
      failure: { code: failure.code, message: failure.message },
    })
    agent.session.append('llm/retry-started', {
      retryId: chain.retryId,
      turn,
      step,
      retry: chain.retry,
    })
  }

  /**
   * Hold one failed Turn open until it is continued or ended.
   *
   * The loop closes a Turn as soon as an unhandled request failure leaves the
   * `agent/request-error` waterfall, and a closed Turn can only be resumed by a
   * new user message — which is the prompt this row exists to avoid. Returning a
   * promise here keeps the durable Turn (and its open step) alive: `{kind:
   * 'retry'}` re-runs the very same request, `undefined` lets the loop close the
   * turn exactly as it would have without this row, and an aborted phase signal
   * (stop, disposal, shutdown) settles it the same way.
   *
   * A root Session waits for its human, who sees the composer banner. A DELEGATED
   * Session must never wait silently — its parent is the only one who can decide,
   * and a parent blocked on a child that never settles is the failure this branch
   * exists for. So a delegated failure tells its parent at once, keeps the pause
   * for {@link DEFAULT_SUBAGENT_PAUSE_MS}, and falls back to the shipped
   * close-and-report path when the parent never answers.
   * @param payload - the `agent/request-error` payload being parked.
   * @returns the loop's decision, once the owner made it.
   */
  function park(payload) {
    const { agent, turn, step, provider, failure, signal } = payload
    const sessionId = agent.id
    const header = sessionHeaderOf(agent)
    const parentId = typeof header.parentSession === 'string' && header.parentSession !== '' ? header.parentSession : undefined
    const delegated = header.origin === 'subagent' || parentId !== undefined
    const agents = ctx.get('agents')
    const parent = delegated && parentId !== undefined && agents !== undefined ? agents.get(parentId) : undefined
    // Nobody is left to continue it: close the turn the ordinary way.
    if (delegated && parent === undefined) return undefined

    const previous = parks.get(sessionId)
    if (previous !== undefined) previous.settle(false)

    return new Promise((resolve) => {
      let done = false
      let timer
      const onAbort = () => finish(false)
      const finish = (retry) => {
        if (done) return
        done = true
        if (timer !== undefined) clearTimeout(timer)
        parks.delete(sessionId)
        if (signal !== undefined && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort)
        }
        resolve(retry ? { kind: 'retry' } : undefined)
      }
      const pausedName = nameOf(agent)
      parks.set(sessionId, {
        turn,
        step,
        failure,
        parentId,
        name: pausedName,
        /** Continue this Turn: mark the retry durably, then let the loop re-run the step. */
        continue: () => {
          appendRetryMarkers(agent, { turn, step, provider, failure })
          finish(true)
        },
        /** Release the Turn without a retry (stop, disposal, replacement, parent timeout). */
        settle: finish,
      })
      if (signal !== undefined) {
        if (signal.aborted) {
          finish(false)
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      if (parent === undefined) return
      // Registered before the notice: a parent that answers immediately must find
      // the pause it is answering.
      notifyParent(parent, agent, pausedName, failure)
      timer = setTimeout(() => finish(false), subagentPauseMs)
      if (typeof timer === 'object' && timer !== null && typeof timer.unref === 'function') timer.unref()
    })
  }

  /**
   * Read the durable header of one Agent's Session, tolerating a stripped agent.
   * @param agent - candidate Agent.
   * @returns the Session header, or an empty object.
   */
  function sessionHeaderOf(agent) {
    if (agent === undefined || agent === null || agent.session === undefined) return {}
    const header = agent.session.header
    return header !== null && typeof header === 'object' ? header : {}
  }

  /**
   * Read the model-facing name of one Agent in its subagent tree.
   * @param agent - candidate Agent.
   * @returns the tree name, or the Session id when the tree does not know it.
   */
  function nameOf(agent) {
    try {
      const subagents = ctx.get('subagents')
      const names = subagents === undefined ? undefined : subagents.namesOf(agent)
      if (names !== undefined && names !== null && typeof names.self === 'string' && names.self !== '') return names.self
    } catch {
      /* not a live tree member: fall back to the durable identity */
    }
    return agent.id
  }

  /**
   * Tell one parent that its child stopped on a model-request failure.
   *
   * The delivered message is the shipped child→parent relay shape, whose sender
   * attribution the transcript already renders. Delivery mirrors the runtime's
   * settlement notice: an idle parent is woken by a queued follow-up, a running
   * one receives it as steering at its next step.
   * @param parent - live parent Agent.
   * @param child - the delegated Agent that failed.
   * @param childName - the child's model-facing name.
   * @param failure - the request failure it stopped on.
   */
  function notifyParent(parent, child, childName, failure) {
    const code = typeof failure.code === 'string' ? failure.code : ''
    const detail = typeof failure.message === 'string' ? failure.message : ''
    const bounded = detail.length > MAX_FAILURE_CHARS ? `${detail.slice(0, MAX_FAILURE_CHARS - 1)}…` : detail
    const named = JSON.stringify(childName)
    const text =
      `My model request failed before I could finish (${code === '' ? 'unknown' : code}${bounded === '' ? '' : `: ${bounded}`}). ` +
      `My turn is paused with the same request intact. Continue it in place — same request, same context, no new prompt — with ${TOOL} {"target": ${named}}; ` +
      `or end me with {"target": ${named}, "action": "stop"} and receive the failure as the usual settlement notice. ` +
      `Without either I stop by myself in ${Math.max(1, Math.round(subagentPauseMs / 60000))} minutes.`
    const message = {
      id: randomUUID(),
      role: 'user',
      content: [
        { type: 'text', text: `Agent ${childName} sent a message: ` },
        { type: 'text', text },
      ],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: child.id },
    }
    try {
      if (parent.status === 'idle') parent.followup(message)
      else parent.steer(message)
    } catch (error) {
      ctx.logger.warn(`retry-now: could not tell the parent about paused subagent "${childName}": ${String(error)}`)
    }
  }

  /**
   * Resolve one paused delegated Session that this caller may act on.
   * @param target - model-facing subagent name, or its durable Session id.
   * @param caller - Agent that invoked the tool.
   * @returns the pause plus its name, or an explanation.
   */
  function resolvePaused(target, caller) {
    const exact = parks.get(target)
    if (exact !== undefined && exact.parentId !== undefined && exact.parentId === caller.id) {
      return { kind: 'ok', paused: exact, name: exact.name }
    }
    for (const paused of parks.values()) {
      if (paused.parentId === undefined) continue
      if (paused.parentId !== caller.id) continue
      if (paused.name !== target) continue
      return { kind: 'ok', paused, name: paused.name }
    }
    return {
      kind: 'error',
      outcome:
        `No paused subagent named "${target}" is waiting for you. Only a direct child that stopped on a model-request failure ` +
        `appears here; a child that already stopped needs a new task instead (send_message).`,
    }
  }

  /**
   * Release one stream's inner iterator without ever waiting for it.
   *
   * An async generator QUEUES `return()` behind a pending `next()`: a provider
   * that accepted the request and then stopped answering is exactly the state
   * this button treats, and awaiting the close there would deadlock the retry
   * it is supposed to release. The close is therefore fired and forgotten; the
   * abandoned read settles later (provider data or the route's own idle budget)
   * and unwinds the request then.
   * @param iterator - the inner async iterator, if the adapter attached one.
   */
  function abandon(iterator) {
    try {
      void Promise.resolve(iterator.return(undefined)).catch(() => {})
    } catch {
      /* the provider request is already being abandoned; nothing left to report */
    }
  }

  /**
   * Wrap one shipped model stream so the button can end it as a retryable failure.
   * @param controller - this stream's stop handle.
   * @param inner - the stream the naive composition would have returned.
   * @returns an async iterable that forwards chunks and ends with one failure chunk.
   */
  async function* tracked(controller, inner) {
    const iterator = inner[Symbol.asyncIterator]()
    let closed = false
    try {
      for (;;) {
        // The read is started before the race so a chunk that is already flowing
        // still wins; the catch only defuses a rejection the race no longer reads.
        const read = iterator.next()
        read.catch(() => {})
        const winner = await Promise.race([
          read.then((result) => ({ kind: 'next', result })),
          controller.wake.then(() => ({ kind: 'stop' })),
        ])
        if (winner.kind === 'stop') {
          // The terminal result travels now, not after the provider is released:
          // the loop re-runs the step while the abandoned request unwinds on its
          // own. The text already delivered stays an attempt record, so nothing
          // half-streamed enters model history.
          closed = true
          abandon(iterator)
          yield retryFinishChunk()
          return
        }
        if (winner.result.done === true) return
        yield winner.result.value
      }
    } finally {
      controller.release()
      if (!closed) {
        closed = true
        abandon(iterator)
      }
    }
  }

  // 0. The durable view the composer banner reads: the failure a Turn is paused on.
  ctx.effect(
    () => {
      const registration = ctx.sessionProjections.register({
        key: KEY,
        stateVersion: 1,
        stateSchema,
        init: () => ({ waiting: null }),
        apply: (state, event) => {
          if (event.type === 'assistant/attempt') {
            const failure = failureOf(event.data === undefined ? undefined : event.data.stream)
            if (failure === undefined) return state
            return {
              waiting: {
                turn: Number(event.data.turn),
                step: Number(event.data.step),
                code: typeof failure.code === 'string' ? failure.code : '',
                message: typeof failure.message === 'string' ? failure.message : '',
              },
            }
          }
          // Anything that continues, replaces, or closes the attempt retires the pause.
          if (
            event.type === 'llm/retry' ||
            event.type === 'llm/retry-started' ||
            event.type === 'assistant/message' ||
            event.type === 'step/start' ||
            event.type === 'turn/start' ||
            event.type === 'turn/end'
          ) {
            return state.waiting === null ? state : { waiting: null }
          }
          return state
        },
        wire: {
          viewSchema: stateSchema,
          view: (state) => (state.waiting === null ? IDLE_VIEW : { waiting: { ...state.waiting } }),
        },
      })
      // 0.3 returns an awaitable registration; awaiting only observes readiness.
      // The callable value remains the disposer, so both shapes are accepted.
      void Promise.resolve(registration).catch((error) => {
        ctx.logger?.warn?.(`retry-now: projection registration failed: ${String(error)}`)
      })
      return () => {
        try {
          const disposed = typeof registration === 'function'
            ? registration()
            : registration?.dispose?.()
          void Promise.resolve(disposed).catch(() => {})
        } catch {}
      }
    },
    'retry-now: paused-failure projection',
  )

  // Per-Session automatic-retry switch and wait interval. The browser control
  // in the Session header reads and writes this route; the Host half above
  // reads the same in-memory map when a model request fails.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/retry-now/auto',
    handler: async (request, response) => {
      const send = (status, value) => {
        response.statusCode = status
        response.setHeader('content-type', 'application/json; charset=utf-8')
        response.setHeader('cache-control', 'no-store')
        response.end(JSON.stringify(value))
      }
      const rejection = ctx.get('connection')?.requestRejection?.(request)
      if (rejection !== undefined) {
        response.statusCode = rejection
        response.setHeader('content-type', 'text/plain; charset=utf-8')
        response.setHeader('cache-control', 'no-store')
        response.end('retry-now: authenticated browser session required\n')
        return
      }
      try {
        const url = new URL(request.url ?? '/retry-now/auto', 'http://127.0.0.1')
        let sessionId = url.searchParams.get('sessionId') ?? ''
        if (request.method === 'GET') {
          send(200, { ok: true, sessionId, ...settingsFor(sessionId) })
          return
        }
        if (request.method !== 'POST') {
          send(405, { ok: false, error: 'only GET and POST are supported' })
          return
        }
        const body = await readRequestBody(request)
        const payload = body.trim() ? JSON.parse(body) : {}
        if (typeof payload.sessionId === 'string' && payload.sessionId !== '') sessionId = payload.sessionId
        const next = setSettingsFor(sessionId, { enabled: payload.enabled, delayMs: payload.delayMs })
        send(200, { ok: true, sessionId, ...next })
      } catch (error) {
        send(200, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }), 'retry-now: automatic retry settings route')

  // 1. Remember which Agent each request signal belongs to.
  ctx.on('agent/request', (payload, next) => {
    if (payload !== null && typeof payload === 'object') {
      const signal = payload.signal
      const agent = payload.agent
      if (signal !== undefined && agent !== undefined) attempts.set(signal, agent)
    }
    return next()
  })

  // 2. Wrap exactly the attempts the loop dispatched, and register them as retryable.
  ctx.on('llm/stream', (options, next) => {
    if (options === null || typeof options !== 'object') return next()
    const agent = options.signal === undefined ? undefined : attempts.get(options.signal)
    if (agent === undefined || options.sessionId !== agent.id) return next()

    const sessionId = agent.id
    const gate = Promise.withResolvers()
    const controller = {
      /** Resolves once this attempt must end as a retryable failure. */
      wake: gate.promise,
      resolved: false,
      /** Stop this attempt once; `false` means it was already stopped. */
      stop() {
        if (controller.resolved) return false
        controller.resolved = true
        gate.resolve()
        return true
      },
      /** Drop the registration; the wrapper calls this when the stream settles. */
      release() {
        controller.stop()
        const live = streams.get(sessionId)
        if (live === undefined) return
        const index = live.indexOf(controller)
        if (index >= 0) live.splice(index, 1)
        if (live.length === 0) streams.delete(sessionId)
      },
    }
    let live = streams.get(sessionId)
    if (live === undefined) {
      live = []
      streams.set(sessionId, live)
    }
    live.push(controller)
    return tracked(controller, next())
  })

  // 3. Decide every failed attempt: our own synthetic failure retries at once, and
  //    a failure nothing else recovered pauses the Turn instead of closing it.
  ctx.on(
    'agent/request-error',
    async (payload, next) => {
      const failure = payload === null || typeof payload !== 'object' ? undefined : payload.failure
      if (failure !== undefined && failure !== null && failure.code === RETRY_NOW) {
        const { agent, turn, step, provider } = payload
        appendRetryMarkers(agent, { turn, step, provider, failure })
        return { kind: 'retry' }
      }
      // Registered first so our own failure can never lose to a provider policy;
      // delegating first keeps the shipped retry policies in charge of real ones.
      const downstream = await next()
      if (downstream !== undefined && downstream !== null) return downstream
      if (payload === null || typeof payload !== 'object' || payload.agent === undefined) return undefined
      const sessionId = payload.agent.id
      const auto = settingsFor(sessionId)
      if (auto.enabled) {
        // Any terminal model failure re-runs the same request after the
        // user-set interval. The delay respects the Turn's abort signal, so
        // Stop still ends the Turn immediately.
        const waited = await waitForAutoRetry(auto.delayMs, payload.signal)
        if (waited !== true) return undefined
        appendRetryMarkers(
          payload.agent,
          {
            turn: payload.turn,
            step: payload.step,
            provider: payload.provider,
            failure: payload.failure ?? { code: '', message: 'model request failed' },
          },
          auto.delayMs,
        )
        return { kind: 'retry' }
      }
      if (!parkFailures) return undefined
      return park(payload)
    },
    { prepend: true },
  )

  // 4. The operation both callers share: the composer button now, a person typing later.
  ctx.effect(
    () =>
      ctx.commands.register({
        name: COMMAND,
        definitionId: '@local/dsh-retry-now#retry-now',
        description:
          'Retry or continue the model request this Session is waiting on, in the same Turn and without adding a user message.',
        recordInput: false,
        handler: ({ agent }) => {
          const sessionId = agent === undefined || agent === null ? undefined : agent.id
          const paused = sessionId === undefined ? undefined : parks.get(sessionId)
          if (paused !== undefined) {
            paused.continue()
            return { kind: 'success', text: CONTINUING }
          }
          const live = sessionId === undefined ? undefined : streams.get(sessionId)
          if (live === undefined || live.length === 0) return { kind: 'error', text: NOTHING_WAITING }
          let stopped = 0
          for (const controller of [...live]) if (controller.stop()) stopped += 1
          if (stopped === 0) return { kind: 'error', text: NOTHING_WAITING }
          return { kind: 'success', text: RETRYING }
        },
      }),
    'retry-now: /retry-now command',
  )

  // 5. The parent-side tool: continue or stop a paused delegated child, so no
  //    prompt has to be written into the child to restart it.
  const toolDefinition = {
    name: TOOL,
    description:
      'Continue or stop a subagent whose model request failed and paused it. Continuing re-runs the same request inside the open turn with the subagent context intact, so it resumes where it stopped instead of restarting the task; stopping ends it so its failure arrives as the normal settlement notice.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        target: {
          type: 'string',
          description: 'Subagent name reported by list_agents, or its durable Session id.',
        },
        action: {
          type: 'string',
          enum: ['continue', 'stop'],
          description: 'continue (default) re-runs the paused request; stop ends the subagent and reports its failure.',
        },
      },
      required: ['target'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          target: { type: 'string' },
          action: { type: 'string' },
          outcome: { type: 'string' },
        },
        required: ['target', 'action', 'outcome'],
      },
      render: (_args, value) => [{ type: 'text', text: value.outcome }],
    },
    async execute(args, exec) {
      const caller = exec === undefined || exec === null ? undefined : exec.agent
      if (caller === undefined || caller === null) {
        return { target: '', action: 'continue', outcome: 'This tool needs a calling agent Session.' }
      }
      const target = typeof args.target === 'string' ? args.target.trim() : ''
      const action = args.action === 'stop' ? 'stop' : 'continue'
      if (target === '') {
        return { target, action, outcome: 'target is required: pass a subagent name from list_agents or its Session id.' }
      }
      const resolved = resolvePaused(target, caller)
      if (resolved.kind === 'error') return { target, action, outcome: resolved.outcome }
      if (action === 'stop') {
        resolved.paused.settle(false)
        return {
          target,
          action,
          outcome: `Stopped ${resolved.name}. Its failed turn now closes normally; expect the usual settlement notice.`,
        }
      }
      resolved.paused.continue()
      return {
        target,
        action,
        outcome: `Continuing ${resolved.name}: its failed request re-runs inside the same turn, with its context intact and no new prompt.`,
      }
    },
  }
  ctx.inject(['tools'], (toolCtx) => {
    try {
      toolCtx.effect(() => toolCtx.tools.register(toolDefinition), 'retry-now: subagent_retry tool')
    } catch (error) {
      toolCtx.logger.warn(`retry-now: ${TOOL} tool was not registered: ${String(error)}`)
    }
  })

  // 6. A paused Turn is released when the row unloads. Live streams are NOT
  //    stopped here: stopping one fabricates the RETRY_NOW failure below, and
  //    once the row's request-error listener is gone that failure becomes a
  //    terminal red turn error. Let the shipped loop finish or abort the
  //    in-flight request instead; a reload then keeps the same request alive.
  ctx.effect(() => () => {
    for (const paused of parks.values()) paused.settle(false)
    streams.clear()
    parks.clear()
    chains.clear()
  }, 'retry-now: release tracked work on unload')
}

/** Read one small JSON request body. */
function readRequestBody(request) {
  return new Promise((resolve, reject) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk) => {
      body += chunk
      if (body.length > 64 * 1024) {
        reject(new Error('request body too large'))
        request.destroy()
      }
    })
    request.on('end', () => resolve(body))
    request.on('error', reject)
  })
}
