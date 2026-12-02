/**
 * Offline check of the Host half: drive the registered route against a temp
 * layout instead of a real Session store.
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { apply, removeDirectory, REMOVE_RETRY_DELAYS_MS } = await import('./index.js')

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dssd-'))
const project = path.join(root, '--D-project--')
const sessionId = 'session-abc-123'
const sessionDir = path.join(project, sessionId)
await fs.mkdir(sessionDir, { recursive: true })
await fs.writeFile(path.join(sessionDir, 'session.v4.jsonl.zstd'), Buffer.alloc(1024))

let route = null
const calls = []
const services = {
  webServer: {
    register: (r) => { route = r; return () => { route = null } },
  },
  connection: {
    // No auth gate in the offline harness: every request is admitted.
    requestRejection: () => undefined,
  },
  sessionPersistence: {
    stat: async (id) => (id === sessionId
      ? { location: { kind: 'jsonl', path: path.join(sessionDir, 'session.v4.jsonl.zstd') } }
      : undefined),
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
      ? { get: (id) => (id === sessionId ? { id } : undefined) }
      : undefined),
  sessionPersistence: services.sessionPersistence,
  workspaceRegistry: services.workspaceRegistry,
  waterfall: async () => [],
  effect: (fn) => fn(),
  logger: { debug: () => {} },
}

apply(ctx)
if (route === null) throw new Error('route was not registered')

// Drive the native (req, res) handler with a minimal ServerResponse capture.
const post = (body) => new Promise((resolve, reject) => {
  const payload = Buffer.from(JSON.stringify(body))
  const req = {
    method: 'POST',
    url: route.path,
    headers: { 'content-type': 'application/json', 'content-length': String(payload.length) },
    async *[Symbol.asyncIterator]() { yield payload },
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

const ok = await post({ sessionId })
console.log('delete:', ok.status, JSON.stringify(ok.payload))
console.log('dir gone:', !(await fs.stat(sessionDir).catch(() => null)))
console.log('registry calls:', JSON.stringify(calls))

const again = await post({ sessionId })
console.log('second delete:', again.status, JSON.stringify(again.payload))

const escaped = await post({ sessionId: '../../etc' })
console.log('bad id:', escaped.status, escaped.payload.code)

// A running turn must block the deletion the same way archive does.
await fs.mkdir(sessionDir, { recursive: true })
await fs.writeFile(path.join(sessionDir, 'session.v4.jsonl.zstd'), Buffer.alloc(8))
ctx.waterfall = async () => [{ kind: 'turn' }]
const busy = await post({ sessionId })
console.log('busy:', busy.status, busy.payload.code)
console.log('dir kept:', Boolean(await fs.stat(sessionDir).catch(() => null)))

if (again.payload.data?.deleted !== false || again.payload.data?.reason !== 'missing') {
  throw new Error('second delete must report missing instead of deleted')
}
if (ok.payload.data?.live !== true) throw new Error('a live store entry must be reported, not refused')
if (escaped.status !== 400) throw new Error('invalid id must answer 400')
if (busy.status !== 409) throw new Error('running activity must answer 409')
console.log('assertions: ok')

// --- transient sharing violations: every retryable code clears -----------
for (const code of ['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']) {
  let attempts = 0
  const result = await removeDirectory(path.join(root, `transient-${code}`), {
    rm: async () => {
      attempts += 1
      if (attempts < 3) {
        const error = new Error(`${code}: transient lock`)
        error.code = code
        throw error
      }
    },
    sleep: async () => {},
  })
  console.log(`transient ${code}:`, attempts, JSON.stringify(result))
  if (attempts !== 3 || result.attempts !== 3) {
    throw new Error(`${code} must be retried until it clears`)
  }
}

// --- persistent lock: one error code the Client can explain ---------------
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
console.log('persistent lock:', lockedAttempts, locked?.statusCode, locked?.code)
if (lockedAttempts !== REMOVE_RETRY_DELAYS_MS.length + 1) {
  throw new Error('an exhausted lock must use the whole retry budget')
}
if (locked?.code !== 'session/locked' || locked?.statusCode !== 409) {
  throw new Error('an exhausted lock must answer 409 session/locked')
}

// --- a non-transient failure is not retried -------------------------------
let fatalAttempts = 0
const fatal = await removeDirectory(path.join(root, 'fatal'), {
  rm: async () => {
    fatalAttempts += 1
    const error = new Error('EISDIR: illegal operation on a directory')
    error.code = 'EISDIR'
    throw error
  },
  sleep: async () => {},
}).then(() => null, (error) => error)
if (fatalAttempts !== 1 || fatal?.code !== 'EISDIR') {
  throw new Error('a non-transient failure must surface unchanged')
}

// --- Client contract: dedicated zh/en wording per error code --------------
const clientSource = await fs.readFile(new URL('./client.js', import.meta.url), 'utf8')
const tableStart = clientSource.indexOf('const MESSAGES = {')
const tableEnd = clientSource.indexOf('\n    }\n', tableStart)
if (tableStart < 0 || tableEnd < 0) throw new Error('client message table not found')
const messages = new Function(`${clientSource.slice(tableStart, tableEnd + 6)}; return MESSAGES`)()
for (const key of ['busy', 'locked', 'invalid', 'layout', 'request', 'offline']) {
  for (const lang of ['en', 'zh']) {
    if (typeof messages[lang]?.[key] !== 'string' || messages[lang][key].length === 0) {
      throw new Error(`client is missing ${lang} wording for ${key}`)
    }
  }
  if (messages.en[key] === messages.zh[key]) throw new Error(`${key} must be translated, not copied`)
}
if (messages.en.busy === messages.en.locked || messages.zh.busy === messages.zh.locked) {
  throw new Error('busy and locked must read differently')
}
for (const [code, key] of [['session/busy', 'busy'], ['session/locked', 'locked']]) {
  if (!clientSource.includes(`'${code}': '${key}'`)) {
    throw new Error(`client must map ${code} to its own wording`)
  }
}
console.log('client codes: ok')

await fs.rm(root, { recursive: true, force: true })
