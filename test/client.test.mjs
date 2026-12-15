// Browser-half behaviour test for @local/dsh-retry-now.
//
// No browser is available here, so this runs the REAL `client.js` bundle through
// a minimal module table and a micro React: it proves the factory registers, the
// slot wiring (name/id/order/locale), the "only while running" gate, and that a
// click runs exactly `/retry-now` through the shipped commands Remote and shows
// a refusal in the button's own state. Visual appearance still has to be seen in
// the running page.
//
//   node test/client.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))

// ── micro React: element factory, hook slots, re-render on state change ─────
let rendering = null

const React = {
  createElement: (type, props, ...children) => ({
    type,
    props: { ...(props ?? {}), children: children.length === 1 ? children[0] : children },
  }),
  memo: (component) => component,
  useState(initial) {
    if (rendering === null) throw new Error('useState outside a render')
    const owner = rendering
    const index = owner.cursor++
    if (!(index in owner.hooks)) owner.hooks[index] = typeof initial === 'function' ? initial() : initial
    return [
      owner.hooks[index],
      (next) => {
        const value = typeof next === 'function' ? next(owner.hooks[index]) : next
        if (Object.is(value, owner.hooks[index])) return
        owner.hooks[index] = value
        owner.schedule()
      },
    ]
  },
  useEffect(effect, deps) {
    if (rendering === null) throw new Error('useEffect outside a render')
    const index = rendering.cursor++
    const key = 'effect:' + index
    const previous = rendering.deps[key]
    const changed = previous === undefined || deps === undefined || deps.some((dep, at) => !Object.is(dep, previous[at]))
    rendering.deps[key] = deps
    if (!changed) return
    rendering.effects.push(effect)
  },
}

/**
 * Mount one component with the shim above and return a handle on its latest
 * element, enough for a test to click and await the resulting re-render.
 * @param component - the component function.
 * @param props - its props.
 */
function mount(component, props) {
  const instance = {
    cursor: 0,
    hooks: [],
    deps: {},
    effects: [],
    cleanups: [],
    element: null,
    scheduled: false,
    props,
  }
  const render = () => {
    instance.scheduled = false
    instance.cursor = 0
    instance.effects = []
    for (const cleanup of instance.cleanups.splice(0)) cleanup()
    rendering = instance
    try {
      instance.element = component(instance.props)
    } finally {
      rendering = null
    }
    for (const effect of instance.effects) {
      const cleanup = effect()
      if (typeof cleanup === 'function') instance.cleanups.push(cleanup)
    }
    instance.effects = []
  }
  instance.schedule = () => {
    if (instance.scheduled) return
    instance.scheduled = true
    queueMicrotask(render)
  }
  render()
  return {
    get element() {
      return instance.element
    },
    async settle() {
      for (let tick = 0; tick < 20; tick += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0))
        if (!instance.scheduled) break
      }
    },
  }
}

// ── load the shipped browser bundle through the module table ────────────────
const source = readFileSync(path.join(here, '..', 'client.js'), 'utf8')
let registration
const window = {
  __ModuleLoader__: {
    load(entry) {
      registration = entry
    },
  },
}
new Function('window', source)(window)
assert.ok(registration !== undefined, 'client.js registers one module')
assert.equal(registration.id, '@local/dsh-retry-now')

const bundle = registration.factory((request) => {
  if (request === 'react') return React
  throw new Error(`unexpected module request: ${request}`)
})

assert.deepEqual(bundle.inject, ['slots', 'locale', 'remote', 'remote.commands'])

// ── fake client services ────────────────────────────────────────────────────
const dictionaries = {}
const registrations = []
const calls = []
const inspectProviders = []
const inspectRegistry = {
  register(provider) {
    inspectProviders.push(provider)
    return () => {}
  },
}
const locale = {
  register(ns, dicts) {
    dictionaries[ns] = dicts
    return () => {}
  },
  bind: (ns) => (key, params) => {
    const entry = dictionaries[ns]?.zh?.[key] ?? dictionaries[ns]?.en?.[key] ?? key
    return params === undefined ? entry : entry.replace(/\{(\w+)\}/g, (_, name) => String(params[name]))
  },
}
const ctx = {
  effect: (factory) => {
    const dispose = factory()
    return () => dispose?.()
  },
  slots: {
    inject: (_name, callback) => callback(),
    register: (options, component) => {
      registrations.push({ options, component })
      return () => {}
    },
    entries: (name) => registrations.filter((row) => row.options.name === name).map((row) => ({ options: row.options })),
  },
  get: (service) => (service === 'slots' ? ctx.slots : undefined),
  inject: (services, callback) => {
    if (services.includes('cordisInspect')) callback({ effect: ctx.effect, cordisInspect: inspectRegistry })
    return { dispose() {} }
  },
  locale,
  remote: {
    commands: {
      async execute(sessionId, line, attachments) {
        calls.push({ sessionId, line, attachments })
        return { commandId: 'cmd-1', result: { kind: 'success', text: 'Retrying the model request now.' } }
      },
    },
  },
}

bundle.apply(ctx)

// ── slot wiring: toolbar button, paused-turn banner, auto-retry switch ─────
assert.equal(registrations.length, 3, 'three slot entries')
const entry = registrations.find((candidate) => candidate.options.name === 'conversation.input.right')
const bannerEntry = registrations.find((candidate) => candidate.options.name === 'conversation.input.dock')
const autoEntry = registrations.find((candidate) => candidate.options.name === 'conversation.session.header.actions')
assert.ok(entry !== undefined, 'toolbar button registered')
assert.ok(bannerEntry !== undefined, 'paused-turn banner registered')
assert.ok(autoEntry !== undefined, 'auto-retry switch registered')
assert.equal(entry.options.id, 'retry-now')
assert.equal(entry.options.order, 1100)
assert.equal(entry.options.locale, 'retryNow')
assert.equal(bannerEntry.options.id, 'retry-now-banner')
assert.equal(bannerEntry.options.locale, 'retryNow')
assert.equal(autoEntry.options.id, 'retry-now-auto')
assert.equal(autoEntry.options.locale, 'retryNow')
assert.ok(dictionaries.retryNow.zh['button.label'].length > 0)
assert.ok(dictionaries.retryNow.en['button.label'].length > 0)
assert.ok(dictionaries.retryNow.zh['banner.action'].length > 0)
assert.ok(dictionaries.retryNow.en['banner.action'].length > 0)

const renderButton = (running) =>
  mount(entry.component, {
    sessionId: 'session-x',
    useSession: (selector) => selector({ running }),
    t: locale.bind('retryNow'),
  })

// ── only while the Session is running ──────────────────────────────────────
assert.equal(renderButton(false).element, null, 'an idle composer keeps no button')

const running = renderButton(true)
assert.equal(running.element.type, 'button')
assert.equal(running.element.props['data-testid'], 'retry-now-button')
assert.equal(running.element.props['aria-label'], '立即重试模型请求')
assert.equal(running.element.props['data-failed'], 'false')
assert.match(running.element.props.title, /立即重试/)

// ── a click runs the command the Host half registers ───────────────────────
running.element.props.onClick()
await running.settle()
assert.deepEqual(calls, [{ sessionId: 'session-x', line: '/retry-now', attachments: [] }])
assert.equal(running.element.props['data-failed'], 'false', 'an accepted retry leaves the button clean')

// ── a refused retry surfaces on the button instead of failing silently ─────
const failure = 'No model request is waiting right now.'
ctx.remote.commands.execute = async (sessionId, line, attachments) => {
  calls.push({ sessionId, line, attachments })
  return { commandId: 'cmd-2', result: { kind: 'error', text: failure } }
}
const refused = renderButton(true)
refused.element.props.onClick()
await refused.settle()
assert.equal(refused.element.props['data-failed'], 'true')
assert.match(refused.element.props.title, /重试没有生效/)
assert.match(refused.element.props.title, /No model request is waiting/)

// ── a transport failure is reported the same way ───────────────────────────
ctx.remote.commands.execute = async () => {
  throw new Error('commands remote unavailable')
}
const broken = renderButton(true)
broken.element.props.onClick()
await broken.settle()
assert.equal(broken.element.props['data-failed'], 'true')
assert.match(broken.element.props.title, /commands remote unavailable/)

// ── the paused-turn banner: reads the projection, continues the request ────
const renderBanner = (waiting) =>
  mount(bannerEntry.component, {
    sessionId: 'session-x',
    useProjection: (_key, selector) => selector({ waiting }),
    t: locale.bind('retryNow'),
  })

assert.equal(renderBanner(null).element, null, 'no banner while nothing is paused')

const paused = renderBanner({ turn: 1, step: 1, code: 'QUOTA', message: 'provider says: quota exceeded' })
assert.equal(paused.element.type, 'div')
assert.equal(paused.element.props['data-testid'], 'retry-now-banner')
assert.equal(paused.element.props['data-failed'], 'false')
const copy = paused.element.props.children[1]
assert.equal(copy.props.children[0].props.children, '本轮运行失败')
assert.equal(copy.props.children[1].props.children, '当前请求的额度已用尽', 'QUOTA reads like the shipped row')
assert.equal(paused.element.props.children[2].props.children, 'QUOTA')
const action = paused.element.props.children[3]
assert.equal(action.type, 'button')
assert.equal(action.props.children, '继续请求')

// An unrecognized code falls back to the provider's own text.
const otherPause = renderBanner({ turn: 1, step: 1, code: 'SERVER', message: 'upstream 503' })
assert.equal(otherPause.element.props.children[1].props.children[1].props.children, 'upstream 503')

calls.length = 0
ctx.remote.commands.execute = async (sessionId, line, attachments) => {
  calls.push({ sessionId, line, attachments })
  return { commandId: 'cmd-3', result: { kind: 'success', text: 'Continuing the failed model request now.' } }
}
action.props.onClick()
await paused.settle()
assert.deepEqual(calls, [{ sessionId: 'session-x', line: '/retry-now', attachments: [] }])
assert.equal(paused.element.props['data-failed'], 'false')

// A refused continue is reported on the banner itself.
ctx.remote.commands.execute = async (sessionId, line, attachments) => {
  calls.push({ sessionId, line, attachments })
  return { commandId: 'cmd-4', result: { kind: 'error', text: 'No model request is waiting right now.' } }
}
const refusedBanner = renderBanner({ turn: 1, step: 1, code: '', message: '' })
assert.equal(refusedBanner.element.props.children[2], null, 'no code chip without a code')
refusedBanner.element.props.children[3].props.onClick()
await refusedBanner.settle()
assert.equal(refusedBanner.element.props['data-failed'], 'true')
assert.match(refusedBanner.element.props.title, /重试没有生效/)

// ── the read-only health probe reports what the page actually has ──────────
assert.equal(inspectProviders.length, 1, 'one client Inspect Provider is registered')
const provider = inspectProviders[0]
assert.equal(provider.manifest.id, 'RetryNow')
assert.deepEqual(provider.manifest.methods.map((method) => method.name), ['status'])
assert.throws(() => provider.query('other'), /unknown RetryNow inspect method/)

const status = provider.query('status')
assert.equal(status.plugin, '@local/dsh-retry-now')
assert.equal(status.command, '/retry-now')
assert.equal(status.slots.button.name, 'conversation.input.right')
assert.equal(status.slots.button.registered, true)
assert.equal(status.slots.button.row.id, 'retry-now')
assert.equal(status.slots.button.row.order, 1100)
assert.equal(status.slots.banner.name, 'conversation.input.dock')
assert.equal(status.slots.banner.registered, true)
assert.equal(status.slots.banner.row.id, 'retry-now-banner')
assert.equal(status.slots.banner.row.order, -100)
assert.deepEqual(status.dictionaries, { zh: 25, en: 25 })
assert.equal(status.stylesheet, false, 'no document in this environment')
assert.ok(status.renders.buttonCommits >= 1, 'the button really mounted')
assert.ok(status.renders.buttonVisibleCommits >= 1, 'the running Session really got the button')
assert.ok(status.renders.bannerCommits >= 1, 'the banner really mounted')
assert.ok(status.renders.bannerWaitingCommits >= 1, 'a paused projection really reached the banner')
assert.match(status.renders.lastCommitAt, /^\d{4}-\d{2}-\d{2}T/)

console.log('client test OK')
process.exit(0)
