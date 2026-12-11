/**
 * Host half of the Session lifecycle bundle.
 *
 * The Workspace registry can archive a Session but never deletes its files, and
 * the Client rows expose neither delete nor handoff. This plugin adds both: a
 * Host route family that removes or moves one stored Session directory after
 * ownership and activity checks, and a handoff builder that turns the stored
 * transcript into a document a fresh Session can pick up from.
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

import { parseTranscript, renderHandoff, summarize, titleOf } from './handoff.js'

export const inject = ['connection', 'webServer', 'sessionPersistence', 'workspaceRegistry']

/** Route prefix owned by this plugin; the Client half posts here. */
const API_PREFIX = '/dsh-session-lifecycle/api'

/** Session ids are escaped to one path segment; reject anything else up front. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/

/** Stored log file names inside one Session directory; older generations stay readable. */
const LOG_FILE = /^session(\.v\d+)?\.jsonl(\.zstd)?$/

/** One failure the Client renders verbatim. */
class RequestError extends Error {
  constructor(statusCode, code, message) {
    super(message)
    this.statusCode = statusCode
    this.code = code
  }
}

/**
 * Write one JSON response on a native Node response.
 * @param res - the ServerResponse to write.
 * @param status - HTTP status.
 * @param payload - serializable body.
 */
function sendJson(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}

/**
 * Read a small JSON request body (the requests here carry one id and a flag).
 * @param req - the incoming request.
 * @returns the parsed object, or an empty object when absent or malformed.
 */
async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 65536) break
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Sum the bytes one directory tree holds.
 * @param dir - directory to measure.
 * @returns total size in bytes.
 */
async function directorySize(dir) {
  let total = 0
  const pending = [dir]
  while (pending.length > 0) {
    const current = pending.pop()
    let entries
    try {
      entries = await fs.readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        pending.push(full)
        continue
      }
      try {
        total += (await fs.stat(full)).size
      } catch {
        // A file that vanished mid-walk contributes nothing.
      }
    }
  }
  return total
}

/** Whether a path exists. */
async function exists(target) {
  return fs.stat(target).then(() => true, (caught) => {
    if (caught?.code === 'ENOENT') return false
    throw caught
  })
}

/**
 * Windows reports a directory that a scanner or indexer still holds with one of
 * these codes; the hold clears on its own, so a bounded backoff fits better than
 * failing the click. Sharing violations surface as EBUSY/EPERM, and a file that
 * lost a race as ENOTEMPTY.
 */
const RETRYABLE_REMOVE_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'])

/** Delay before each retry: 50+100+200+400+800 ms, about 1.5 s in total. */
export const REMOVE_RETRY_DELAYS_MS = [50, 100, 200, 400, 800]

/**
 * Run one filesystem operation, retrying a transient Windows sharing violation.
 * The operation and the sleep are seams for the offline test, which drives the
 * retry path without a real lock; production callers pass nothing.
 * @param target - the path shown to the user when the budget runs out.
 * @param run - the operation to attempt.
 * @param options - optional test seams.
 * @returns how many attempts the operation took.
 */
async function withRetry(target, run, options = {}) {
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const delays = options.delays ?? REMOVE_RETRY_DELAYS_MS
  for (let attempt = 0; ; attempt += 1) {
    try {
      await run()
      return { attempts: attempt + 1 }
    } catch (caught) {
      if (caught?.code === 'ENOENT') return { attempts: attempt + 1 }
      if (!RETRYABLE_REMOVE_CODES.has(caught?.code)) throw caught
      if (attempt >= delays.length) {
        throw new RequestError(409, 'session/locked', 'Another program is holding this Session directory: ' + target)
      }
      await sleep(delays[attempt])
    }
  }
}

/**
 * Remove one Session directory, retrying a transient Windows sharing violation.
 * @param dir - the directory to remove.
 * @param options - optional test seams.
 * @returns how many attempts the removal took.
 */
export async function removeDirectory(dir, options = {}) {
  const remove = options.rm ?? (() => fs.rm(dir, { recursive: true, force: true }))
  return withRetry(dir, remove, options)
}

/**
 * Move one Session directory out of (or back into) the Session store.
 *
 * A rename keeps every mtime, keeps the log readable in place, and is atomic, so
 * a swept Session is byte-identical to the one the Host wrote. A rename across
 * volumes fails with EXDEV, in which case the tree is copied and the source
 * removed.
 * @param from - current directory.
 * @param to - destination directory.
 * @param options - optional test seams.
 * @returns how many attempts the move took.
 */
export async function moveDirectory(from, to, options = {}) {
  const rename = options.rename ?? fs.rename
  const copy = options.copy ?? ((source, destination) => fs.cp(source, destination, { recursive: true }))
  const remove = options.remove ?? ((dir) => fs.rm(dir, { recursive: true, force: true }))
  return withRetry(from, async () => {
    await fs.mkdir(path.dirname(to), { recursive: true })
    try {
      await rename(from, to)
    } catch (caught) {
      if (caught?.code !== 'EXDEV') throw caught
      await copy(from, to)
      await remove(from)
    }
  }, options)
}

/** The Harness home these routes keep their own state under. */
function dshHome() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured.length > 0) return configured
  return path.join(os.homedir(), '.dsh')
}

/** Where this plugin keeps its settings and indexes. */
function lifecycleDir() {
  return path.join(dshHome(), 'session-lifecycle')
}

function settingsFile() {
  return path.join(lifecycleDir(), 'settings.json')
}

function archiveIndexFile() {
  return path.join(lifecycleDir(), 'archive-index.json')
}

function handoffIndexFile() {
  return path.join(lifecycleDir(), 'handoffs.json')
}

/**
 * Read one JSON file, falling back when it is absent or corrupt: a damaged index
 * must not take the whole feature down.
 * @param file - the file to read.
 * @param fallback - value used when the file cannot be read or parsed.
 */
async function readJsonFile(file, fallback) {
  try {
    const text = await fs.readFile(file, 'utf8')
    const parsed = JSON.parse(text)
    return parsed === null ? fallback : parsed
  } catch {
    return fallback
  }
}

/** Write one JSON file atomically enough for a single-process writer. */
async function writeJsonFile(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const temporary = file + '.tmp'
  await fs.writeFile(temporary, JSON.stringify(value, null, 2), 'utf8')
  await fs.rename(temporary, file)
}

/** Settings this plugin owns; every field has an offline-safe default. */
const DEFAULT_SETTINGS = {
  /** Where handoff documents go; empty means <DSH_HOME>/session-lifecycle/handoffs. */
  handoffDir: '',
  /** Where swept Session directories go; empty means <DSH_HOME>/session-lifecycle/archive. */
  archiveDir: '',
  /** Sweep the Session right after a handoff document is written. */
  sweepAfterHandoff: true,
  /** How many user asks the handoff keeps (L2 excerpts). */
  maxUserAsks: 6,
  /** Keep the commands the previous Session ran in the handoff. */
  includeCommands: true,
  /** Token budget at which the Client offers a handoff. */
  autoWarnThreshold: 45000,
  /** Show that offer at all. */
  autoWarn: false,
}

/** Clamp one number into a range. */
function clampNumber(value, minimum, maximum, fallback) {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(maximum, Math.max(minimum, Math.round(number)))
}

/**
 * Merge a partial patch over the current settings and validate every field, so a
 * typo in the settings page cannot poison the store.
 * @param patch - the fields to change.
 * @param base - the settings the patch applies over.
 */
export function normalizeSettings(patch, base = DEFAULT_SETTINGS) {
  const input = patch !== null && typeof patch === 'object' ? patch : {}
  const next = { ...DEFAULT_SETTINGS, ...base }
  if (typeof input.handoffDir === 'string') next.handoffDir = input.handoffDir.trim()
  if (typeof input.archiveDir === 'string') next.archiveDir = input.archiveDir.trim()
  if (typeof input.sweepAfterHandoff === 'boolean') next.sweepAfterHandoff = input.sweepAfterHandoff
  if (typeof input.includeCommands === 'boolean') next.includeCommands = input.includeCommands
  if (typeof input.autoWarn === 'boolean') next.autoWarn = input.autoWarn
  if (input.maxUserAsks !== undefined) next.maxUserAsks = clampNumber(input.maxUserAsks, 1, 30, next.maxUserAsks)
  if (input.autoWarnThreshold !== undefined) {
    next.autoWarnThreshold = clampNumber(input.autoWarnThreshold, 5000, 900000, next.autoWarnThreshold)
  }
  return next
}

/** Read the stored settings, defaulting anything that is missing. */
export async function loadSettings() {
  return normalizeSettings(await readJsonFile(settingsFile(), {}))
}

/** Store a partial settings patch and return the merged result. */
export async function saveSettings(patch) {
  const next = normalizeSettings(patch, await loadSettings())
  await writeJsonFile(settingsFile(), next)
  return next
}

/** The directory handoff documents are written under. */
function handoffRoot(settings) {
  return settings.handoffDir.length > 0 ? settings.handoffDir : path.join(lifecycleDir(), 'handoffs')
}

/** The directory swept Session directories are parked under. */
function archiveRoot(settings) {
  return settings.archiveDir.length > 0 ? settings.archiveDir : path.join(lifecycleDir(), 'archive')
}

/**
 * Locate one stored Session and prove the directory really is a Session
 * directory before anything is removed or moved.
 *
 * A recursive delete keyed on a path the Host reports is only as safe as the
 * path: the id must match the directory name, the directory must sit inside a
 * project directory of the Harness's own shape, and the log file must look like
 * a Session log.
 * @param ctx - Host context.
 * @param sessionId - the Session to inspect.
 * @param options - allowBusy relaxes the running-activity guard for read-only work.
 * @returns the resolved layout.
 */
async function inspectSession(ctx, sessionId, options = {}) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
    throw new RequestError(400, 'session/invalid-id', 'Session id is not a valid stored identity')
  }

  if (options.allowBusy !== true) {
    // Running work holds the Session open: the same waterfall the archive command
    // consults, so a turn, job, subagent step, or schedule wakes up first.
    const activity = typeof ctx.waterfall === 'function'
      ? await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
      : []
    if (Array.isArray(activity) && activity.length > 0) {
      throw new RequestError(409, 'session/busy', 'Session still has running activity; stop it before changing it')
    }
  }

  const sessions = ctx.get('sessions')
  const live = sessions !== undefined && typeof sessions.get === 'function' && sessions.get(sessionId) !== undefined

  const snapshot = await ctx.sessionPersistence.stat(sessionId)
  const location = snapshot === undefined ? undefined : snapshot.location
  if (snapshot === undefined || location === undefined || location.kind !== 'jsonl') {
    return { sessionId, live, materialized: false, present: false, directory: undefined, logPath: undefined, bytes: 0 }
  }

  const logPath = location.path
  if (typeof logPath !== 'string' || !LOG_FILE.test(path.basename(logPath))) {
    throw new RequestError(409, 'session/unexpected-layout', 'Refusing to touch an unexpected log path: ' + String(logPath))
  }
  const directory = path.dirname(logPath)
  if (path.basename(directory) !== sessionId) {
    throw new RequestError(409, 'session/unexpected-layout', 'Session directory does not match its id: ' + directory)
  }
  // Project directories are the Harness's own "<root>/--<cwd>--/<session>" layout;
  // anything else is not a Session directory and must not be moved recursively.
  if (!path.basename(path.dirname(directory)).startsWith('--')) {
    throw new RequestError(409, 'session/unexpected-layout', 'Session directory is not inside a project directory: ' + directory)
  }

  const present = await exists(directory)
  return {
    sessionId,
    live,
    materialized: true,
    present,
    directory,
    logPath,
    bytes: present ? await directorySize(directory) : 0,
  }
}

/** Drop the archive and pin entries a removed or swept Session leaves behind. */
async function forgetSession(ctx, sessionId) {
  await ctx.workspaceRegistry.unarchiveSession(sessionId)
  await ctx.workspaceRegistry.unpinSession(sessionId)
}

/**
 * Delete one stored Session for good.
 * @param ctx - Host context.
 * @param sessionId - the Session to remove.
 * @returns what was removed.
 */
async function deleteSession(ctx, sessionId) {
  const info = await inspectSession(ctx, sessionId)
  if (!info.materialized) {
    // Never materialized: nothing to remove, but stale registry entries may remain.
    await forgetSession(ctx, sessionId)
    return { deleted: false, reason: 'not-materialized', sessionId, live: info.live }
  }
  if (!info.present) {
    // Already gone (a second click, or a sweep elsewhere): nothing to unlink, and
    // the Client reads this as "the row is free to drop".
    await forgetSession(ctx, sessionId)
    return { deleted: false, reason: 'missing', sessionId, path: info.directory, live: info.live }
  }
  await removeDirectory(info.directory)
  await forgetSession(ctx, sessionId)
  return { deleted: true, sessionId, path: info.directory, bytes: info.bytes, live: info.live }
}

/**
 * Move one Session out of the store into the archive.
 *
 * A sweep is the middle ground between delete and archive: the row leaves every
 * list exactly like a delete, the bytes stay on disk exactly like an archive, and
 * restore puts the same directory back.
 * @param ctx - Host context.
 * @param sessionId - the Session to sweep.
 * @param options - settings and handoffPath to record in the index.
 */
async function sweepSession(ctx, sessionId, options = {}) {
  const settings = options.settings ?? await loadSettings()
  const info = await inspectSession(ctx, sessionId)
  if (!info.materialized) {
    await forgetSession(ctx, sessionId)
    return { swept: false, reason: 'not-materialized', sessionId }
  }
  if (!info.present) {
    // Already out of the store: the list row is stale, not the index.
    await forgetSession(ctx, sessionId)
    return { swept: false, reason: 'missing', sessionId }
  }

  let target = path.join(archiveRoot(settings), sessionId)
  if (await exists(target)) target = target + '-' + String(Date.now())
  await moveDirectory(info.directory, target)
  await forgetSession(ctx, sessionId)

  const entries = await readJsonFile(archiveIndexFile(), [])
  const kept = Array.isArray(entries) ? entries.filter((entry) => entry?.sessionId !== sessionId) : []
  kept.push({
    sessionId,
    originalDir: info.directory,
    archivePath: target,
    logPath: info.logPath,
    bytes: info.bytes,
    handoffPath: options.handoffPath ?? null,
    sweptAt: new Date().toISOString(),
  })
  await writeJsonFile(archiveIndexFile(), kept)
  return { swept: true, sessionId, path: target, originalDir: info.directory, bytes: info.bytes }
}

/**
 * Move one swept Session back into the Session store.
 * @param key - a Session id or an archive path from the index.
 * @returns where it was restored to.
 */
async function restoreSession(key) {
  if (typeof key !== 'string' || key.trim().length === 0) {
    throw new RequestError(400, 'session/invalid-id', 'A Session id or archive path is required')
  }
  const entries = await readJsonFile(archiveIndexFile(), [])
  const list = Array.isArray(entries) ? entries : []
  const entry = list.find((candidate) => candidate?.sessionId === key || candidate?.archivePath === key)
  if (entry === undefined) {
    throw new RequestError(404, 'session/not-archived', 'No swept Session matches ' + key)
  }
  if (!(await exists(entry.archivePath))) {
    throw new RequestError(404, 'session/not-archived', 'The archived copy is gone: ' + entry.archivePath)
  }
  if (await exists(entry.originalDir)) {
    throw new RequestError(409, 'session/conflict', 'A Session already exists at ' + entry.originalDir)
  }
  await moveDirectory(entry.archivePath, entry.originalDir)
  await writeJsonFile(archiveIndexFile(), list.filter((candidate) => candidate !== entry))
  return { restored: true, sessionId: entry.sessionId, path: entry.originalDir }
}

/**
 * Read one stored Session log, transparently decompressing the zstd frames the
 * Host writes by default.
 * @param logPath - the stored log file.
 * @returns the transcript text.
 */
export async function readTranscript(logPath) {
  const buffer = await fs.readFile(logPath)
  if (logPath.endsWith('.zstd')) {
    const decompress = zlib.zstdDecompressSync
    if (typeof decompress !== 'function') {
      throw new RequestError(500, 'handoff/decompress', 'This Node build cannot decompress zstd Session logs')
    }
    return decompress(buffer).toString('utf8')
  }
  return buffer.toString('utf8')
}

/**
 * Write the handoff document for one Session and optionally sweep it away.
 * @param ctx - Host context.
 * @param body - sessionId, and an explicit sweep flag overriding the setting.
 */
async function handoffSession(ctx, body) {
  const settings = await loadSettings()
  const sessionId = body?.sessionId
  // A handoff only reads, so a Session that is still finishing a turn is fine.
  const info = await inspectSession(ctx, sessionId, { allowBusy: true })
  if (!info.present) {
    throw new RequestError(404, 'session/not-materialized', 'That Session has no stored transcript to summarize')
  }

  const events = parseTranscript(await readTranscript(info.logPath))
  const summary = summarize(events, { maxUserAsks: settings.maxUserAsks })
  const createdAt = new Date()
  const docPath = path.join(handoffRoot(settings), createdAt.toISOString().slice(0, 10), sessionId + '.md')
  const markdown = renderHandoff(summary, {
    sessionId,
    createdAt: createdAt.toISOString(),
    logPath: info.logPath,
    docPath,
    includeCommands: settings.includeCommands,
  })
  await fs.mkdir(path.dirname(docPath), { recursive: true })
  await fs.writeFile(docPath, markdown, 'utf8')

  const wanted = typeof body?.sweep === 'boolean' ? body.sweep : settings.sweepAfterHandoff
  const swept = wanted ? await sweepSession(ctx, sessionId, { settings, handoffPath: docPath }).catch((caught) => {
    // The document is already safe; a locked directory must not lose it.
    return { swept: false, reason: caught instanceof Error ? caught.message : String(caught) }
  }) : { swept: false, reason: 'kept' }

  const entries = await readJsonFile(handoffIndexFile(), [])
  const kept = Array.isArray(entries) ? entries.filter((entry) => entry?.sessionId !== sessionId) : []
  kept.push({
    sessionId,
    title: titleOf(summary),
    docPath,
    logPath: info.logPath,
    createdAt: createdAt.toISOString(),
    turns: summary.turns,
    files: summary.files.length,
    commands: summary.commands.length,
    problems: summary.problems.length,
    swept: swept?.swept === true,
  })
  await writeJsonFile(handoffIndexFile(), kept)

  return {
    sessionId,
    docPath,
    title: titleOf(summary),
    stats: {
      events: summary.events,
      turns: summary.turns,
      files: summary.files.length,
      commands: summary.commands.length,
      problems: summary.problems.length,
      userAsks: summary.userAsks.length,
    },
    swept,
    live: info.live,
  }
}

/**
 * Answer one Client request.
 * @param ctx - Host context.
 * @param action - the path segment after API_PREFIX.
 * @param method - HTTP method.
 * @param body - the parsed request body.
 */
async function dispatch(ctx, action, method, body) {
  if (action === '/settings') {
    if (method === 'GET') {
      const settings = await loadSettings()
      return {
        settings,
        resolved: {
          handoffDir: handoffRoot(settings),
          archiveDir: archiveRoot(settings),
          stateDir: lifecycleDir(),
        },
      }
    }
    if (method === 'POST') return { settings: await saveSettings(body) }
    throw new RequestError(405, 'request/method', 'GET or POST only')
  }

  if (action === '/archive' || action === '/handoffs') {
    if (method !== 'GET') throw new RequestError(405, 'request/method', 'GET only')
    const file = action === '/archive' ? archiveIndexFile() : handoffIndexFile()
    const entries = await readJsonFile(file, [])
    return { entries: Array.isArray(entries) ? entries : [] }
  }

  if (method !== 'POST') throw new RequestError(405, 'request/method', 'POST only')

  if (action === '/delete') return deleteSession(ctx, body?.sessionId)
  if (action === '/handoff') return handoffSession(ctx, body)
  if (action === '/sweep') {
    return sweepSession(ctx, body?.sessionId, {
      handoffPath: typeof body?.handoffPath === 'string' ? body.handoffPath : undefined,
    })
  }
  if (action === '/restore') return restoreSession(body?.sessionId ?? body?.archivePath)
  throw new RequestError(404, 'request/not-found', 'Unknown Session lifecycle action: ' + action)
}

/**
 * Register the lifecycle routes for the Client half.
 *
 * The current Host composes HTTP routes through the webServer service and gates
 * them through the connection service; the older
 * ctx.connection.fetch.register(route) surface this plugin was written against
 * no longer exists, which is why the route used to be absent and every delete
 * failed. Registration is deferred into ctx.inject so it runs only once both
 * services are present, exactly like the other first-party routes.
 * @param ctx - Host context.
 */
export function apply(ctx) {
  let connection = ctx.get('connection')

  const handler = async (req, res) => {
    const rejection = connection?.requestRejection?.(req)
    if (rejection !== undefined) {
      res.writeHead(rejection)
      res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
      return
    }
    const pathname = String(req.url ?? '').split('?')[0]
    const action = pathname.startsWith(API_PREFIX) ? pathname.slice(API_PREFIX.length) || '/' : '/'
    try {
      const body = await readJsonBody(req)
      sendJson(res, 200, { ok: true, data: await dispatch(ctx, action, req.method ?? 'GET', body) })
    } catch (caught) {
      const status = caught instanceof RequestError ? caught.statusCode : 500
      sendJson(res, status, {
        ok: false,
        ...(caught instanceof RequestError ? { code: caught.code } : {}),
        error: caught instanceof Error ? caught.message : String(caught),
      })
    }
  }

  ctx.inject(['webServer', 'connection'], (sub) => {
    const webServer = sub.get('webServer')
    const injectedConnection = sub.get('connection')
    if (injectedConnection !== undefined) connection = injectedConnection
    if (webServer === undefined || typeof webServer.register !== 'function') return
    try {
      ctx.effect(
        () => webServer.register({ kind: 'prefix', path: API_PREFIX, handler }),
        'session-lifecycle: routes',
      )
    } catch {
      // Route registration is best-effort; a duplicate path throws and is ignored.
    }
  })
}

export { API_PREFIX, inspectSession, deleteSession, sweepSession, restoreSession, handoffSession, dispatch }