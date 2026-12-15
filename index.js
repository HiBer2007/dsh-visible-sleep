/**
 * visible-sleep — one model-facing `sleep` tool that waits *visibly*.
 *
 * WHY THIS EXISTS: the only way a model could pause inside a Turn was a shell
 * command (`Start-Sleep`, `sleep`), which blocks a tool call for one fixed
 * duration, gives the person nothing to look at, and cannot end early when a
 * background job settles, a subagent finishes, or the person wants the model
 * back. This row replaces that with a first-class wait:
 *
 *  - the call sleeps between a minimum and a maximum bound, so a wake reason
 *    that arrives too early is held until the floor and the ceiling always
 *    ends the wait;
 *  - an optional condition group combines early-wake reasons with OR (`any`)
 *    or AND (`all`): new inbox input, human input only, non-human agent input,
 *    one background job settling, or one subagent settling;
 *  - by default the person may cut the wait short at any moment — a user-role
 *    message interrupts it immediately, and the progress card's wake button
 *    runs `/wake`, which ends every sleep of that session;
 *  - while the call runs, a progress card above the composer shows the elapsed
 *    share, the remaining time, both bounds, the wake conditions, and the
 *    model's own `note`.
 *
 * WHY A SESSION PROJECTION (not plugin memory): the card must survive a
 * restart, a second window, fork and replay, and it must agree with what the
 * model called. The `tool/call` event is the durable truth for a running
 * sleep — it carries the exact arguments and its own `time` — so the
 * projection folds `tool/call` / `tool/result` / `step/end` / `turn/end` and
 * the browser reads the same value through its `wire` view. Nothing here is
 * cached in plugin memory, except the live wake handles, which are inherently
 * process-local.
 *
 * @module @local/dsh-visible-sleep
 */

/** Plugin name shown by loader diagnostics. */
export const name = 'visible-sleep'

/** Host services this row needs before it activates. */
export const inject = ['tools', 'commands', 'sessionProjections']

/** Model-facing tool name; also the `tool/call` name the projection matches. */
const TOOL_NAME = 'sleep'

/** Human command that ends every live sleep of the calling session. */
const COMMAND_NAME = 'wake'

/** Projection key read by the browser card. */
const PROJECTION_KEY = 'visibleSleep'

/** Bump when the folded state shape changes; cached cells are discarded. */
const PROJECTION_VERSION = 1

/** Default ceiling and the accepted range, in milliseconds. */
const DEFAULT_MAX_MS = 60_000
const MIN_MAX_MS = 1_000
const MAX_MAX_MS = 3_600_000

/** The card is one line of text: keep the model's note bounded. */
const NOTE_MAX_CHARS = 400

/** Condition kinds the tool accepts. */
const CONDITION_TYPES = ['input', 'user', 'agent', 'job', 'subagent']

/** Human-readable wake reasons reported to the model. */
const WAKE_REASONS = ['condition', 'max', 'interrupt', 'manual']

/** @param value - any candidate. @returns whether it is a plain record. */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param value - millisecond count. @returns the value clamped to [low, high]. */
function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value))
}

/** @param value - candidate millisecond count. @returns the finite integer, or undefined. */
function asInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
}

/**
 * Read one bounded integer argument, rejecting instead of silently clamping.
 * @param args - model arguments.
 * @param key - parameter name.
 * @param fallback - used when the parameter is absent.
 * @param low - inclusive minimum.
 * @param high - inclusive maximum.
 * @returns the accepted value.
 * @throws when the parameter is not an integer inside the bounds.
 */
function integerArg(args, key, fallback, low, high) {
  const raw = args[key]
  if (raw === undefined || raw === null) return fallback
  const value = asInteger(raw)
  if (value === undefined) throw new Error(`${key} must be an integer number of milliseconds`)
  if (value < low || value > high) {
    throw new Error(`${key} must be between ${low} and ${high} milliseconds, got ${value}`)
  }
  return value
}

/**
 * Read the explanation shown on the card.
 * @param args - model arguments.
 * @returns the trimmed text.
 * @throws when it is missing, empty, or too long.
 */
function noteArg(args) {
  const raw = args.note
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error('note is required: tell the person what you are waiting for and why')
  }
  const text = raw.trim()
  if (text.length > NOTE_MAX_CHARS) {
    throw new Error(`note must be at most ${NOTE_MAX_CHARS} characters, got ${text.length}`)
  }
  return text
}

/**
 * Read and shape-check the early-wake condition list.
 * @param args - model arguments.
 * @returns normalized conditions, each `{ type }` or `{ type, id }`.
 * @throws on an unknown kind or a stray/blank id.
 */
function conditionsArg(args) {
  const raw = args.wake_on
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new Error('wake_on must be an array of conditions')
  const conditions = []
  for (const entry of raw) {
    if (!isRecord(entry)) throw new Error('each wake_on entry must be an object such as {"type":"job","id":"bash-1"}')
    const type = entry.type
    if (typeof type !== 'string' || !CONDITION_TYPES.includes(type)) {
      throw new Error(`wake_on type must be one of ${CONDITION_TYPES.join(', ')}`)
    }
    const carriesId = entry.id !== undefined && entry.id !== null
    if (!carriesId) {
      conditions.push({ type })
      continue
    }
    if (type === 'input' || type === 'user' || type === 'agent') {
      throw new Error(`wake_on type "${type}" watches every matching input and takes no id`)
    }
    if (typeof entry.id !== 'string' || entry.id.trim() === '') {
      throw new Error('wake_on id must be a non-empty string when present')
    }
    conditions.push({ type, id: entry.id.trim() })
  }
  return conditions
}

/** @param args - model arguments. @returns `"any"` (OR) or `"all"` (AND). */
function modeArg(args) {
  const raw = args.wake_mode
  if (raw === undefined || raw === null) return 'any'
  if (raw !== 'any' && raw !== 'all') throw new Error('wake_mode must be "any" (or) or "all" (and)')
  return raw
}

/** @param args - model arguments. @returns whether the person may cut the wait short. */
function interruptArg(args) {
  const raw = args.allow_interrupt
  if (raw === undefined || raw === null) return true
  if (typeof raw !== 'boolean') throw new Error('allow_interrupt must be a boolean')
  return raw
}

/**
 * One normalized sleep record, tolerant of stored or logged arguments.
 * @param call - the `tool/call` event data.
 * @param time - the event's wall time.
 * @returns the record, or undefined when the call is not a readable sleep.
 */
function activeOfCall(call, time) {
  const callId = call.callId
  if (typeof callId !== 'string' || callId === '') return undefined
  let args
  try {
    args = JSON.parse(call.arguments)
  } catch {
    return undefined
  }
  if (!isRecord(args)) return undefined
  const maxMs = clamp(asInteger(args.max_ms) ?? DEFAULT_MAX_MS, MIN_MAX_MS, MAX_MAX_MS)
  const minMs = clamp(asInteger(args.min_ms) ?? 0, 0, maxMs)
  const note = typeof args.note === 'string' ? args.note.slice(0, NOTE_MAX_CHARS) : ''
  const mode = args.wake_mode === 'all' ? 'all' : 'any'
  const allowInterrupt = args.allow_interrupt !== false
  const conditions = []
  if (Array.isArray(args.wake_on)) {
    for (const entry of args.wake_on) {
      if (!isRecord(entry) || typeof entry.type !== 'string') continue
      if (!CONDITION_TYPES.includes(entry.type)) continue
      conditions.push(typeof entry.id === 'string' && entry.id !== ''
        ? { type: entry.type, id: entry.id }
        : { type: entry.type })
    }
  }
  return {
    callId,
    start: typeof time === 'number' ? time : 0,
    note,
    minMs,
    maxMs,
    mode,
    allowInterrupt,
    conditions,
  }
}

/** @param value - candidate folded record. @returns whether it is one this unit wrote. */
function isActiveRecord(value) {
  return isRecord(value)
    && typeof value.callId === 'string' && value.callId !== ''
    && typeof value.start === 'number'
    && typeof value.note === 'string'
    && typeof value.minMs === 'number'
    && typeof value.maxMs === 'number'
    && (value.mode === 'any' || value.mode === 'all')
    && typeof value.allowInterrupt === 'boolean'
    && Array.isArray(value.conditions)
    && value.conditions.every(entry => isRecord(entry) && typeof entry.type === 'string')
}

/**
 * Validation for the folded state and its wire view. Hand-written so this
 * bundle stays dependency-free; the projection only calls `parse`.
 */
const stateSchema = {
  parse(value) {
    if (!isRecord(value) || !Array.isArray(value.actives) || !value.actives.every(isActiveRecord)) {
      throw new Error('visibleSleep state must be { actives: SleepActive[] }')
    }
    return value
  },
}

/**
 * Fold the session log into the set of sleeps that currently run.
 *
 * `tool/call` opens one record, `tool/result` closes exactly that call, and a
 * closed step or turn closes whatever is left — a cancelled or interrupted
 * call may settle without its own `tool/result`, and a lingering card would
 * then claim a sleep that no longer exists. The state keeps its reference for
 * every event that changes nothing, so unrelated traffic costs nothing.
 *
 * @param state - previous folded state.
 * @param event - committed session event.
 * @returns the same state reference, or a new one when the set changed.
 */
function applyEvent(state, event) {
  if (event === null || typeof event !== 'object') return state
  const data = event.data
  switch (event.type) {
    case 'tool/call': {
      if (!isRecord(data) || data.name !== TOOL_NAME) return state
      const record = activeOfCall(data, event.time)
      if (record === undefined) return state
      return { actives: [...state.actives.filter(entry => entry.callId !== record.callId), record] }
    }
    case 'tool/result': {
      const callId = isRecord(data) && isRecord(data.message) ? data.message.toolCallId : undefined
      if (typeof callId !== 'string') return state
      if (!state.actives.some(entry => entry.callId === callId)) return state
      return { actives: state.actives.filter(entry => entry.callId !== callId) }
    }
    case 'step/end':
    case 'turn/end':
      return state.actives.length === 0 ? state : { actives: [] }
    default:
      return state
  }
}

/**
 * Pending inbox input of one agent, both boundaries, without consuming it.
 * @param agent - the calling agent.
 * @returns the pending user-role messages.
 */
function pendingInputs(agent) {
  const inbox = agent === null || agent === undefined ? undefined : agent.inbox
  if (inbox === null || typeof inbox !== 'object') return []
  const pending = []
  for (const list of [inbox.nextStep, inbox.nextTurn]) {
    if (Array.isArray(list)) pending.push(...list)
  }
  return pending
}

/** @param message - one backlogged user-role message. @returns its producer kind. */
function sourceKind(message) {
  const source = message === null || message === undefined ? undefined : message.source
  return isRecord(source) && typeof source.kind === 'string' ? source.kind : 'unknown'
}

/**
 * Whether one condition kind is satisfied by an inbox message.
 * @param type - `input`, `user`, or `agent`.
 * @param message - the arriving message.
 * @returns whether it matches.
 */
function inputMatches(type, message) {
  const kind = sourceKind(message)
  if (type === 'user') return kind === 'user'
  if (type === 'agent') return kind !== 'user'
  return true
}

/**
 * Refuse a condition group this composition cannot watch, before the clock
 * starts.
 * @param ctx - host context.
 * @param conditions - normalized conditions from the call.
 * @throws when the service a condition needs is not mounted.
 */
function assertConditionSupport(ctx, conditions) {
  const jobs = ctx.get('jobs')
  const subagents = ctx.get('subagents')
  for (const condition of conditions) {
    if (condition.type === 'job') {
      const usable = jobs !== undefined && jobs !== null
        && typeof jobs.list === 'function'
        && jobs.events !== undefined && jobs.events !== null && typeof jobs.events.subscribe === 'function'
      if (!usable) {
        throw new Error('wake_on type "job" needs the background-jobs service and its lifecycle events, which this composition does not mount')
      }
    }
    if (condition.type === 'subagent' && condition.id !== undefined) {
      const usable = subagents !== undefined && subagents !== null && typeof subagents.resolveName === 'function'
      if (!usable) {
        throw new Error('wake_on type "subagent" with an id needs the subagent service to resolve it; omit the id to watch any direct child')
      }
    }
  }
}

/**
 * Resolve a `subagent` condition's target to one child session id.
 * @param ctx - host context.
 * @param agent - the calling agent.
 * @param id - the name or session id the model passed.
 * @param signal - cancellation of the resolution.
 * @returns the child session id, or undefined when it cannot be resolved.
 */
async function resolveChild(ctx, agent, id, signal) {
  const subagents = ctx.get('subagents')
  if (subagents === undefined || subagents === null) return undefined
  try {
    const resolved = await subagents.resolveName(agent, id, signal)
    return typeof resolved === 'string' ? resolved : undefined
  } catch {
    // A raw session id is a legitimate target as well; an unknown name and an
    // id that never settles are indistinguishable here, so the literal is
    // watched and simply never fires.
    return id
  }
}

/**
 * Sleep until the ceiling, the condition group, or a person wakes the call.
 *
 * Ordering rules the promise enforces:
 *  - `signal` aborts the whole call (Stop button, turn cancellation);
 *  - a user-role message ends the wait at once when `allow_interrupt` is set;
 *  - `/wake` ends the wait at once;
 *  - automatic conditions only count from `min_ms` on, and `all` needs every
 *    condition before the floor has any effect;
 *  - `max_ms` always ends the wait.
 *
 * @param options - context, agent, normalized spec, signals and wake registry.
 * @returns the wake reason plus the conditions that fired.
 */
function waitForWake(options) {
  const { ctx, agent, spec, signal, lifetime, publishWake } = options
  return new Promise((resolve, reject) => {
    const satisfied = new Set()
    const cleanups = []
    let settled = false
    let floorTimer
    let maxTimer

    const cleanup = () => {
      for (const dispose of cleanups.splice(0)) {
        try {
          dispose()
        } catch {
          // A teardown failure must not replace the outcome the caller sees.
        }
      }
      if (floorTimer !== undefined) clearTimeout(floorTimer)
      if (maxTimer !== undefined) clearTimeout(maxTimer)
      publishWake(undefined)
    }
    const finish = (outcome) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(outcome)
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }

    const groupMet = () => spec.conditions.length > 0
      && (spec.mode === 'all' ? satisfied.size === spec.conditions.length : satisfied.size > 0)
    const evaluate = () => {
      if (!groupMet()) return
      if (Date.now() < spec.start + spec.minMs) return
      finish({ reason: 'condition', conditions: [...satisfied] })
    }
    const satisfy = (key) => {
      if (satisfied.has(key)) return
      satisfied.add(key)
      evaluate()
    }

    publishWake(() => finish({ reason: 'manual', conditions: [] }))

    const onAbort = () => fail(signal.reason ?? new Error('sleep cancelled'))
    const onUnload = () => fail(lifetime.reason ?? new Error('sleep ended because its plugin was unloaded'))
    const offDisposed = ctx.on('agent/disposed', ({ agent: disposed }) => {
      if (disposed === agent) fail(new Error('sleep ended because the calling agent was disposed'))
    })
    signal.addEventListener('abort', onAbort, { once: true })
    lifetime.addEventListener('abort', onUnload, { once: true })
    cleanups.push(
      () => signal.removeEventListener('abort', onAbort),
      () => lifetime.removeEventListener('abort', onUnload),
      offDisposed,
    )

    if (spec.allowInterrupt) {
      cleanups.push(ctx.on('agent/inbox/inserted', (payload) => {
        if (payload === null || typeof payload !== 'object' || payload.agent !== agent) return
        if (sourceKind(payload.message) === 'user') finish({ reason: 'interrupt', conditions: [] })
      }))
    }

    const now = Date.now()
    if (spec.minMs > 0) floorTimer = setTimeout(evaluate, Math.max(0, spec.start + spec.minMs - now))
    maxTimer = setTimeout(() => finish({ reason: 'max', conditions: [] }), Math.max(0, spec.start + spec.maxMs - now))

    try {
      for (const condition of spec.conditions) {
        const key = condition.id === undefined ? condition.type : `${condition.type}:${condition.id}`
        if (condition.type === 'input' || condition.type === 'user' || condition.type === 'agent') {
          cleanups.push(ctx.on('agent/inbox/inserted', (payload) => {
            if (payload === null || typeof payload !== 'object' || payload.agent !== agent) return
            if (inputMatches(condition.type, payload.message)) satisfy(key)
          }))
          for (const message of pendingInputs(agent)) {
            if (inputMatches(condition.type, message)) satisfy(key)
          }
          continue
        }
        if (condition.type === 'job') {
          const jobs = ctx.get('jobs')
          const wantedId = condition.id
          const listed = typeof jobs.list === 'function' ? jobs.list(agent.session.id) : []
          if (wantedId !== undefined) {
            const known = Array.isArray(listed) ? listed.find(job => job !== null && typeof job === 'object' && job.id === wantedId) : undefined
            if (known === undefined) {
              throw new Error(`no background job "${wantedId}" belongs to this session; use job_list for the exact id`)
            }
            if (known.status !== 'running' && known.status !== 'stopping') {
              satisfy(key)
              continue
            }
          }
          if (jobs.events === undefined || typeof jobs.events.subscribe !== 'function') {
            throw new Error('wake_on type "job" needs job lifecycle events, which this composition does not provide')
          }
          cleanups.push(jobs.events.subscribe({ owner: agent.session.id }, (event) => {
            if (event === null || typeof event !== 'object' || event.type !== 'settled') return
            const job = event.job
            if (job === null || typeof job !== 'object') return
            if (wantedId !== undefined && job.id !== wantedId) return
            satisfy(key)
          }))
          continue
        }
        if (condition.type === 'subagent') {
          const target = condition.resolvedId
          cleanups.push(ctx.on('subagent/end', (info) => {
            if (info === null || typeof info !== 'object') return
            if (info.parentSessionId !== agent.session.id) return
            if (target !== undefined && info.id !== target) return
            satisfy(key)
          }))
          continue
        }
        throw new Error(`unsupported wake condition "${condition.type}"`)
      }
    } catch (error) {
      fail(error)
      return
    }

    // Subscribe before reading pending input, then re-check both signals so a
    // cancellation that landed during setup cannot be missed.
    if (signal.aborted) onAbort()
    else if (lifetime.aborted) onUnload()
  })
}

/** Model-facing tool definition. */
const sleepTool = {
  name: TOOL_NAME,
  description:
    'Sleep inside this session instead of running a shell `Start-Sleep`. ' +
    'The call sleeps at least `min_ms` and at most `max_ms`, and ends early as soon as its `wake_on` condition group is met ' +
    '(`wake_mode` "any" = or, "all" = and). ' +
    'The Waking control on the progress card (and `/wake`) always ends the wait; by default so does a new message from the ' +
    'person (`allow_interrupt`). ' +
    'While the call runs, a progress card above the composer shows the elapsed share, the remaining time, both bounds, the ' +
    'wake conditions, and your `note`. ' +
    'Returns the wake reason: `condition`, `max`, `interrupt`, or `manual`.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      note: {
        type: 'string',
        description: 'Shown on the progress card. Say what you are waiting for and why, in one short sentence.',
      },
      max_ms: {
        type: 'integer',
        default: DEFAULT_MAX_MS,
        description: `Ceiling in milliseconds, ${MIN_MAX_MS}..${MAX_MAX_MS} (default ${DEFAULT_MAX_MS}). The call always ends by then.`,
      },
      min_ms: {
        type: 'integer',
        default: 0,
        description: 'Floor in milliseconds, 0..max_ms (default 0). Automatic wake conditions do not end the wait before it; ' +
          'a person still can, and `max_ms` still does.',
      },
      wake_on: {
        type: 'array',
        description:
          'Automatic early-wake conditions, combined by `wake_mode`. Omit for a plain timed sleep. ' +
          'Kinds: "user" (a person wrote), "input" (any input: person, other agent, reminder), ' +
          '"agent" (input from another agent, not the person), "job" (a background job of this session settled; add ' +
          '"id" for one exact job), "subagent" (a subagent settled; add "id" with its name or session id for one exact child).',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['type'],
          properties: {
            type: { type: 'string', enum: CONDITION_TYPES },
            id: { type: 'string' },
          },
        },
      },
      wake_mode: {
        type: 'string',
        enum: ['any', 'all'],
        default: 'any',
        description: 'How multiple `wake_on` entries combine: "any" = or (default), "all" = and.',
      },
      allow_interrupt: {
        type: 'boolean',
        default: true,
        description: 'Default true: a new message from the person ends the sleep early. false ignores person input; the ' +
          'Waking control and `/wake` still end it, and `max_ms` always does.',
      },
    },
    required: ['note'],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        reason: { type: 'string', enum: WAKE_REASONS },
        conditions: { type: 'array', items: { type: 'string' } },
        elapsed_ms: { type: 'integer' },
        remaining_ms: { type: 'integer' },
        min_ms: { type: 'integer' },
        max_ms: { type: 'integer' },
        note: { type: 'string' },
      },
      required: ['reason', 'conditions', 'elapsed_ms', 'remaining_ms', 'min_ms', 'max_ms'],
    },
    render: (_args, value) => [{ type: 'text', text: describeSleep(value) }],
  },
  isConcurrencySafe: () => true,
}

/**
 * Render one settled sleep for the model.
 * @param value - the canonical result object.
 * @returns one short paragraph naming how and when the wait ended.
 */
function describeSleep(value) {
  const elapsed = Math.min(value.max_ms, Math.max(0, value.elapsed_ms))
  const seconds = (elapsed / 1000).toFixed(elapsed % 1000 === 0 ? 0 : 1)
  const how = value.reason === 'condition'
    ? `woke on its condition group (${value.conditions.join(', ') || 'none'})`
    : value.reason === 'max'
      ? 'reached its maximum bound'
      : value.reason === 'interrupt'
        ? 'was interrupted by the person'
        : 'was ended by /wake'
  return `Slept ${seconds}s (floor ${value.min_ms}ms, ceiling ${value.max_ms}ms); the wait ${how}.`
}

/**
 * Register the tool, the wake command, and the projection.
 * @param ctx - host context the bundle row is mounted in.
 */
export function apply(ctx) {
  const tools = ctx.tools
  if (tools === undefined || tools === null) throw new Error('visible-sleep: the tools service is not mounted')
  const projections = ctx.sessionProjections
  if (projections === undefined || projections === null) {
    throw new Error('visible-sleep: the sessionProjections service is not mounted')
  }

  /** Live wake handles, keyed by session id and then by tool call id. */
  const wakeHandles = new Map()
  /** Lifetime of every wait this row owns; unload rejects the pending ones. */
  const lifetime = new AbortController()
  ctx.effect(() => () => {
    lifetime.abort(new Error('visible-sleep ended its waits because the plugin was unloaded'))
  }, 'visible-sleep: waits()')

  /**
   * Publish or withdraw one wake handle.
   * @param sessionId - owning session.
   * @param callId - the tool call id.
   * @param wake - the handle, or undefined to withdraw it.
   */
  const publishWake = (sessionId, callId, wake) => {
    let handles = wakeHandles.get(sessionId)
    if (wake === undefined) {
      handles?.delete(callId)
      if (handles !== undefined && handles.size === 0) wakeHandles.delete(sessionId)
      return
    }
    if (handles === undefined) {
      handles = new Map()
      wakeHandles.set(sessionId, handles)
    }
    handles.set(callId, wake)
  }

  ctx.effect(() => tools.register({
    ...sleepTool,
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('sleep takes an object of arguments')
      const agent = exec.agent
      if (agent === undefined || agent === null || agent.session === undefined) {
        throw new Error('sleep requires the calling agent\'s own session')
      }
      const note = noteArg(args)
      const maxMs = integerArg(args, 'max_ms', DEFAULT_MAX_MS, MIN_MAX_MS, MAX_MAX_MS)
      const minMs = integerArg(args, 'min_ms', 0, 0, maxMs)
      const mode = modeArg(args)
      const allowInterrupt = interruptArg(args)
      const conditions = conditionsArg(args)
      assertConditionSupport(ctx, conditions)

      // Resolve named subagents before the clock starts, so a bad name cannot
      // burn the maximum bound before it reports itself.
      const resolved = []
      for (const condition of conditions) {
        if (condition.type !== 'subagent' || condition.id === undefined) {
          resolved.push(condition)
          continue
        }
        const target = await resolveChild(ctx, agent, condition.id, exec.signal)
        resolved.push(target === undefined ? { type: condition.type } : { type: condition.type, id: condition.id, resolvedId: target })
      }

      const sessionId = agent.session.id
      const callId = typeof exec.callId === 'string' ? exec.callId : ''
      const spec = { start: Date.now(), minMs, maxMs, mode, allowInterrupt, conditions: resolved }

      const outcome = await waitForWake({
        ctx,
        agent,
        spec,
        signal: exec.signal,
        lifetime: lifetime.signal,
        publishWake: wake => publishWake(sessionId, callId, wake),
      })

      const elapsed = Math.min(maxMs, Math.max(0, Date.now() - spec.start))
      return {
        reason: outcome.reason,
        conditions: outcome.conditions,
        elapsed_ms: elapsed,
        remaining_ms: Math.max(0, spec.maxMs - elapsed),
        min_ms: spec.minMs,
        max_ms: spec.maxMs,
        note,
      }
    },
  }), 'visible-sleep: sleep tool')

  ctx.effect(() => ctx.commands.register({
    name: COMMAND_NAME,
    definitionId: '@local/dsh-visible-sleep#wake',
    description: 'End the sleep the model is currently running in this session.',
    input: { hint: '[call id]' },
    handler: ({ agent, rawInput }) => {
      const sessionId = agent === null || agent === undefined || agent.session === undefined ? undefined : agent.session.id
      const handles = sessionId === undefined ? undefined : wakeHandles.get(sessionId)
      if (handles === undefined || handles.size === 0) {
        return { kind: 'error', text: '这个会话当前没有正在进行的睡眠。' }
      }
      const wanted = typeof rawInput === 'string' ? rawInput.trim() : ''
      if (wanted !== '') {
        const wake = handles.get(wanted)
        if (wake === undefined) return { kind: 'error', text: `这个会话里没有调用 id 为 ${wanted} 的睡眠。` }
        wake()
        return { kind: 'success', text: `已唤醒睡眠 ${wanted}。` }
      }
      const count = handles.size
      for (const wake of [...handles.values()]) wake()
      return { kind: 'success', text: `已唤醒 ${count} 个睡眠。` }
    },
  }), 'visible-sleep: /wake command')

  ctx.effect(() => {
    const registration = projections.register({
      key: PROJECTION_KEY,
      stateVersion: PROJECTION_VERSION,
      stateSchema,
      init: () => ({ actives: [] }),
      apply: applyEvent,
      wire: {
        viewSchema: stateSchema,
        view: state => state,
      },
    })
    // 0.3 returns an awaitable registration; awaiting only observes readiness.
    void Promise.resolve(registration).catch((error) => {
      ctx.logger?.warn?.(`visible-sleep: projection registration failed: ${String(error)}`)
    })
    return () => {
      try {
        const disposed = typeof registration === 'function'
          ? registration()
          : registration?.dispose?.()
        void Promise.resolve(disposed).catch(() => {})
      } catch {}
    }
  }, 'visible-sleep: projection')
}
