// visible-sleep — browser half.
//
// One progress card per live sleep, in `conversation.input.dock`, the list
// that renders above the composer card (the same seat the Todo strip uses).
// The card owns no state of its own: it reads the `visibleSleep` projection
// the Host half folds out of the session log, ticks locally between Host
// updates, and asks for an early wake through the shipped commands Remote
// (`/wake`), exactly like a person typing the command.
//
// Everything this row adds is registered inside `apply` and removed with it.
window.__ModuleLoader__.load({
  id: '@local/dsh-visible-sleep',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ID = '@local/dsh-visible-sleep'
    const NS = 'visibleSleep'
    const SLOT = 'conversation.input.dock'
    const PANEL_SLOT = 'sidebar.right.pane.tab'
    const PANEL_KIND = 'visible-sleep'

    /** Local clock cadence while a sleep runs; the Host publishes only events. */
    const TICK_MS = 250

    /** A card whose deadline passed this long ago is stale (a killed session). */
    const STALE_MS = 2000

    /** How long a failed wake keeps its note on the card. */
    const FAILURE_MS = 4000

    // ── copy ────────────────────────────────────────────────────────────────
    const zh = {
      'card.title': '睡眠中',
      'card.aria': '模型睡眠进度',
      'card.progress': '进度',
      'card.elapsed': '已睡',
      'card.remaining': '剩余',
      'card.min': '最短',
      'card.max': '最长',
      'card.conditions': '唤醒条件',
      'card.mode.any': '任一满足',
      'card.mode.all': '全部满足',
      'card.none': '无自动唤醒条件',
      'card.interrupt.on': '人工可随时打断',
      'card.interrupt.off': '人工消息不会打断',
      'card.wake': '唤醒',
      'card.waking': '唤醒中…',
      'card.wake.aria': '提前唤醒这个睡眠',
      'card.wake.failed': '唤醒失败',
      'cond.input': '任何新输入',
      'cond.user': '人工消息',
      'cond.agent': '代理消息',
      'cond.job': '后台任务结束',
      'cond.subagent': '子代理结束',
      'panel.title': '睡眠',
      'panel.description': '查看所有正在睡眠的模型：进度、剩余时间、唤醒条件与唤醒按钮，包含子代理',
      'panel.empty': '没有正在进行的睡眠',
      'panel.emptyHint': '模型调用 sleep 时这里会显示进度；子代理的睡眠也列在这里。',
      'panel.group.self': '本会话',
      'panel.group.child': '子代理',
      'panel.open': '打开睡眠面板',
    }
    const en = {
      'card.title': 'Sleeping',
      'card.aria': 'Model sleep progress',
      'card.progress': 'Progress',
      'card.elapsed': 'Elapsed',
      'card.remaining': 'Remaining',
      'card.min': 'Min',
      'card.max': 'Max',
      'card.conditions': 'Wake when',
      'card.mode.any': 'any',
      'card.mode.all': 'all',
      'card.none': 'no automatic condition',
      'card.interrupt.on': 'the person can interrupt at any time',
      'card.interrupt.off': 'person messages do not interrupt',
      'card.wake': 'Wake',
      'card.waking': 'Waking…',
      'card.wake.aria': 'Wake this sleep early',
      'card.wake.failed': 'Wake failed',
      'cond.input': 'any new input',
      'cond.user': 'a person message',
      'cond.agent': 'an agent message',
      'cond.job': 'a background job ends',
      'cond.subagent': 'a subagent ends',
      'panel.title': 'Sleep',
      'panel.description': 'Every model that is sleeping right now: progress, remaining time, wake conditions, and the Wake control, subagents included',
      'panel.empty': 'No sleep in progress',
      'panel.emptyHint': 'A running sleep call shows its progress here; a subagent sleep is listed here too.',
      'panel.group.self': 'This session',
      'panel.group.child': 'Subagent',
      'panel.open': 'Open the sleep panel',
    }

    // ── helpers ─────────────────────────────────────────────────────────────

    /**
     * Render a millisecond count as `m:ss` (or `h:mm:ss` past an hour).
     * @param ms - remaining or elapsed milliseconds.
     * @returns the clock text.
     */
    function formatClock(ms) {
      const total = Math.max(0, Math.round((Number.isFinite(ms) ? ms : 0) / 1000))
      const seconds = total % 60
      const minutes = Math.floor(total / 60)
      const pad = (value) => (value < 10 ? '0' + value : String(value))
      if (minutes < 60) return `${minutes}:${pad(seconds)}`
      return `${Math.floor(minutes / 60)}:${pad(minutes % 60)}:${pad(seconds)}`
    }

    /** @param active - one projected sleep. @param now - current wall time. @returns 0..1 elapsed share. */
    function shareOf(active, now) {
      const max = typeof active.maxMs === 'number' && active.maxMs > 0 ? active.maxMs : 0
      if (max === 0) return 1
      const elapsed = Number.isFinite(now) ? now - active.start : 0
      return Math.min(1, Math.max(0, elapsed / max))
    }

    /**
     * Whether a projected record can still be a running call.
     * @param active - one projected sleep.
     * @param now - current wall time.
     * @returns false for a record that is malformed or past its own deadline.
     */
    function isLive(active, now) {
      return active !== null && typeof active === 'object'
        && typeof active.start === 'number'
        && typeof active.maxMs === 'number'
        && now <= active.start + active.maxMs + STALE_MS
    }

    /**
     * Short label of one sleep, used to tell several cards apart in a
     * screen reader.
     * @param active - one projected sleep.
     * @returns the note, bounded, or an empty string.
     */
    function noteLabel(active) {
      const note = typeof active.note === 'string' ? active.note.trim() : ''
      return note.length > 60 ? note.slice(0, 59) + '…' : note
    }

    /**
     * Localized label of one wake condition.
     * @param condition - `{ type, id? }`.
     * @param t - locale translator.
     * @returns the label text.
     */
    function conditionLabel(condition, t) {
      const type = condition !== null && typeof condition === 'object' ? condition.type : undefined
      const known = ['input', 'user', 'agent', 'job', 'subagent'].includes(type)
      const base = known ? t('cond.' + type) : String(type ?? '?')
      const id = condition !== null && typeof condition === 'object' && typeof condition.id === 'string' ? condition.id : ''
      return id === '' ? base : base + ' · ' + id
    }

    /** Deepest descendant level the panel walks. */
    const MAX_DEPTH = 8

    /** Identity of one wake target inside the panel: session plus call. */
    function wakeKey(sessionId, callId) {
      return String(sessionId ?? '') + '\u0000' + String(callId ?? '')
    }

    /**
     * Whether one slot carries a registration this plugin owns.
     * @param ctx - client context carrying the slot registry.
     * @param slot - exact slot key.
     * @param match - predicate over one registry row.
     * @returns whether such a row exists; false on a missing registry.
     */
    function hasSeat(ctx, slot, match) {
      try {
        const slots = ctx.get('slots')
        const rows = typeof slots?.entries === 'function' ? slots.entries(slot) ?? [] : []
        return rows.some(row => row !== null && typeof row === 'object' && match(row))
      } catch {
        return false
      }
    }

    /**
     * Resolve the Session a slot occupant belongs to.
     *
     * Session-scoped slots pass `sessionId`; the `session` object is the
     * documented alternative. There is deliberately no "currently viewed
     * Session" fallback: a page may have several live conversations, and a
     * header entry that guessed the wrong one would report someone else's
     * sleeps.
     * @param props - the slot props.
     * @returns the Session id, or undefined.
     */
    function sessionIdOf(props) {
      if (props === null || typeof props !== 'object') return undefined
      if (typeof props.sessionId === 'string' && props.sessionId !== '') return props.sessionId
      if (props.session !== null && typeof props.session === 'object' && typeof props.session.id === 'string') {
        return props.session.id
      }
      return undefined
    }

    /**
     * Collect every live sleep in one Session tree from the catalog snapshot.
     *
     * The session list carries every known Session's summary projection values
     * (`projectionsBySession[id].values`), child Sessions included, so the panel
     * needs no retain and no extra Host round trip: the same value the child's
     * own composer card reads is available here under the child's id.
     *
     * @param list - the sessions list snapshot, or anything else.
     * @param rootId - the Session whose subtree to read.
     * @param now - current wall time.
     * @returns one group per Session with a live sleep, and their total.
     */
    function sleepGroupsOf(list, rootId, now) {
      const groups = []
      if (list === null || typeof list !== 'object') return { groups, total: 0 }
      const byId = list.byId
      const projections = list.projectionsBySession
      if (byId === null || typeof byId !== 'object') return { groups, total: 0 }
      if (projections === null || typeof projections !== 'object') return { groups, total: 0 }
      if (typeof rootId !== 'string' || rootId === '') return { groups, total: 0 }

      const children = new Map()
      for (const id of Object.keys(byId)) {
        const row = byId[id]
        const parentId = row !== null && typeof row === 'object' ? row.parentId : undefined
        if (typeof parentId !== 'string' || parentId === '') continue
        const bucket = children.get(parentId)
        if (bucket === undefined) children.set(parentId, [id])
        else bucket.push(id)
      }

      const visited = new Set()
      const queue = [{ id: rootId, depth: 0 }]
      let total = 0
      for (let step = queue.shift(); step !== undefined; step = queue.shift()) {
        if (visited.has(step.id) || step.depth > MAX_DEPTH) continue
        visited.add(step.id)
        const value = projections[step.id]?.values?.visibleSleep
        const actives = value !== null && typeof value === 'object' && Array.isArray(value.actives) ? value.actives : []
        const sleeps = actives.filter(record => isLive(record, now))
        if (sleeps.length > 0) {
          const row = byId[step.id]
          const title = row !== null && typeof row === 'object' && typeof row.displayTitle === 'string'
            ? row.displayTitle
            : ''
          groups.push({
            id: step.id,
            depth: step.depth,
            isSelf: step.id === rootId,
            title: title === '' ? step.id : title,
            sleeps,
          })
          total += sleeps.length
        }
        for (const child of children.get(step.id) ?? []) queue.push({ id: child, depth: step.depth + 1 })
      }
      return { groups, total }
    }

    /** The crescent-moon mark used by the card, the panel, and the header entry. */
    function MoonIcon({ size = 14 }) {
      return h('svg', { viewBox: '0 0 24 24', width: size, height: size, focusable: 'false' },
        h('path', {
          d: 'M20.5 14.4A8.6 8.6 0 0 1 9.6 3.5a8.7 8.7 0 1 0 10.9 10.9Z',
          fill: 'currentColor',
        }))
    }

    /**
     * `/wake` line for one sleep: the exact call when its id is shell-safe,
     * otherwise the session-wide form.
     * @param callId - the projected tool call id.
     * @returns the command line.
     */
    function wakeLine(callId) {
      return typeof callId === 'string' && /^[A-Za-z0-9_-]+$/.test(callId) ? `/wake ${callId}` : '/wake'
    }

    /**
     * Run one slash command in this Session through the shipped commands Remote.
     * @param ctx - the plugin's client context.
     * @param sessionId - the Session the card belongs to.
     * @param line - complete command line, e.g. `/wake`.
     * @returns the settled command result.
     */
    async function runCommand(ctx, sessionId, line) {
      const commands = ctx.remote === undefined ? undefined : ctx.remote.commands
      if (commands === undefined || commands === null || typeof commands.execute !== 'function') {
        throw new Error('commands remote unavailable')
      }
      if (typeof sessionId !== 'string' || sessionId === '') throw new Error('no session')
      const execution = await commands.execute(sessionId, line, [])
      const result = execution !== null && typeof execution === 'object' && execution.result !== undefined
        ? execution.result
        : execution
      if (result !== null && typeof result === 'object' && result.kind === 'error') {
        throw new Error(typeof result.text === 'string' && result.text !== '' ? result.text : 'command failed')
      }
      return result
    }

    /** Required client services. */
    const inject = ['slots', 'locale', 'remote', 'remote.commands']

    /**
     * Install the dictionaries, the stylesheet, and the sleep card.
     * @param ctx - client Cordis context.
     */
    function apply(ctx) {
      const fallbackTranslate = ctx.locale.bind(NS)
      /**
       * What the card last rendered, reported by the read-only inspect provider
       * below so a live page can be checked without a screenshot.
       */
      let lastRendered = { cards: 0, notes: [], at: 0 }
      /** Panel and header render records, same purpose. */
      let lastPanel = { rows: 0, groups: 0, at: 0 }
      let lastHeader = { count: -1, at: 0 }

      ctx.effect(() => ctx.locale.register(NS, { zh, en }), ID + ': dictionaries')

      ctx.effect(() => {
        if (typeof document === 'undefined') return () => {}
        const marker = ID + '/card.css'
        const selector = 'style[data-plugin-css=' + JSON.stringify(marker) + ']'
        if (document.querySelector(selector) !== null) return () => {}
        const tag = document.createElement('style')
        tag.dataset.plugin = ID
        tag.dataset.pluginCss = marker
        tag.textContent = CSS
        document.head.appendChild(tag)
        return () => tag.remove()
      }, ID + ': styles')

      /**
       * A clock that advances only while something is on screen.
       * @param active - whether a card is visible.
       * @returns the current wall time.
       */
      function useClock(active) {
        const [now, setNow] = React.useState(() => Date.now())
        React.useEffect(() => {
          if (!active) return undefined
          setNow(Date.now())
          const timer = setInterval(() => setNow(Date.now()), TICK_MS)
          return () => clearInterval(timer)
        }, [active])
        return now
      }

      /**
       * Follow one observable snapshot source.
       * @param source - an object with `getSnapshot` and optionally `subscribe`.
       * @param pollMs - also re-read the snapshot on this interval; the session
       *   catalog publishes summary-projection updates without a guaranteed
       *   notification, so a slow poll keeps a live count honest.
       * @returns the latest snapshot, or undefined without a source.
       */
      function useObservable(source, pollMs = 0) {
        const [snapshot, setSnapshot] = React.useState(() => {
          try {
            return source === undefined || source === null ? undefined : source.getSnapshot?.()
          } catch {
            return undefined
          }
        })
        React.useEffect(() => {
          if (source === undefined || source === null) return undefined
          let live = true
          const read = () => {
            if (!live) return
            try {
              setSnapshot(source.getSnapshot?.())
            } catch {
              // A closing source keeps its last snapshot.
            }
          }
          read()
          const off = typeof source.subscribe === 'function' ? source.subscribe(read) : undefined
          const timer = pollMs > 0 ? setInterval(read, pollMs) : undefined
          return () => {
            live = false
            if (typeof off === 'function') off()
            if (timer !== undefined) clearInterval(timer)
          }
        }, [source, pollMs])
        return snapshot
      }

      /**
       * One wake request at a time, with a short-lived failure note.
       * @returns the in-flight target key, the failure, and the wake action.
       */
      function useWaker() {
        const [busy, setBusy] = React.useState('')
        const [failed, setFailed] = React.useState(null)
        React.useEffect(() => {
          if (failed === null) return undefined
          const timer = setTimeout(() => setFailed(null), FAILURE_MS)
          return () => clearTimeout(timer)
        }, [failed])
        const wake = (sessionId, callId) => {
          if (busy !== '') return
          if (typeof sessionId !== 'string' || sessionId === '') return
          setBusy(wakeKey(sessionId, callId))
          setFailed(null)
          Promise.resolve()
            .then(() => runCommand(ctx, sessionId, wakeLine(callId)))
            .catch((error) => {
              setFailed({
                key: wakeKey(sessionId, callId),
                text: error instanceof Error ? error.message : String(error),
              })
            })
            .finally(() => { setBusy('') })
        }
        return { busy, failed, wake }
      }

      /**
       * One card: bounds, elapsed share, remaining time, conditions, note, and
       * the wake control.
       * @param props - active record, clock, translator, wake state and callback.
       */
      function SleepRow({ active, now, translate, onWake, busy, pending, failure }) {
        const share = shareOf(active, now)
        const maxMs = typeof active.maxMs === 'number' ? active.maxMs : 0
        const minMs = typeof active.minMs === 'number' ? active.minMs : 0
        const elapsed = Math.min(maxMs, Math.max(0, now - active.start))
        const remaining = Math.max(0, maxMs - elapsed)
        const pct = Math.round(share * 100)
        const note = typeof active.note === 'string' ? active.note : ''
        const conditions = Array.isArray(active.conditions) ? active.conditions : []
        const mode = active.mode === 'all' ? translate('card.mode.all') : translate('card.mode.any')
        const conditionText = conditions.length === 0
          ? translate('card.none')
          : conditions.map(condition => conditionLabel(condition, translate)).join('、')
        const interrupt = active.allowInterrupt === true ? translate('card.interrupt.on') : translate('card.interrupt.off')
        const clue = noteLabel(active)
        const wakeLabel = pending ? translate('card.waking') : translate('card.wake')

        return h('section', {
          className: 'dshvs_card',
          role: 'group',
          'aria-label': clue === '' ? translate('card.aria') : translate('card.aria') + ' · ' + clue,
          'data-testid': 'visible-sleep-card',
        },
        h('div', { className: 'dshvs_top' },
          h('span', { className: 'dshvs_mark', 'aria-hidden': true }, h(MoonIcon, { size: 14 })),
          h('span', { className: 'dshvs_title' }, translate('card.title')),
          h('span', { className: 'dshvs_note', title: note }, note),
          h('button', {
            type: 'button',
            className: 'dshvs_wake',
            'aria-label': clue === ''
              ? translate('card.wake.aria')
              : translate('card.wake.aria') + ' · ' + clue,
            disabled: busy === true,
            title: failure !== undefined
              ? translate('card.wake.failed') + ' · ' + failure
              : translate('card.wake.aria'),
            onClick: onWake,
          }, wakeLabel)),
        h('div', {
          className: 'dshvs_track',
          role: 'progressbar',
          'aria-label': translate('card.progress'),
          'aria-valuemin': 0,
          'aria-valuemax': 100,
          'aria-valuenow': pct,
          'aria-valuetext': translate('card.elapsed') + ' ' + formatClock(elapsed) +
            ' · ' + translate('card.remaining') + ' ' + formatClock(remaining),
        },
        h('div', { className: 'dshvs_fill', style: { width: pct + '%' } }),
        minMs > 0 && minMs < maxMs
          ? h('span', { className: 'dshvs_floor', style: { left: (minMs / maxMs) * 100 + '%' }, 'aria-hidden': true })
          : null),
        h('div', { className: 'dshvs_meta' },
          h('span', { className: 'dshvs_cell' }, translate('card.progress') + ' ' + pct + '%'),
          h('span', { className: 'dshvs_sep', 'aria-hidden': true }, '·'),
          h('span', { className: 'dshvs_cell' }, translate('card.elapsed') + ' ' + formatClock(elapsed)),
          h('span', { className: 'dshvs_sep', 'aria-hidden': true }, '·'),
          h('span', { className: 'dshvs_cell' }, translate('card.remaining') + ' ' + formatClock(remaining)),
          h('span', { className: 'dshvs_sep', 'aria-hidden': true }, '·'),
          h('span', { className: 'dshvs_cell' }, translate('card.min') + ' ' + formatClock(minMs)),
          h('span', { className: 'dshvs_sep', 'aria-hidden': true }, '·'),
          h('span', { className: 'dshvs_cell' }, translate('card.max') + ' ' + formatClock(maxMs))),
        h('div', { className: 'dshvs_conds' },
          h('span', { className: 'dshvs_conds_label' }, translate('card.conditions')),
          conditions.length === 0 ? null : h('span', { className: 'dshvs_conds_mode' }, mode),
          h('span', { className: 'dshvs_conds_list' }, conditionText),
          h('span', { className: 'dshvs_hint' }, interrupt),
          failure !== undefined
            ? h('span', { className: 'dshvs_error', role: 'status' }, translate('card.wake.failed'))
            : null))
      }

      /**
       * The dock entry: one stack of cards, nothing while no sleep runs.
       * @param props - slot props (`sessionId`, `session`, `useProjection`, `t`).
       */
      function SleepDock(props) {
        const translate = typeof props.t === 'function' ? props.t : fallbackTranslate
        const readProjection = typeof props.useProjection === 'function' ? props.useProjection : () => undefined
        const projected = readProjection('visibleSleep')
        const actives = projected !== null && typeof projected === 'object' && Array.isArray(projected.actives)
          ? projected.actives
          : []
        const live = actives.filter(active => isLive(active, Date.now()))
        const now = useClock(live.length > 0)
        const waker = useWaker()
        const sessionId = sessionIdOf(props)

        const visible = live.filter(active => isLive(active, now))
        lastRendered = {
          cards: visible.length,
          notes: visible.map(active => (typeof active.note === 'string' ? active.note.slice(0, 120) : '')),
          at: Date.now(),
        }
        if (visible.length === 0) return null

        return h('div', { className: 'dshvs_stack' },
          visible.map(active => {
            const key = wakeKey(sessionId, active.callId)
            return h(SleepRow, {
              key: active.callId,
              active,
              now,
              translate,
              busy: waker.busy !== '',
              pending: waker.busy === key,
              failure: waker.failed !== null && waker.failed.key === key ? waker.failed.text : undefined,
              onWake: () => waker.wake(sessionId, active.callId),
            })
          }))
      }

      ctx.effect(
        () => ctx.slots.inject(SLOT, () => ctx.slots.register({
          name: SLOT,
          id: 'visible-sleep',
          order: -10,
          locale: NS,
        }, SleepDock)),
        ID + ': sleep card',
      )

      // ── sidebar panel: every sleep of the Session tree ────────────────────
      // A subagent's sleep runs in its own Session, so its composer card never
      // reaches this page. The session catalog already carries each known
      // Session's summary projection values — child Sessions included — so one
      // right-sidebar panel can show them all, with the same numbers and the
      // same `/wake` command, without retaining those Sessions.
      if (typeof ctx.inject === 'function') {
        ctx.inject(['sidebarRightTabs', 'sidebarRight', 'sessions'], (scope) => {
          /** One sleep row inside the panel. */
          function PanelSleepRow({ record, now, translate, waker, sessionId }) {
            const key = wakeKey(sessionId, record.callId)
            const share = shareOf(record, now)
            const maxMs = typeof record.maxMs === 'number' ? record.maxMs : 0
            const minMs = typeof record.minMs === 'number' ? record.minMs : 0
            const elapsed = Math.min(maxMs, Math.max(0, now - record.start))
            const remaining = Math.max(0, maxMs - elapsed)
            const pct = Math.round(share * 100)
            const note = typeof record.note === 'string' ? record.note : ''
            const conditions = Array.isArray(record.conditions) ? record.conditions : []
            const mode = record.mode === 'all' ? translate('card.mode.all') : translate('card.mode.any')
            const conditionText = conditions.length === 0
              ? translate('card.none')
              : conditions.map(condition => conditionLabel(condition, translate)).join('、')
            const pending = waker.busy === key
            const failure = waker.failed !== null && waker.failed.key === key ? waker.failed.text : undefined

            return h('div', { className: 'dshvs_pRow', 'data-testid': 'visible-sleep-panel-row' },
              h('div', { className: 'dshvs_pHead' },
                h('span', { className: 'dshvs_pNote', title: note }, note),
                h('button', {
                  type: 'button',
                  className: 'dshvs_wake',
                  disabled: waker.busy !== '',
                  'aria-label': translate('card.wake.aria'),
                  title: failure !== undefined
                    ? translate('card.wake.failed') + ' · ' + failure
                    : translate('card.wake.aria'),
                  onClick: () => waker.wake(sessionId, record.callId),
                }, pending ? translate('card.waking') : translate('card.wake'))),
              h('div', {
                className: 'dshvs_track',
                role: 'progressbar',
                'aria-label': translate('card.progress'),
                'aria-valuemin': 0,
                'aria-valuemax': 100,
                'aria-valuenow': pct,
                'aria-valuetext': translate('card.elapsed') + ' ' + formatClock(elapsed) +
                  ' · ' + translate('card.remaining') + ' ' + formatClock(remaining),
              },
              h('div', { className: 'dshvs_fill', style: { width: pct + '%' } }),
              minMs > 0 && minMs < maxMs
                ? h('span', { className: 'dshvs_floor', style: { left: (minMs / maxMs) * 100 + '%' }, 'aria-hidden': true })
                : null),
              h('div', { className: 'dshvs_pMeta' },
                h('span', null, translate('card.remaining') + ' ' + formatClock(remaining)),
                h('span', { className: 'dshvs_sep', 'aria-hidden': true }, '·'),
                h('span', null, translate('card.min') + ' ' + formatClock(minMs)),
                h('span', { className: 'dshvs_sep', 'aria-hidden': true }, '·'),
                h('span', null, translate('card.max') + ' ' + formatClock(maxMs))),
              h('div', { className: 'dshvs_pConds' },
                h('span', { className: 'dshvs_pCondsLabel' }, translate('card.conditions')),
                conditions.length === 0 ? null : h('span', { className: 'dshvs_conds_mode' }, mode),
                h('span', { className: 'dshvs_pCondsList' }, conditionText)),
              failure !== undefined
                ? h('span', { className: 'dshvs_error', role: 'status' }, translate('card.wake.failed'))
                : null)
          }

          /** The panel body: one group per Session that has a live sleep. */
          function SleepPanel(props) {
            const translate = typeof props.t === 'function' ? props.t : fallbackTranslate
            const sessionId = sessionIdOf(props)
            const list = useObservable(scope.sessions.list, 1000)
            const preview = sleepGroupsOf(list, sessionId, Date.now())
            const now = useClock(preview.total > 0)
            const waker = useWaker()
            const collected = sleepGroupsOf(list, sessionId, now)
            const total = collected.total
            lastPanel = {
              rows: total,
              groups: collected.groups.length,
              at: Date.now(),
            }

            return h('div', { className: 'dshvs_panel', 'data-testid': 'visible-sleep-panel' },
              h('div', { className: 'dshvs_pHeadRow' },
                h('span', { className: 'dshvs_mark', 'aria-hidden': true }, h(MoonIcon, { size: 15 })),
                h('span', { className: 'dshvs_pTitle' }, translate('panel.title')),
                total > 0 ? h('span', { className: 'dshvs_pCount' }, String(total)) : null),
              total === 0
                ? h('div', { className: 'dshvs_pEmpty' },
                  h('div', { className: 'dshvs_pEmptyTitle' }, translate('panel.empty')),
                  h('div', { className: 'dshvs_pEmptyHint' }, translate('panel.emptyHint')))
                : h('div', { className: 'dshvs_pList' },
                  collected.groups.map(group => h('div', { className: 'dshvs_pGroup', key: group.id },
                    h('div', { className: 'dshvs_pGroupHead' },
                      h('span', { className: 'dshvs_pGroupKind' },
                        group.isSelf ? translate('panel.group.self') : translate('panel.group.child')),
                      h('span', { className: 'dshvs_pGroupTitle', title: group.title }, group.title)),
                    group.sleeps.map(record => h(PanelSleepRow, {
                      key: record.callId,
                      record,
                      now,
                      translate,
                      waker,
                      sessionId: group.id,
                    }))))))
          }

          /** Header entry: one click opens the panel, the badge counts live sleeps. */
          function OpenButton(props) {
            const translate = typeof props.t === 'function' ? props.t : fallbackTranslate
            const sessionId = sessionIdOf(props)
            const list = useObservable(scope.sessions.list, 1500)
            const total = sleepGroupsOf(list, sessionId, Date.now()).total
            lastHeader = { count: total, at: Date.now(), sessionId: typeof sessionId === 'string' ? sessionId : '' }
            const label = total > 0 ? translate('panel.open') + ' · ' + total : translate('panel.open')

            return h('button', {
              type: 'button',
              className: 'dshvs_hdrBtn',
              'data-active': total > 0 ? 'true' : 'false',
              'aria-label': label,
              title: label,
              onClick: () => {
                try {
                  scope.sidebarRight.openTab(PANEL_KIND)
                } catch {
                  // A collapsing right bar needs no further action.
                }
              },
            },
            h('span', { className: 'dshvs_hdrIcon', 'aria-hidden': true }, h(MoonIcon, { size: 15 })),
            total > 0 ? h('span', { className: 'dshvs_badge' }, String(total)) : null)
          }

          scope.effect(() => scope.sidebarRightTabs.register({
            id: ID,
            kind: PANEL_KIND,
            priority: 'extension',
            title: () => fallbackTranslate('panel.title'),
            guide: [{
              id: PANEL_KIND,
              order: 70,
              title: () => fallbackTranslate('panel.title'),
              description: () => fallbackTranslate('panel.description'),
              icon: MoonIcon,
            }],
          }), ID + ': sidebar tab type')

          scope.effect(() => scope.slots.inject(PANEL_SLOT, () => scope.slots.register({
            name: PANEL_SLOT,
            key: ID,
            locale: NS,
          }, SleepPanel)), ID + ': sidebar panel')

          scope.effect(() => scope.slots.inject('conversation.session.header.utilities', () => scope.slots.register({
            name: 'conversation.session.header.utilities',
            id: 'visible-sleep-open',
            order: 32,
            locale: NS,
            label: () => fallbackTranslate('panel.open'),
          }, OpenButton)), ID + ': header entry')
        })
      }

      // Read-only diagnostic provider: its presence proves the Client half
      // activated, and it reports the dock entry plus what the card last
      // rendered. The model reaches it through `cordis_inspect_query` (Client
      // provider `VisibleSleep`, method `status`); it can never change runtime
      // state. Skipped in a composition without the Cordis inspect runner.
      if (typeof ctx.inject === 'function') {
        ctx.inject(['cordisInspect'], (scope) => {
          scope.effect(() => scope.cordisInspect.register({
            manifest: {
              id: 'VisibleSleep',
              description: 'Live visible-sleep card status: the composer-dock entry and the cards the last render produced.',
              methods: [{
                name: 'status',
                description: 'Report the registered dock entry, the stylesheet, and the sleeps the card last rendered.',
                inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                outputSchema: { description: 'JSON data owned by this inspect provider.' },
              }],
            },
            query(method) {
              if (method !== 'status') throw new Error(`unknown VisibleSleep inspect method "${method}"`)
              let entry = null
              try {
                const slots = ctx.get('slots')
                const rows = typeof slots?.entries === 'function' ? slots.entries(SLOT) ?? [] : []
                const mine = rows.find(row => row !== null && typeof row === 'object' && row.options?.id === 'visible-sleep')
                if (mine !== undefined) {
                  entry = {
                    id: mine.options.id,
                    order: typeof mine.options.order === 'number' ? mine.options.order : null,
                    locale: typeof mine.options.locale === 'string' ? mine.options.locale : null,
                  }
                }
              } catch {
                // A mid-teardown registry still leaves a useful report.
                entry = null
              }
              let styles = false
              try {
                styles = typeof document !== 'undefined'
                  && document.querySelector('style[data-plugin-css=' + JSON.stringify(ID + '/card.css') + ']') !== null
              } catch {
                styles = false
              }
              // Bounded snapshot of the session tree's sleep projection values,
              // used to confirm that child sessions reach the page.
              const sessions = []
              try {
                const service = ctx.get('sessions')
                const state = service?.list?.getSnapshot?.()
                const byId = state?.byId ?? {}
                const projections = state?.projectionsBySession ?? {}
                for (const id of Object.keys(byId).slice(0, 40)) {
                  const row = byId[id]
                  const value = projections[id]?.values?.visibleSleep
                  const cards = value !== null && typeof value === 'object' && Array.isArray(value.actives)
                    ? value.actives.length
                    : 0
                  sessions.push({
                    id,
                    parentId: typeof row?.parentId === 'string' ? row.parentId : null,
                    running: row?.running === true,
                    cards,
                  })
                }
              } catch {
                // The list is optional for this report.
              }
              return {
                active: true,
                slot: SLOT,
                entry,
                seats: {
                  dock: entry !== null,
                  pane: hasSeat(ctx, PANEL_SLOT, row => typeof row?.options?.key === 'string' && row.options.key === ID),
                  header: hasSeat(ctx, 'conversation.session.header.utilities', row => row?.options?.id === 'visible-sleep-open'),
                },
                styles,
                cards: lastRendered.cards,
                notes: lastRendered.notes,
                renderedAt: lastRendered.at,
                panel: lastPanel,
                header: lastHeader,
                sessions,
              }
            },
          }))
        })
      }
    }

    // ── styles ──────────────────────────────────────────────────────────────
    // Only `--dsw-alias-*` tokens, the same family the neighbouring composer
    // surfaces use, so the card follows light/dark and every theme. Two token
    // pairs need care in the light theme, where every `bg-layer-*` token is the
    // same near-white: the outline is `border-l2` (10% ink) and the progress
    // track reuses it, while the minimum marker is the card colour itself so it
    // stays visible both on the track and on the near-black / near-white fill.
    // The outer width repeats the Todo dock's formula: both live in the same
    // list slot, so both must line up with the composer card.
    const CSS = [
      '.dshvs_stack{box-sizing:border-box;flex:none;display:flex;flex-direction:column;gap:8px;margin:0 auto;',
      'width:calc(100% - var(--dsh-composer-side-clearance) - var(--dsh-composer-side-clearance) - ',
      'var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset) - ',
      'var(--dsh-composer-dock-inset));',
      'max-width:calc(var(--dsh-composer-card-max-width) - var(--dsh-composer-dock-inset) - ',
      'var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset));}',
      '.dshvs_card{display:flex;flex-direction:column;gap:7px;padding:9px 12px;',
      'border-radius:var(--dsw-radius-md,12px);border:1px solid var(--dsw-alias-border-l2);',
      'background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);}',
      '.dshvs_top{display:flex;align-items:flex-start;gap:8px;min-width:0;}',
      '.dshvs_mark{display:grid;flex:none;place-items:center;height:20px;color:var(--dsw-alias-brand-primary);}',
      '.dshvs_title{flex:none;font-size:13px;line-height:20px;font-weight:600;color:var(--dsw-alias-label-primary);}',
      '.dshvs_note{flex:1 1 auto;min-width:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);',
      'word-break:break-word;}',
      '.dshvs_wake{flex:none;height:22px;padding:0 10px;border-radius:999px;cursor:pointer;font:inherit;font-size:12px;',
      'line-height:1;border:1px solid var(--dsw-alias-border-l2);background-color:transparent;',
      'color:var(--dsw-alias-label-secondary);transition:background-color .15s ease,color .15s ease;}',
      '.dshvs_wake:hover:not(:disabled){background-color:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);}',
      '.dshvs_wake:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px;}',
      '.dshvs_wake:disabled{cursor:progress;}',
      '.dshvs_track{position:relative;height:6px;border-radius:999px;background:var(--dsw-alias-border-l2);overflow:hidden;}',
      '.dshvs_fill{position:absolute;inset:0 auto 0 0;border-radius:999px;background:var(--dsw-alias-brand-primary);',
      'transition:width .2s linear;}',
      '.dshvs_floor{position:absolute;top:0;bottom:0;width:2px;background:var(--dsw-alias-bg-layer-1);}',
      '.dshvs_meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:13px;line-height:20px;',
      'color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;}',
      '.dshvs_sep{color:var(--dsw-alias-label-tertiary);}',
      '.dshvs_cell{white-space:nowrap;}',
      '.dshvs_conds{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:13px;line-height:20px;}',
      '.dshvs_conds_label{flex:none;color:var(--dsw-alias-label-primary);font-weight:500;}',
      '.dshvs_conds_mode{flex:none;padding:0 6px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);',
      'color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px;}',
      '.dshvs_conds_list{flex:1 1 auto;min-width:0;color:var(--dsw-alias-label-secondary);}',
      '.dshvs_hint{flex:none;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);}',
      '.dshvs_error{flex:none;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary);}',
      // ── right-sidebar panel ──────────────────────────────────────────────
      '.dshvs_panel{display:flex;flex-direction:column;gap:10px;padding:12px;box-sizing:border-box;}',
      '.dshvs_pHeadRow{display:flex;align-items:center;gap:8px;}',
      '.dshvs_pTitle{font-size:14px;line-height:20px;font-weight:600;color:var(--dsw-alias-label-primary);}',
      '.dshvs_pCount{font-size:11px;line-height:16px;padding:0 6px;border-radius:999px;',
      'border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);}',
      '.dshvs_pList{display:flex;flex-direction:column;gap:12px;}',
      '.dshvs_pGroup{display:flex;flex-direction:column;gap:8px;}',
      '.dshvs_pGroupHead{display:flex;align-items:baseline;gap:6px;min-width:0;}',
      '.dshvs_pGroupKind{flex:none;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);}',
      '.dshvs_pGroupTitle{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
      'font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);}',
      '.dshvs_pRow{display:flex;flex-direction:column;gap:6px;padding:8px 10px;',
      'border-radius:var(--dsw-radius-md,10px);border:1px solid var(--dsw-alias-border-l2);',
      'background:var(--dsw-alias-bg-layer-1);}',
      '.dshvs_pHead{display:flex;align-items:flex-start;gap:8px;}',
      '.dshvs_pNote{flex:1 1 auto;min-width:0;font-size:12px;line-height:18px;',
      'color:var(--dsw-alias-label-primary);word-break:break-word;}',
      '.dshvs_pMeta{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:11px;line-height:16px;',
      'color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;}',
      '.dshvs_pConds{display:flex;flex-wrap:wrap;align-items:center;gap:5px;font-size:11px;line-height:16px;',
      'color:var(--dsw-alias-label-secondary);}',
      '.dshvs_pCondsLabel{flex:none;color:var(--dsw-alias-label-tertiary);}',
      '.dshvs_pCondsList{flex:1 1 auto;min-width:0;}',
      '.dshvs_pEmpty{display:flex;flex-direction:column;gap:6px;padding:16px 2px;',
      'color:var(--dsw-alias-label-tertiary);}',
      '.dshvs_pEmptyTitle{font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);}',
      '.dshvs_pEmptyHint{font-size:12px;line-height:18px;}',
      '.dshvs_hdrBtn{display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 8px;border-radius:999px;',
      'border:1px solid var(--dsw-alias-border-l2);background-color:transparent;color:var(--dsw-alias-label-secondary);',
      'font:inherit;font-size:12px;line-height:1;cursor:pointer;transition:background-color .15s ease,color .15s ease;}',
      '.dshvs_hdrBtn:hover{background-color:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);}',
      '.dshvs_hdrBtn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px;}',
      '.dshvs_hdrBtn[data-active="true"]{color:var(--dsw-alias-label-primary);',
      'border-color:var(--dsw-alias-brand-primary);}',
      '.dshvs_hdrIcon{display:grid;place-items:center;}',
      '.dshvs_badge{font-variant-numeric:tabular-nums;font-size:11px;font-weight:600;}',
    ].join('')

    return { inject, apply }
  },
})
