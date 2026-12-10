/**
 * Atomic replace for text files we are not allowed to half-write.
 *
 * These are exactly the files the tool exists to protect: the profile
 * `package.json`, `cordis.patch.yml` and the guard config. A crash between the
 * open and the close leaves a truncated file, and a truncated `package.json` is
 * the failure this plugin repairs — it must not be the one causing it.
 *
 * `rename` is atomic on both NTFS and POSIX, but on Windows it fails with EPERM
 * when something briefly holds the destination (antivirus, indexer, an editor).
 * That is transient, so retry a few times with a short backoff instead of
 * surfacing a scary error for something that would succeed 60 ms later.
 *
 * The retry is only real if each attempt starts from a clean temp path; see the
 * per-attempt `tmp` in `atomicWriteFile`. A shared temp name turned every retry
 * into an instant EEXIST, so the loop looked correct and never helped.
 */
import { writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { randomBytes } from 'node:crypto'

const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES', 'EEXIST'])

/** Real sleep without burning CPU; Atomics.wait is available in workers too. */
function sleepSync (ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    const end = Date.now() + ms
    while (Date.now() < end) { /* last resort */ }
  }
}

/**
 * Write `content` to `path` so that readers see either the old bytes or the new
 * bytes, never a partial file.
 *
 * @param {string} path
 * @param {string} content
 * @param {{retries?: number, delayMs?: number, rename?: (from: string, to: string) => void}} [opts]
 *   `rename` exists for tests only: it is the one way to make the retry branch
 *   observable without another process holding the destination.
 * @returns {string} the path
 */
export function atomicWriteFile (path, content, opts = {}) {
  const retries = Number.isInteger(opts.retries) ? opts.retries : 3
  const baseDelay = Number.isInteger(opts.delayMs) ? opts.delayMs : 60
  // Test seam: the retry branch only runs when `rename` actually fails, which
  // cannot be provoked deterministically without an external process holding the
  // destination. Production callers never pass this.
  const rename = typeof opts.rename === 'function' ? opts.rename : renameSync

  let lastError
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    // A FRESH temp name per attempt.
    //
    // Reusing one name made the whole retry loop dead code: attempt 0 creates
    // the temp file, the failed `rename` leaves it in place, and every later
    // attempt then dies inside `writeFileSync(..., {flag:'wx'})` with EEXIST. A
    // write that would have succeeded 60 ms later therefore always failed — and
    // it reported EEXIST, a name that points at the destination, instead of the
    // EPERM that actually caused it.
    const tmp = `${path}.tmp-${process.pid}-${randomBytes(5).toString('hex')}`
    try {
      writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx' })
      rename(tmp, path)
      return path
    } catch (error) {
      lastError = error
      // The `rename` may have failed, so this attempt's temp file is still ours
      // to remove. Without it the fresh-name fix would trade a silent failure
      // for one leaked `.tmp-*` per retry.
      try { unlinkSync(tmp) } catch { /* never created, or already renamed */ }
      if (!TRANSIENT.has(error?.code) || attempt === retries) break
      sleepSync(baseDelay * (attempt + 1))
    }
  }
  throw lastError
}

/** Same guarantees for a JSON document. */
export function atomicWriteJson (path, value, opts = {}) {
  return atomicWriteFile(path, JSON.stringify(value, null, 2), opts)
}
