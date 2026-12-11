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

/** How many sibling Session directories one descendant scan opens before giving up. */
const DESCENDANT_SCAN_LIMIT = 400

/** How deep delegated Sessions are followed; a subagent may delegate again. */
const DESCENDANT_MAX_DEPTH = 4

/** Bytes taken from the head of a log when only its first line is needed. */
const LOG_HEAD_BYTES = 65536

/** The stored log file inside one Session directory, if it has one. */
async function logFileOf(directory) {
  let names
  try {
    names = await fs.readdir(directory)
  } catch {
    return undefined
  }
  const match = names.find((name) => LOG_FILE.test(name))
  return match === undefined ? undefined : path.join(directory, match)
}

/**
 * The first event of one stored Session log.
 *
 * Only the head of the file is read. A Session log is append-only, so the
 * `session` event carrying parentSession and origin is always the first line;
 * inflating a whole multi-megabyte log just to learn a parent id would make
 * sweeping a project with a few hundred Sessions unusably slow. The zstd stream
 * is cut off mid-frame on purpose, and whatever has already been decoded is kept.
 * @param directory - one Session directory.
 * @returns the parsed first event, or undefined when the log is absent or unreadable.
 */
async function firstSessionEvent(directory) {
  const file = await logFileOf(directory)
  if (file === undefined) return undefined
  let chunk
  try {
    const handle = await fs.open(file, 'r')
    try {
      const buffer = Buffer.alloc(LOG_HEAD_BYTES)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      chunk = buffer.subarray(0, bytesRead)
    } finally {
      await handle.close()
    }
  } catch {
    return undefined
  }
  const line = await new Promise((resolve) => {
    if (!file.endsWith('.zstd')) {
      resolve(chunk.toString('utf8').split('\n')[0])
      return
    }
    const stream = zlib.createZstdDecompress()
    let text = ''
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      stream.destroy()
      resolve(value)
    }
    stream.on('data', (data) => {
      text += data.toString('utf8')
      const end = text.indexOf('\n')
      if (end >= 0) finish(text.slice(0, end))
    })
    stream.on('error', () => finish(text.split('\n')[0] ?? ''))
    stream.on('end', () => finish(text.split('\n')[0] ?? ''))
    stream.end(chunk)
  })
  try {
    const event = JSON.parse(line)
    return event !== null && typeof event === 'object' ? event : undefined
  } catch {
    return undefined
  }
}

/** How long the store-wide head index stays fresh. */
const HEAD_INDEX_TTL_MS = 60_000

/** Cached parent -> children map over the whole Session store. */
let headIndex = null

/**
 * Walk the whole Session store once and record who each Session names as parent.
 *
 * Reading one 64 KiB log head per stored Session is cheap (about 350 ms for the
 * 1200 Sessions on this machine) but not free, so the map is cached for a minute
 * and dropped whenever this plugin moves or removes a directory.
 * @param storeRoot - the directory holding the "--<project>--" directories.
 * @returns {root, builtAt, byParent} where byParent maps a Session id to its children.
 */
async function loadHeadIndex(storeRoot) {
  const now = Date.now()
  if (headIndex !== null && headIndex.root === storeRoot && now - headIndex.builtAt < HEAD_INDEX_TTL_MS) {
    return headIndex
  }
  const byParent = new Map()
  let projects = []
  try {
    projects = await fs.readdir(storeRoot, { withFileTypes: true })
  } catch {
    projects = []
  }
  for (const project of projects) {
    if (!project.isDirectory() || !project.name.startsWith('--')) continue
    const projectDir = path.join(storeRoot, project.name)
    let sessions = []
    try {
      sessions = await fs.readdir(projectDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of sessions) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const sessionDirectory = path.join(projectDir, entry.name)
      const event = await firstSessionEvent(sessionDirectory)
      const parent = event === undefined ? undefined : event.parentSession
      if (typeof parent !== 'string' || parent.length === 0 || parent === entry.name) continue
      const record = { sessionId: entry.name, directory: sessionDirectory }
      const siblings = byParent.get(parent)
      if (siblings === undefined) byParent.set(parent, [record])
      else siblings.push(record)
    }
  }
  headIndex = { root: storeRoot, builtAt: now, byParent }
  return headIndex
}

/** Drop the cached head index after a directory moved or disappeared. */
function invalidateHeadIndex() {
  headIndex = null
}

/**
 * Every Session this one delegated to, directly or transitively.
 *
 * Delegated Sessions name their parent in their own first event. Almost all of
 * them sit beside the parent in the same project directory, so that scan runs
 * first and is enough for ~99% of the stored trees; the rest were started from a
 * different project and live in a sibling project directory, which the
 * store-wide head index finds in a second pass. Sweeping or deleting a parent
 * without them leaves orphan directories no row points at any more.
 * @param directory - the parent Session directory.
 */
async function collectDescendants(directory) {
  const projectDir = path.dirname(directory)
  const rootId = path.basename(directory)
  let entries
  try {
    entries = await fs.readdir(projectDir, { withFileTypes: true })
  } catch {
    entries = []
  }
  const known = new Set([rootId])
  const found = new Map()
  const candidates = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .filter((name) => name !== rootId)
    .slice(0, DESCENDANT_SCAN_LIMIT)
  for (let depth = 0; depth < DESCENDANT_MAX_DEPTH; depth += 1) {
    let grew = false
    for (const name of candidates) {
      if (known.has(name)) continue
      const childDirectory = path.join(projectDir, name)
      const event = await firstSessionEvent(childDirectory)
      const parent = event === undefined ? undefined : event.parentSession
      if (typeof parent !== 'string' || !known.has(parent)) continue
      found.set(name, childDirectory)
      known.add(name)
      grew = true
    }
    if (!grew) break
  }

  // Second pass: Sessions delegated to from another project directory.
  const storeRoot = path.dirname(projectDir)
  if (found.size < DESCENDANT_SCAN_LIMIT && (await exists(storeRoot))) {
    let index
    try {
      index = await loadHeadIndex(storeRoot)
    } catch {
      index = undefined
    }
    if (index !== undefined) {
      let frontier = [...known]
      for (let depth = 0; depth < DESCENDANT_MAX_DEPTH && frontier.length > 0; depth += 1) {
        const next = []
        for (const parentId of frontier) {
          for (const record of index.byParent.get(parentId) ?? []) {
            if (known.has(record.sessionId)) continue
            if (!(await exists(record.directory))) continue
            known.add(record.sessionId)
            found.set(record.sessionId, record.directory)
            next.push(record.sessionId)
            if (found.size >= DESCENDANT_SCAN_LIMIT) break
          }
          if (found.size >= DESCENDANT_SCAN_LIMIT) break
        }
        frontier = next
      }
    }
  }

  const list = []
  for (const [sessionId, childDirectory] of found) {
    list.push({ sessionId, directory: childDirectory, bytes: await directorySize(childDirectory) })
  }
  return list
}

/** CJK and full-width characters, which cost about one token each. */
const CJK = /[\u3000-\u30ff\u4e00-\u9fff\uff00-\uffef]/g

/**
 * Rough provider tokens in one transcript.
 *
 * The stored log records no usage counter, so the size is estimated from the
 * text: a CJK character is about one token, everything else about a quarter.
 * Good enough to warn at tens of thousands of tokens, and never presented as an
 * exact number.
 * @param text - transcript text.
 */
export function estimateTokens(text) {
  const cjk = (text.match(CJK) ?? []).length
  return Math.round(cjk + (text.length - cjk) / 4)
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

/** Serializes the actions that mutate the archive index. */
let indexQueue = Promise.resolve()

/**
 * Run one index-mutating action after the previous one finished.
 *
 * Two windows (or a double click) would otherwise read the index, both write,
 * and one of them would silently win; the directory moves are serialized too, so
 * a sweep and a restore cannot interleave on the same tree.
 * @param run - the action to run.
 */
function withIndexLock(run) {
  const next = indexQueue.then(run, run)
  indexQueue = next.then(() => undefined, () => undefined)
  return next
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
  const descendants = await collectDescendants(info.directory)
  const children = []
  for (const child of descendants) {
    await removeDirectory(child.directory)
    await forgetSession(ctx, child.sessionId)
    children.push(child.sessionId)
  }
  await removeDirectory(info.directory)
  await forgetSession(ctx, sessionId)
  invalidateHeadIndex()
  return { deleted: true, sessionId, path: info.directory, bytes: info.bytes, live: info.live, children }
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
async function sweepSessionLocked(ctx, sessionId, options = {}) {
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

  const archive = archiveRoot(settings)
  const takePath = async (id) => {
    let wanted = path.join(archive, id)
    if (await exists(wanted)) wanted = wanted + '-' + String(Date.now())
    return wanted
  }

  // Delegated Sessions are stored beside their parent, so they are collected
  // before the parent moves and follow it into the archive.
  const descendants = await collectDescendants(info.directory)

  const target = await takePath(sessionId)
  await moveDirectory(info.directory, target)
  await forgetSession(ctx, sessionId)

  const children = []
  const problems = []
  for (const child of descendants) {
    try {
      const childTarget = await takePath(child.sessionId)
      await moveDirectory(child.directory, childTarget)
      await forgetSession(ctx, child.sessionId)
      children.push({
        sessionId: child.sessionId,
        originalDir: child.directory,
        archivePath: childTarget,
        bytes: child.bytes,
      })
    } catch (caught) {
      // One stuck child must not strand the parent already in the archive: record
      // it so the Client can say which directories stayed behind.
      problems.push({ sessionId: child.sessionId, error: caught instanceof Error ? caught.message : String(caught) })
    }
  }

  const entries = await readJsonFile(archiveIndexFile(), [])
  const kept = Array.isArray(entries) ? entries.filter((entry) => entry?.sessionId !== sessionId) : []
  kept.push({
    sessionId,
    originalDir: info.directory,
    archivePath: target,
    logPath: info.logPath,
    bytes: info.bytes,
    children,
    problems,
    handoffPath: options.handoffPath ?? null,
    sweptAt: new Date().toISOString(),
  })
  await writeJsonFile(archiveIndexFile(), kept)
  return {
    swept: true,
    sessionId,
    path: target,
    originalDir: info.directory,
    bytes: info.bytes,
    children: children.map((child) => child.sessionId),
    problems,
  }
}

/**
 * Move one swept Session back into the Session store.
 * @param key - a Session id or an archive path from the index.
 * @returns where it was restored to.
 */
async function restoreSessionLocked(key) {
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
  const children = Array.isArray(entry.children) ? entry.children : []
  // Check every destination before moving anything, so a restore either puts the
  // whole tree back or leaves the archive untouched.
  for (const child of children) {
    if (!(await exists(child.archivePath))) {
      throw new RequestError(404, 'session/not-archived', 'The archived copy is gone: ' + child.archivePath)
    }
    if (await exists(child.originalDir)) {
      throw new RequestError(409, 'session/conflict', 'A Session already exists at ' + child.originalDir)
    }
  }
  for (const child of children) await moveDirectory(child.archivePath, child.originalDir)
  await moveDirectory(entry.archivePath, entry.originalDir)
  await writeJsonFile(archiveIndexFile(), list.filter((candidate) => candidate !== entry))
  return {
    restored: true,
    sessionId: entry.sessionId,
    path: entry.originalDir,
    children: children.map((child) => child.sessionId),
  }
}

/**
 * Remove one swept Session from the cold store for good.
 *
 * Sweeping is reversible; purging is the purge the archive was missing: the
 * directories go, the index entry goes, the handoff document (if any) stays.
 * Only paths this plugin recorded are removed, and each one must still look like
 * an archived copy rather than a live Session directory.
 * @param key - a Session id or an archive path from the index.
 * @returns what was removed.
 */
async function purgeSessionLocked(key) {
  if (typeof key !== 'string' || key.trim().length === 0) {
    throw new RequestError(400, 'session/invalid-id', 'A Session id or archive path is required')
  }
  const entries = await readJsonFile(archiveIndexFile(), [])
  const list = Array.isArray(entries) ? entries : []
  const entry = list.find((candidate) => candidate?.sessionId === key || candidate?.archivePath === key)
  if (entry === undefined) {
    throw new RequestError(404, 'session/not-archived', 'No swept Session matches ' + key)
  }
  const targets = [{ sessionId: entry.sessionId, path: entry.archivePath }]
  for (const child of Array.isArray(entry.children) ? entry.children : []) {
    targets.push({ sessionId: child.sessionId, path: child.archivePath })
  }
  for (const item of targets) {
    if (typeof item.path !== 'string' || item.path.length === 0) {
      throw new RequestError(409, 'session/unexpected-layout', 'The archive index holds no path for this entry')
    }
    const base = path.basename(item.path)
    if (base !== item.sessionId && !base.startsWith(item.sessionId + '-')) {
      throw new RequestError(409, 'session/unexpected-layout', 'Refusing to purge an unexpected path: ' + item.path)
    }
    // An archived copy never sits inside a project directory of the store.
    if (path.basename(path.dirname(item.path)).startsWith('--')) {
      throw new RequestError(409, 'session/unexpected-layout', 'Refusing to purge a live Session directory: ' + item.path)
    }
  }
  let removed = 0
  let bytes = 0
  for (const item of targets) {
    if (!(await exists(item.path))) continue
    bytes += await directorySize(item.path)
    await removeDirectory(item.path)
    removed += 1
  }
  await writeJsonFile(archiveIndexFile(), list.filter((candidate) => candidate !== entry))
  return { purged: true, sessionId: entry.sessionId, removed, bytes }
}

/** Run one mutation, then drop the cached head index either way. */
const withFreshHeadIndex = (run) => async () => {
  try {
    return await run()
  } finally {
    invalidateHeadIndex()
  }
}

/** Sweep one Session, serialized against the other index mutators. */
const sweepSession = (ctx, sessionId, options) => withIndexLock(withFreshHeadIndex(() => sweepSessionLocked(ctx, sessionId, options)))

/** Move one swept Session back, serialized against the other index mutators. */
const restoreSession = (key) => withIndexLock(withFreshHeadIndex(() => restoreSessionLocked(key)))

/** Purge one cold copy, serialized against the other index mutators. */
const purgeSession = (key) => withIndexLock(withFreshHeadIndex(() => purgeSessionLocked(key)))

/**
 * Estimate how large one stored Session has grown.
 *
 * The log carries no usage counter, so the transcript is measured and the
 * estimate compared with the autoWarn threshold. The Client shows the number in
 * the handoff dialog; nothing polls in the background.
 * @param ctx - Host context.
 * @param sessionId - the Session to measure.
 */
async function usageOf(ctx, sessionId) {
  const settings = await loadSettings()
  const info = await inspectSession(ctx, sessionId, { allowBusy: true })
  if (!info.present) {
    throw new RequestError(404, 'session/not-materialized', 'That Session has no stored transcript to measure')
  }
  const tokens = estimateTokens(await readTranscript(info.logPath))
  const over = tokens >= settings.autoWarnThreshold
  return {
    sessionId,
    tokens,
    threshold: settings.autoWarnThreshold,
    over,
    warn: settings.autoWarn === true && over,
    bytes: info.bytes,
  }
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
async function dispatch(ctx, action, method, body, query = {}) {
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

  if (action === '/usage') {
    if (method !== 'GET') throw new RequestError(405, 'request/method', 'GET only')
    return usageOf(ctx, query.sessionId)
  }

  if (method !== 'POST') throw new RequestError(405, 'request/method', 'POST only')

  if (action === '/delete') return deleteSession(ctx, body?.sessionId)
  if (action === '/purge') return purgeSession(body?.sessionId ?? body?.archivePath)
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
    const url = new URL(String(req.url ?? '/'), 'http://dsh.local')
    const action = url.pathname.startsWith(API_PREFIX) ? url.pathname.slice(API_PREFIX.length) || '/' : '/'
    try {
      const body = await readJsonBody(req)
      const query = Object.fromEntries(url.searchParams)
      sendJson(res, 200, { ok: true, data: await dispatch(ctx, action, req.method ?? 'GET', body, query) })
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

export {
  API_PREFIX,
  inspectSession,
  deleteSession,
  sweepSession,
  restoreSession,
  purgeSession,
  handoffSession,
  usageOf,
  collectDescendants,
  firstSessionEvent,
  loadHeadIndex,
  dispatch,
}