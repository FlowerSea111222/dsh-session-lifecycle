/**
 * Handoff builder: turn one stored Session log into a self-contained markdown
 * brief.
 *
 * Three layers, cheapest first:
 *  - L1 facts are extracted mechanically from the log (files, commands, todos,
 *    errors), so no model can forget a path that is written there;
 *  - L2 excerpts keep the user's own wording and the last assistant progress;
 *  - L3 is a pointer to the raw transcript, which stays the only complete
 *    record.
 */

const BQ = String.fromCharCode(96)

/** Tool names that change files; everything else that carries a path only read it. */
const WRITE_TOOL = /(write|edit|patch|create|replace|append|save)/i

/** Tool names that run a command. */
const COMMAND_TOOL = /(bash|shell|command|terminal|exec)/i

/** Argument keys that carry a file path, in preference order. */
const PATH_KEYS = ['file_path', 'filePath', 'path', 'file', 'target_path', 'targetPath']

/** Argument keys that carry a shell command, in preference order. */
const COMMAND_KEYS = ['command', 'cmd', 'script', 'commandLine']

/**
 * User messages that are really framework scaffolding: reminders, injected tool
 * menus, compaction summaries and continuation nudges. The Harness records them
 * as user/message events, so quoting them as "what the user asked" would be a lie.
 */
const INJECTED_ASK = /^(<\s*system-reminder|Time sampled|Your last program|MNEMON\b|\[Compressed conversation section\]|\[ACP|Context management for this conversation|Per-summary length budget|The following information describes|Elapsed since|Continuing the task)/i

/** True when a user/message holds scaffolding instead of a human ask. */
export function isInjectedAsk(text) {
  return INJECTED_ASK.test(String(text).replace(/\s+/g, ' ').trim())
}

/** A tool result that reads like a failure, not like ordinary output. */
const ERROR_HINT = /(error|exception|failed|failure|fatal|not permitted|EACCES|EPERM|ENOENT|exit code [1-9])/i

/** Collapse one line of text to a readable excerpt. */
function clip(text, limit) {
  const flat = String(text).replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : flat.slice(0, limit - 1) + '…'
}

/** Join the text parts of a message; reasoning parts are dropped on purpose. */
export function textOf(content) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (part === null || typeof part !== 'object') continue
    if (part.type !== 'text') continue
    if (typeof part.text === 'string' && part.text.length > 0) parts.push(part.text)
  }
  return parts.join('\n').trim()
}

/** Parse one tool-call argument blob into an object. */
export function argsOf(data) {
  const raw = data === null || data === undefined ? undefined : data.arguments
  if (raw === null || raw === undefined) return {}
  if (typeof raw === 'object') return raw
  try {
    const parsed = JSON.parse(String(raw))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/** First path-like argument of a tool call, if any. */
function pathOf(args) {
  for (const key of PATH_KEYS) {
    const value = args[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

/** First command-like argument of a tool call, if any. */
function commandOf(args) {
  for (const key of COMMAND_KEYS) {
    const value = args[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

/** Split a stored transcript (already decompressed) into events, skipping junk. */
export function parseTranscript(text) {
  const events = []
  for (const line of String(text).split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed !== null && typeof parsed === 'object') events.push(parsed)
    } catch {
      // A torn last line is normal after a crash; keep what parsed.
    }
  }
  return events
}

/**
 * Extract the L1 facts and L2 excerpts from one Session's events.
 * @param events - parsed transcript events.
 * @param options - maxUserAsks, maxCommands, maxProblems, maxFiles.
 * @returns a plain object the renderer consumes.
 */
export function summarize(events, options = {}) {
  const maxUserAsks = options.maxUserAsks ?? 8
  const maxCommands = options.maxCommands ?? 12
  const maxProblems = options.maxProblems ?? 6
  const maxFiles = options.maxFiles ?? 20

  const summary = {
    header: null,
    turns: 0,
    events: events.length,
    userAsks: [],
    injected: 0,
    assistantTail: [],
    files: [],
    commands: [],
    problems: [],
    todos: [],
    lastTime: 0,
    firstTime: 0,
  }
  const fileIndex = new Map()
  const problemSeen = new Set()
  const askSeen = new Set()

  for (const event of events) {
    const type = event.type
    const data = event.data ?? {}
    if (typeof event.time === 'number') {
      if (summary.firstTime === 0 || event.time < summary.firstTime) summary.firstTime = event.time
      if (event.time > summary.lastTime) summary.lastTime = event.time
    }
    if (type === 'session') {
      summary.header = event
      continue
    }
    if (type === 'turn/start') {
      summary.turns += 1
      continue
    }
    if (type === 'user/message') {
      const text = textOf(data.content ?? data.message?.content)
      if (text.length > 0) {
        if (isInjectedAsk(text)) {
          // Injected reminders repeat on every turn; counting them keeps the
          // count honest without polluting the quoted asks.
          summary.injected += 1
        } else {
          const key = clip(text, 400)
          if (!askSeen.has(key)) {
            askSeen.add(key)
            summary.userAsks.push(text)
          }
        }
      }
      continue
    }
    if (type === 'assistant/message') {
      const text = textOf(data.message?.content ?? data.content)
      if (text.length > 0) {
        summary.assistantTail.push(text)
        if (summary.assistantTail.length > 4) summary.assistantTail.shift()
      }
      continue
    }
    if (type === 'tool/result') {
      const text = textOf(data.message?.content ?? data.content)
      if (text.length > 0 && ERROR_HINT.test(text)) {
        const line = clip(text, 200)
        if (!problemSeen.has(line)) {
          problemSeen.add(line)
          summary.problems.push(line)
        }
      }
      continue
    }
    if (type !== 'tool/call') continue

    const name = typeof data.name === 'string' ? data.name : ''
    const args = argsOf(data)
    const command = commandOf(args)
    if (command !== undefined && (COMMAND_TOOL.test(name) || command.indexOf('\n') === 0)) {
      if (summary.commands.length < maxCommands + 8) {
        summary.commands.push({ tool: name, command: clip(command, 180) })
      }
    }
    const target = pathOf(args)
    if (target !== undefined) {
      const entry = fileIndex.get(target) ?? { path: target, writes: 0, reads: 0, tools: new Set() }
      if (WRITE_TOOL.test(name)) entry.writes += 1
      else entry.reads += 1
      entry.tools.add(name)
      fileIndex.set(target, entry)
    }
    if (Array.isArray(args.todos)) {
      summary.todos = args.todos
        .filter((todo) => todo !== null && typeof todo === 'object')
        .map((todo) => ({
          content: clip(todo.content ?? '', 160),
          status: typeof todo.status === 'string' ? todo.status : 'pending',
        }))
    }
  }

  summary.files = [...fileIndex.values()]
    .map((entry) => ({ path: entry.path, writes: entry.writes, reads: entry.reads, tools: [...entry.tools] }))
    .sort((a, b) => (b.writes - a.writes) || (b.reads - a.reads))
    .slice(0, maxFiles)
  summary.commands = summary.commands.slice(-maxCommands)
  summary.problems = summary.problems.slice(0, maxProblems)
  summary.userAsks = summary.userAsks.slice(-maxUserAsks)
  return summary
}

/** The heading of the document: the first ask, shortened. */
export function titleOf(summary) {
  const first = summary.userAsks.length > 0 ? summary.userAsks[0] : ''
  if (first.length === 0) return '未命名会话'
  const line = first.split('\n')[0].trim()
  return clip(line, 48)
}

/** Render the handoff markdown. */
export function renderHandoff(summary, meta = {}) {
  const out = []
  const title = titleOf(summary)
  const header = summary.header ?? {}
  const cwd = typeof header.cwd === 'string' ? header.cwd : '(未知项目)'

  out.push('# 会话交接：' + title)
  out.push('')
  out.push('> 生成时间：' + (meta.createdAt ?? new Date().toISOString()))
  out.push('> 原会话：' + BQ + (meta.sessionId ?? header.id ?? '?') + BQ)
  out.push('> 项目：' + BQ + cwd + BQ)
  out.push('> 规模：' + String(summary.turns) + ' 轮 · ' + String(summary.events) + ' 个事件')
  if (meta.logPath !== undefined) out.push('> 原始记录（L3）：' + BQ + meta.logPath + BQ)
  out.push('')
  out.push('本文件是接续工作的唯一入口。L1 事实来自会话日志机械抽取，L2 摘录是原话，L3 是原始记录的指针。')
  out.push('')

  out.push('## 1. 任务目标（用户原话，按时间顺序）')
  out.push('')
  if (summary.userAsks.length === 0) out.push('_日志中没有留下用户消息。_')
  for (const ask of summary.userAsks) {
    out.push('- ' + clip(ask, 400))
  }
  out.push('')

  out.push('## 2. 最后进展（助手最后的回复）')
  out.push('')
  if (summary.assistantTail.length === 0) {
    out.push('_日志中没有留下助手回复。_')
  } else {
    const tail = summary.assistantTail.slice(-2)
    for (const text of tail) out.push(clip(text, 700))
    out.push('')
  }

  out.push('## 3. 改动的文件（机械抽取，路径可信）')
  out.push('')
  const touched = summary.files.filter((file) => file.writes > 0)
  if (touched.length === 0) {
    out.push('_没有记录到写入操作。_')
  } else {
    for (const file of touched) {
      out.push('- ' + BQ + file.path + BQ + ' — 写入 ' + String(file.writes) + ' 次')
    }
  }
  out.push('')

  if (summary.files.length > touched.length) {
    out.push('## 4. 查阅过的文件')
    out.push('')
    for (const file of summary.files.filter((f) => f.writes === 0).slice(0, 10)) {
      out.push('- ' + BQ + file.path + BQ)
    }
    out.push('')
  }

  if (meta.includeCommands !== false && summary.commands.length > 0) {
    out.push('## 5. 执行过的命令')
    out.push('')
    for (const item of summary.commands) {
      out.push('- ' + BQ + item.command + BQ)
    }
    out.push('')
  }

  if (summary.problems.length > 0) {
    out.push('## 6. 遇到的问题')
    out.push('')
    for (const problem of summary.problems) out.push('- ' + problem)
    out.push('')
  }

  if (summary.todos.length > 0) {
    out.push('## 7. 待办（最后一次待办快照）')
    out.push('')
    for (const todo of summary.todos) {
      const box = todo.status === 'completed' ? '[x]' : '[ ]'
      out.push('- ' + box + ' ' + todo.content)
    }
    out.push('')
  }

  out.push('## 8. 不要做什么')
  out.push('')
  out.push('- 不要假设上面文件的内容仍然是你记忆里的样子：先读，再改。')
  out.push('- 不要重跑「执行过的命令」里已经成功的步骤，除非有理由。')
  out.push('- 不要把这份文档当成完整历史：细节对不上时回读原始记录。')
  out.push('- 不要在没有确认的情况下删除或覆盖上面列出的文件。')
  out.push('')

  out.push('## 9. 新会话开场白（复制到新会话第一条）')
  out.push('')
  out.push('~~~text')
  out.push('我在接续一个已完成交接的任务。')
  out.push('交接文档：' + (meta.docPath ?? '(本文件)'))
  if (meta.logPath !== undefined) out.push('原始记录：' + meta.logPath)
  out.push('项目目录：' + cwd)
  out.push('')
  out.push('请先完整读取交接文档，再按「待办」继续；动手前先用 ls / git status 核对当前磁盘状态。')
  out.push('以下是原始需求，作为验收标准：')
  // The opening prompt has to restate the original goal, not the last "继续"
  // nudge that happened to arrive before the handoff.
  out.push(clip(summary.userAsks[0] ?? '', 300))
  out.push('~~~')
  out.push('')

  return out.join('\n')
}
