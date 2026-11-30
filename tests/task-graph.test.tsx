import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const PANE = {
  plugin: 'task-graph',
  component: 'Pane',
  requestId: 'task-graph',
  props: {
    title: 'Tasks',
    isFocused: true,
    bodyColumns: 80,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const SURFACES = ['terminal', 'desktop'] as const

/** The engine beneath the plugin: just enough of it to start a session. */
const engine = (
  on: On,
  stored: Record<string, unknown> = {},
  registered: { isDeferred?: boolean }[] = [],
  files: Record<string, string> = {},
) => {
  const clock = mock.clock(on, { now: 1_000 })
  mock.store(on, stored)
  on('command.register', () => ({ value: { command: 'task-graph' } }))
  on('tool.register', (_, e) => (registered.push(e), { value: { tool: `mcp__task-graph__${e.name}` } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.focus', () => ({}))
  on('ui.status', () => ({ value: undefined }))
  on('ui.scroll', () => ({}))
  on('session.root', () => ({ value: '/repo' }))
  on('session.id', () => ({ value: 'session-a' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: '/data' } }))
  on('fs.read', (_, e) => {
    const text = files[e.path]
    if (text === undefined) throw new Error(`ENOENT: ${e.path}`)

    return { value: text }
  })
  on('tool.call', () => ({ result: 'ran' }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))

  return clock
}

const tg = async ($: any, name: string, args: Record<string, unknown> = {}) =>
  $.tool.call({ tool: `mcp__task-graph__${name}`, ...args }) as Promise<{ result?: string; deny?: string }>

const plan = async ($: any) => {
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await tg($, 'tg_add', { title: 'Design schema' })
  await tg($, 'tg_add', { title: 'Backend implementation' })
  await tg($, 'tg_add', { title: 'Integration tests' })
}

test('1: a three-task plan renders as graph rows', async ($, on) => {
  engine(on)
  await plan($)
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    for (const id of ['t1', 't2', 't3']) expect(await ui.find({ key: `row-${id}` })).toBeDefined()
    expect((await ui.find({ key: 'row-t2' }))?.text).toContain('Backend implementation')
    await ui.unmount()
  }
})

test('2: an edit in the modal persists', async ($, on) => {
  engine(on)
  await plan($)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'row-t1' })
  await ui.press({ key: 'act-edit-t1' })
  await ui.input({ key: 'm-acc', text: 'schema reviewed', kind: 'change' })
  await ui.press({ key: 'm-save' })
  await ui.press({ key: 'm-close' })
  const got = await tg($, 'tg_get', { id: 't1' })
  expect(got.result).toContain('Acceptance criteria: schema reviewed')
  await ui.unmount()
})

test('3: a canceled task is never claimed', async ($, on) => {
  engine(on)
  await plan($)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'row-t2' })
  await ui.press({ key: 'act-cancel-t2' })
  const next = await tg($, 'tg_next')
  expect(next.result).toContain('Eligible next, in order: t1, t3')
  const claimed = await tg($, 'tg_claim', { id: 't2' })
  expect(claimed.deny).toContain('canceled')
  // Hidden by default; the top row brings it back, struck through.
  expect(await ui.find({ key: 'row-t2' })).toBeUndefined()
  await ui.press({ key: 'toggle-canceled' })
  expect((await ui.find({ key: 'row-t2' }))?.text).toContain('Backend implementation')
  await ui.press({ key: 'toggle-canceled' })
  expect(await ui.find({ key: 'row-t2' })).toBeUndefined()
  await ui.unmount()
})

test('4: "work on this next" reorders the queue', async ($, on) => {
  engine(on)
  await plan($)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'row-t3' })
  await ui.press({ key: 'act-next-t3' })
  expect((await tg($, 'tg_next')).result).toContain('Eligible next, in order: t3, t1, t2')
  await ui.unmount()
})

test('5: a subtask arrives highlighted without moving the selection', async ($, on) => {
  const clock = engine(on)
  await plan($)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'row-t2' })
  await tg($, 'tg_add', { title: 'Create models', parentId: 't2' })
  expect((await ui.find({ key: 'row-t4' }))?.text).toContain('new')
  const selected = await ui.findAll({ type: 'Text', text: /Backend implementation/ })
  expect(selected.some(one => one.props.inverse === true)).toBe(true)
  await clock.advance(10_000)
  expect((await ui.find({ key: 'row-t4' }))?.text).not.toContain('new')
  await ui.unmount()
})

test('6: a completed task stays visible and expanded', async ($, on) => {
  engine(on)
  await plan($)
  await tg($, 'tg_add', { title: 'Create models', parentId: 't2' })
  await tg($, 'tg_claim', { id: 't4' })
  await tg($, 'tg_complete', { id: 't4' })
  await tg($, 'tg_claim', { id: 't2' })
  await tg($, 'tg_complete', { id: 't2' })
  const terminal = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await terminal.find({ key: 'line-t2' }))?.text).toContain('✓')
  expect((await terminal.find({ key: 'row-t4' }))?.text).toContain('Create models')
  await terminal.unmount()
  // A desktop draws the status as an icon, named for a reader that cannot see it.
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.findAll({ type: 'Svg' })).filter(one => one.props.alt === 'Completed').length).toBe(2)
  expect((await ui.find({ key: 'row-t4' }))?.text).toContain('Create models')
  await ui.unmount()
})

test('7: a change underneath an open draft shows a conflict and keeps the draft', async ($, on) => {
  engine(on)
  await plan($)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'row-t1' })
  await ui.press({ key: 'act-edit-t1' })
  await ui.input({ key: 'm-title', text: 'Design the schema (mine)', kind: 'change' })
  await tg($, 'tg_update', { id: 't1', title: 'Design schema v2' })
  await ui.press({ key: 'm-save' })
  expect(await ui.find({ type: 'Text', text: /Changed while you edited/ })).toBeDefined()
  expect((await ui.find({ key: 'm-title' }))?.props.value).toBe('Design the schema (mine)')
  await ui.press({ key: 'm-mine' })
  expect((await tg($, 'tg_get', { id: 't1' })).result).toContain('Design the schema (mine)')
  await ui.unmount()
})

test('8: tasks draw alike whatever made them; provenance is in the drawer', async ($, on) => {
  engine(on)
  await plan($)
  await $.tool.call({ tool: 'TaskCreate', subject: 'Write docs', description: '' })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const native = await ui.find({ key: 'row-t4' })
  const graph = await ui.find({ key: 'row-t3' })
  expect(native?.text).toContain('Write docs')
  expect(native?.type).toBe(graph?.type)
  expect(native?.props.plain).toBe(graph?.props.plain)
  await ui.press({ key: 'row-t4' })
  expect(await ui.find({ type: 'Text', text: /created by claude/ })).toBeDefined()
  expect(await ui.find({ key: 'a' })).toBeUndefined()
  expect(await ui.find({ key: 'act-sub-t4' })).toBeUndefined()
  await ui.unmount()
})

test('native TaskCreate and TaskUpdate write to the same graph', async ($, on) => {
  engine(on)
  await plan($)
  const created = (await $.tool.call({ tool: 'TaskCreate', subject: 'Native task', description: '' })) as { result?: { task: { id: string } } }
  expect(created.result?.task.id).toBe('t4')
  await $.tool.call({ tool: 'TaskUpdate', taskId: 't4', status: 'in_progress' })
  expect((await tg($, 'tg_next')).result).toContain('t4 [in_progress]')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'row-t1' })
  await ui.press({ key: 'act-cancel-t1' })
  const refused = (await $.tool.call({ tool: 'TaskUpdate', taskId: 't1', status: 'in_progress' })) as { deny?: string }
  expect(refused.deny).toContain('canceled')
  await ui.unmount()
})

test('a human edit reaches Claude with its next tool result', async ($, on) => {
  engine(on)
  await plan($)
  await tg($, 'tg_next')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'row-t1' })
  await ui.press({ key: 'act-cancel-t1' })
  const ran = (await $.tool.call({ tool: 'Bash', command: 'ls' })) as { context?: string[] }
  expect(ran.context?.join('\n')).toContain('canceled "Design schema"')
  const again = (await $.tool.call({ tool: 'Bash', command: 'ls' })) as { context?: string[] }
  expect(again.context).toBeUndefined()
  await ui.unmount()
})

test('a native TaskList tells Claude what the human changed', async ($, on) => {
  engine(on)
  await plan($)
  await tg($, 'tg_next')
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'row-t2' })
  await ui.press({ key: 'act-cancel-t2' })
  const listed = (await $.tool.call({ tool: 'TaskList' })) as { context?: string[] }
  expect(listed.context?.join('\n')).toContain('canceled "Backend implementation"')
  await ui.unmount()
})

test("Claude's own edit never makes its claim stale; a human edit does", async ($, on) => {
  engine(on)
  await plan($)
  await tg($, 'tg_claim', { id: 't1' })
  await tg($, 'tg_update', { id: 't1', description: 'tables and indexes' })
  expect((await tg($, 'tg_complete', { id: 't1' })).result).toContain('Completed t1')
  await $.tool.call({ tool: 'TaskUpdate', taskId: 't2', subject: 'Backend API', status: 'in_progress' })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'row-t2' })
  await ui.press({ key: 'act-edit-t2' })
  await ui.input({ key: 'm-acc', text: 'all endpoints tested', kind: 'change' })
  await ui.press({ key: 'm-save' })
  const refused = await tg($, 'tg_complete', { id: 't2' })
  expect(refused.deny).toContain('changed since you claimed it')
  await ui.unmount()
})

test('a click on a row opens its drawer of actions; a second click closes it', async ($, on) => {
  engine(on)
  await plan($)
  await tg($, 'tg_add', { title: 'Create models', parentId: 't2' })
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'row-t2' })
    for (const action of ['edit', 'next', 'done', 'cancel', 'up', 'down']) {
      expect(await ui.find({ key: `act-${action}-t2` })).toBeDefined()
    }
    expect(await ui.find({ type: 'Text', text: /created by claude/ })).toBeDefined()
    // The parent's dot folds the group; a leaf's dot is no control.
    expect(await ui.find({ key: 'fold-t4' })).toBeUndefined()
    await ui.press({ key: 'fold-t2' })
    expect(await ui.find({ key: 'row-t4' })).toBeUndefined()
    expect((await ui.find({ key: 'row-t2' }))?.text).toContain('(+1)')
    await ui.press({ key: 'fold-t2' })
    await ui.press({ key: 'row-t2' })
    expect(await ui.find({ key: 'act-edit-t2' })).toBeUndefined()
    expect(await ui.find({ key: 'row-t4' })).toBeDefined()
    await ui.unmount()
  }
})

test('the terminal draws rails in characters; a desktop indents and draws icons', async ($, on) => {
  engine(on)
  await plan($)
  await tg($, 'tg_add', { title: 'Create models', parentId: 't2' })
  const terminal = await $.ui.mount({ ...PANE, surface: 'terminal' })
  // With no drawer or modal open, every Text in the pane belongs to a graph row.
  const texts = await terminal.findAll({ type: 'Text' })
  expect(texts.length).toBeGreaterThan(4)
  expect(texts.every(one => one.props.mono === true)).toBe(true)
  expect((await terminal.find({ key: 'line-t4' }))?.text).toContain('└─ ○ Create models')
  // The rails, dot and space never shrink, so a pane-wide title can't cover the dot.
  const gutter = await terminal.find({ key: 'gutter-t4' })
  expect(gutter?.props.flexShrink).toBe(0)
  expect(gutter?.text).toBe('└─ ○ ')
  await terminal.unmount()
  // A desktop spaces its lines, so drawn rails never meet: depth is indentation.
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const line = await ui.find({ key: 'line-t4' })
  expect(line?.props.paddingLeft).toBe(2)
  expect(line?.text.trim().startsWith('Create models')).toBe(true)
  expect(line?.text).not.toContain('○')
  expect((await ui.findAll({ type: 'Svg' })).map(one => one.props.alt)).toContain('Pending')
  await ui.unmount()
})

test('each session keeps its own graph; another session\'s and the old shared one stay out', async ($, on) => {
  const other = (title: string) => ({
    tasks: { t1: { id: 't1', parentId: null, title, description: '', acceptance: '', status: 'pending', order: 0, blockedBy: [], createdBy: 'claude', revision: 1, createdAt: 0, updatedAt: 0, notes: [] } },
    rev: 1, nextId: 2, claim: null, nextUp: [], changes: [], claudeSeen: 1,
  })
  engine(on, {
    'graph:/repo': { root: '/repo', graph: other('Old shared task'), savedAt: 1_000 },
    'graph:session:session-b': { root: '/repo', sessionId: 'session-b', graph: other('Other session task'), savedAt: 1_000 },
  })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const next = (await tg($, 'tg_next')).result ?? ''
  expect(next).not.toContain('Old shared task')
  expect(next).not.toContain('Other session task')
})

test('a restarted session picks its own graph back up', async ($, on) => {
  engine(on, {
    'graph:session:session-a': {
      root: '/repo', sessionId: 'session-a', savedAt: 1_000,
      graph: {
        tasks: { t1: { id: 't1', parentId: null, title: 'Mine from before', description: '', acceptance: '', status: 'pending', order: 0, blockedBy: [], createdBy: 'claude', revision: 1, createdAt: 0, updatedAt: 0, notes: [] } },
        rev: 1, nextId: 2, claim: null, nextUp: [], changes: [], claudeSeen: 1,
      },
    },
  })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  expect((await tg($, 'tg_next')).result).toContain('Mine from before')
})

test('in the terminal a long description wraps to the pane, not the terminal, every line behind the rails', async ($, on) => {
  engine(on)
  await plan($)
  await tg($, 'tg_add', { title: 'Create models', parentId: 't2' })
  await tg($, 'tg_update', { id: 't4', description: 'word '.repeat(60).trim() })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, bodyColumns: 60 }, viewport: { columns: 200, rows: 40 } } as any)
  await ui.press({ key: 'row-t4' })
  const lines = []
  for (let index = 0; ; index++) {
    const one = await ui.find({ key: `desc-${index}` })
    if (one === undefined) break
    lines.push(one)
  }
  expect(lines.length).toBeGreaterThan(3)
  for (const one of lines) {
    expect(one.text.startsWith("      ▏ word")).toBe(true)
    expect(one.text.length).toBeLessThanOrEqual(60)
  }
  await ui.unmount()
})

test('on a desktop the drawer is a bordered card with no rail column', async ($, on) => {
  engine(on)
  await plan($)
  await tg($, 'tg_update', { id: 't2', description: '- one\n- two' })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'row-t2' })
  const card = await ui.find({ key: 'drawer-t2' })
  expect(card?.props.borderStyle).toBe('round')
  expect(card?.text).not.toContain('▏')
  expect(await ui.find({ key: 'act-edit-t2' })).toBeDefined()
  // Native buttons, the edit marked as the one to press; prose as Markdown.
  expect((await ui.find({ key: 'act-edit-t2' }))?.props.variant).toBe('primary')
  expect((await ui.find({ key: 'act-done-t2' }))?.props.variant).toBe('secondary')
  expect((await ui.find({ key: 'act-done-t2' }))?.props.plain).toBeUndefined()
  expect((await ui.find({ key: 'desc-t2' }))?.props.text).toBe('- one\n- two')
  await ui.unmount()
})

test('a prompt carries the graph only when it changed since Claude last saw it', async ($, on) => {
  const files: Record<string, string> = {}
  engine(on, {}, [], files)
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ask = async (text: string) => ((await $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })) as { context?: string[] }).context?.join('\n') ?? ''
  expect(await ask('build the thing')).toContain('is empty')
  expect(await ask('still empty')).toBe('')
  // Claude's own change came back in its tool result: nothing to repeat.
  await tg($, 'tg_add', { title: 'Build the thing' })
  expect(await ask('and more')).toBe('')
  // A human edit is attached once.
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'row-t1' })
  await ui.press({ key: 'act-cancel-t1' })
  await ui.unmount()
  expect(await ask('next')).toContain('canceled "Build the thing"')
  expect(await ask('again')).toBe('')
  // A compaction drops what Claude saw, so the next prompt carries the graph.
  files['/data/compacted-session-a'] = '1-1'
  expect(await ask('after compact')).toContain('Shared task graph (authoritative')
})

test('the tg_* tools are deferred, behind ToolSearch', async ($, on) => {
  const registered: { isDeferred?: boolean }[] = []
  engine(on, {}, registered)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  expect(registered.length).toBeGreaterThan(0)
  expect(registered.every(tool => tool.isDeferred === true)).toBe(true)
})

// sec-default sends `prompt.compose`, `classic.*` and `session.compact` past
// user-tier plugins on managed machines, so the protocol rides on prompt
// context, a compaction is heard through the marker hooks/mark-compacted.sh
// (a command hook) leaves, and a /clear through `session.end`.
test('the protocol reaches the model on the first prompt and again after each compaction', async ($, on) => {
  const files: Record<string, string> = {}
  engine(on, {}, [], files)
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ask = async (text: string) => ((await $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })) as { context?: string[] }).context?.join('\n') ?? ''
  const PROTOCOL_LINE = 'A shared task graph is open beside this conversation'
  const first = await ask('build the thing')
  expect(first).toContain(PROTOCOL_LINE)
  // The graph is for phases and dependencies, not a flat list.
  expect(first).toContain('show dependencies and phases, not to be a flat to-do list')
  expect(first).toContain('Phases or batches are parent nodes')
  expect(first).toContain('Wire blockedBy for every real ordering')
  expect(first).toContain('phases as parents with their tasks nested')
  expect(await ask('still going')).not.toContain(PROTOCOL_LINE)
  files['/data/compacted-session-a'] = '100-1'
  const after = await ask('after compact')
  expect(after).toContain(PROTOCOL_LINE)
  expect(after).toContain('is empty')
  // The marker stays: only a new one sends the protocol again.
  expect(await ask('still going')).not.toContain(PROTOCOL_LINE)
  files['/data/compacted-session-a'] = '100-2'
  expect(await ask('after a second compact')).toContain(PROTOCOL_LINE)
})

test('the protocol reaches the model again after a /clear or a /resume', async ($, on) => {
  engine(on)
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ask = async (text: string) => ((await $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })) as { context?: string[] }).context?.join('\n') ?? ''
  const PROTOCOL_LINE = 'A shared task graph is open beside this conversation'
  expect(await ask('build the thing')).toContain(PROTOCOL_LINE)
  expect(await ask('still going')).not.toContain(PROTOCOL_LINE)
  await $.session.end({ reason: 'clear', sessionId: 'session-a', resume: { id: 'session-a' } } as never)
  expect(await ask('after clear')).toContain(PROTOCOL_LINE)
  expect(await ask('still going')).not.toContain(PROTOCOL_LINE)
  await $.session.end({ reason: 'resume', sessionId: 'session-a', resume: { id: 'session-a' } } as never)
  expect(await ask('after resume')).toContain(PROTOCOL_LINE)
})

test('tg_update moves a task under another, back to the top level, never under itself', async ($, on) => {
  engine(on)
  await plan($)
  await tg($, 'tg_add', { title: 'Create models', parentId: 't2' })
  const moved = await tg($, 'tg_update', { id: 't3', parentId: 't2' })
  expect(moved.result).toContain('t3 [pending] r2 Integration tests (under t2)')
  // Last among its new siblings.
  expect(moved.result!.indexOf('t4 [pending]')).toBeLessThan(moved.result!.indexOf('t3 [pending]'))
  const top = await tg($, 'tg_update', { id: 't3', parentId: '' })
  expect(top.result).toContain('t3 [pending] r3 Integration tests\n')
  const loop = await tg($, 'tg_update', { id: 't2', parentId: 't4' })
  expect(loop.deny).toContain('cannot be moved under its own subtree')
  const self = await tg($, 'tg_update', { id: 't2', parentId: 't2' })
  expect(self.deny).toContain('cannot be moved under its own subtree')
  expect((await tg($, 'tg_update', { id: 't3', parentId: 't9' })).deny).toContain('No task t9')
})

test('parallel claims all stay in progress, and each is checked for human edits', async ($, on) => {
  engine(on)
  await plan($)
  await tg($, 'tg_claim', { id: 't1' })
  const second = await tg($, 'tg_claim', { id: 't2' })
  expect(second.result).toContain('t1 [in_progress]')
  expect(second.result).toContain('t2 [in_progress] r2 Backend implementation ← HEAD')
  // A human edit to the earlier claim, not HEAD, still has to be reconciled.
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'row-t1' })
  await ui.press({ key: 'act-edit-t1' })
  await ui.input({ key: 'm-acc', text: 'schema reviewed', kind: 'change' })
  await ui.press({ key: 'm-save' })
  await ui.unmount()
  expect((await tg($, 'tg_complete', { id: 't1' })).deny).toContain('changed since you claimed it')
  // Completing HEAD hands HEAD to the other claim.
  const done = await tg($, 'tg_complete', { id: 't2' })
  expect(done.result).toContain('t1 [in_progress] r3 Design schema ← HEAD')
  const released = await tg($, 'tg_release', { id: 't1' })
  expect(released.result).toContain('t1 [pending] r4 Design schema\n')
  // Native pending sets a claim aside too.
  await tg($, 'tg_claim', { id: 't3' })
  await $.tool.call({ tool: 'TaskUpdate', taskId: 't3', status: 'pending' })
  expect((await tg($, 'tg_get', { id: 't3' })).result).toContain('t3 [pending]')
  // HEAD never falls back onto a claim the human canceled.
  await tg($, 'tg_claim', { id: 't1' })
  await tg($, 'tg_claim', { id: 't3' })
  const ui2 = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // The drawer kept open from the edit above may already show t1's actions.
  if ((await ui2.find({ key: 'act-cancel-t1' })) === undefined) await ui2.press({ key: 'row-t1' })
  await ui2.press({ key: 'act-cancel-t1' })
  await ui2.unmount()
  await tg($, 'tg_complete', { id: 't3' })
  expect((await tg($, 'tg_next', { includeCanceled: true })).result).not.toContain('← HEAD')
})

test('a blocked phase holds back everything under it', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await tg($, 'tg_add', { title: 'Batch 1', children: [{ title: 'Ticket A' }] })
  await tg($, 'tg_add', { title: 'Batch 2', blockedBy: ['t1'], children: [{ title: 'Ticket B' }] })
  // Ticket B sits under the blocked Batch 2, so it is not offered.
  expect((await tg($, 'tg_next')).result).toMatch(/Eligible next, in order: t2$/)
  await tg($, 'tg_complete', { id: 't2' })
  // The batch parent must be completed too.
  expect((await tg($, 'tg_next')).result).toContain('Eligible next, in order: t1')
  await tg($, 'tg_complete', { id: 't1' })
  expect((await tg($, 'tg_next')).result).toContain('Eligible next, in order: t4')
  // A phase blocked by its own descendant leaves that descendant workable.
  await tg($, 'tg_add', { title: 'Release', children: [{ title: 'Write notes' }] })
  await tg($, 'tg_update', { id: 't5', blockedBy: ['t6'] })
  expect((await tg($, 'tg_next')).result).toContain('Eligible next, in order: t4, t6')
})

test('tg_add builds a whole tree in one call, with blockers by key, or nothing at all', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const added = await tg($, 'tg_add', {
    title: 'Customer tickets',
    children: [
      { title: 'Batch 1', key: 'b1', children: [{ title: 'Ticket A' }, { title: 'Ticket B' }] },
      { title: 'Batch 2', key: 'b2', blockedBy: ['b1'], children: [{ title: 'Ticket C' }] },
      { title: 'Batch 3', blockedBy: ['b2'], children: [{ title: 'Ticket D' }] },
    ],
  })
  expect(added.result).toContain('Added t1 with 7 task(s) under it')
  expect(added.result).toContain('t3 [pending] r1 Ticket A (under t2)')
  expect(added.result).toContain('t5 [pending] r1 Batch 2 (under t1) blocked by t2')
  expect(added.result).toContain('t7 [pending] r1 Batch 3 (under t1) blocked by t5')
  expect(added.result).toContain('Eligible next, in order: t3, t4')
  // A bad node refuses the whole call.
  const refused = await tg($, 'tg_add', { title: 'More', children: [{ title: 'Fine' }, { title: 'Broken', blockedBy: ['nope'] }] })
  expect(refused.deny).toContain('No task nope')
  expect(refused.deny).not.toContain('More')
  const cycle = await tg($, 'tg_add', { title: 'Loop', children: [{ title: 'A', key: 'a', blockedBy: ['b'] }, { title: 'B', key: 'b', blockedBy: ['a'] }] })
  expect(cycle.deny).toContain('cycle')
  expect((await tg($, 'tg_add', { title: 'Next' })).result).toContain('Added t9.')
})

test('canceled tasks are hidden from the model unless asked for', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await tg($, 'tg_add', { title: 'Old plan', children: [{ title: 'Old step' }] })
  await tg($, 'tg_add', { title: 'New plan' })
  const canceled = await tg($, 'tg_cancel', { id: 't1' })
  expect(canceled.result).not.toContain('Old step')
  expect(canceled.result).toContain('(2 tasks canceled or under a canceled task hidden; tg_next with includeCanceled shows them.)')
  const all = await tg($, 'tg_next', { includeCanceled: true })
  expect(all.result).toContain('t1 [canceled]')
  expect(all.result).toContain('t2 [pending] r1 Old step (under t1)')
})

test('a plan-mode exit with a plan asks Claude to put its jobs in the graph', async ($, on) => {
  engine(on)
  on('prompt.attachment', (_, e) => ({ text: e.text }))
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const attach = async (input: Record<string, unknown>) =>
    ((await $.prompt.attachment({ text: 'Exited plan mode.', origin: { kind: 'engine' }, ...input } as any)) as { text: string | null }).text
  const exit = (detail: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    attach({ type: 'plan_mode_exit', detail: { planFilePath: '/plans/p.md', ...detail }, ...extra })

  const noted = await exit({ hasPlan: true })
  expect(noted).toContain('Exited plan mode.')
  expect(noted).toContain('/plans/p.md')
  expect(noted).toContain('high-level jobs')
  expect(await exit({ hasPlan: false })).toBe('Exited plan mode.')
  expect(await exit({ hasPlan: true }, { agentId: 'sub-1' })).toBe('Exited plan mode.')
  expect(await attach({ type: 'todo_reminder' })).toBe('Exited plan mode.')
})

test('an approved plan asks once, through ExitPlanMode, and never for a rejected one', async ($, on) => {
  let answer: Record<string, unknown> = { result: { plan: '# Plan', filePath: '/plans/p.md', isAgent: false } }
  on('tool.call', { tool: 'ExitPlanMode' }, () => answer as any)
  engine(on)
  on('prompt.attachment', (_, e) => ({ text: e.text }))
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const approve = async () => ((await $.tool.call({ tool: 'ExitPlanMode' } as any)) as { context?: string[] }).context?.join('\n') ?? ''
  const exitNote = async () =>
    ((await $.prompt.attachment({ type: 'plan_mode_exit', text: 'Exited plan mode.', origin: { kind: 'engine' }, detail: { planFilePath: '/plans/p.md', hasPlan: true } } as any)) as { text: string | null }).text

  expect(await approve()).toContain('high-level jobs')
  // The engine's exit note after that approval is left alone: the ask comes once.
  expect(await exitNote()).toBe('Exited plan mode.')
  answer = { isError: true, result: undefined, text: 'The user rejected the plan.' }
  expect(await approve()).toBe('')
  answer = { deny: 'no' }
  expect(await approve()).toBe('')
})

const turn = (turnId: string) => ({
  start: ($: any) => $.turn.start({ text: 'go', turnId }),
  end: ($: any, isAborted = false) =>
    $.turn.complete({ turnId, answer: '', durationMs: 1, isAborted, reason: isAborted ? 'aborted' : 'answer' }),
})

const work = async ($: any, times: number) => {
  const notes: string[] = []
  for (let i = 0; i < times; i++) {
    const ran = (await $.tool.call({ tool: 'Edit', file_path: '/repo/a.ts' })) as { context?: string[] }
    notes.push(...(ran.context ?? []))
  }

  return notes.join('\n')
}

test('real work with nothing claimed is nudged once a turn, and not under a claim', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const one = turn('turn-1')
  await one.start($)
  expect(await work($, 4)).toBe('')
  const nudged = await work($, 1)
  expect(nudged).toContain('real work with nothing claimed')
  expect(await work($, 10)).toBe('')
  await one.end($)
  // A new turn under a claim is left alone.
  const two = turn('turn-2')
  await two.start($)
  await tg($, 'tg_add', { title: 'Ship it' })
  await tg($, 'tg_claim', { id: 't1' })
  expect(await work($, 10)).toBe('')
  await two.end($)
  // Subagents' work never counts.
  const three = turn('turn-3')
  await three.start($)
  await tg($, 'tg_complete', { id: 't1' })
  for (let i = 0; i < 10; i++) await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'sub' } as any)
  expect(await work($, 4)).toBe('')
})

test('the next prompt hears what the last turn left untidy, once', async ($, on) => {
  engine(on)
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ask = async (text: string) => ((await $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })) as { context?: string[] }).context?.join('\n') ?? ''
  await ask('first')
  // Work the graph never heard of.
  const one = turn('turn-1')
  await one.start($)
  await work($, 6)
  await one.end($)
  expect(await ask('next')).toContain('Last turn you made 6 edits or commands without touching the shared task graph')
  // A claim left in progress, and a parent whose children are all done.
  const two = turn('turn-2')
  await two.start($)
  await tg($, 'tg_add', { title: 'Release', children: [{ title: 'Notes written' }, { title: 'Tag pushed' }] })
  await tg($, 'tg_claim', { id: 't2' })
  await tg($, 'tg_complete', { id: 't2' })
  await tg($, 'tg_claim', { id: 't3' })
  await two.end($)
  const told = await ask('and then')
  expect(told).not.toContain('without touching')
  expect(told).toContain('Still in progress after last turn: t3 "Tag pushed"')
  // Said once: the same state is not repeated.
  const three = turn('turn-3')
  await three.start($)
  await tg($, 'tg_complete', { id: 't3' })
  await three.end($)
  const parent = await ask('again')
  expect(parent).not.toContain('Still in progress')
  expect(parent).toContain('Every child of t1 "Release" is done')
  const four = turn('turn-4')
  await four.start($)
  await four.end($)
  expect(await ask('quiet')).toBe('')
  // An interrupted turn is not reported.
  const five = turn('turn-5')
  await five.start($)
  await work($, 6)
  await five.end($, true)
  expect(await ask('after interrupt')).not.toContain('Last turn')
})
