// Host-half behaviour test for @local/dsh-visible-sleep.
//
// Runs the real `apply()` against a minimal fake Cordis context, so the parts a
// restart would otherwise only prove live are exercised here: the projection
// fold over the session log, argument validation, and all four ways a wait can
// end (condition group, ceiling, interrupt, /wake).
//
//   node test/host.test.mjs
import assert from 'node:assert/strict'
import { apply, inject, name } from '../index.js'

/** A fake context with just the services this row uses. */
function harness(options = {}) {
  const listeners = new Map()
  const tools = []
  const commands = []
  const projections = new Map()
  const ctx = {
    effect(factory) {
      return factory()
    },
    on(event, listener) {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
      return () => set.delete(listener)
    },
    get(service) {
      return service === 'jobs' ? options.jobs : service === 'subagents' ? options.subagents : undefined
    },
    tools: { register: (definition) => { tools.push(definition); return () => {} } },
    commands: { register: (definition) => { commands.push(definition); return () => {} } },
    sessionProjections: { register: (definition) => { projections.set(definition.key, definition); return () => {} } },
  }
  const emit = (event, payload) => {
    for (const listener of [...listeners.get(event) ?? []]) listener(payload)
  }
  return { ctx, tools, commands, projections, emit }
}

const { ctx, tools, commands, projections, emit } = harness()
apply(ctx)

assert.equal(name, 'visible-sleep')
assert.deepEqual(inject, ['tools', 'commands', 'sessionProjections'])
assert.equal(tools.length, 1, 'exactly one tool registered')
assert.equal(tools[0].name, 'sleep')
assert.equal(commands.length, 1, 'exactly one command registered')
assert.equal(commands[0].name, 'wake')
assert.ok(projections.has('visibleSleep'), 'projection registered')
assert.equal(projections.get('visibleSleep').stateVersion, 1)

// ── the fold ────────────────────────────────────────────────────────────────
const unit = projections.get('visibleSleep')
const callEvent = (callId, args, time) => ({
  type: 'tool/call',
  time,
  data: { turn: 1, step: 1, callId, name: 'sleep', arguments: JSON.stringify(args) },
})
const resultEvent = (callId) => ({
  type: 'tool/result',
  time: 0,
  data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: callId, content: [] } },
})

assert.deepEqual(unit.init(), { actives: [] })

const first = unit.apply(unit.init(), callEvent('call-1', {
  note: 'waiting for the build to settle',
  min_ms: 5000,
  max_ms: 60000,
  wake_mode: 'all',
  allow_interrupt: false,
  wake_on: [{ type: 'job', id: 'bash-1' }, { type: 'subagent' }],
}, 1700000000000))
assert.equal(first.actives.length, 1)
assert.deepEqual(first.actives[0], {
  callId: 'call-1',
  start: 1700000000000,
  note: 'waiting for the build to settle',
  minMs: 5000,
  maxMs: 60000,
  mode: 'all',
  allowInterrupt: false,
  conditions: [{ type: 'job', id: 'bash-1' }, { type: 'subagent' }],
})

// Defaults and clamping tolerate an old or hand-written log.
const loose = unit.apply(unit.init(), { type: 'tool/call', time: 5, data: { name: 'sleep', callId: 'c9', arguments: '{"note":"x","max_ms":9}' } })
assert.equal(loose.actives[0].maxMs, 1000, 'below the floor is clamped up')
assert.equal(loose.actives[0].mode, 'any')
assert.equal(loose.actives[0].allowInterrupt, true)

// Unrelated traffic keeps the exact state reference.
assert.equal(unit.apply(first, { type: 'turn/start', time: 1, data: { turn: 1 } }), first)
assert.equal(unit.apply(first, { type: 'tool/call', time: 1, data: { name: 'bash', callId: 'b', arguments: '{}' } }), first)
assert.equal(unit.apply(first, { type: 'tool/call', time: 1, data: { name: 'sleep', callId: 'bad', arguments: 'not json' } }), first)
assert.equal(unit.apply(first, resultEvent('other')), first)

// A result removes exactly its own call, and a closed step clears the rest.
const cleared = unit.apply(first, resultEvent('call-1'))
assert.deepEqual(cleared, { actives: [] })
assert.equal(unit.apply(cleared, { type: 'step/end', time: 2, data: { turn: 1, step: 1 } }), cleared)
const stale = unit.apply(unit.init(), callEvent('call-2', { note: 'n' }, 1))
assert.deepEqual(unit.apply(stale, { type: 'turn/end', time: 2, data: { turn: 1, reason: 'cancelled' } }), { actives: [] })

// The wire view hands the card exactly what it renders.
assert.equal(unit.wire.view(first), first)
assert.throws(() => unit.wire.viewSchema.parse({ actives: [{ callId: 1 }] }))
unit.wire.viewSchema.parse({ actives: [] })

// ── argument validation ─────────────────────────────────────────────────────
const sleep = tools[0]
const agent = { id: 's1', session: { id: 's1' }, inbox: { nextStep: [], nextTurn: [] } }
const run = (args, signal = new AbortController().signal, callId = 'call-x') =>
  sleep.execute({ ...args }, { agent, signal, callId })

await assert.rejects(() => run({}), /note is required/)
await assert.rejects(() => run({ note: 'x', min_ms: 4000, max_ms: 3000 }), /min_ms must be between 0 and 3000/)
await assert.rejects(() => run({ note: 'x', max_ms: 100 }), /max_ms must be between 1000 and 3600000/)
await assert.rejects(() => run({ note: 'x', wake_mode: 'xor' }), /wake_mode/)
await assert.rejects(() => run({ note: 'x', wake_on: [{ type: 'job', id: '' }] }), /non-empty string/)
await assert.rejects(() => run({ note: 'x', wake_on: [{ type: 'input', id: 'j' }] }), /takes no id/)
await assert.rejects(() => run({ note: 'x', wake_on: [{ type: 'nope' }] }), /wake_on type/)
await assert.rejects(() => run({ note: 'x', wake_on: [{ type: 'subagent', id: 'reviewer' }] }), /subagent service/)
await assert.rejects(() => run({ note: 'x', wake_on: [{ type: 'job' }] }), /background-jobs service/)

// ── ceilings and the condition floor ────────────────────────────────────────
const elapsedSince = (start) => Date.now() - start
let started = Date.now()
let result = await run({ note: 'plain timed sleep', max_ms: 1200, min_ms: 1000 })
assert.equal(result.reason, 'max')
assert.ok(elapsedSince(started) >= 1150, 'a plain sleep respects the ceiling')
assert.equal(result.min_ms, 1000)
assert.equal(result.max_ms, 1200)
assert.ok(result.elapsed_ms >= 1150)

// A condition that fires below the floor is held until the floor.
started = Date.now()
const held = run({ note: 'hold until floor', min_ms: 300, max_ms: 2000, wake_on: [{ type: 'input' }] })
setTimeout(() => { emit('agent/inbox/inserted', { agent, message: { source: { kind: 'agent' } } }) }, 60)
result = await held
assert.equal(result.reason, 'condition')
assert.deepEqual(result.conditions, ['input'])
assert.ok(elapsedSince(started) >= 290, `woke at ${elapsedSince(started)}ms, before the floor`)
assert.ok(elapsedSince(started) < 1000, 'did not run to the ceiling')

// "all" needs every condition. Interrupts are off so the group itself decides.
started = Date.now()
const both = run({
  note: 'and mode',
  min_ms: 0,
  max_ms: 1500,
  wake_mode: 'all',
  allow_interrupt: false,
  wake_on: [{ type: 'user' }, { type: 'agent' }],
})
setTimeout(() => { emit('agent/inbox/inserted', { agent, message: { source: { kind: 'agent' } } }) }, 40)
setTimeout(() => { emit('agent/inbox/inserted', { agent, message: { source: { kind: 'user' } } }) }, 90)
result = await both
assert.equal(result.reason, 'condition')
assert.deepEqual(result.conditions.sort(), ['agent', 'user'])
assert.ok(elapsedSince(started) >= 85)

// Pending input already sitting in the inbox counts immediately.
agent.inbox.nextStep = [{ source: { kind: 'user' } }]
result = await run({ note: 'pending input', min_ms: 0, max_ms: 1200, wake_on: [{ type: 'user' }] })
assert.equal(result.reason, 'condition')
agent.inbox.nextStep = []
emit('agent/inbox/inserted', { agent, message: { source: { kind: 'agent' } } })

// ── a person interrupts, unless the call forbids it ─────────────────────────
started = Date.now()
const interrupted = run({ note: 'person may interrupt', min_ms: 5000, max_ms: 9000 })
setTimeout(() => { emit('agent/inbox/inserted', { agent, message: { source: { kind: 'user' } } }) }, 50)
result = await interrupted
assert.equal(result.reason, 'interrupt')
assert.ok(elapsedSince(started) < 1000, 'a person is not held back by the floor')

const closed = run({ note: 'person must wait', min_ms: 0, max_ms: 1200, allow_interrupt: false })
setTimeout(() => { emit('agent/inbox/inserted', { agent, message: { source: { kind: 'user' } } }) }, 50)
result = await closed
assert.equal(result.reason, 'max', 'allow_interrupt: false ignores person input')

// ── /wake and the wake button share one handle ──────────────────────────────
const wake = commands[0]
assert.equal(wake.handler({ agent, rawInput: '' }).kind, 'error', 'no sleep, no wake')

started = Date.now()
const waiting = run({ note: 'manual wake', min_ms: 1000, max_ms: 5000 }, undefined, 'call-wake')
await new Promise(resolve => setTimeout(resolve, 80))
const listed = wake.handler({ agent, rawInput: '' })
assert.equal(listed.kind, 'success')
assert.match(listed.text, /已唤醒 1 个睡眠/)
result = await waiting
assert.equal(result.reason, 'manual')
assert.ok(elapsedSince(started) < 1000)

// The exact call id form is accepted and unknown ids are reported.
const second = run({ note: 'targeted wake', min_ms: 1000, max_ms: 5000 }, undefined, 'call-target')
await new Promise(resolve => setTimeout(resolve, 80))
assert.equal(wake.handler({ agent, rawInput: 'nope' }).kind, 'error')
assert.equal(wake.handler({ agent, rawInput: 'call-target' }).kind, 'success')
assert.equal((await second).reason, 'manual')

// Cancellation settles the call instead of leaking its timers.
const controller = new AbortController()
const cancelled = run({ note: 'cancelled', min_ms: 1000, max_ms: 5000 }, controller.signal)
setTimeout(() => controller.abort(new Error('stop pressed')), 40)
await assert.rejects(() => cancelled, /stop pressed/)
assert.equal(wake.handler({ agent, rawInput: '' }).kind, 'error', 'a cancelled wait releases its handle')

// ── job and subagent conditions ─────────────────────────────────────────────
const jobCalls = []
const jobs = {
  list: () => [{ id: 'bash-1', status: 'running' }],
  events: {
    subscribe(filter, listener) {
      jobCalls.push({ filter, listener })
      return () => {}
    },
  },
}
assert.deepEqual(jobCalls, [], 'no subscription without a job condition')
const withJobs = harness({ jobs })
apply(withJobs.ctx)
const jobRuntime = { agent, signal: new AbortController().signal, callId: 'call-job' }
const jobSleep = withJobs.tools[0].execute({ note: 'job', max_ms: 3000, wake_on: [{ type: 'job', id: 'bash-1' }] }, jobRuntime)
await new Promise(resolve => setTimeout(resolve, 40))
assert.equal(jobCalls.length, 1)
assert.deepEqual(jobCalls[0].filter, { owner: 's1' })
jobCalls[0].listener({ type: 'settled', job: { id: 'bash-1' }, cause: 'producer', awaited: false })
assert.equal((await jobSleep).reason, 'condition')
await assert.rejects(
  () => withJobs.tools[0].execute({ note: 'job', max_ms: 3000, wake_on: [{ type: 'job', id: 'nope-1' }] }, jobRuntime),
  /no background job/,
)

const ends = []
const subagents = { resolveName: async () => 'child-1' }
const withChildren = harness({ subagents })
apply(withChildren.ctx)
const childRuntime = { agent, signal: new AbortController().signal, callId: 'call-child' }
const childSleep = withChildren.tools[0].execute(
  { note: 'child', max_ms: 3000, wake_on: [{ type: 'subagent', id: 'reviewer' }] },
  childRuntime,
)
await new Promise(resolve => setTimeout(resolve, 40))
withChildren.emit('subagent/end', { id: 'other-child', parentSessionId: 's1' })
withChildren.emit('subagent/end', { id: 'child-1', parentSessionId: 's1' })
ends.push(await childSleep)
assert.equal(ends[0].reason, 'condition')

console.log('host test OK')
