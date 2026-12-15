// Host-half behaviour test for @local/dsh-retry-now.
//
// Runs the real `apply()` against a minimal fake Cordis context, so the parts a
// restart would otherwise only prove live are exercised here: which streams get
// wrapped, what the wrapper yields when the button stops it, the retry decision
// the agent loop reads, the paused-failure projection the banner reads, the
// delegated-child pause with its parent notice and timeout, the parent-side
// tool, and the durable markers it appends.
//
//   node test/host.test.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, inject, name } from '../index.js'

/**
 * A fake context with just the surfaces the row uses.
 * @param config - row config passed to `apply`.
 * @param services - optional `subagents` stand-in for tree naming.
 */
function harness(config, services = {}) {
  const listeners = new Map()
  const commands = []
  const projections = new Map()
  const disposers = []
  const tools = []
  const agents = new Map()
  const routes = []
  const ctx = {
    logger: { warn() {} },
    on(event, listener, options) {
      listeners.set(event, { listener, options })
      const dispose = () => listeners.delete(event)
      disposers.push(dispose)
      return dispose
    },
    effect(factory) {
      const result = factory()
      const dispose = typeof result === 'function' ? result : () => {}
      disposers.push(dispose)
      return dispose
    },
    get(service) {
      if (service === 'agents') return { get: (id) => agents.get(id) }
      if (service === 'tools') {
        return {
          register(definition) {
            tools.push(definition)
            return () => {}
          },
        }
      }
      if (service === 'subagents') return services.subagents
      return undefined
    },
    inject(dependencies, callback) {
      const child = Object.assign(Object.create(ctx), {
        tools: ctx.get('tools'),
        effect: ctx.effect,
        logger: ctx.logger,
      })
      if (dependencies.includes('tools')) callback(child)
      return { dispose() {} }
    },
    commands: {
      register(definition) {
        commands.push(definition)
        return () => {}
      },
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    sessionProjections: {
      register(definition) {
        projections.set(definition.key, definition)
        return () => {}
      },
    },
  }
  apply(ctx, config)
  return { ctx, listeners, commands, projections, disposers, tools, agents, routes }
}

/** A request signal the fake loop pretends to own. */
const signal = new AbortController().signal

/**
 * One fake Agent whose Session records what the plugin appends.
 * @param id - durable session id.
 * @param [options] - Session header, Agent status, and parent deliveries.
 */
function fakeAgent(id, options = {}) {
  const events = []
  const deliveries = []
  return {
    id,
    events,
    deliveries,
    status: options.status ?? 'idle',
    followup: (message) => deliveries.push({ mode: 'followup', message }),
    steer: (message) => deliveries.push({ mode: 'steer', message }),
    inject: (message) => deliveries.push({ mode: 'inject', message }),
    session: {
      id,
      header: options.header ?? {},
      append(type, data) {
        events.push({ type, data })
        return { seq: events.length - 1 }
      },
    },
  }
}

/**
 * A stream that delivers one chunk and then never settles, like a provider that
 * accepted the request and stopped answering.
 * @param state - receives `closed` when the plugin releases the request.
 * @param [stuckClose] - make `return()` hang as well, modelling an async
 *   generator that only processes `return()` after its pending read settles.
 */
function hangingStream(state, stuckClose = false) {
  return {
    [Symbol.asyncIterator]() {
      let pulled = 0
      return {
        next() {
          pulled += 1
          if (pulled === 1) return Promise.resolve({ done: false, value: { type: 'text-delta', index: 0, text: 'partial' } })
          return new Promise(() => {})
        },
        return() {
          state.closed = true
          return stuckClose ? new Promise(() => {}) : Promise.resolve({ done: true, value: undefined })
        },
      }
    },
  }
}

/** A finite stream used to prove the wrapper does not alter a healthy attempt. */
function finiteStream(chunks) {
  return {
    [Symbol.asyncIterator]() {
      let index = 0
      return {
        next() {
          if (index >= chunks.length) return Promise.resolve({ done: true, value: undefined })
          const value = chunks[index]
          index += 1
          return Promise.resolve({ done: false, value })
        },
        return() {
          return Promise.resolve({ done: true, value: undefined })
        },
      }
    },
  }
}

/** Collect everything one stream yields until it is done. */
async function drain(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

const { ctx, listeners, commands, projections, disposers, tools, agents } = harness({})

assert.equal(name, 'retry-now')
  assert.deepEqual(inject, ['commands', 'llm', 'sessionProjections', 'webServer'])
assert.deepEqual([...listeners.keys()].sort(), ['agent/request', 'agent/request-error', 'llm/stream'])
assert.equal(commands.length, 1, 'exactly one command registered')
assert.equal(commands[0].name, 'retry-now')
assert.equal(commands[0].recordInput, false)
assert.ok(projections.has('retryNow'), 'the banner projection is registered')
assert.equal(tools.length, 1, 'the parent-side tool is registered')
assert.equal(tools[0].name, 'subagent_retry')
assert.equal(
  listeners.get('agent/request-error').options.prepend,
  true,
  'the retry decision must not lose to a provider policy',
)

const agent = fakeAgent('session-a')
const other = fakeAgent('session-b')

// ── pass-through: streams the agent loop did not dispatch ────────────────────
const foreign = finiteStream([{ type: 'text-delta', index: 0, text: 'title' }])
const passed = listeners.get('llm/stream').listener({ sessionId: 'session-a', signal: undefined }, () => foreign)
assert.equal(passed, foreign, 'a title/compaction call keeps the shipped stream object')

const noSignal = finiteStream([{ type: 'text-delta', index: 0, text: 'x' }])
const unsignalled = listeners.get('llm/stream').listener({ sessionId: 'session-a' }, () => noSignal)
assert.equal(unsignalled, noSignal, 'a request without the loop signal is never wrapped')

// ── healthy attempt: the wrapper forwards every chunk unchanged ──────────────
listeners.get('agent/request').listener({ agent, turn: 1, step: 1, signal }, () => Promise.resolve({}))
const healthy = listeners
  .get('llm/stream')
  .listener(
    { sessionId: 'session-a', signal },
    () => finiteStream([{ type: 'text-delta', index: 0, text: 'a' }, { type: 'text-delta', index: 0, text: 'b' }]),
  )
assert.deepEqual(await drain(healthy), [
  { type: 'text-delta', index: 0, text: 'a' },
  { type: 'text-delta', index: 0, text: 'b' },
])

// ── the operation: stop the awaited request and report it ────────────────────
assert.equal(commands[0].handler({ agent: other }).kind, 'error', 'a Session with no awaited request says so')

const state = { closed: false }
listeners.get('agent/request').listener({ agent, turn: 1, step: 1, signal }, () => Promise.resolve({}))
const awaited = listeners.get('llm/stream').listener({ sessionId: 'session-a', signal }, () => hangingStream(state))

// The provider's first chunk still reaches the loop untouched.
const reader = awaited[Symbol.asyncIterator]()
assert.deepEqual(await reader.next(), {
  done: false,
  value: { type: 'text-delta', index: 0, text: 'partial' },
})

const outcome = commands[0].handler({ agent })
assert.equal(outcome.kind, 'success')
assert.match(outcome.text, /Retrying/)

// The stopped attempt ends with exactly one terminal failure chunk.
assert.deepEqual(await reader.next(), {
  done: false,
  value: {
    type: 'finish',
    reason: { kind: 'error', failure: { code: 'RETRY_NOW', message: 'Model request retried at the user request.' } },
  },
})
assert.deepEqual(await reader.next(), { done: true, value: undefined })
assert.equal(state.closed, true, 'the provider request is released, not left streaming')

// A second click on an already-stopped attempt has nothing to do.
assert.equal(commands[0].handler({ agent }).kind, 'error')

// ── the loop's decision: retry, with a durable marker per attempt ────────────
const requestError = listeners.get('agent/request-error').listener
const failure = { code: 'RETRY_NOW', message: 'Model request retried at the user request.' }
const delegate = () => Promise.resolve(undefined)

assert.deepEqual(await requestError({ agent, turn: 1, step: 1, provider: 'deepseek', failure }, delegate), {
  kind: 'retry',
})
assert.deepEqual(
  agent.events.map((event) => event.type),
  ['llm/retry', 'llm/retry-started'],
  'one retry chain start, recorded durably',
)
const firstRetry = agent.events[0].data
assert.equal(firstRetry.retry, 1)
assert.equal(firstRetry.turn, 1)
assert.equal(firstRetry.step, 1)
assert.equal(firstRetry.provider, 'deepseek')
assert.equal(firstRetry.mode, 'always')
assert.equal(firstRetry.policyKey, 'retry-now')
assert.equal(firstRetry.delayMs, 0)
assert.equal(firstRetry.failure.code, 'RETRY_NOW')
assert.equal(agent.events[1].data.retryId, firstRetry.retryId, 'the started marker continues the chain')

// The same step counts up inside one chain; a new step starts a new chain.
assert.deepEqual(await requestError({ agent, turn: 1, step: 1, provider: 'deepseek', failure }, delegate), {
  kind: 'retry',
})
assert.equal(agent.events[2].data.retry, 2)
assert.equal(agent.events[2].data.retryId, firstRetry.retryId)

assert.deepEqual(await requestError({ agent, turn: 1, step: 2, provider: 'deepseek', failure }, delegate), {
  kind: 'retry',
})
assert.equal(agent.events[4].data.retry, 1)
assert.notEqual(agent.events[4].data.retryId, firstRetry.retryId)

// ── the message projection the composer banner reads ────────────────────────
const unit = projections.get('retryNow')
assert.equal(unit.stateVersion, 1)
assert.deepEqual(unit.init(), { waiting: null })
const finishRecord = (reason) => [{ type: 'chunk', time: 1, chunk: { type: 'finish', reason } }]
const paused = unit.apply(
  { waiting: null },
  {
    type: 'assistant/attempt',
    data: { turn: 3, step: 2, stream: finishRecord({ kind: 'error', failure: { code: 'QUOTA', message: 'quota exhausted' } }) },
  },
)
assert.deepEqual(paused, { waiting: { turn: 3, step: 2, code: 'QUOTA', message: 'quota exhausted' } })
assert.equal(
  unit.apply({ waiting: null }, { type: 'assistant/attempt', data: { turn: 1, step: 1, stream: finishRecord({ kind: 'stop' }) } })
    .waiting,
  null,
  'a healthy attempt pauses nothing',
)
assert.equal(unit.apply(paused, { type: 'llm/retry', data: {} }).waiting, null, 'a retry retires the pause')
assert.equal(unit.apply(paused, { type: 'turn/end', data: {} }).waiting, null, 'a closed turn retires the pause')
assert.deepEqual(unit.wire.view({ waiting: null }), { waiting: null })
assert.deepEqual(unit.wire.view(paused), { waiting: { turn: 3, step: 2, code: 'QUOTA', message: 'quota exhausted' } })

// ── a real failure the shipped policy recovers is never parked ──────────────
let delegated = 0
const policyRetried = await requestError(
  {
    agent,
    turn: 2,
    step: 1,
    provider: 'deepseek',
    failure: { code: 'RATE_LIMIT', message: 'slow down' },
    signal: new AbortController().signal,
  },
  () => {
    delegated += 1
    return Promise.resolve({ kind: 'retry' })
  },
)
assert.equal(delegated, 1, 'the shipped policies still see real failures first')
assert.deepEqual(policyRetried, { kind: 'retry' }, 'a policy decision is passed through unchanged')

// ── a terminal failure pauses the turn instead of closing it ────────────────
const parkedAgent = fakeAgent('session-parked')
const parked = requestError(
  {
    agent: parkedAgent,
    turn: 1,
    step: 1,
    provider: 'deepseek',
    failure: { code: 'QUOTA', message: 'quota exhausted' },
    signal: new AbortController().signal,
  },
  () => Promise.resolve(undefined),
)
let parkedState = 'pending'
parked.then((value) => {
  parkedState = value === undefined ? 'closed' : value.kind
})
await new Promise((resolve) => setTimeout(resolve, 10))
assert.equal(parkedState, 'pending', 'the turn stays open while the human decides')
assert.deepEqual(await commands[0].handler({ agent: parkedAgent }), {
  kind: 'success',
  text: 'Continuing the failed model request now.',
})
assert.deepEqual(await parked, { kind: 'retry' }, 'the button continues the same step')
assert.deepEqual(parkedAgent.events.map((event) => event.type), ['llm/retry', 'llm/retry-started'])
assert.equal(parkedAgent.events[0].data.failure.code, 'QUOTA', 'the recorded retry names the real failure')
assert.equal(parkedAgent.events[0].data.retry, 1)

// ── stopping a paused turn closes it exactly as before ──────────────────────
const stoppedAgent = fakeAgent('session-stopped')
const stopController = new AbortController()
const stopping = requestError(
  {
    agent: stoppedAgent,
    turn: 1,
    step: 1,
    provider: 'deepseek',
    failure: { code: 'AUTH', message: 'no credential' },
    signal: stopController.signal,
  },
  () => Promise.resolve(undefined),
)
stopController.abort()
assert.equal(await stopping, undefined, 'the abort releases the pause with no retry')
assert.equal(stoppedAgent.events.length, 0, 'a cancelled turn records no retry marker')

// ── parking is a switch in the row config ──────────────────────────────────
const off = harness({ parkFailures: false })
const offAgent = fakeAgent('session-off')
assert.equal(
  await off.listeners.get('agent/request-error').listener(
    {
      agent: offAgent,
      turn: 1,
      step: 1,
      provider: 'deepseek',
      failure: { code: 'QUOTA', message: 'quota exhausted' },
      signal: new AbortController().signal,
    },
    () => Promise.resolve(undefined),
  ),
  undefined,
  'parkFailures: false closes the turn the shipped way',
)

// ── a provider that also withholds the release must not block the retry ─────
// This is the shipped failure this row exists for: the loop must learn the
// attempt failed even though the abandoned request cannot be settled yet.
const stuck = { closed: false }
listeners.get('agent/request').listener({ agent, turn: 1, step: 1, signal }, () => Promise.resolve({}))
const stuckStream = listeners
  .get('llm/stream')
  .listener({ sessionId: 'session-a', signal }, () => hangingStream(stuck, true))
const stuckReader = stuckStream[Symbol.asyncIterator]()
assert.deepEqual(await stuckReader.next(), {
  done: false,
  value: { type: 'text-delta', index: 0, text: 'partial' },
})
assert.equal(commands[0].handler({ agent }).kind, 'success')
const settled = await Promise.race([
  stuckReader.next(),
  new Promise((resolve) => setTimeout(() => resolve('timeout'), 1000)),
])
assert.deepEqual(settled, {
  done: false,
  value: { type: 'finish', reason: { kind: 'error', failure } },
}, 'the retry is released even while the provider request is still unwinding')
assert.equal(stuck.closed, true, 'the release was requested, just not awaited')

// ── two Sessions are tracked independently ──────────────────────────────────
const late = { closed: false }
listeners.get('agent/request').listener({ agent: other, turn: 2, step: 1, signal }, () => Promise.resolve({}))
const lateStream = listeners.get('llm/stream').listener({ sessionId: 'session-b', signal }, () => hangingStream(late))
const lateReader = lateStream[Symbol.asyncIterator]()
await lateReader.next()
assert.equal(commands[0].handler({ agent }).kind, 'error', 'stopping session-b leaves session-a alone')
assert.equal(commands[0].handler({ agent: other }).kind, 'success', 'session-b has its own awaited request')
assert.deepEqual(await lateReader.next(), {
  done: false,
  value: { type: 'finish', reason: { kind: 'error', failure } },
})

// ── a delegated failure pauses, tells its parent, and stays continuable ─────
const treeParent = fakeAgent('parent-1', { status: 'running' })
const treeChild = fakeAgent('child-1', { header: { parentSession: 'parent-1', origin: 'subagent' } })
agents.set(treeParent.id, treeParent)
agents.set(treeChild.id, treeChild)

const childPark = requestError(
  {
    agent: treeChild,
    turn: 1,
    step: 1,
    provider: 'deepseek',
    failure: { code: 'QUOTA', message: '额度已用尽' },
    signal: new AbortController().signal,
  },
  () => Promise.resolve(undefined),
)
await new Promise((resolve) => setTimeout(resolve, 10))
assert.equal(treeParent.deliveries.length, 1, 'the parent is told without waiting for a settlement')
const notice = treeParent.deliveries[0]
assert.equal(notice.mode, 'steer', 'a running parent receives it at its next step')
assert.equal(notice.message.source.kind, 'agent-message')
assert.equal(notice.message.source.senderSessionId, 'child-1')
const noticeText = notice.message.content.map((block) => block.text).join('')
assert.match(noticeText, /subagent_retry/, 'the notice names the tool that continues it')
assert.match(noticeText, /额度已用尽/, 'the notice carries the real failure')
assert.match(noticeText, /action": "stop"/, 'the notice offers the stop action too')

// The parent-side tool continues the same request in place.
const continued = await tools[0].execute({ target: 'child-1' }, { agent: treeParent })
assert.equal(continued.action, 'continue')
assert.match(continued.outcome, /Continuing/)
assert.deepEqual(await childPark, { kind: 'retry' })
assert.deepEqual(treeChild.events.map((event) => event.type), ['llm/retry', 'llm/retry-started'])

// Only the direct parent can act on it.
const stranger = fakeAgent('stranger')
const refusedByStranger = await tools[0].execute({ target: 'child-1' }, { agent: stranger })
assert.match(refusedByStranger.outcome, /No paused subagent named "child-1"/)
assert.match(refusedByStranger.outcome, /direct child/)

// The stop action releases the pause and lets the failure report normally.
const stoppedChild = fakeAgent('child-2', { header: { parentSession: 'parent-1', origin: 'subagent' } })
agents.set(stoppedChild.id, stoppedChild)
const stoppedPark = requestError(
  {
    agent: stoppedChild,
    turn: 1,
    step: 1,
    provider: 'deepseek',
    failure: { code: 'AUTH', message: 'no credential' },
    signal: new AbortController().signal,
  },
  () => Promise.resolve(undefined),
)
await new Promise((resolve) => setTimeout(resolve, 10))
const stoppedOutcome = await tools[0].execute({ target: 'child-2', action: 'stop' }, { agent: treeParent })
assert.match(stoppedOutcome.outcome, /Stopped/)
assert.equal(await stoppedPark, undefined, 'a stopped child closes its turn')
assert.equal(stoppedChild.events.length, 0, 'a stop records no retry marker')

// ── a delegated failure with no live parent closes the shipped way ──────────
const orphan = fakeAgent('child-3', { header: { parentSession: 'gone', origin: 'subagent' } })
assert.equal(
  await requestError(
    {
      agent: orphan,
      turn: 1,
      step: 1,
      provider: 'deepseek',
      failure: { code: 'QUOTA', message: 'q' },
      signal: new AbortController().signal,
    },
    () => Promise.resolve(undefined),
  ),
  undefined,
  'nobody can continue it, so it must not be held open',
)

// ── the pause expires when the parent never answers ────────────────────────
const ttlHarness = harness({ subagentPauseMs: 20 })
const ttlParent = fakeAgent('parent-ttl')
const ttlChild = fakeAgent('child-ttl', { header: { parentSession: 'parent-ttl', origin: 'subagent' } })
ttlHarness.agents.set(ttlParent.id, ttlParent)
ttlHarness.agents.set(ttlChild.id, ttlChild)
const expiring = ttlHarness.listeners.get('agent/request-error').listener(
  {
    agent: ttlChild,
    turn: 1,
    step: 1,
    provider: 'deepseek',
    failure: { code: 'QUOTA', message: 'q' },
    signal: new AbortController().signal,
  },
  () => Promise.resolve(undefined),
)
assert.equal(await expiring, undefined, 'an unanswered pause closes the turn')
assert.equal(ttlHarness.agents.get('parent-ttl').deliveries.length, 1, 'the parent still got the notice first')

// ── the parent is woken by the notice when it is idle ──────────────────────
const idleHarness = harness({})
const idleParent = fakeAgent('parent-idle', { status: 'idle' })
const idleChild = fakeAgent('child-idle', { header: { parentSession: 'parent-idle', origin: 'subagent' } })
idleHarness.agents.set(idleParent.id, idleParent)
idleHarness.agents.set(idleChild.id, idleChild)
const idlePark = idleHarness.listeners.get('agent/request-error').listener(
  {
    agent: idleChild,
    turn: 1,
    step: 1,
    provider: 'deepseek',
    failure: { code: 'SERVER', message: 'upstream 503' },
    signal: new AbortController().signal,
  },
  () => Promise.resolve(undefined),
)
await new Promise((resolve) => setTimeout(resolve, 10))
assert.equal(idleParent.deliveries[0].mode, 'followup', 'an idle parent is woken')
await idleHarness.tools[0].execute({ target: 'child-idle', action: 'stop' }, { agent: idleParent })
assert.equal(await idlePark, undefined)

// ── the tool resolves the model-facing name when the tree provides one ─────
const namedHarness = harness(
  {},
  { subagents: { namesOf: (agent) => ({ self: agent.id === 'child-named' ? 'reviewer' : 'lead' }) } },
)
const namedParent = fakeAgent('parent-named')
const namedChild = fakeAgent('child-named', { header: { parentSession: 'parent-named', origin: 'subagent' } })
namedHarness.agents.set(namedParent.id, namedParent)
namedHarness.agents.set(namedChild.id, namedChild)
const namedPark = namedHarness.listeners.get('agent/request-error').listener(
  {
    agent: namedChild,
    turn: 2,
    step: 1,
    provider: 'deepseek',
    failure: { code: 'TIMEOUT', message: 'idle budget expired' },
    signal: new AbortController().signal,
  },
  () => Promise.resolve(undefined),
)
await new Promise((resolve) => setTimeout(resolve, 10))
assert.match(namedParent.deliveries[0].message.content.map((block) => block.text).join(''), /"reviewer"/)
const byName = await namedHarness.tools[0].execute({ target: 'reviewer' }, { agent: namedParent })
assert.match(byName.outcome, /Continuing reviewer/)
assert.deepEqual(await namedPark, { kind: 'retry' })

// ── per-Session auto retry waits, then re-runs the same request ─────────────
const autoHome = fs.mkdtempSync(path.join(os.tmpdir(), 'retry-now-auto-'))
fs.writeFileSync(path.join(autoHome, 'retry-now.json'), JSON.stringify({
  version: 1,
  sessions: { 'session-auto': { enabled: true, delayMs: 1000 } },
}))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = autoHome
const autoHarness = harness({})
const autoAgent = fakeAgent('session-auto')
const autoStarted = Date.now()
const autoResult = await autoHarness.listeners.get('agent/request-error').listener(
  {
    agent: autoAgent,
    turn: 3,
    step: 1,
    provider: 'deepseek',
    failure: { code: 'QUOTA', message: 'quota exhausted' },
    signal: new AbortController().signal,
  },
  () => Promise.resolve(undefined),
)
assert.deepEqual(autoResult, { kind: 'retry' }, 'an enabled Session retries automatically')
assert.ok(Date.now() - autoStarted >= 1000, 'the configured wait interval elapsed first')
assert.equal(autoAgent.events.find((event) => event.type === 'llm/retry')?.data.delayMs, 1000)
if (previousHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = previousHome

// ── unload stops whatever is still awaited and releases any paused turn ─────
const unloadAgent = fakeAgent('session-unload')
const unloading = requestError(
  {
    agent: unloadAgent,
    turn: 1,
    step: 1,
    provider: 'deepseek',
    failure: { code: 'QUOTA', message: 'quota exhausted' },
    signal: new AbortController().signal,
  },
  () => Promise.resolve(undefined),
)
await new Promise((resolve) => setTimeout(resolve, 5))
for (const dispose of [...disposers].reverse()) dispose()
assert.equal(await unloading, undefined, 'unload releases a paused turn instead of stranding it')
assert.equal(
  listeners.has('llm/stream'),
  false,
  'every listener the row registered is gone after unload',
)

console.log('host test OK')
