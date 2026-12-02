/**
 * Host half of the Session deletion bundle.
 *
 * The Workspace registry can archive a Session but never deletes its files, and
 * the Client rows expose no delete action. This plugin adds both: a Host route
 * that removes one stored Session directory after ownership and activity
 * checks, and a Client row-menu entry that asks for confirmation first.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

export const inject = ['connection', 'webServer', 'sessionPersistence', 'workspaceRegistry']

/** Route prefix owned by this plugin; the Client half posts here. */
const API_PREFIX = '/dsh-session-delete/api'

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
 * Read a small JSON request body (the delete request carries one id).
 * @param req - the incoming request.
 * @returns the parsed object, or an empty object when absent or malformed.
 */
async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 4096) break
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
 * Remove one Session directory, retrying a transient Windows sharing violation.
 * `rm` and `sleep` are seams for the offline test, which drives the retry path
 * without a real lock; production callers pass nothing.
 * @param dir - the directory to remove.
 * @param options - optional test seams.
 * @returns how many attempts the removal took.
 */
export async function removeDirectory(dir, options = {}) {
  const remove = options.rm ?? (() => fs.rm(dir, { recursive: true, force: true }))
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const delays = options.delays ?? REMOVE_RETRY_DELAYS_MS
  for (let attempt = 0; ; attempt += 1) {
    try {
      await remove()
      return { attempts: attempt + 1 }
    } catch (caught) {
      const code = caught?.code
      // force:true normally swallows this; an injected or older rm may still report it.
      if (code === 'ENOENT') return { attempts: attempt + 1 }
      if (!RETRYABLE_REMOVE_CODES.has(code)) throw caught
      if (attempt >= delays.length) {
        throw new RequestError(409, 'session/locked', `Another program is holding this Session directory: ${dir}`)
      }
      await sleep(delays[attempt])
    }
  }
}

/**
 * Delete one stored Session and drop its archive and pin entries.
 * @param ctx - Host context.
 * @param sessionId - the Session to remove.
 * @returns what was removed.
 */
async function deleteSession(ctx, sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
    throw new RequestError(400, 'session/invalid-id', 'Session id is not a valid stored identity')
  }

  // Running work holds the Session open: the same waterfall the archive command
  // consults, so a turn, job, subagent step, or schedule wakes up first.
  const activity = typeof ctx.waterfall === 'function'
    ? await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
    : []
  if (Array.isArray(activity) && activity.length > 0) {
    throw new RequestError(409, 'session/busy', 'Session still has running activity; stop it before deleting')
  }

  // A Session with a live store entry is normal, not a blocker: the Host keeps
  // every listed Session live (the sidebar needs per-row state), and its log is
  // opened for sharing, so the directory can still be removed. Refusing on a live
  // entry rejected every row. The activity check above is the real guard; a live
  // entry is only reported back so the Client can tell the user to refresh.
  const sessions = ctx.get('sessions')
  const live = sessions !== undefined && typeof sessions.get === 'function' && sessions.get(sessionId) !== undefined

  const snapshot = await ctx.sessionPersistence.stat(sessionId)
  const location = snapshot === undefined ? undefined : snapshot.location
  if (snapshot === undefined || location === undefined || location.kind !== 'jsonl') {
    // Never materialized: nothing to remove, but stale registry entries may remain.
    await ctx.workspaceRegistry.unarchiveSession(sessionId)
    await ctx.workspaceRegistry.unpinSession(sessionId)
    return { deleted: false, reason: 'not-materialized', sessionId, live }
  }

  const logPath = location.path
  if (typeof logPath !== 'string' || !LOG_FILE.test(path.basename(logPath))) {
    throw new RequestError(409, 'session/unexpected-layout', `Refusing to delete an unexpected log path: ${String(logPath)}`)
  }
  const directory = path.dirname(logPath)
  if (path.basename(directory) !== sessionId) {
    throw new RequestError(409, 'session/unexpected-layout', `Session directory does not match its id: ${directory}`)
  }
  // Project directories are the Harness's own "<root>/--<cwd>--/<session>" layout;
  // anything else is not a Session directory and must not be removed recursively.
  if (!path.basename(path.dirname(directory)).startsWith('--')) {
    throw new RequestError(409, 'session/unexpected-layout', `Session directory is not inside a project directory: ${directory}`)
  }

  // A second click after a successful delete must not claim another removal.
  const present = await fs.stat(directory).then(() => true, (caught) => {
    if (caught?.code === 'ENOENT') return false
    throw caught
  })
  if (!present) {
    await ctx.workspaceRegistry.unarchiveSession(sessionId)
    await ctx.workspaceRegistry.unpinSession(sessionId)
    return { deleted: false, reason: 'missing', sessionId, path: directory, live }
  }

  const bytes = await directorySize(directory)
  await removeDirectory(directory)

  // Both removals accept ids whose Session is gone, so order after the unlink.
  await ctx.workspaceRegistry.unarchiveSession(sessionId)
  await ctx.workspaceRegistry.unpinSession(sessionId)
  return { deleted: true, sessionId, path: directory, bytes, live }
}

/**
 * Register the deletion route for the Client half.
 *
 * The current Host composes HTTP routes through the `webServer` service and
 * gates them through the `connection` service; the older
 * `ctx.connection.fetch.register(route)` surface this plugin was written
 * against no longer exists, which is why the route used to be absent and every
 * delete failed. Registration is deferred into `ctx.inject` so it runs only
 * once both services are present, exactly like the other first-party routes.
 * @param ctx - Host context.
 */
export function apply(ctx) {
  const routePath = `${API_PREFIX}/delete`

  let connection = ctx.get('connection')

  const handler = async (req, res) => {
    const rejection = connection?.requestRejection?.(req)
    if (rejection !== undefined) {
      res.writeHead(rejection)
      res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST', 'content-type': 'text/plain; charset=utf-8' })
      res.end('POST only')
      return
    }
    const body = await readJsonBody(req)
    try {
      sendJson(res, 200, { ok: true, data: await deleteSession(ctx, body?.sessionId) })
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
        () => webServer.register({ kind: 'prefix', path: routePath, handler }),
        'session-delete: delete route',
      )
    } catch {
      // Route registration is best-effort; a duplicate path throws and is ignored.
    }
  })
}
