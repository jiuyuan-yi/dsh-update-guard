/**
 * Minimal semver parsing and range matching.
 *
 * The guard has to answer one question without any archive tool: does this
 * plugin's declared `engines.dsh` / `peerDependencies["@deepseek-ai/dsh-*"]`
 * accept the version we are about to install? That is exactly what the loader
 * itself checks, so matching its behaviour matters more than covering every
 * range form ever written.
 *
 * The reference is `dsh-app-boot/lib/index.js`:
 *
 *     semver.satisfies(runtimeVersion, range, { includePrerelease: true })
 *
 * Two consequences are load-bearing and both were wrong here before:
 *
 *   1. Prereleases PARTICIPATE. The loader passes the target version as the
 *      subject, and the shipped runtime is `0.2.2-rc.5` — a prerelease. Under
 *      npm's default (`includePrerelease: false`) a bare `>=0.2.0` rejects
 *      `0.2.2-rc.5`, so the guard would report a breakage the loader does not
 *      actually apply. `includePrerelease: true` is the loader's answer, and it
 *      is the one that must be reproduced.
 *   2. Partial versions are normal npm syntax: `1.2` means `>=1.2.0-0 <1.3.0-0`,
 *      `0.2.x` means `>=0.2.0-0 <0.3.0-0`, `^0.2` means `>=0.2.0-0 <0.3.0-0`.
 *      Those used to return `undefined`, which surfaced as `unknown-range` on
 *      plugins that are perfectly well declared.
 *
 * Supported: `*`, `x`, exact, `>=`, `>`, `<=`, `<`, `=`, `^`, `~`, `||`,
 * space-separated intersections, partial versions (1 / 1.2 / 1.2.x / 1.x), and
 * the `workspace:` protocol the loader rewrites. Anything else returns
 * `undefined` (unknown), never a guess.
 */

const XR = /^[x*]$/i

/**
 * Parse one version, tolerating a partial form.
 *
 * Missing numbers come back as `null` rather than `0`: `1.2` is a RANGE
 * (`>=1.2.0 <1.3.0-0`), not the version `1.2.0`, and collapsing the two is how
 * `1.2` turned into an exact match. `partial` is the flag callers branch on.
 *
 * @returns {{major: number, minor: number|null, patch: number|null, pre: string[], partial: boolean}|undefined}
 */
export function parseVersion (input) {
  if (typeof input !== 'string') return undefined
  const text = input.trim()
  if (text === '') return undefined

  const m = /^v?(\d+|x|\*)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/i.exec(text)
  if (!m) return undefined

  const num = (raw) => (raw === undefined || XR.test(raw) ? null : Number(raw))
  const major = num(m[1])
  if (major === null) {
    // `x` / `*` as the whole version: any version at all, handled by the caller
    // as a wildcard comparator rather than a version.
    return { major: null, minor: null, patch: null, pre: [], partial: true }
  }
  const minor = num(m[2])
  const patch = num(m[3])
  const pre = m[4] ? m[4].split('.') : []
  return {
    major,
    minor,
    patch,
    pre,
    partial: minor === null || patch === null,
  }
}

/** Compare two fully-specified versions: -1, 0, 1. Prerelease sorts before release. */
export function compare (a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    const x = a[key] ?? 0
    const y = b[key] ?? 0
    if (x !== y) return x < y ? -1 : 1
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  const len = Math.max(a.pre.length, b.pre.length)
  for (let i = 0; i < len; i++) {
    const x = a.pre[i]
    const y = b.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny) {
      const d = Number(x) - Number(y)
      if (d !== 0) return d < 0 ? -1 : 1
      continue
    }
    if (nx !== ny) return nx ? -1 : 1
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

const V = (major, minor, patch, pre = []) => ({ major, minor, patch, pre, partial: false })

/**
 * `-0`: the sentinel npm uses so a bound lands *below* any prerelease of the
 * version it names. Without it `1.3.0-rc.1` sorts under a plain `1.3.0` and the
 * whole next line slips into the range.
 */
const ZERO_PRE = ['0']

/**
 * The lower bound a (possibly partial) version implies.
 *
 * A partial version keeps the `-0`, because npm's expansion of `1.2` is
 * `>=1.2.0-0 <1.3.0-0` — it admits `1.2.0-rc.1` as part of the 1.2 line. An
 * exact version contributes its own prerelease tag instead.
 */
function lowerBound (v) {
  return V(v.major, v.minor ?? 0, v.patch ?? 0, v.partial ? (v.pre.length > 0 ? v.pre : ZERO_PRE) : v.pre)
}

/**
 * The exclusive ceiling a partial version implies: `1` -> `<2.0.0-0`,
 * `1.2` -> `<1.3.0-0`.
 */
function upperBound (v) {
  return v.minor === null
    ? V(v.major + 1, 0, 0, ZERO_PRE)
    : V(v.major, v.minor + 1, 0, ZERO_PRE)
}

/**
 * Expand one token into the comparators npm would build for it.
 *
 * A partial version becomes an INTERSECTION of a floor and a ceiling, so this
 * returns an array rather than one comparator. `>=1.2` is a single comparator —
 * which is why it floors at `1.2.0-0` instead of `1.2.0`, and why `>1.2` starts
 * at `1.3.0-0` rather than `1.3.0`.
 *
 * @returns {{op: string, version: object}[]|undefined}
 */
function parseComparator (token) {
  const m = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(token)
  if (!m) return undefined
  const op = m[1] ?? '='
  const parsed = parseVersion(m[2])
  if (parsed === undefined) return undefined

  // `*` / `x` on its own: matches everything, including prereleases.
  if (parsed.major === null) return []

  const lower = lowerBound(parsed)
  const upper = upperBound(parsed)

  switch (op) {
    case '=':
      // `1.2` is a range, `1.2.3` is a version.
      return parsed.partial
        ? [{ op: '>=', version: lower }, { op: '<', version: upper }]
        : [{ op: '=', version: lower }]
    case '>=':
      return [{ op: '>=', version: lower }]
    case '>':
      // `>1.2` means "past the whole 1.2 line", i.e. from 1.3.0-0.
      return parsed.partial
        ? [{ op: '>=', version: upper }]
        : [{ op: '>', version: lower }]
    case '<':
      return [{ op: '<', version: lower }]
    case '<=':
      // `<=1.2` includes the whole 1.2 line, so its bound is the ceiling.
      return parsed.partial
        ? [{ op: '<', version: upper }]
        : [{ op: '<=', version: lower }]
    case '^': {
      // ^1.2.3 -> <2.0.0-0 ; ^0.2.3 -> <0.3.0-0 ; ^0.0.3 -> <0.0.4-0
      // ^1     -> <2.0.0-0 ; ^0.2 -> <0.3.0-0 ; ^0 -> <1.0.0-0 ; ^0.0 -> <0.1.0-0
      const major = lower.major
      const minor = lower.minor
      let ceil
      if (major > 0) ceil = V(major + 1, 0, 0, ZERO_PRE)
      else if (minor > 0) ceil = V(0, minor + 1, 0, ZERO_PRE)
      else if (parsed.partial && parsed.minor !== null) ceil = V(0, 1, 0, ZERO_PRE) // ^0.0 -> <0.1.0-0
      else if (parsed.partial) ceil = V(1, 0, 0, ZERO_PRE) // ^0 -> <1.0.0-0
      else ceil = V(0, 0, (lower.patch ?? 0) + 1, ZERO_PRE)
      return [{ op: '>=', version: lower }, { op: '<', version: ceil }]
    }
    case '~': {
      // ~1.2.3 -> <1.3.0-0 ; ~1.2 -> <1.3.0-0 ; ~1 -> <2.0.0-0 ; ~0.2 -> <0.3.0-0
      const ceil = parsed.minor === null
        ? V(lower.major + 1, 0, 0, ZERO_PRE)
        : V(lower.major, lower.minor + 1, 0, ZERO_PRE)
      return [{ op: '>=', version: lower }, { op: '<', version: ceil }]
    }
    default:
      return undefined
  }
}

/**
 * Does `version` satisfy one comparator?
 *
 * `includePrerelease` is always on, matching the loader. A prerelease subject
 * therefore participates in ordinary comparisons instead of being excluded by
 * a range that never mentioned a prerelease.
 */
function satisfiedBy (version, { op, version: bound }) {
  const c = compare(version, bound)
  switch (op) {
    case '=': return c === 0
    case '>': return c > 0
    case '>=': return c >= 0
    case '<': return c < 0
    case '<=': return c <= 0
    default: return false
  }
}

/**
 * Does `input` satisfy `range`?
 *
 * The subject may be a prerelease; that is the shipped desktop runtime, not an
 * edge case.
 *
 * @returns {boolean|undefined} undefined when the range is not understood
 */
export function satisfies (input, range) {
  const version = typeof input === 'string' ? parseVersion(input) : input
  if (version === undefined || version.major === null) return undefined
  if (typeof range !== 'string') return undefined
  const text = range.trim()
  if (text === '' || text === '*' || XR.test(text)) return true

  // `||` is a union; each side is an intersection of comparators.
  const alternatives = text.split('||').map(s => s.trim()).filter(Boolean)
  if (alternatives.length === 0) return undefined

  for (const alt of alternatives) {
    const tokens = alt.split(/\s+/).filter(Boolean)
    const comparators = []
    let understood = true
    for (const token of tokens) {
      const expanded = parseComparator(token)
      if (expanded === undefined) { understood = false; break }
      comparators.push(...expanded)
    }
    if (!understood) return undefined
    if (comparators.every(c => satisfiedBy(version, c))) return true
  }
  return false
}

/**
 * Rewrite the `workspace:` protocol the way the loader does.
 *
 * For PEER requirements the loader treats `workspace:^`, `workspace:~` and
 * `workspace:*` as "whatever the runtime is", i.e. always satisfied. A
 * `workspace:` range anywhere else (including `engines.dsh`) is unmet — that is
 * what the loader does, so this reports `false` rather than guessing a range.
 *
 * @returns {string|boolean|undefined} a plain range, a boolean verdict, or undefined
 */
export function normalizeWorkspaceRange (range) {
  if (typeof range !== 'string') return undefined
  const text = range.trim()
  if (!/^workspace:/.test(text)) return text
  const rest = text.slice('workspace:'.length).trim()
  // Only the three documented forms. `workspace:1.2.3` pins a local version that
  // does not exist once installed, so it is not a range we can evaluate.
  return ['^', '~', '*'].includes(rest) ? true : false
}
