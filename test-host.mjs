/**
 * Offline check of the Host half: drive the registered routes against a temp
 * layout instead of a real Session store.
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dssd-'))
process.env.DSH_HOME = path.join(root, 'home')

const {
  apply,
  removeDirectory,
  moveDirectory,
  REMOVE_RETRY_DELAYS_MS,
  API_PREFIX,
} = await import('./index.js')

const project = path.join(root, '--D-project--')
const plainId = 'session-abc-123'
const zstdId = 'session-zstd-1'

/** A transcript the handoff builder can actually read. */
function transcript(cwd, ask, file) {
  const lines = [
    { type: 'session', seq: 1, time: Date.now(), data: { version: 4, id: plainId, cwd } },
    { type: 'turn/start', seq: 2, time: Date.now(), data: {} },
    { type: 'user/message', seq: 3, time: Date.now(), data: { content: [{ type: 'text', text: ask }] } },
    {
      type: 'tool/call',
      seq: 4,
      time: Date.now(),
      data: {
        name: 'write',
        callId: 'c1',
        arguments: JSON.stringify({ file_path: file, content: 'x' }),
      },
    },
    {
      type: 'tool/call',
      seq: 5,
      time: Date.now(),
      data: {
        name: 'bash',
        callId: 'c2',
        arguments: JSON.stringify({ command: 'node --check index.js' }),
      },
    },
    {
      type: 'tool/result',
      seq: 6,
      time: Date.now(),
      data: { callId: 'c2', message: { content: [{ type: 'text', text: 'Error: expected a semicolon' }] } },
    },
    {
      type: 'assistant/message',
      seq: 7,
      time: Date.now(),
      data: { message: { content: [{ type: 'text', text: '已修好语法错误，等待重启验证。' }] } },
    },
  ]
  return lines.map((line) => JSON.stringify(line)).join('\n') + '\n'
}

const plainDir = path.join(project, plainId)
const zstdDir = path.join(project, zstdId)
await fs.mkdir(plainDir, { recursive: true })
await fs.mkdir(zstdDir, { recursive: true })
await fs.writeFile(path.join(plainDir, 'session.v4.jsonl'), transcript('D:/AI AGENT/dsh-workspace/test', '请修复删除失效问题', 'D:/AI AGENT/dsh-workspace/test/dsh-session-lifecycle/index.js'), 'utf8')

if (typeof zlib.zstdCompressSync !== 'function') throw new Error('this Node build cannot write zstd test data')
const packed = zlib.zstdCompressSync(Buffer.from(transcript('D:/AI AGENT/dsh-workspace/test', '把会话生命周期做成插件', 'D:/x/y.js'), 'utf8'))
await fs.writeFile(path.join(zstdDir, 'session.v4.jsonl.zstd'), packed)

const paths = {
  [plainId]: path.join(plainDir, 'session.v4.jsonl'),
  [zstdId]: path.join(zstdDir, 'session.v4.jsonl.zstd'),
}

let route = null
const calls = []
let busy = false

const services = {
  webServer: {
    register: (r) => { route = r; return () => { route = null } },
  },
  connection: {
    // No auth gate in the offline harness: every request is admitted.
    requestRejection: () => undefined,
  },
  sessionPersistence: {
    stat: async (id) => (paths[id] === undefined
      ? undefined
      : { location: { kind: 'jsonl', path: paths[id] } }),
  },
  workspaceRegistry: {
    unarchiveSession: async (id) => { calls.push(['unarchive', id]) },
    unpinSession: async (id) => { calls.push(['unpin', id]) },
  },
}

const ctx = {
  inject: (names, fn) => fn({ get: (name) => services[name] }),
  get: (name) => (name === 'connection'
    ? services.connection
    : name === 'sessions'
      ? { get: (id) => (paths[id] === undefined ? undefined : { id }) }
      : undefined),
  sessionPersistence: services.sessionPersistence,
  workspaceRegistry: services.workspaceRegistry,
  waterfall: async () => (busy ? [{ kind: 'turn' }] : []),
  effect: (fn) => fn(),
  logger: { debug: () => {} },
}

apply(ctx)
if (route === null) throw new Error('route was not registered')
if (route.path !== API_PREFIX) throw new Error('route must own the whole API prefix, got ' + route.path)

/** Drive the native (req, res) handler with a minimal ServerResponse capture. */
const call = (action, body, method) => new Promise((resolve, reject) => {
  const payload = Buffer.from(JSON.stringify(body ?? {}))
  const verb = method ?? (body === undefined ? 'GET' : 'POST')
  const req = {
    method: verb,
    url: API_PREFIX + action,
    headers: { 'content-type': 'application/json', 'content-length': String(payload.length) },
    async *[Symbol.asyncIterator]() { if (verb !== 'GET') yield payload },
  }
  const res = {
    statusCode: 0,
    headers: {},
    writeHead(status, headers) { this.statusCode = status; if (headers) Object.assign(this.headers, headers) },
    end(text) {
      const raw = text === undefined ? '' : String(text)
      let parsed
      try { parsed = JSON.parse(raw) } catch { parsed = raw }
      resolve({ status: this.statusCode, payload: parsed })
    },
  }
  Promise.resolve(route.handler(req, res)).catch(reject)
})

const reads = (file) => fs.readFile(file, 'utf8')

// --- settings: defaults, clamping, round trip ----------------------------
const defaults = await call('/settings')
console.log('settings defaults:', defaults.status, JSON.stringify(defaults.payload.data.settings))
if (defaults.status !== 200 || defaults.payload.data.settings.sweepAfterHandoff !== true) {
  throw new Error('settings must answer with defaults')
}
const expectStateDir = path.join(process.env.DSH_HOME, 'session-lifecycle')
if (defaults.payload.data.resolved.stateDir !== expectStateDir) {
  throw new Error('state dir must live under DSH_HOME, got ' + defaults.payload.data.resolved.stateDir)
}

const clamped = await call('/settings', { maxUserAsks: 99, autoWarnThreshold: 10, handoffDir: '  ' })
if (clamped.payload.data.settings.maxUserAsks !== 30) throw new Error('maxUserAsks must clamp to 30')
if (clamped.payload.data.settings.autoWarnThreshold !== 5000) throw new Error('threshold must clamp to 5000')
if (clamped.payload.data.settings.handoffDir !== '') throw new Error('a blank path must stay the default')
console.log('settings clamp:', JSON.stringify(clamped.payload.data.settings))

// --- handoff without sweep: document written, session kept ---------------
const kept = await call('/handoff', { sessionId: plainId, sweep: false })
console.log('handoff keep:', kept.status, JSON.stringify(kept.payload.data?.stats ?? kept.payload))
if (kept.status !== 200) throw new Error('handoff must succeed: ' + JSON.stringify(kept.payload))
const doc = await reads(kept.payload.data.docPath)
if (!doc.includes('## 1. 任务目标')) throw new Error('handoff must carry the goals section')
if (!doc.includes('请修复删除失效问题')) throw new Error('handoff must quote the user ask')
if (!doc.includes('dsh-session-lifecycle/index.js')) throw new Error('handoff must list the touched file')
if (!doc.includes('node --check index.js')) throw new Error('handoff must list the commands')
if (!doc.includes('expected a semicolon')) throw new Error('handoff must surface the problem line')
if (!(await fs.stat(plainDir).then(() => true, () => false))) throw new Error('sweep:false must keep the session')
console.log('handoff doc bytes:', doc.length)

// --- scaffolding is not a user ask, and repeats collapse ----------------
const { summarize, renderHandoff, parseTranscript, isInjectedAsk } = await import('./handoff.js')
for (const noise of ['<system-reminder> x', 'Time sampled while preparing turn 1', 'Your last program did file work', '[Compressed conversation section] x']) {
  if (!isInjectedAsk(noise)) throw new Error('must recognise injected text: ' + noise)
}
if (isInjectedAsk('把删除做成三选一')) throw new Error('a real ask must not be treated as scaffolding')
const noiseEvents = [
  ['<system-reminder> The following information describes your current session'],
  ['把删除做成三选一'],
  ['把删除做成三选一'],
  ['Time sampled while preparing turn 1'],
].map(([text], index) => ({ type: 'user/message', seq: index + 1, time: 1000 + index, data: { content: [{ type: 'text', text }] } }))
const noiseSummary = summarize(noiseEvents, {})
if (noiseSummary.userAsks.length !== 1) throw new Error('reminders and repeats must collapse to one ask')
if (noiseSummary.injected !== 2) throw new Error('injected reminders must be counted apart from asks')
const noiseDoc = renderHandoff(noiseSummary, { sessionId: 'noise' })
const openingPrompt = noiseDoc.slice(noiseDoc.indexOf('## 9.'))
if (!openingPrompt.includes('把删除做成三选一')) throw new Error('the opening prompt must restate the first human ask')
console.log('ask filtering: ok')

// --- handoff with the default sweep: directory moves out of the store -----
const swept = await call('/handoff', { sessionId: zstdId })
console.log('handoff sweep:', swept.status, JSON.stringify(swept.payload.data?.swept ?? swept.payload))
if (swept.status !== 200) throw new Error('zstd handoff must succeed: ' + JSON.stringify(swept.payload))
if (swept.payload.data.swept?.swept !== true) throw new Error('the default setting must sweep the session')
if (await fs.stat(zstdDir).then(() => true, () => false)) throw new Error('a swept session must leave the store')

const archive = await call('/archive')
if (archive.payload.data.entries.length !== 1) throw new Error('the archive index must hold the swept session')
const entry = archive.payload.data.entries[0]
if (entry.sessionId !== zstdId) throw new Error('the archive entry must name the session')
if (!(await fs.stat(entry.archivePath).then(() => true, () => false))) throw new Error('the archive copy must exist')

// --- restore: the very same directory comes back -------------------------
const restored = await call('/restore', { sessionId: zstdId })
console.log('restore:', restored.status, JSON.stringify(restored.payload.data ?? restored.payload))
if (restored.status !== 200) throw new Error('restore must succeed: ' + JSON.stringify(restored.payload))
if (!(await fs.stat(zstdDir).then(() => true, () => false))) throw new Error('restore must put the directory back')
const afterRestore = await call('/archive')
if (afterRestore.payload.data.entries.length !== 0) throw new Error('restore must clear the index entry')

// --- delegated Sessions travel with their parent -------------------------
const familyProject = path.join(root, '--D-family--')
const parentId = 'session-parent-1'
const childId = 'session-child-1'
const grandchildId = 'session-child-2'
const family = [[parentId, undefined], [childId, parentId], [grandchildId, childId]]
for (const [id, parent] of family) {
  const dir = path.join(familyProject, id)
  await fs.mkdir(dir, { recursive: true })
  const head = {
    type: 'session',
    version: 4,
    seq: 1,
    time: Date.now(),
    id,
    cwd: 'D:/AI AGENT/dsh-workspace/test',
    ...(parent === undefined ? { delegationDepth: 0 } : { parentSession: parent, origin: 'subagent', delegationDepth: 1 }),
  }
  const ask = { type: 'user/message', seq: 2, time: Date.now(), data: { content: [{ type: 'text', text: '把删除做成三选一' }] } }
  await fs.writeFile(path.join(dir, 'session.v4.jsonl'), JSON.stringify(head) + '\n' + JSON.stringify(ask) + '\n')
  paths[id] = path.join(dir, 'session.v4.jsonl')
}

// the warning threshold reads the stored transcript and honours both settings
const usage = await call('/usage?sessionId=' + parentId, undefined, 'GET')
if (usage.status !== 200 || usage.payload.data.tokens <= 0) throw new Error('usage must measure a stored session: ' + JSON.stringify(usage.payload))
if (usage.payload.data.over !== false || usage.payload.data.warn !== false) throw new Error('a small session must stay under the threshold')
console.log('usage:', JSON.stringify(usage.payload.data))

const fat = '把会话做成插件并且把删除、收走、搬回三件事都做完整。'.repeat(260)
await fs.writeFile(paths[parentId], JSON.stringify({ type: 'session', version: 4, seq: 1, time: Date.now(), id: parentId, cwd: 'D:/AI AGENT/dsh-workspace/test' }) + '\n' + JSON.stringify({ type: 'user/message', seq: 2, time: Date.now(), data: { content: [{ type: 'text', text: fat }] } }) + '\n')
const hot = await call('/usage?sessionId=' + parentId, undefined, 'GET')
if (hot.payload.data.over !== true) throw new Error('a fat session must cross the threshold: ' + JSON.stringify(hot.payload.data))
if (hot.payload.data.warn !== false) throw new Error('warn off must stay quiet even over the threshold')
await call('/settings', { autoWarn: true })
const warned = await call('/usage?sessionId=' + parentId, undefined, 'GET')
if (warned.payload.data.warn !== true) throw new Error('warn on must flag the fat session')
await call('/settings', { autoWarn: false })
console.log('usage over threshold:', hot.payload.data.tokens, 'warn:', warned.payload.data.warn)

const familyOut = await call('/sweep', { sessionId: parentId })
if (familyOut.status !== 200) throw new Error('sweep must succeed: ' + JSON.stringify(familyOut.payload))
const sweptChildren = familyOut.payload.data.children
if (!Array.isArray(sweptChildren) || sweptChildren.length !== 2) throw new Error('sweep must carry both delegated sessions: ' + JSON.stringify(sweptChildren))
for (const [id] of family) {
  if (await fs.stat(path.join(familyProject, id)).then(() => true, () => false)) throw new Error('a swept session must leave the store: ' + id)
}
const familyIndex = await call('/archive')
const familyEntry = familyIndex.payload.data.entries.find((item) => item.sessionId === parentId)
if (familyEntry === undefined || familyEntry.children.length !== 2) throw new Error('the archive entry must record the delegated sessions')
console.log('sweep family:', sweptChildren.join(', '))

const familyBack = await call('/restore', { sessionId: parentId })
if (familyBack.status !== 200) throw new Error('restore must succeed: ' + JSON.stringify(familyBack.payload))
for (const [id] of family) {
  if (!(await fs.stat(path.join(familyProject, id)).then(() => true, () => false))) throw new Error('restore must put the delegated session back: ' + id)
}
console.log('restore family:', familyBack.payload.data.children.join(', '))

await call('/sweep', { sessionId: parentId })
const purged = await call('/purge', { sessionId: parentId })
if (purged.status !== 200 || purged.payload.data.purged !== true) throw new Error('purge must succeed: ' + JSON.stringify(purged.payload))
if (purged.payload.data.removed !== 3) throw new Error('purge must remove the parent and both children, removed ' + purged.payload.data.removed)
for (const [id] of family) {
  if (await fs.stat(path.join(familyProject, id)).then(() => true, () => false)) throw new Error('purging must leave no bytes: ' + id)
}
const emptyIndex = await call('/archive')
if (emptyIndex.payload.data.entries.some((item) => item.sessionId === parentId)) throw new Error('purge must drop the index entry')
const purgedAgain = await call('/purge', { sessionId: parentId })
if (purgedAgain.status !== 404 || purgedAgain.payload.code !== 'session/not-archived') throw new Error('a second purge must answer 404')
console.log('purge:', purged.payload.data.removed, 'directories,', purged.payload.data.bytes, 'bytes')

// deleting a parent removes the delegated sessions with it
const family2 = [[ 'session-parent-2', undefined ], [ 'session-child-3', 'session-parent-2' ]]
for (const [id, parent] of family2) {
  const dir = path.join(familyProject, id)
  await fs.mkdir(dir, { recursive: true })
  const head = { type: 'session', version: 4, seq: 1, time: Date.now(), id, cwd: 'D:/AI AGENT/dsh-workspace/test', ...(parent === undefined ? {} : { parentSession: parent, origin: 'subagent' }) }
  await fs.writeFile(path.join(dir, 'session.v4.jsonl'), JSON.stringify(head) + '\n')
  paths[id] = path.join(dir, 'session.v4.jsonl')
}
const familyDeleted = await call('/delete', { sessionId: 'session-parent-2' })
if (familyDeleted.payload.data.children?.length !== 1) throw new Error('delete must report the delegated session it removed')
for (const [id] of family2) {
  if (await fs.stat(path.join(familyProject, id)).then(() => true, () => false)) throw new Error('deleting a parent must remove ' + id)
}
console.log('delete family:', familyDeleted.payload.data.children.join(', '))

// a Session delegated to from another project directory follows its parent too
const crossParentId = 'session-parent-3'
const crossChildId = 'session-child-cross-1'
const crossProject = path.join(root, '--E-other--')
const crossParentDir = path.join(familyProject, crossParentId)
const crossChildDir = path.join(crossProject, crossChildId)
await fs.mkdir(crossParentDir, { recursive: true })
await fs.mkdir(crossChildDir, { recursive: true })
await fs.writeFile(
  path.join(crossParentDir, 'session.v4.jsonl'),
  JSON.stringify({ type: 'session', version: 4, seq: 1, time: Date.now(), id: crossParentId, cwd: 'D:/AI AGENT/dsh-workspace/test' }) + '\n',
)
await fs.writeFile(
  path.join(crossChildDir, 'session.v4.jsonl'),
  JSON.stringify({ type: 'session', version: 4, seq: 1, time: Date.now(), id: crossChildId, cwd: 'D:/somewhere/else', parentSession: crossParentId, origin: 'subagent' }) + '\n',
)
paths[crossParentId] = path.join(crossParentDir, 'session.v4.jsonl')
paths[crossChildId] = path.join(crossChildDir, 'session.v4.jsonl')
const crossSwept = await call('/sweep', { sessionId: crossParentId })
if (crossSwept.status !== 200) throw new Error('sweeping a parent with a cross-project child must succeed: ' + JSON.stringify(crossSwept.payload))
if (!crossSwept.payload.data.children.includes(crossChildId)) {
  throw new Error('a Session delegated to from another project must follow its parent: ' + JSON.stringify(crossSwept.payload.data.children))
}
if (await fs.stat(crossChildDir).then(() => true, () => false)) throw new Error('the cross-project child must leave the store')
const crossIndex = await call('/archive')
const crossEntry = crossIndex.payload.data.entries.find((item) => item.sessionId === crossParentId)
const crossRecord = (crossEntry?.children ?? []).find((child) => child.sessionId === crossChildId)
if (crossRecord === undefined || crossRecord.originalDir !== crossChildDir) {
  throw new Error('the archive must remember where the cross-project child came from: ' + JSON.stringify(crossRecord))
}
const crossBack = await call('/restore', { sessionId: crossParentId })
if (crossBack.status !== 200) throw new Error('restoring the cross-project tree must succeed: ' + JSON.stringify(crossBack.payload))
if (!(await fs.stat(crossChildDir).then(() => true, () => false))) throw new Error('restore must put the cross-project child back')
await call('/sweep', { sessionId: crossParentId })
const crossPurged = await call('/purge', { sessionId: crossParentId })
if (crossPurged.payload.data.removed !== 2) throw new Error('purge must remove the cross-project child too: ' + JSON.stringify(crossPurged.payload.data))
console.log('cross-project child:', crossChildId, 'swept, restored and purged with', crossParentId)

// --- delete: permanent removal, idempotent second click ------------------
const deleted = await call('/delete', { sessionId: plainId })
console.log('delete:', deleted.status, JSON.stringify(deleted.payload.data ?? deleted.payload))
if (deleted.status !== 200 || deleted.payload.data.deleted !== true) throw new Error('delete must remove the session')
if (await fs.stat(plainDir).then(() => true, () => false)) throw new Error('delete must remove the directory')

const again = await call('/delete', { sessionId: plainId })
if (again.payload.data?.deleted !== false || again.payload.data?.reason !== 'missing') {
  throw new Error('second delete must report missing instead of deleted')
}
if (deleted.payload.data.live !== true) throw new Error('a live store entry must be reported, not refused')

// --- guards --------------------------------------------------------------
const escaped = await call('/delete', { sessionId: '../../etc' })
if (escaped.status !== 400) throw new Error('invalid id must answer 400')

await fs.mkdir(plainDir, { recursive: true })
await fs.writeFile(path.join(plainDir, 'session.v4.jsonl'), 'x')
busy = true
const blocked = await call('/delete', { sessionId: plainId })
if (blocked.status !== 409 || blocked.payload.code !== 'session/busy') throw new Error('running activity must answer 409')
busy = false
console.log('guards:', escaped.payload.code, blocked.payload.code)

const unknown = await call('/nope', {})
if (unknown.status !== 404) throw new Error('an unknown action must answer 404')
const wrongMethod = await call('/delete', undefined, 'GET')
if (wrongMethod.status !== 405) throw new Error('a wrong method must answer 405')

const missing = await call('/restore', { sessionId: 'no-such-session' })
if (missing.status !== 404 || missing.payload.code !== 'session/not-archived') {
  throw new Error('restoring an unknown session must answer 404')
}
console.log('routing: ok')

// --- transient sharing violations: every retryable code clears -----------
for (const code of ['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']) {
  let attempts = 0
  const result = await removeDirectory(path.join(root, 'transient-' + code), {
    rm: async () => {
      attempts += 1
      if (attempts < 3) {
        const error = new Error(code + ': transient lock')
        error.code = code
        throw error
      }
    },
    sleep: async () => {},
  })
  if (attempts !== 3 || result.attempts !== 3) throw new Error(code + ' must be retried until it clears')
}
console.log('retry: ok')

// --- persistent lock: one error code the Client can explain --------------
let lockedAttempts = 0
const locked = await removeDirectory(path.join(root, 'locked'), {
  rm: async () => {
    lockedAttempts += 1
    const error = new Error('EPERM: operation not permitted')
    error.code = 'EPERM'
    throw error
  },
  sleep: async () => {},
}).then(() => null, (error) => error)
if (lockedAttempts !== REMOVE_RETRY_DELAYS_MS.length + 1) throw new Error('an exhausted lock must use the whole budget')
if (locked?.code !== 'session/locked' || locked?.statusCode !== 409) throw new Error('an exhausted lock must answer 409 session/locked')
console.log('persistent lock:', lockedAttempts, locked?.code)

// --- a non-transient failure is not retried ------------------------------
let fatalAttempts = 0
const fatal = await removeDirectory(path.join(root, 'fatal'), {
  rm: async () => {
    fatalAttempts += 1
    const error = new Error('EISDIR: illegal operation')
    error.code = 'EISDIR'
    throw error
  },
  sleep: async () => {},
}).then(() => null, (error) => error)
if (fatalAttempts !== 1 || fatal?.code !== 'EISDIR') throw new Error('a non-transient failure must surface unchanged')

// --- a move across volumes copies instead of failing ---------------------
const moveLog = []
const moved = await moveDirectory(path.join(root, 'from'), path.join(root, 'to'), {
  rename: async () => {
    const error = new Error('EXDEV: cross-device link not permitted')
    error.code = 'EXDEV'
    throw error
  },
  copy: async (source, destination) => { moveLog.push(['copy', source, destination]) },
  remove: async (dir) => { moveLog.push(['remove', dir]) },
  sleep: async () => {},
})
if (moved.attempts !== 1) throw new Error('an EXDEV fallback must succeed on the first pass')
if (moveLog.length !== 2 || moveLog[0][0] !== 'copy' || moveLog[1][0] !== 'remove') {
  throw new Error('EXDEV must copy the tree and then drop the source')
}
console.log('move seam:', JSON.stringify(moveLog.map((entry) => entry[0])))

const refused = await moveDirectory(path.join(root, 'from'), path.join(root, 'to'), {
  rename: async () => {
    const error = new Error('EACCES: denied')
    error.code = 'EACCES'
    throw error
  },
  sleep: async () => {},
}).then(() => null, (error) => error)
if (refused?.code !== 'session/locked') throw new Error('an exhausted retryable move must answer 409 session/locked')

// --- Client contract: dedicated zh/en wording per error code --------------
const clientSource = await reads(new URL('./client.js', import.meta.url))
const tableStart = clientSource.indexOf('const MESSAGES = {')
if (tableStart < 0) throw new Error('client message table not found')
let depth = 0
let tableEnd = -1
for (let index = tableStart + 'const MESSAGES = '.length; index < clientSource.length; index += 1) {
  const char = clientSource[index]
  if (char === '{') depth += 1
  else if (char === '}') {
    depth -= 1
    if (depth === 0) { tableEnd = index + 1; break }
  }
}
if (tableEnd < 0) throw new Error('client message table is not closed')
const messages = new Function(clientSource.slice(tableStart, tableEnd).replace('const MESSAGES = ', 'return ') )()
for (const key of ['busy', 'locked', 'invalid', 'layout', 'request', 'offline', 'notArchived', 'conflict', 'notMaterialized']) {
  for (const lang of ['en', 'zh']) {
    if (typeof messages[lang]?.[key] !== 'string' || messages[lang][key].length === 0) {
      throw new Error('client is missing ' + lang + ' wording for ' + key)
    }
  }
  if (messages.en[key] === messages.zh[key]) throw new Error(key + ' must be translated, not copied')
}
if (messages.en.busy === messages.en.locked) throw new Error('busy and locked must read differently')
for (const [code, key] of [['session/busy', 'busy'], ['session/locked', 'locked'], ['session/not-archived', 'notArchived']]) {
  if (!clientSource.includes("'" + code + "': '" + key + "'")) {
    throw new Error('client must map ' + code + ' to its own wording')
  }
}
console.log('client codes: ok')

// --- Client module: loads, registers all three surfaces, covers every key ----
const clientText = await reads(new URL('./client.js', import.meta.url))
const styleNodes = []
const fakeDocument = {
  documentElement: { lang: 'zh-CN', dataset: {}, classList: { add() {}, remove() {} } },
  head: { appendChild(node) { styleNodes.push(node) } },
  body: { appendChild() {} },
  getElementById: () => null,
  createElement: () => ({ setAttribute() {}, appendChild() {}, style: {}, sheet: null }),
  addEventListener() {},
  removeEventListener() {},
}
const stubComponent = () => function Stub() { return null }
const primitives = new Proxy({}, { get: (target, key) => (key === '__esModule' ? false : stubComponent()) })
const reactStub = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  Fragment: 'fragment',
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useReducer: (reducer, initial) => [initial, () => {}],
  useEffect: () => {},
  useMemo: (factory) => factory(),
  useCallback: (callback) => callback,
  useRef: (value) => ({ current: value }),
}
const loads = []
const fakeWindow = {
  __ModuleLoader__: {
    load(options) { loads.push(options) },
  },
  document: fakeDocument,
  location: { href: 'http://127.0.0.1:1/' },
  setTimeout, clearTimeout, console,
}
const required = []
const fakeRequire = (name) => {
  required.push(name)
  if (name === 'react') return reactStub
  if (name.includes('primitives')) return primitives
  return {}
}
new Function('window', 'document', 'console', 'setTimeout', 'clearTimeout', clientText)(
  fakeWindow, fakeDocument, console, setTimeout, clearTimeout,
)
if (loads.length !== 1) throw new Error('client must register exactly one module, saw ' + loads.length)
const moduleDefinition = loads[0]
if (moduleDefinition.id !== '@local/dsh-session-lifecycle') throw new Error('unexpected module id ' + moduleDefinition.id)
const clientModule = moduleDefinition.factory(fakeRequire)
if (!Array.isArray(clientModule.inject) || !clientModule.inject.includes('contextMenus')) {
  throw new Error('the client half must declare the services it uses')
}
const surfaces = []
const captured = []
let menuRegistration = null
let menuItems = null
const clientCtx = {
  slots: {
    inject(name, register) { surfaces.push(name); return register() },
    register(definition, component) { surfaces.push(definition.name + ':' + definition.id); captured.push({ definition, component }); return () => {} },
  },
  contextMenus: {
    register(definition) { menuRegistration = definition; menuItems = definition.resolve({ sessionId: 's1', displayTitle: 'T' }); return () => {} },
  },
}
clientModule.apply(clientCtx)
if (styleNodes.length === 0) throw new Error('the client half must inject its stylesheet once')
if (menuRegistration === null || menuRegistration.target !== 'session') throw new Error('no session menu was registered')
const menuIds = (menuItems ?? []).map((item) => item.id)
if (menuIds.join(',') !== 'handoff,delete') throw new Error('unexpected menu items: ' + menuIds.join(','))
if (menuItems[1].danger !== true) throw new Error('the destructive item must be marked danger')
if (menuItems.some((item) => typeof item.run !== 'function')) throw new Error('every menu item needs a run()')
for (const wanted of ['shell.overlay:session-lifecycle.dialog', 'settings.section:session-lifecycle']) {
  if (!surfaces.includes(wanted)) throw new Error('the client half did not register ' + wanted)
}
console.log('client module: ok (' + surfaces.join(', ') + ')')

// the settings section must at least render one element tree without throwing
const settingsEntry = captured.find((entry) => entry.definition.name === 'settings.section')
if (settingsEntry === undefined || typeof settingsEntry.component !== 'function') {
  throw new Error('the settings section registered no component')
}
const settingsTree = settingsEntry.component({})
if (settingsTree === null || typeof settingsTree !== 'object') throw new Error('the settings section rendered nothing')
console.log('settings render: ok')

// every t('key') in the source must exist in both dictionaries
const usedKeys = new Set()
for (const match of clientText.matchAll(/\bt\((['"])([^'"]+)\1/g)) usedKeys.add(match[2])
const missingKeys = []
for (const key of usedKeys) {
  for (const lang of ['en', 'zh']) {
    if (messages[lang]?.[key] === undefined) missingKeys.push(lang + ':' + key)
  }
}
if (missingKeys.length > 0) throw new Error('client uses keys that are not translated: ' + missingKeys.join(', '))

// a message that takes variables must still render a sentence when called
const sampleVars = new Proxy({ title: 'T', error: 'E', turns: 1, files: 2, commands: 3 }, {
  get: (target, key) => (typeof key === 'string' && key in target ? target[key] : String(key)),
})
for (const key of usedKeys) {
  for (const lang of ['en', 'zh']) {
    const value = messages[lang][key]
    if (typeof value === 'function') {
      const rendered = value(sampleVars)
      if (typeof rendered !== 'string' || rendered.length === 0) {
        throw new Error('client message ' + lang + ':' + key + ' must render text')
      }
    } else if (typeof value !== 'string') {
      throw new Error('client message ' + lang + ':' + key + ' has an unusable shape')
    }
  }
}
console.log('client keys: ok (' + usedKeys.size + ' keys, both languages)')
await fs.rm(root, { recursive: true, force: true })
console.log('ALL ASSERTIONS PASSED')