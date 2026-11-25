import { atom, read, update } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'

import type { Graph, Task } from '../types'
import { addTask, cancel, claim, complete, describe, emptyGraph, release, summarizeChanges, unseen, updateTask, walk } from './store'
import type { Result } from './store'
import { highlight, mutate, seen } from './state'

const graph = atom({ plugin: 'task-graph', key: 'graph' } as const, emptyGraph())
const turnId = atom({ plugin: 'task-graph', key: 'turnId' } as const, null)

// Claude Code's own task tools answered from the graph, so there is one store:
// TaskCreate/TaskUpdate/TaskList/TaskGet and TodoWrite never reach the engine's
// list. The desktop app's plan list is Claude's step checklist and stays out:
// the graph holds the outcomes, not the steps toward them.

type NativeStatus = 'pending' | 'in_progress' | 'completed'

const nativeStatus = (task: Task): NativeStatus => (task.status === 'canceled' ? 'completed' : task.status)

const nativeSubject = (task: Task): string => (task.status === 'canceled' ? `[canceled] ${task.title}` : task.title)

const blocks = (value: Graph, id: string): string[] =>
  Object.values(value.tasks)
    .filter(task => task.blockedBy.includes(id))
    .map(task => task.id)

const byTitle = (value: Graph, title: string): Task | undefined =>
  walk(value).find(task => task.title === title.trim())

/** Moves a task to the status the model asked for, through the same checks as tg_*. */
const toStatus = (value: Graph, id: string, status: string, now: number): Result => {
  const task = value.tasks[id]
  if (task === undefined) return { ok: false, error: `No task ${id}.` }
  if (status === 'in_progress') return claim(value, id, now)
  if (status === 'completed') return complete(value, id, 'claude', now)
  if (status === 'deleted') return cancel(value, id, 'claude', now)
  // Claiming no longer sets other work aside, so pending has to.
  if (status === 'pending' && task.status === 'in_progress') return release(value, id, now)

  return { ok: true, graph: value, task }
}

// Human changes Claude has not been shown yet, told with a native tool's result
// before the call marks them seen.
const changesNote = (value: Graph): string[] => {
  const changes = unseen(value)

  return changes.length === 0
    ? []
    : [`The human changed the shared task graph:\n${summarizeChanges(changes)}\nCanceled tasks must not be worked on; re-read any task of yours that changed.`]
}

const withNote = (note: string[]) => (note.length === 0 ? {} : { context: note })

const NATIVE = ['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'TodoWrite']

export const translateNative = (on: On): void => {
  on('tool.call', { tool: 'TaskCreate' }, async ($, e) => {
    const note = changesNote(await read($, graph))
    const now = await $.clock.now()
    const metadata = (e.metadata ?? {}) as Record<string, unknown>
    const parentId = typeof metadata.parentId === 'string' ? metadata.parentId : null
    const result = await mutate(
      $,
      value => addTask(value, { title: e.subject, description: e.description, parentId, createdBy: 'claude' }, now),
      { seenByClaude: true },
    )
    if (!result.ok) return { deny: result.error }
    await highlight($, result.task.id)

    return { result: { task: { id: result.task.id, subject: result.task.title } }, ...withNote(note) }
  })

  on('tool.call', { tool: 'TaskGet' }, async ($, e) => {
    const value = await read($, graph)
    const task = value.tasks[e.taskId]
    if (task === undefined) return { result: { task: null } }
    const extra = [
      task.acceptance === '' ? '' : `Acceptance criteria: ${task.acceptance}`,
      `Revision ${task.revision}, created by ${task.createdBy}.`,
    ].filter(part => part !== '')

    return {
      result: {
        task: {
          id: task.id,
          subject: nativeSubject(task),
          description: [task.description, ...extra].filter(part => part !== '').join('\n\n'),
          status: nativeStatus(task),
          blocks: blocks(value, task.id),
          blockedBy: task.blockedBy,
        },
      },
    }
  })

  on('tool.call', { tool: 'TaskList' }, async $ => {
    const note = changesNote(await read($, graph))
    await seen($)
    const value = await read($, graph)

    return {
      result: {
        tasks: walk(value)
          .filter(task => task.status !== 'canceled')
          .map(task => ({ id: task.id, subject: task.title, status: nativeStatus(task), blockedBy: task.blockedBy })),
      },
      ...withNote(note),
    }
  })

  on('tool.call', { tool: 'TaskUpdate' }, async ($, e) => {
    const now = await $.clock.now()
    const note = changesNote(await read($, graph))
    const before = (await read($, graph)).tasks[e.taskId]
    const patch = {
      ...(e.subject === undefined ? {} : { title: e.subject }),
      ...(e.description === undefined ? {} : { description: e.description }),
      ...(e.addBlockedBy === undefined ? {} : { blockedBy: [...new Set([...(before?.blockedBy ?? []), ...e.addBlockedBy])] }),
    }
    const result = await mutate(
      $,
      value => {
        const edited = Object.keys(patch).length === 0 ? null : updateTask(value, e.taskId, patch, 'claude', now)
        if (edited !== null && !edited.ok) return edited
        let next = edited === null ? value : edited.graph
        for (const other of e.addBlocks ?? []) {
          const blocked = next.tasks[other]
          if (blocked === undefined) continue
          const added = updateTask(next, other, { blockedBy: [...new Set([...blocked.blockedBy, e.taskId])] }, 'claude', now)
          if (!added.ok) return added
          next = added.graph
        }

        return e.status === undefined ? { ok: true, graph: next, task: next.tasks[e.taskId]! } : toStatus(next, e.taskId, e.status, now)
      },
      { seenByClaude: true },
    )
    if (!result.ok) return { deny: `${result.error}\n\n${describe(await read($, graph))}` }
    const fields = [...Object.keys(patch), ...(e.addBlocks === undefined ? [] : ['blocks']), ...(e.status === undefined ? [] : ['status'])]

    return {
      result: {
        success: true,
        taskId: e.taskId,
        updatedFields: fields,
        ...(before === undefined || e.status === undefined || before.status === result.task.status
          ? {}
          : { statusChange: { from: before.status, to: result.task.status } }),
      },
      ...withNote(note),
    }
  })

  // TodoWrite carries the whole list: each todo is matched to a task by title.
  on('tool.call', { tool: 'TodoWrite' }, async ($, e) => {
    const now = await $.clock.now()
    const old = await read($, graph)
    const note = changesNote(old)
    const refused: string[] = []
    const result = await mutate(
      $,
      value => {
        let next = value
        refused.length = 0
        for (const todo of e.todos) {
          let task = byTitle(next, todo.content)
          if (task === undefined) {
            const added = addTask(next, { title: todo.content, createdBy: 'claude' }, now)
            if (!added.ok) continue
            next = added.graph
            task = added.task
          }
          if (task.status === todo.status) continue
          const moved = toStatus(next, task.id, todo.status, now)
          if (moved.ok) next = moved.graph
          else refused.push(moved.error)
        }

        return { ok: true, graph: next, task: Object.values(next.tasks)[0]! }
      },
      { seenByClaude: true },
    )
    const asTodo = (value: Graph) =>
      walk(value)
        .filter(task => task.status !== 'canceled')
        .map(task => ({ content: task.title, status: nativeStatus(task), activeForm: task.title }))

    return {
      result: { oldTodos: asTodo(old), newTodos: asTodo(result.ok ? result.graph : old) },
      ...withNote([
        ...note,
        ...(refused.length === 0 ? [] : [`Some todo changes were refused by the shared task graph:\n${refused.join('\n')}`]),
      ]),
    }
  })
}

const PROTOCOL = [
  'A shared task graph is open beside this conversation. The human edits it too, and it is the authoritative plan.',
  '- Use the mcp__task-graph__tg_* tools (or TaskCreate/TaskUpdate/TaskList, which write to the same graph). The tg_* tools are deferred: load them with ToolSearch ("select:mcp__task-graph__tg_next,mcp__task-graph__tg_add,...") before the first call.',
  '- The graph is attached to a prompt only when it changed since you last saw it; call tg_next to read it any other time.',
  "- The graph exists to show dependencies and phases, not to be a flat to-do list. When the human asks for real work (not a quick question or a few tool calls), shape it before starting: one task per outcome the human would recognize, titled by the result.",
  '- Phases or batches are parent nodes with their tasks nested under them. Wire blockedBy for every real ordering (batch 2 blocked by batch 1); work that can run in parallel is siblings with no blocker between them. More than about five siblings under one parent usually means a grouping level is missing. tg_add takes `children` to add a whole tree in one call.',
  "- When you find another outcome worth doing (a follow-up, a bug spotted in passing, a piece the human might hand off), add it where it belongs in the tree: don't wait to be asked, and don't start it unless it is in scope. Fix a wrong shape with tg_update (parentId, blockedBy) rather than canceling and re-adding.",
  '- Never put your step-by-step checklist here (reading files, running tests, committing, re-checking state): that belongs in your own plan list, which the graph does not mirror.',
  '- Before choosing new work, call tg_next: the human may have canceled, edited or reordered tasks. Never work on a canceled task.',
  '- Claim a task (tg_claim) before working on it; claim every task that is running in parallel. Complete each with tg_complete, and complete a parent once its children are done: parents do not complete themselves, and whatever it blocks waits on it.',
  '- When a task changed while you worked on it, re-read it and meet its current acceptance criteria before completing it.',
  '- When plan mode ends with an approved plan, put its high-level jobs in the graph before executing (the plan-exit note says how).',
].join('\n')

const EMPTY =
  'The shared task graph is empty. If this request is real work (not a quick question), shape it with tg_add before starting: phases as parents with their tasks nested, blockedBy for real ordering.'

/** Sent when plan mode ends with a plan: its jobs go in the graph before any work. */
export const planNote = (planFilePath: string): string =>
  [
    `Before acting on the approved plan (${planFilePath}), put its high-level jobs in the shared task graph:`,
    '- One task per outcome the human would recognize, titled by the result. Phases are parents with their jobs nested under them; wire blockedBy for every real ordering, and leave jobs that can run in parallel as unblocked siblings. Add the whole tree in one tg_add call with `children` (load it with ToolSearch first).',
    "- Not the plan's individual lines or your micro-steps (reading files, running tests, committing).",
    '- If a task for this request already exists, nest the jobs under it with parentId, or move existing tasks with tg_update; never add the same job twice.',
    '- Then work through them in view of the human: tg_claim a job before starting it, tg_complete it when done, and call tg_next between jobs. Complete each parent once its children are done.',
  ].join('\n')

/**
 * What hooks/mark-compacted.sh wrote for this session's latest compaction, or ''
 * when there is none (or it can't be read: failing open only re-sends the
 * protocol). The session id is read each time, as a /clear changes it.
 */
const compactionMark = async ($: EngineInterface): Promise<string> => {
  try {
    const dir = (await $.process.hookEnv()).CLAUDE_PLUGIN_DATA
    if (dir === undefined || dir === '') return ''

    return String(await $.fs.read(`${dir}/compacted-${await $.session.id()}`))
  } catch {
    return ''
  }
}

/** Keeps Claude current with the graph at every boundary it has. */
export const keepFresh = (on: On): void => {
  // Whether this conversation holds the graph as it stands. A fresh module (a new
  // session or a reload) and a compaction or /clear each assume it doesn't.
  let isShown = false

  // The marker hooks/mark-compacted.sh last left: it changes with each compaction.
  let lastMark: string | undefined

  // On a managed machine the built-in sec-default plugin sends `classic.*` and
  // `session.compact` past every user-installed plugin, so neither tells this
  // module about a compaction. A plugin's command hooks still run there:
  // `SessionStart` (matcher `compact`) writes a marker read at the next prompt.
  // /clear, /resume and /branch keep the process and end the session (reason
  // `clear` or `resume`), with no `session.start` after: the conversation that
  // follows is not one this module sent the protocol to.
  on('session.end', async ($, e, next) => {
    isShown = false

    return next(e)
  })

  // Plan mode ended with a plan: the jobs go in the graph first, so the human
  // watches them get done. An approval answers through ExitPlanMode's result
  // (`tool.call` reaches plugins even under sec-default); leaving the mode
  // another way (shift+tab) only through the engine's exit note. The note that
  // follows an approval is left as it is, so the ask comes once.
  let isPlanNoted = false

  on('tool.call', { tool: 'ExitPlanMode' }, async ($, e, next) => {
    const ran = await next(e)
    if (e.agentId !== undefined || 'deny' in ran || ran.isError === true) return ran
    const result = (ran.result ?? {}) as { plan?: string | null; filePath?: string; isAgent?: boolean; awaitingLeaderApproval?: boolean }
    if (result.isAgent === true || result.awaitingLeaderApproval === true || !result.plan) return ran
    isPlanNoted = true

    return { ...ran, context: [...(ran.context ?? []), planNote(result.filePath ?? 'the plan above')] }
  })

  on('prompt.attachment', { type: 'plan_mode_exit' }, async ($, e, next) => {
    const out = await next(e)
    const wasNoted = isPlanNoted
    isPlanNoted = false
    if (wasNoted || e.agentId !== undefined || out.text === null || e.detail?.hasPlan !== true) return out

    return { text: `${out.text}\n\n${planNote(e.detail.planFilePath)}` }
  })

  // The protocol rides on the prompt's context, not a `prompt.compose` system
  // prompt section: sec-default sends `prompt.compose` past user-installed
  // plugins on managed machines, so a section never lands, while `prompt.submit`
  // context is left alone. It goes with the graph whenever the conversation
  // doesn't hold it (a new load, a compaction, a /clear).
  on('prompt.submit', async ($, e, next) => {
    if (e.command !== undefined) return next(e)
    // A new prompt is past any approval's exit note.
    isPlanNoted = false
    const mark = await compactionMark($)
    if (mark !== lastMark) isShown = false
    lastMark = mark
    const value = await read($, graph)
    // Unchanged since Claude last saw it: nothing to attach.
    if (isShown && value.rev === value.claudeSeen) return next(e)
    const notes = isShown ? [] : [PROTOCOL]
    isShown = true
    if (Object.keys(value.tasks).length === 0) return next({ ...e, context: [...(e.context ?? []), ...notes, EMPTY] })
    const changes = unseen(value)
    notes.push(
      [
        'Shared task graph (authoritative; the human edits it too):',
        describe(value),
        changes.length === 0 ? '' : `\nChanged by the human since you last looked:\n${summarizeChanges(changes)}`,
      ].join('\n'),
    )
    await seen($)

    return next({ ...e, context: [...(e.context ?? []), ...notes] })
  })

  // Between tool calls is the boundary a running turn has: a human change is
  // read with the next tool result, whatever the tool.
  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    if (e.agentId !== undefined || 'deny' in ran) return ran
    if (String(e.tool).startsWith('mcp__task-graph__') || NATIVE.includes(String(e.tool))) return ran
    const changes = unseen(await read($, graph))
    if (changes.length === 0) return ran
    await seen($)
    const note = `The human changed the shared task graph:\n${summarizeChanges(changes)}\nCall tg_next before picking new work; if your current task changed, re-read it with tg_get.`

    return { ...ran, context: [...(ran.context ?? []), note] }
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) await update($, turnId, () => e.turnId)

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) await update($, turnId, () => null)

    return next(e)
  })
}

/** Stops Claude's running turn now and asks it to report, after the human canceled its task. */
export async function stopNow($: EngineInterface, task: Task): Promise<void> {
  const running = await read($, turnId)
  if (running !== null) {
    try {
      await $.turn.abort({ turnId: running })
    } catch {
      // The turn ended on its own meanwhile.
    }
  }
  await $.prompt.submit({
    text: `I canceled task ${task.id} ("${task.title}") in the task graph and stopped your turn. Report what was already done for it, leave it canceled, and call tg_next before continuing.`,
  })
}
