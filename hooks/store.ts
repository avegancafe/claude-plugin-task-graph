import type { Author, Change, Graph, Task, TaskStatus } from '../types'

// Pure operations on the graph. Every write goes through `commit`, which bumps
// the task's revision and the graph's, and records a change for Claude.

export type Result = { ok: true; graph: Graph; task: Task } | { ok: false; error: string }

export type Patch = Partial<Pick<Task, 'title' | 'description' | 'acceptance' | 'blockedBy' | 'parentId'>>

const MAX_CHANGES = 200

export const emptyGraph = (): Graph => ({
  tasks: {},
  rev: 0,
  nextId: 1,
  claim: null,
  nextUp: null,
  changes: [],
  claudeSeen: 0,
})

export const isOpen = (task: Task): boolean =>
  task.status === 'pending' || task.status === 'in_progress'

export const children = (graph: Graph, parentId: string | null): Task[] =>
  Object.values(graph.tasks)
    .filter(task => task.parentId === parentId)
    .sort((a, b) => a.order - b.order || a.createdAt - b.createdAt)

/** Depth-first in sibling order: the order the graph draws and the queue reads. */
export const walk = (graph: Graph): Task[] => {
  const out: Task[] = []
  const visit = (parentId: string | null) => {
    for (const task of children(graph, parentId)) {
      out.push(task)
      visit(task.id)
    }
  }
  visit(null)

  return out
}

const ancestors = (graph: Graph, task: Task): Task[] => {
  const out: Task[] = []
  let parent = task.parentId === null ? undefined : graph.tasks[task.parentId]
  while (parent !== undefined && out.length < 1000) {
    out.push(parent)
    parent = parent.parentId === null ? undefined : graph.tasks[parent.parentId]
  }

  return out
}

/** Whether an open blocker holds the task, ignoring blockers inside `within`'s subtree. */
const isWaiting = (graph: Graph, task: Task, within?: string): boolean =>
  task.blockedBy.some(id => {
    const blocker = graph.tasks[id]
    if (blocker === undefined || !isOpen(blocker)) return false

    return within === undefined || !isUnder(graph, within, blocker.id)
  })

/** The tasks Claude holds in progress, with the revision each was observed at. */
export const claimedOf = (graph: Graph): Record<string, number> =>
  graph.claimed ?? (graph.claim === null ? {} : { [graph.claim.taskId]: graph.claim.observedRevision })

export const isClaimed = (graph: Graph, id: string): boolean => id in claimedOf(graph)

/** Drops a claim; HEAD falls back to another task still claimed, or to none. */
const unclaim = (graph: Graph, id: string, now: number): Graph => {
  const claimed = { ...claimedOf(graph) }
  delete claimed[id]
  if (graph.claim?.taskId !== id) return { ...graph, claimed }
  // Never onto a task the human canceled or finished meanwhile.
  const other = Object.keys(claimed).filter(one => graph.tasks[one]?.status === 'in_progress').at(-1)

  return {
    ...graph,
    claimed,
    claim: other === undefined ? null : { taskId: other, startedAt: now, observedRevision: claimed[other]! },
  }
}

/**
 * What Claude may claim: pending, under no canceled ancestor, with no open
 * child (a parent is finished after its children), every blocker done and no
 * ancestor waiting on a blocker.
 * "Work on this next" goes first; the rest in graph order.
 */
export const eligible = (graph: Graph): Task[] => {
  const ready = walk(graph).filter(task => {
    if (task.status !== 'pending') return false
    const ups = ancestors(graph, task)
    if (ups.some(up => up.status === 'canceled')) return false
    if (children(graph, task.id).some(isOpen)) return false
    if (isWaiting(graph, task)) return false

    // A blocked phase blocks everything under it. A phase blocked by its own
    // descendant waits on that descendant, which must stay workable.
    return !ups.some(up => isWaiting(graph, up, up.id))
  })
  const first = ready.findIndex(task => task.id === graph.nextUp)
  if (first > 0) ready.unshift(...ready.splice(first, 1))

  return ready
}

const commit = (
  graph: Graph,
  task: Task,
  by: Author,
  summary: string,
  now: number,
): Graph => {
  const rev = graph.rev + 1
  const change: Change = { rev, taskId: task.id, by, summary }

  return {
    ...graph,
    rev,
    tasks: { ...graph.tasks, [task.id]: { ...task, updatedAt: now } },
    changes: [...graph.changes, change].slice(-MAX_CHANGES),
  }
}

const find = (graph: Graph, id: string): Task | undefined => graph.tasks[id]

const missing = (id: string): Result => ({ ok: false, error: `No task ${id}.` })

const stale = (task: Task, revision: number | undefined): Result | null =>
  revision !== undefined && revision !== task.revision
    ? {
        ok: false,
        error: `Task ${task.id} is at revision ${task.revision}, not ${revision}: it changed since you read it. Re-read it and reconcile.`,
      }
    : null

const createsCycle = (graph: Graph, id: string, blockedBy: string[]): boolean => {
  const seen = new Set<string>()
  const stack = [...blockedBy]
  while (stack.length > 0) {
    const next = stack.pop()!
    if (next === id) return true
    if (seen.has(next)) continue
    seen.add(next)
    stack.push(...(graph.tasks[next]?.blockedBy ?? []))
  }

  return false
}

const isUnder = (graph: Graph, id: string, parentId: string | null): boolean => {
  let at = parentId
  for (let i = 0; at !== null && i < 1000; i++) {
    if (at === id) return true
    at = graph.tasks[at]?.parentId ?? null
  }

  return false
}

export type NewTask = {
  title: string
  parentId?: string | null
  description?: string
  acceptance?: string
  blockedBy?: string[]
  createdBy: Author
}

export const addTask = (graph: Graph, input: NewTask, now: number): Result => {
  const parentId = input.parentId ?? null
  if (parentId !== null && find(graph, parentId) === undefined) return missing(parentId)
  if (input.title.trim() === '') return { ok: false, error: 'A task needs a title.' }
  const id = `t${graph.nextId}`
  const blockedBy = input.blockedBy ?? []
  const unknown = blockedBy.find(one => find(graph, one) === undefined)
  if (unknown !== undefined) return missing(unknown)
  const siblings = children(graph, parentId)
  const task: Task = {
    id,
    parentId,
    title: input.title.trim(),
    description: input.description ?? '',
    acceptance: input.acceptance ?? '',
    status: 'pending',
    order: (siblings.at(-1)?.order ?? 0) + 1,
    blockedBy,
    createdBy: input.createdBy,
    revision: 1,
    createdAt: now,
    updatedAt: now,
    notes: [],
  }
  const next = commit({ ...graph, nextId: graph.nextId + 1 }, task, input.createdBy, `added "${task.title}"`, now)

  return { ok: true, graph: next, task: next.tasks[id]! }
}

/** One node of a tree added in one call; `key` names it for `blockedBy` within the call. */
export type NewNode = {
  title: string
  key?: string
  description?: string
  acceptance?: string
  blockedBy?: string[]
  children?: NewNode[]
}

/**
 * Adds a task with its whole subtree, all or nothing. `blockedBy` may name
 * existing task ids or the `key` of any node in the same call.
 */
export const addTree = (
  graph: Graph,
  root: NewNode & { parentId?: string | null },
  by: Author,
  now: number,
): Result & { ids?: string[] } => {
  // Ids in walk order, so keys resolve before any node is written.
  const nodes: { node: NewNode; parentKey: number | null }[] = []
  const collect = (node: NewNode, parentKey: number | null) => {
    const at = nodes.length
    nodes.push({ node, parentKey })
    for (const child of node.children ?? []) collect(child, at)
  }
  collect(root, null)
  const ids = nodes.map((_, at) => `t${graph.nextId + at}`)
  const keys = new Map<string, string>()
  for (const [at, { node }] of nodes.entries()) {
    if (node.key === undefined) continue
    if (keys.has(node.key)) return { ok: false, error: `The key "${node.key}" is used twice.` }
    keys.set(node.key, ids[at]!)
  }
  const resolved = nodes.map(({ node }) => (node.blockedBy ?? []).map(ref => keys.get(ref) ?? ref))
  // Each node is added without blockers first, so a blocker later in the tree exists when wired.
  let next = graph
  for (const { node, parentKey } of nodes) {
    const added = addTask(
      next,
      {
        title: node.title,
        parentId: parentKey === null ? (root.parentId ?? null) : ids[parentKey]!,
        description: node.description,
        acceptance: node.acceptance,
        createdBy: by,
      },
      now,
    )
    if (!added.ok) return added
    next = added.graph
  }
  for (const [at, blockedBy] of resolved.entries()) {
    if (blockedBy.length === 0) continue
    const id = ids[at]!
    const unknown = blockedBy.find(one => find(next, one) === undefined)
    if (unknown !== undefined) return missing(unknown)
    if (createsCycle(next, id, blockedBy)) return { ok: false, error: `That dependency would make a cycle through ${id}.` }
    // Same call as the add: the task keeps revision 1.
    next = { ...next, tasks: { ...next.tasks, [id]: { ...next.tasks[id]!, blockedBy } } }
  }

  return { ok: true, graph: next, task: next.tasks[ids[0]!]!, ids }
}

export const updateTask = (
  graph: Graph,
  id: string,
  patch: Patch,
  by: Author,
  now: number,
  revision?: number,
): Result => {
  const task = find(graph, id)
  if (task === undefined) return missing(id)
  const refused = stale(task, revision)
  if (refused !== null) return refused
  if (patch.blockedBy !== undefined) {
    const unknown = patch.blockedBy.find(one => find(graph, one) === undefined)
    if (unknown !== undefined) return missing(unknown)
    if (createsCycle(graph, id, patch.blockedBy)) {
      return { ok: false, error: `That dependency would make a cycle through ${id}.` }
    }
  }
  if (patch.parentId !== undefined && patch.parentId !== null) {
    if (find(graph, patch.parentId) === undefined) return missing(patch.parentId)
    if (isUnder(graph, id, patch.parentId)) {
      return { ok: false, error: `${id} cannot be moved under its own subtree.` }
    }
  }
  const fields = (Object.keys(patch) as (keyof Patch)[]).filter(
    key => JSON.stringify(patch[key]) !== JSON.stringify(task[key]),
  )
  if (fields.length === 0) return { ok: true, graph, task }
  const moved = fields.includes('parentId')
  const updated: Task = {
    ...task,
    ...patch,
    // A moved task goes last among its new siblings, so orders never collide.
    ...(moved ? { order: (children(graph, patch.parentId ?? null).at(-1)?.order ?? 0) + 1 } : {}),
    revision: task.revision + 1,
  }
  const edits = fields.filter(key => key !== 'parentId')
  const where = patch.parentId == null ? 'to the top level' : `under ${patch.parentId}`
  const summary = [
    ...(moved ? [`moved "${updated.title}" ${where}`] : []),
    ...(edits.length === 0 ? [] : [`edited ${edits.join(', ')} of "${updated.title}"`]),
  ].join('; ')
  let next = commit(graph, updated, by, summary, now)
  // Claude's own edit of its claimed task is not a change it must reconcile.
  if (by === 'claude' && claimedOf(next)[id] === task.revision) {
    next = { ...next, claimed: { ...claimedOf(next), [id]: updated.revision } }
    if (next.claim?.taskId === id) next = { ...next, claim: { ...next.claim, observedRevision: updated.revision } }
  }

  return { ok: true, graph: next, task: next.tasks[id]! }
}

const setStatus = (
  graph: Graph,
  task: Task,
  status: TaskStatus,
  by: Author,
  summary: string,
  now: number,
): Graph => commit(graph, { ...task, status, revision: task.revision + 1 }, by, summary, now)

/** Claude takes a task: refused for a canceled, finished or stale one. */
export const claim = (graph: Graph, id: string, now: number, revision?: number): Result => {
  const task = find(graph, id)
  if (task === undefined) return missing(id)
  if (task.status === 'canceled') return { ok: false, error: `Task ${id} was canceled; it cannot be claimed.` }
  if (task.status === 'completed') return { ok: false, error: `Task ${id} is already completed.` }
  const refused = stale(task, revision)
  if (refused !== null) return refused
  // Other claims stay in progress: parallel work shows as parallel. HEAD moves here.
  let next = task.status === 'in_progress' ? graph : setStatus(graph, task, 'in_progress', 'claude', `claimed "${task.title}"`, now)
  const claimed = next.tasks[id]!
  next = {
    ...next,
    claim: { taskId: id, startedAt: now, observedRevision: claimed.revision },
    claimed: { ...claimedOf(next), [id]: claimed.revision },
    nextUp: next.nextUp === id ? null : next.nextUp,
  }

  return { ok: true, graph: next, task: claimed }
}

/** Claude sets a claimed task aside: back to pending, no longer claimed. */
export const release = (graph: Graph, id: string, now: number): Result => {
  const task = find(graph, id)
  if (task === undefined) return missing(id)
  let next = task.status === 'in_progress' ? setStatus(graph, task, 'pending', 'claude', `released "${task.title}"`, now) : graph
  if (isClaimed(next, id)) next = unclaim(next, id, now)

  return { ok: true, graph: next, task: next.tasks[id]! }
}

/**
 * Finishes a task. Claude's completion is checked against the revision it
 * claimed (or names): a human edit since then must be reconciled first.
 */
export const complete = (
  graph: Graph,
  id: string,
  by: Author,
  now: number,
  revision?: number,
): Result => {
  const task = find(graph, id)
  if (task === undefined) return missing(id)
  if (task.status === 'canceled') return { ok: false, error: `Task ${id} was canceled; it cannot be completed.` }
  if (task.status === 'completed') return { ok: true, graph, task }
  const expected =
    revision ?? (by === 'claude' ? claimedOf(graph)[id] : undefined)
  if (expected !== undefined && expected !== task.revision) {
    const since = graph.changes
      .filter(change => change.taskId === id && change.by === 'human')
      .slice(-5)
      .map(change => `- ${change.summary}`)
      .join('\n')

    return {
      ok: false,
      error:
        `Task ${id} changed since you claimed it (revision ${expected} → ${task.revision}). ` +
        `Re-read it, make sure the work meets the current description and acceptance criteria, ` +
        `then complete it with revision ${task.revision}.` +
        (since === '' ? '' : `\nHuman changes:\n${since}`),
    }
  }
  let next = setStatus(graph, task, 'completed', by, `completed "${task.title}"`, now)
  if (isClaimed(next, id)) next = unclaim(next, id, now)

  return { ok: true, graph: next, task: next.tasks[id]! }
}

export const cancel = (graph: Graph, id: string, by: Author, now: number): Result => {
  const task = find(graph, id)
  if (task === undefined) return missing(id)
  if (task.status === 'canceled') return { ok: true, graph, task }
  let next = setStatus(graph, task, 'canceled', by, `canceled "${task.title}"`, now)
  if (next.nextUp === id) next = { ...next, nextUp: null }

  return { ok: true, graph: next, task: next.tasks[id]! }
}

/** Puts a canceled or completed task back to pending. */
export const reopen = (graph: Graph, id: string, by: Author, now: number): Result => {
  const task = find(graph, id)
  if (task === undefined) return missing(id)
  if (isOpen(task)) return { ok: true, graph, task }
  let next = setStatus(graph, task, 'pending', by, `reopened "${task.title}"`, now)
  if (isClaimed(next, id)) next = unclaim(next, id, now)

  return { ok: true, graph: next, task: next.tasks[id]! }
}

export const progress = (graph: Graph, id: string, note: string, now: number): Result => {
  const task = find(graph, id)
  if (task === undefined) return missing(id)
  // A note is not a requirement change: no revision bump, so it never makes a claim stale.
  const updated = { ...task, notes: [...task.notes, note].slice(-20) }
  const next = { ...graph, rev: graph.rev, tasks: { ...graph.tasks, [id]: { ...updated, updatedAt: now } } }

  return { ok: true, graph: next, task: next.tasks[id]! }
}

/** Swaps a task with its previous (-1) or next (+1) sibling. */
export const reorder = (graph: Graph, id: string, delta: -1 | 1, by: Author, now: number): Result => {
  const task = find(graph, id)
  if (task === undefined) return missing(id)
  const siblings = children(graph, task.parentId)
  const at = siblings.findIndex(one => one.id === id)
  const other = siblings[at + delta]
  if (other === undefined) return { ok: true, graph, task }
  const swapped = commit(
    { ...graph, tasks: { ...graph.tasks, [other.id]: { ...other, order: task.order } } },
    { ...task, order: other.order },
    by,
    `moved "${task.title}" ${delta < 0 ? 'up' : 'down'}`,
    now,
  )

  return { ok: true, graph: swapped, task: swapped.tasks[id]! }
}

export const workNext = (graph: Graph, id: string, by: Author, now: number): Result => {
  const task = find(graph, id)
  if (task === undefined) return missing(id)
  if (!isOpen(task)) return { ok: false, error: `Task ${id} is ${task.status}.` }
  const next = commit({ ...graph, nextUp: id }, task, by, `asked for "${task.title}" to be worked on next`, now)

  return { ok: true, graph: next, task: next.tasks[id]! }
}

/** The human changes Claude has not yet been shown. */
export const unseen = (graph: Graph): Change[] =>
  graph.changes.filter(change => change.rev > graph.claudeSeen && change.by === 'human')

export const markSeen = (graph: Graph): Graph =>
  graph.claudeSeen === graph.rev ? graph : { ...graph, claudeSeen: graph.rev }

const line = (task: Task, graph: Graph): string => {
  const head = graph.claim?.taskId === task.id ? ' ← HEAD' : ''
  const parent = task.parentId === null ? '' : ` (under ${task.parentId})`
  const blocked = task.blockedBy.length === 0 ? '' : ` blocked by ${task.blockedBy.join(', ')}`

  return `${task.id} [${task.status}] r${task.revision} ${task.title}${parent}${blocked}${head}`
}

/**
 * A compact text view of the graph for the model. Canceled tasks and what is
 * under them are left out unless asked for, as the pane does.
 */
export const describe = (graph: Graph, options: { includeCanceled?: boolean } = {}): string => {
  const all = walk(graph)
  if (all.length === 0) return 'The task graph is empty.'
  const shown =
    options.includeCanceled === true
      ? all
      : all.filter(task => task.status !== 'canceled' && !ancestors(graph, task).some(up => up.status === 'canceled'))
  const hidden = all.length - shown.length
  const queue = eligible(graph).map(task => task.id)

  return [
    ...shown.map(task => line(task, graph)),
    ...(hidden === 0 ? [] : [`(${hidden} task${hidden === 1 ? '' : 's'} canceled or under a canceled task hidden; tg_next with includeCanceled shows them.)`]),
    `Eligible next, in order: ${queue.length === 0 ? 'none' : queue.join(', ')}`,
  ].join('\n')
}

export const describeTask = (task: Task, graph: Graph): string =>
  [
    line(task, graph),
    task.description === '' ? '' : `Description: ${task.description}`,
    task.acceptance === '' ? '' : `Acceptance criteria: ${task.acceptance}`,
    task.notes.length === 0 ? '' : `Progress notes:\n${task.notes.map(note => `- ${note}`).join('\n')}`,
    `Created by ${task.createdBy}.`,
  ]
    .filter(part => part !== '')
    .join('\n')

export const summarizeChanges = (changes: Change[]): string =>
  changes.map(change => `- ${change.taskId}: ${change.by} ${change.summary}`).join('\n')
