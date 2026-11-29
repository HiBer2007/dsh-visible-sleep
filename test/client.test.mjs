// Browser-half behaviour test for @local/dsh-visible-sleep.
//
// Loads the real `client.js` through a fake module loader, applies it to a
// fake client context, then renders the registered composer card and the
// right-sidebar panel with the real components and a minimal hooks runtime.
// That covers what a screenshot would otherwise only prove live: the slot
// registrations, the projected data each surface reads, the text it prints,
// the wake commands it runs, and the theme tokens its stylesheet uses.
//
//   node test/client.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const root = new URL('..', import.meta.url)
const source = readFileSync(new URL('client.js', root), 'utf8')

// ── load the client artifact the way the page does ──────────────────────────
let loaded
globalThis.window = {
  __ModuleLoader__: {
    load(payload) {
      loaded = payload
    },
  },
}
new Function('window', source)(globalThis.window)
assert.equal(loaded.id, '@local/dsh-visible-sleep', 'module id equals the package name')

/** Minimal React: element objects, function components, per-render hook slots. */
const React = (() => {
  let hooks = []
  let cursor = 0
  return {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useState(initial) {
      const slot = cursor++
      if (!(slot in hooks)) hooks[slot] = typeof initial === 'function' ? initial() : initial
      const set = (next) => { hooks[slot] = typeof next === 'function' ? next(hooks[slot]) : next }
      return [hooks[slot], set]
    },
    useEffect() {
      cursor++
    },
    reset() {
      hooks = []
      cursor = 0
    },
    get cursor() {
      return cursor
    },
    set cursor(value) {
      cursor = value
    },
  }
})()

const module = loaded.factory((id) => {
  assert.equal(id, 'react')
  return React
})
assert.deepEqual(module.inject, ['slots', 'locale', 'remote', 'remote.commands'])
assert.equal(typeof module.apply, 'function')

// ── a fake client context ───────────────────────────────────────────────────
const dicts = new Map()
const executions = []
const openedTabs = []
const subscribers = []
const registrations = new Map()
let commandFailure = ''
let provider
let tabType
let sessionsList = { byId: {}, projectionsBySession: {}, ids: [], phase: 'ready' }

const slots = {
  inject(slot, callback) {
    callback()
    return () => {}
  },
  register(options, component) {
    const rows = registrations.get(options.name) ?? []
    rows.push({ options, component })
    registrations.set(options.name, rows)
    return () => {}
  },
  entries(slot) {
    return (registrations.get(slot) ?? []).map(row => ({ options: row.options }))
  },
}

const sessions = {
  list: {
    getSnapshot: () => sessionsList,
    subscribe: (listener) => {
      subscribers.push(listener)
      return () => {}
    },
  },
}

const ctx = {
  effect: (factory) => factory(),
  get: (name) => (name === 'slots' ? slots : name === 'sessions' ? sessions : undefined),
  inject: (deps, callback) => {
    if (deps.includes('cordisInspect')) {
      return callback({
        effect: (factory) => factory(),
        cordisInspect: {
          register: (value) => {
            provider = value
            return () => {}
          },
        },
      })
    }
    if (deps.includes('sidebarRightTabs')) {
      return callback({
        effect: (factory) => factory(),
        slots,
        sessions,
        sidebarRightTabs: {
          register: (value) => {
            tabType = value
            return () => {}
          },
        },
        sidebarRight: {
          openTab: (kind) => { openedTabs.push(kind) },
        },
      })
    }
    throw new Error(`unexpected inject deps: ${deps.join(', ')}`)
  },
  locale: {
    bind: () => (key) => {
      const dict = dicts.get('visibleSleep:zh')
      return dict !== undefined && key in dict ? dict[key] : key
    },
    register: (ns, dictionaries) => {
      dicts.set(ns + ':zh', dictionaries.zh)
      dicts.set(ns + ':en', dictionaries.en)
      return () => {}
    },
  },
  remote: {
    commands: {
      async execute(sessionId, line, attachments) {
        executions.push({ sessionId, line, attachments })
        if (commandFailure !== '') {
          return { commandId: 'cmd-1', result: { kind: 'error', text: commandFailure } }
        }
        return { commandId: 'cmd-1', result: { kind: 'success', text: 'ok' } }
      },
    },
  },
  slots,
}
module.apply(ctx)

// ── the registered seats ────────────────────────────────────────────────────
const dockRegistration = registrations.get('conversation.input.dock')?.[0]
assert.ok(dockRegistration !== undefined, 'the card registered into the composer dock')
assert.deepEqual(dockRegistration.options, {
  name: 'conversation.input.dock',
  id: 'visible-sleep',
  order: -10,
  locale: 'visibleSleep',
})

const paneRegistration = registrations.get('sidebar.right.pane.tab')?.[0]
assert.ok(paneRegistration !== undefined, 'the panel registered as a right-sidebar tab body')
assert.equal(paneRegistration.options.key, '@local/dsh-visible-sleep')
assert.equal(paneRegistration.options.locale, 'visibleSleep')

const headerRegistration = registrations.get('conversation.session.header.utilities')?.[0]
assert.ok(headerRegistration !== undefined, 'the header entry registered')
assert.equal(headerRegistration.options.id, 'visible-sleep-open')

assert.ok(tabType !== undefined, 'the right-sidebar tab type registered')
assert.equal(tabType.kind, 'visible-sleep')
assert.equal(tabType.priority, 'extension')
assert.equal(tabType.guide[0].id, 'visible-sleep')
assert.equal(typeof tabType.title(), 'string')

// ── render helpers ──────────────────────────────────────────────────────────

/**
 * Expand one element tree: call function components, flatten child arrays, and
 * leave plain elements behind. Hook slots are restored around a component call
 * so sibling expansion cannot disturb the parent's order.
 * @param node - element, array, or text.
 * @returns the expanded tree.
 */
function expand(node) {
  if (Array.isArray(node)) return node.flatMap(entry => expand(entry))
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (typeof node.type === 'function') {
    const saved = React.cursor
    const rendered = expand(node.type(node.props))
    React.cursor = saved
    return rendered
  }
  return {
    type: node.type,
    props: node.props,
    children: (node.children ?? []).flatMap(entry => expand(entry)),
  }
}

/** Collect every text node of one expanded tree. */
function texts(node, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) texts(child, out)
    return out
  }
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  for (const child of node.children ?? []) texts(child, out)
  return out
}

/** Find the first element carrying every given prop value, in document order. */
function find(node, wanted) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, wanted)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  if (node === null || typeof node !== 'object') return undefined
  const props = node.props ?? {}
  if (Object.entries(wanted).every(([key, value]) => props[key] === value)) return node
  for (const child of node.children ?? []) {
    const hit = find(child, wanted)
    if (hit !== undefined) return hit
  }
  return undefined
}

/** Find every element carrying every given prop value. */
function findAll(node, wanted, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, wanted, out)
    return out
  }
  if (node === null || typeof node !== 'object') return out
  const props = node.props ?? {}
  if (Object.entries(wanted).every(([key, value]) => props[key] === value)) out.push(node)
  for (const child of node.children ?? []) findAll(child, wanted, out)
  return out
}

const Card = dockRegistration.component
const Panel = paneRegistration.component
const HeaderButton = headerRegistration.component
const t = ctx.locale.bind('visibleSleep')

/** Render one component once with a fixed props set. */
function render(component, props) {
  React.reset()
  return expand(component({ t, ...props }))
}

// ── the composer card ───────────────────────────────────────────────────────
const start = Date.now() - 30_000
const active = {
  callId: 'call-1',
  start,
  note: 'waiting for bash-1 to settle',
  minMs: 10_000,
  maxMs: 60_000,
  mode: 'any',
  allowInterrupt: true,
  conditions: [{ type: 'job', id: 'bash-1' }],
}

let tree = render(Card, { sessionId: 's1', useProjection: key => (key === 'visibleSleep' ? { actives: [active] } : undefined) })
assert.ok(tree !== null, 'a live sleep renders a card')
const printed = texts(tree).join('|')
assert.match(printed, /睡眠中/, 'title')
assert.match(printed, /waiting for bash-1 to settle/, 'the model note is shown')
assert.match(printed, /进度 50%/, 'half of a one-minute ceiling is 50%')
assert.match(printed, /已睡 0:30/, 'elapsed')
assert.match(printed, /剩余 0:30/, 'remaining')
assert.match(printed, /最短 0:10/, 'minimum')
assert.match(printed, /最长 1:00/, 'maximum')
assert.match(printed, /唤醒条件\|任一满足\|后台任务结束 · bash-1/, 'conditions, mode and id')
assert.match(printed, /人工可随时打断/, 'the interrupt hint')

const track = find(tree, { role: 'progressbar' })
assert.equal(track.props['aria-valuenow'], 50)
assert.match(track.props['aria-valuetext'], /已睡 0:30 · 剩余 0:30/, 'the value text spells out both clocks')
const fill = find(tree, { className: 'dshvs_fill' })
assert.equal(fill.props.style.width, '50%')
const floor = find(tree, { className: 'dshvs_floor' })
assert.equal(floor.props.style.left, (10_000 / 60_000) * 100 + '%', 'the floor marker sits where the minimum ends')
const card = find(tree, { className: 'dshvs_card' })
assert.match(card.props['aria-label'], /waiting for bash-1 to settle/, 'the card names its own sleep')

// The wake control runs the same `/wake` command a person could type.
const button = find(tree, { className: 'dshvs_wake' })
assert.ok(button !== undefined, 'the wake button is rendered by default')
assert.equal(button.props.title, '提前唤醒这个睡眠')
button.props.onClick()
await new Promise(resolve => setTimeout(resolve, 10))
assert.deepEqual(executions.at(-1), { sessionId: 's1', line: '/wake call-1', attachments: [] })

// A call that forbids interrupts keeps the control: a deliberate wake is not
// the passive interruption that flag turns off.
tree = render(Card, { sessionId: 's1', useProjection: () => ({ actives: [{ ...active, allowInterrupt: false }] }) })
assert.match(texts(tree).join('|'), /人工消息不会打断/)
assert.ok(find(tree, { className: 'dshvs_wake' }) !== undefined, 'the wake button stays reachable with allow_interrupt: false')

// A failed wake reports itself and does not throw out of the click handler.
commandFailure = '这个会话当前没有正在进行的睡眠。'
tree = render(Card, { sessionId: 's1', useProjection: () => ({ actives: [active] }) })
find(tree, { className: 'dshvs_wake' }).props.onClick()
await new Promise(resolve => setTimeout(resolve, 10))
assert.equal(executions.at(-1).line, '/wake call-1')
commandFailure = ''

// An id the command form cannot carry falls back to the session-wide command.
tree = render(Card, { sessionId: 's1', useProjection: () => ({ actives: [{ ...active, callId: 'call with spaces' }] }) })
find(tree, { className: 'dshvs_wake' }).props.onClick()
await new Promise(resolve => setTimeout(resolve, 10))
assert.equal(executions.at(-1).line, '/wake')

// Two sleeps make two cards, each with its own wake control and its own id.
tree = render(Card, {
  sessionId: 's1',
  useProjection: () => ({ actives: [active, { ...active, callId: 'call-2', note: 'second wait' }] }),
})
const stack = find(tree, { className: 'dshvs_stack' })
assert.equal(stack.children.length, 2, 'one card per live sleep')
const buttons = findAll(tree, { className: 'dshvs_wake' })
assert.equal(buttons.length, 2)
buttons[1].props.onClick()
await new Promise(resolve => setTimeout(resolve, 10))
assert.equal(executions.at(-1).line, '/wake call-2', 'the second card wakes its own call')

// The read-only inspect provider reports what a live page would see.
assert.ok(provider !== undefined, 'the diagnostic provider registered')
assert.equal(provider.manifest.id, 'VisibleSleep')
assert.equal(provider.manifest.methods[0].name, 'status')
const status = provider.query('status', undefined, {})
assert.equal(status.active, true)
assert.equal(status.slot, 'conversation.input.dock')
assert.deepEqual(status.entry, { id: 'visible-sleep', order: -10, locale: 'visibleSleep' })
assert.equal(status.styles, false, 'no document in this runtime')
assert.equal(status.cards, 2, 'the last render had two cards')
assert.deepEqual(status.notes, ['waiting for bash-1 to settle', 'second wait'])
assert.equal(typeof status.renderedAt, 'number')
assert.ok(Array.isArray(status.sessions), 'the report lists the session tree')

// No automatic condition is described without one.
tree = render(Card, { sessionId: 's1', useProjection: () => ({ actives: [{ ...active, conditions: [] }] }) })
assert.match(texts(tree).join('|'), /唤醒条件\|无自动唤醒条件/)

// No projection, no cards.
assert.equal(render(Card, { sessionId: 's1', useProjection: () => undefined }), null)
assert.equal(render(Card, { sessionId: 's1', useProjection: () => ({ actives: [] }) }), null)

// A stale record (a session killed mid-call) is not claimed forever.
assert.equal(render(Card, {
  sessionId: 's1',
  useProjection: () => ({ actives: [{ ...active, start: Date.now() - 120_000 }] }),
}), null)

// The session id may arrive through the session object, and the slot's own
// translator is preferred when the slot provides one.
React.reset()
const viaSession = expand(Card({
  session: { id: 's2' },
  useProjection: () => ({ actives: [active] }),
  t: (key) => 'T:' + key,
}))
assert.match(texts(viaSession).join('|'), /T:card.title/, 'props.t wins over the plugin fallback')

// ── the right-sidebar panel ─────────────────────────────────────────────────
const rootId = 'session-root'
const childId = 'child-1'
const rootSleep = { ...active, callId: 'call-root', note: '本会话在等编译' }
const childSleep = {
  callId: 'call-child',
  start: Date.now() - 1_000,
  note: '子代理在等后台任务',
  minMs: 0,
  maxMs: 60_000,
  mode: 'all',
  allowInterrupt: false,
  conditions: [{ type: 'job', id: 'bash-9' }],
}

sessionsList = {
  ids: [rootId, childId],
  phase: 'ready',
  byId: {
    [rootId]: { displayTitle: '主会话', parentId: undefined, running: true },
    [childId]: { displayTitle: 'reviewer', parentId: rootId, running: true },
  },
  projectionsBySession: {
    [rootId]: { values: { visibleSleep: { actives: [rootSleep] } } },
    [childId]: { values: { visibleSleep: { actives: [childSleep] } } },
  },
}

let panel = render(Panel, { sessionId: rootId })
const panelText = texts(panel).join('|')
assert.match(panelText, /睡眠/, 'panel title')
assert.match(panelText, /本会话\|主会话/, 'the root session group')
assert.match(panelText, /子代理\|reviewer/, 'the child session group is listed')
assert.match(panelText, /子代理在等后台任务/, 'the child note is shown on the main page')
assert.match(panelText, /全部满足\|后台任务结束 · bash-9/, 'the child conditions travel with it')
const panelRows = findAll(panel, { 'data-testid': 'visible-sleep-panel-row' })
assert.equal(panelRows.length, 2, 'one row per live sleep in the tree')
const childRow = panelRows[1]
const childButton = find(childRow, { className: 'dshvs_wake' })
assert.ok(childButton !== undefined, 'the child sleep can be woken from the panel')
childButton.props.onClick()
await new Promise(resolve => setTimeout(resolve, 10))
assert.deepEqual(executions.at(-1), { sessionId: childId, line: '/wake call-child', attachments: [] })

// The header entry counts what the panel would list and opens it.
const headerButton = render(HeaderButton, { sessionId: rootId })
const badge = find(headerButton, { className: 'dshvs_badge' })
assert.ok(badge !== undefined, 'the header entry shows a live count')
assert.equal(texts(badge).join(''), '2')
find(headerButton, { className: 'dshvs_hdrBtn' }).props.onClick()
assert.deepEqual(openedTabs, ['visible-sleep'])

// The tree is scoped: another session's subtree has nothing to show.
panel = render(Panel, { sessionId: 'unrelated' })
assert.match(texts(panel).join('|'), /没有正在进行的睡眠/, 'empty state')
assert.equal(findAll(panel, { 'data-testid': 'visible-sleep-panel-row' }).length, 0)

// A finished sleep disappears from the panel as soon as the snapshot changes.
sessionsList = {
  ...sessionsList,
  byId: { ...sessionsList.byId, [childId]: { ...sessionsList.byId[childId], running: false } },
  projectionsBySession: { ...sessionsList.projectionsBySession, [childId]: { values: {} } },
}
panel = render(Panel, { sessionId: rootId })
assert.equal(findAll(panel, { 'data-testid': 'visible-sleep-panel-row' }).length, 1, 'only the root sleep remains')
assert.match(texts(panel).join('|'), /本会话在等编译/)

// ── dictionaries and presentation ───────────────────────────────────────────
const zh = dicts.get('visibleSleep:zh')
const en = dicts.get('visibleSleep:en')
assert.ok(zh !== undefined && en !== undefined, 'both locales registered')
assert.equal(zh['card.title'], '睡眠中')
assert.equal(en['card.title'], 'Sleeping')
assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort(), 'the same keys in both locales')
for (const key of Object.keys(en)) assert.ok(String(en[key]).length > 0, `en.${key} is filled`)

// Every locale key the components ask for exists in both dictionaries.
const asked = [...source.matchAll(/(?<![A-Za-z0-9_$])(?:translate|t|fallbackTranslate)\(\s*'([^']+)'/g)].map(match => match[1])
assert.ok(asked.length > 0, 'the components ask for localized text')
for (const key of new Set(asked)) {
  if (key.endsWith('.') || !/^(card|cond|panel)\./.test(key)) continue
  assert.ok(key in zh, `zh.${key} is defined`)
  assert.ok(key in en, `en.${key} is defined`)
}
for (const type of ['input', 'user', 'agent', 'job', 'subagent']) {
  assert.ok(('cond.' + type) in zh, `zh.cond.${type}`)
  assert.ok(('cond.' + type) in en, `en.cond.${type}`)
}

// The stylesheet uses theme tokens only, never literal colors.
const styles = source.slice(source.indexOf('const CSS = ['), source.indexOf('return { inject, apply }'))
assert.ok(styles.includes('--dsw-alias-'), 'styles use theme tokens')
assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(styles), false, 'no literal hex colors in the stylesheet')
assert.ok(styles.includes('--dsh-composer-card-max-width'), 'the card lines up with the composer width')
assert.ok(styles.includes('--dsw-alias-border-l2'), 'the outline is visible in the light theme')
assert.match(styles, /\.dshvs_track\{[^}]*background:var\(--dsw-alias-border-l2\)/, 'the track differs from the card surface')
assert.match(styles, /\.dshvs_floor\{[^}]*background:var\(--dsw-alias-bg-layer-1\)/, 'the floor marker cuts out of the fill')

// Display metadata exists in both locales.
for (const locale of ['zh', 'en']) {
  const meta = JSON.parse(readFileSync(new URL(`locale/${locale}.json`, root), 'utf8')).meta
  assert.equal(typeof meta.title, 'string')
  assert.ok(meta.title.length > 0)
  assert.equal(typeof meta.description, 'string')
  assert.ok(meta.description.length > 40)
  assert.equal(meta.detail, undefined, 'no detail document without a feature image')
}

console.log('client test OK')
