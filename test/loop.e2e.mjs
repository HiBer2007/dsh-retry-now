// Integration test for @local/dsh-retry-now against the SHIPPED Harness.
//
// Unlike `host.test.mjs` (one fake context), this mounts the real agent loop,
// LLM runtime, session store, tool registry, prompt assembly, session
// projections and command registry, registers a scripted provider, and drives
// the real `/retry-now` command — the exact line the composer button runs.
//
// It proves three things end to end:
//   1. a silent-but-open request is aborted and re-run in the same step/turn;
//   2. a terminal request failure PAUSES the turn instead of closing it, the
//      banner projection reports it, and `/retry-now` continues the same step;
//   3. stopping a paused turn closes it exactly as the shipped loop would.
//
//   node test/loop.e2e.mjs
//   node test/loop.e2e.mjs --asar "C:\...\resources\app.asar"
//
// The packages are extracted once into the OS temp directory. Point
// DSH_RETRY_NOW_MODULES at an existing `.../dsh/node_modules` directory to skip
// extraction (a source checkout or an earlier run).
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { extract } from './asar-reader.mjs'
import { apply as retryNow } from '../index.js'

const log = (...args) => console.error('[e2e]', ...args)

/** Default location of the Desktop application archive. */
const DEFAULT_ASAR = path.join(
  process.env['LOCALAPPDATA'] ?? '',
  'Programs',
  'DeepSeek Harness',
  'resources',
  'app.asar',
)

/** Prefixes the harness needs: the Harness packages plus the one bare dependency they import. */
const PREFIXES = ['dsh/node_modules/@deepseek-ai', 'dsh/node_modules/zod', 'dsh/package.json']

/**
 * Identify one archive build, so a DSH update invalidates the extracted cache.
 * @param archive - absolute path to the `.asar` file.
 * @returns size and modification time as one comparable string.
 */
function archiveStamp(archive) {
  const info = statSync(archive)
  return `${info.size}:${Math.trunc(info.mtimeMs)}`
}

/**
 * Resolve (extracting once per archive build) the directory that holds the shipped packages.
 * @returns the `.../dsh/node_modules` directory.
 */
function resolveModules() {
  const preset = process.env['DSH_RETRY_NOW_MODULES']
  if (preset !== undefined && preset !== '') {
    if (!existsSync(path.join(preset, '@deepseek-ai', 'dsh-agent-loop'))) {
      throw new Error(`DSH_RETRY_NOW_MODULES has no @deepseek-ai/dsh-agent-loop: ${preset}`)
    }
    return preset
  }
  const flag = process.argv.indexOf('--asar')
  const archive = flag >= 0 ? process.argv[flag + 1] : DEFAULT_ASAR
  if (!existsSync(archive)) throw new Error(`no Harness archive at ${archive}; pass --asar <path>`)
  const cache = path.join(tmpdir(), 'dsh-retry-now-e2e')
  const modules = path.join(cache, 'dsh', 'node_modules')
  const stampFile = path.join(cache, 'asar-stamp.txt')
  const stamp = archiveStamp(archive)
  const cached =
    existsSync(path.join(modules, '@deepseek-ai', 'dsh-agent-loop')) &&
    existsSync(stampFile) &&
    readFileSync(stampFile, 'utf8').trim() === stamp
  if (!cached) {
    rmSync(cache, { recursive: true, force: true })
    log('extracting Harness packages from', archive)
    const written = extract(archive, cache, PREFIXES)
    writeFileSync(stampFile, `${stamp}\n`)
    log('extracted', written, 'files into', cache)
  }
  const manifest = path.join(cache, 'dsh', 'package.json')
  if (existsSync(manifest)) {
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
    log('testing against', `${pkg.name}@${pkg.version}`)
  }
  return modules
}

const modules = resolveModules()
const libOf = (pkg) => pathToFileURL(path.join(modules, '@deepseek-ai', pkg, 'lib', 'index.js')).href

const { Context } = await import(libOf('cordis'))
const { default: LlmRuntime, LlmAdapter, createUserMessage } = await import(libOf('dsh-llm'))
const { default: SessionStore } = await import(libOf('dsh-session'))
const { default: SessionProjectionRegistry } = await import(libOf('dsh-session-projection'))
const { default: AgentRegistry } = await import(libOf('dsh-agent'))
const { default: SystemPrompt } = await import(libOf('dsh-system-prompt'))
const { default: ToolRuntime } = await import(libOf('dsh-tools'))
// rc.5 moved tool execution behind a selected executor: the agent loop now
// refuses to start a step until one is loaded, so the composition must include it.
const nativeExecutor = await import(libOf('dsh-tool-executor-native'))
const { default: AgentLoop } = await import(libOf('dsh-agent-loop'))
const { default: CommandRuntime } = await import(libOf('dsh-commands'))

/**
 * Race one wait against a deadline so a broken composition fails instead of hanging.
 * @param promise - the operation to bound.
 * @param ms - deadline in milliseconds.
 * @param label - what is being awaited, for the failure message.
 * @returns the operation's value.
 */
async function within(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout waiting for ${label}`)), ms)),
  ])
}

/** Resolve after `ms`, long enough for the loop to react. */
const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Provider adapter whose endings this test scripts by hand: one attempt per
 * stream, one immediate token, then whatever `fail`, `finish` or `lateChunk`
 * puts into the silence.
 */
class ScriptedAdapter extends LlmAdapter {
  attempts = []

  providerInfo(provider) {
    return { id: provider, name: provider }
  }

  resolveModel(provider, model) {
    return Promise.resolve({ provider, id: model, name: model, contextWindow: 100000 })
  }

  stream(options) {
    const attempt = {
      sessionId: options.sessionId,
      cancelled: false,
      requested: Promise.withResolvers(),
      pending: Promise.withResolvers(),
    }
    this.attempts.push(attempt)
    return {
      [Symbol.asyncIterator]: () => {
        let pulled = 0
        let ended = false
        return {
          next: () => {
            if (ended) return Promise.resolve({ done: true, value: undefined })
            pulled += 1
            attempt.requested.resolve()
            if (pulled === 1) {
              return Promise.resolve({ done: false, value: { type: 'text-delta', index: 0, text: 'thinking' } })
            }
            return attempt.pending.promise.then((result) => {
              ended = true
              return result
            })
          },
          return: () => {
            attempt.cancelled = true
            return Promise.resolve({ done: true, value: undefined })
          },
        }
      },
    }
  }

  /** Attempts of one Session, in dispatch order. */
  forSession(sessionId) {
    return this.attempts.filter((attempt) => attempt.sessionId === sessionId)
  }

  /** Wait until one Session has dispatched `count` attempts. */
  async waitFor(sessionId, count) {
    await within(
      (async () => {
        while (this.forSession(sessionId).length < count) await tick(5)
      })(),
      5000,
      `${count} attempts on ${sessionId}`,
    )
    return this.forSession(sessionId)[count - 1]
  }

  /** End an attempt with a terminal failure, the way a rejected request arrives. */
  fail(attempt, code, message) {
    attempt.pending.resolve({
      done: false,
      value: { type: 'finish', reason: { kind: 'error', failure: { code, message } } },
    })
  }

  /** End an attempt normally. */
  finish(attempt) {
    attempt.pending.resolve({ done: false, value: { type: 'finish', reason: { kind: 'stop' } } })
  }

  /** Deliver one late chunk into a stalled read, the way a slow provider finally answers. */
  lateChunk(attempt, chunk) {
    attempt.pending.resolve({ done: false, value: chunk })
  }
}

const adapter = new ScriptedAdapter()
const app = new Context()
const mounted = [
  ['llm', LlmRuntime],
  ['sessions', SessionStore],
  ['sessionProjections', SessionProjectionRegistry],
  ['agents', AgentRegistry],
  ['systemPrompt', SystemPrompt],
  ['tools', ToolRuntime],
  ['tool-executor', { apply: nativeExecutor.apply, inject: nativeExecutor.inject }],
  ['commands', CommandRuntime],
  ['agentLoop', AgentLoop],
  ['fake-adapter', () => void app.llm.registerAdapter(['fake'], adapter)],
  ['retry-now', () => retryNow(app, {})],
]
for (const [label, plugin] of mounted) {
  try {
    await app.plugin(plugin)
  } catch (error) {
    log('FAILED to mount', label, error)
    process.exit(1)
  }
}
log('mounted:', mounted.map(([label]) => label).join(', '))

/** Per-Session event log, exactly what a client folds. */
const bySession = new Map()
const seen = (sessionId) => bySession.get(sessionId) ?? []
app.on('session/event', (session, event) => {
  const list = bySession.get(session.id) ?? []
  list.push(event)
  bySession.set(session.id, list)
})

/** Wait until one Session logs an event of `type`. */
async function waitForEvent(sessionId, type, label) {
  await within(
    (async () => {
      while (!seen(sessionId).some((event) => event.type === type)) await tick(5)
    })(),
    5000,
    label,
  )
  return seen(sessionId).filter((event) => event.type === type)
}

const command = new AbortController()

/** Create one agent with its first prompt already queued. */
async function startAgent(sessionId) {
  const handle = await app.agents.create({
    sessionId,
    agentOptions: { provider: 'fake', model: 'scripted' },
    meta: { cwd: process.cwd() },
  })
  const agent = app.agents.get(sessionId)
  assert.ok(agent !== undefined, `agent ${sessionId} published`)
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }))
  return { handle, agent }
}

// ── scenario 1: a silent open request is retried in place ───────────────────
{
  const sessionId = 'e2e-silent'
  const { handle, agent } = await startAgent(sessionId)
  const first = await adapter.waitFor(sessionId, 1)
  log('1. attempt 1 dispatched and stalled')

  const outcome = await app.commands.execute(agent, '/retry-now', [], command.signal)
  assert.equal(outcome.result.kind, 'success')
  const second = await adapter.waitFor(sessionId, 2)
  log('1. attempt 2 dispatched')

  adapter.lateChunk(first, { type: 'text-delta', index: 0, text: 'late' })
  await tick()
  assert.equal(first.cancelled, true, 'the abandoned provider request is released')

  const events = seen(sessionId)
  assert.equal(events.filter((event) => event.type === 'llm/retry').length, 1)
  assert.equal(events.filter((event) => event.type === 'user/message').length, 1, 'a retry adds no user message')
  assert.equal(events.filter((event) => event.type === 'turn/start').length, 1, 'still one turn')
  assert.equal(events.filter((event) => event.type === 'step/start').length, 1, 'still one step')

  adapter.finish(second)
  const ended = await waitForEvent(sessionId, 'turn/end', 'scenario 1 turn end')
  assert.equal(ended[0].data.reason.kind, 'completed')
  await handle.dispose()
}

// ── scenario 2: a terminal failure pauses the turn, and continue resumes it ─
{
  const sessionId = 'e2e-paused'
  const { handle, agent } = await startAgent(sessionId)
  const first = await adapter.waitFor(sessionId, 1)
  log('2. attempt 1 dispatched; failing it with QUOTA')

  adapter.fail(first, 'QUOTA', '当前请求的额度已用尽')
  await tick(120)

  // The turn is still open, and the projection reports the pause.
  const beforeResume = seen(sessionId)
  assert.equal(beforeResume.filter((event) => event.type === 'turn/end').length, 0, 'the failed turn stays open')
  assert.equal(beforeResume.filter((event) => event.type === 'step/end').length, 0, 'the failed step stays open')
  assert.equal(agent.status, 'running', 'the Session still reads as running')
  const projected = app.sessionProjections.stateOf(agent.session, 'retryNow')
  log('2. projection while paused:', JSON.stringify(projected))
  assert.deepEqual(projected.waiting, { turn: 1, step: 1, code: 'QUOTA', message: '当前请求的额度已用尽' })

  // The wire value is what the browser's useProjection actually receives.
  const wire = app.sessionProjections.snapshot(agent.session, ['retryNow'])
  log('2. wire view while paused:', JSON.stringify(wire.values.retryNow))
  assert.deepEqual(wire.values.retryNow, {
    waiting: { turn: 1, step: 1, code: 'QUOTA', message: '当前请求的额度已用尽' },
  })

  const outcome = await app.commands.execute(agent, '/retry-now', [], command.signal)
  log('2. command:', JSON.stringify(outcome.result))
  assert.equal(outcome.result.kind, 'success')
  assert.match(outcome.result.text, /Continuing/)
  await adapter.waitFor(sessionId, 2)
  log('2. attempt 2 dispatched inside the same turn')

  const afterResume = seen(sessionId)
  const retries = afterResume.filter((event) => event.type === 'llm/retry')
  assert.equal(retries.length, 1, 'the continue is recorded as a retry')
  assert.equal(retries[0].data.retry, 1)
  assert.equal(retries[0].data.failure.code, 'QUOTA')
  assert.equal(afterResume.filter((event) => event.type === 'turn/start').length, 1, 'still one turn')
  assert.equal(afterResume.filter((event) => event.type === 'step/start').length, 1, 'still one step')
  assert.equal(afterResume.filter((event) => event.type === 'user/message').length, 1, 'no user message inserted')
  assert.equal(app.sessionProjections.stateOf(agent.session, 'retryNow').waiting, null, 'the banner retires')
  assert.equal(
    app.sessionProjections.snapshot(agent.session, ['retryNow']).values.retryNow.waiting,
    null,
    'the wire view retires too',
  )

  adapter.finish(adapter.forSession(sessionId)[1])
  const ended = await waitForEvent(sessionId, 'turn/end', 'scenario 2 turn end')
  assert.equal(ended[0].data.reason.kind, 'completed', 'the continued turn finishes normally')
  assert.equal(seen(sessionId).filter((event) => event.type === 'assistant/message').length, 1)
  await handle.dispose()
}

// ── scenario 3: stopping a paused turn closes it the shipped way ────────────
{
  const sessionId = 'e2e-stopped'
  const { handle, agent } = await startAgent(sessionId)
  const first = await adapter.waitFor(sessionId, 1)
  adapter.fail(first, 'AUTH', 'the credential was rejected')
  await tick(120)
  assert.equal(seen(sessionId).filter((event) => event.type === 'turn/end').length, 0, 'paused, not closed')
  assert.equal(app.sessionProjections.stateOf(agent.session, 'retryNow').waiting.code, 'AUTH')

  agent.cancel({ kind: 'user' }, { keepInbox: true })
  const ended = await waitForEvent(sessionId, 'turn/end', 'scenario 3 turn end')
  log('3. turn/end:', JSON.stringify(ended[0].data.reason))
  assert.equal(ended[0].data.reason.kind, 'aborted', 'the stop closes the turn')
  assert.equal(seen(sessionId).filter((event) => event.type === 'llm/retry').length, 0, 'a stop records no retry')
  await handle.dispose()
}

// ── scenario 4: a delegated child pauses, tells its parent, and the tool resumes ─
{
  const parentId = 'e2e-parent'
  const childId = 'e2e-delegated-child'

  const parentHandle = await app.agents.create({
    sessionId: parentId,
    agentOptions: { provider: 'fake', model: 'scripted' },
    meta: { cwd: process.cwd() },
  })
  const parent = app.agents.get(parentId)
  assert.ok(parent !== undefined, 'parent published')

  const childHandle = await app.agents.create({
    sessionId: childId,
    agentOptions: { provider: 'fake', model: 'scripted' },
    meta: { cwd: process.cwd(), parentSession: parentId, origin: 'subagent', isSeeded: false, delegationDepth: 1 },
  })
  const child = app.agents.get(childId)
  assert.ok(child !== undefined, 'delegated child published')
  child.followup(createUserMessage({ content: [{ type: 'text', text: 'do the delegated work' }], source: { kind: 'user' } }))

  const first = await adapter.waitFor(childId, 1)
  log('4. delegated child attempt 1 dispatched; failing it with QUOTA')
  adapter.fail(first, 'QUOTA', '当前请求的额度已用尽')
  await tick(150)

  // The child did not close its turn, and the parent learned about it at once.
  assert.equal(seen(childId).filter((event) => event.type === 'turn/end').length, 0, 'the child turn stays open')
  const notices = seen(parentId).filter(
    (event) => event.type === 'user/message' && event.data?.source?.kind === 'agent-message',
  )
  assert.equal(notices.length, 1, 'the parent receives one relayed notice')
  const noticeText = notices[0].data.content.map((block) => (block.type === 'text' ? block.text : '')).join('')
  log('4. notice:', noticeText.slice(0, 160))
  assert.match(noticeText, /subagent_retry/)
  assert.equal(notices[0].data.source.senderSessionId, childId)

  // An idle parent is woken by the notice: its own turn is now running.
  const parentAttempt = await adapter.waitFor(parentId, 1)
  log('4. the notice woke the parent into its own turn')

  // The parent continues the child through the tool, not through a prompt.
  const tool = app.tools.get('subagent_retry')
  assert.ok(tool !== undefined, 'the subagent_retry tool is registered')
  const outcome = await tool.execute({ target: childId }, { agent: parent, signal: command.signal })
  log('4. tool:', JSON.stringify(outcome))
  assert.equal(outcome.action, 'continue')
  assert.match(outcome.outcome, /Continuing/)

  await adapter.waitFor(childId, 2)
  const childEvents = seen(childId)
  assert.equal(childEvents.filter((event) => event.type === 'turn/start').length, 1, 'still one child turn')
  assert.equal(childEvents.filter((event) => event.type === 'step/start').length, 1, 'still one child step')
  assert.equal(childEvents.filter((event) => event.type === 'user/message').length, 1, 'no prompt entered the child')
  const retries = childEvents.filter((event) => event.type === 'llm/retry')
  assert.equal(retries.length, 1)
  assert.equal(retries[0].data.failure.code, 'QUOTA')

  adapter.finish(adapter.forSession(childId)[1])
  const childEnd = await waitForEvent(childId, 'turn/end', 'delegated child turn end')
  assert.equal(childEnd[0].data.reason.kind, 'completed', 'the continued child finishes normally')

  adapter.finish(parentAttempt)
  await waitForEvent(parentId, 'turn/end', 'parent turn end')
  await childHandle.dispose()
  await parentHandle.dispose()
}

log('RESULT: PASS')
process.exit(0)
