/**
 * Tier-1 compatibility: the version ranges a plugin declares.
 *
 * This reproduces the loader's own check — `evaluatePluginCompatibility` in
 * `@deepseek-ai/dsh-app-boot` — so that a reported breakage is a breakage the
 * loader will actually apply, and a clean result is not just an absence of
 * matchable fields. It needs no archive tool.
 *
 * The loader's rules, which this file mirrors literally because guessing at any
 * one of them produces a wrong verdict:
 *
 *   1. An own `engines.dsh` DECIDES ALONE. When present, peerDependencies are
 *      never consulted, even if they disagree.
 *   2. Otherwise EVERY `@deepseek-ai/dsh` and `@deepseek-ai/dsh-*` peer must
 *      match. Not just `@deepseek-ai/dsh` — the scoped sub-packages count, and a
 *      plugin can declare four of them.
 *   3. `workspace:^` / `workspace:~` / `workspace:*` as a PEER means "whatever
 *      the runtime is" (always satisfied). As `engines.dsh` it is unmet.
 *   4. Ranges are evaluated with prereleases participating.
 *
 * Tier-2 (comparing the client API surface) catches what a declared range
 * cannot: a plugin whose range still matches but which calls a member the new
 * version removed. Tier-1 is the cheap half that always works.
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { resolvePackageDir } from './package-path.mjs'
import { satisfies, normalizeWorkspaceRange } from './version.mjs'

const DSH_BASE = '@deepseek-ai/dsh'

/** Does this peer name participate in the dsh requirement check? */
function isDshPeer (name) {
  return name === DSH_BASE || name.startsWith(DSH_BASE + '-')
}

/**
 * Read the requirement a manifest declares, in the loader's own precedence.
 *
 * Returns `undefined` when the plugin declares nothing — which the loader treats
 * as "no requirement", and so does this. It is not the same as "compatible": the
 * caller reports those separately (`undeclared`) so the difference survives into
 * the UI.
 *
 * @returns {{field: string, range: string, extra?: object[]}|undefined}
 */
export function declaredRange (manifest) {
  const engines = manifest?.engines
  if (engines && typeof engines === 'object' && typeof engines.dsh === 'string') {
    // Rule 1: present, even if unparseable, it still decides alone.
    return { field: 'engines.dsh', range: engines.dsh }
  }
  const peer = manifest?.peerDependencies
  if (peer && typeof peer === 'object') {
    const entries = Object.entries(peer).filter(([name, range]) => isDshPeer(name) && typeof range === 'string')
    if (entries.length === 0) return undefined
    // The primary field keeps the base package when present, so existing message
    // wording still names the thing most people mean. Every other dsh peer is
    // carried in `extra` because rule 2 requires all of them to match.
    const primary = entries.find(([name]) => name === DSH_BASE) ?? entries[0]
    const extra = entries
      .filter(([name, range]) => name !== primary[0] || range !== primary[1])
      .map(([name, range]) => ({ name, range }))
    return { field: 'peerDependencies', range: primary[1], peerName: primary[0], extra }
  }
  return undefined
}

/**
 * Evaluate one declared requirement against a target version.
 *
 * @returns {{ok: true} | {ok: false, kind: string, detail: string}}
 */
function evaluate (targetVersion, declared) {
  const ranges = [{ name: declared.peerName ?? 'dsh', range: declared.range }, ...(declared.extra ?? [])]
  const unknown = []
  const unmet = []

  for (const item of ranges) {
    // Rule 3 in one place. For a PEER, `workspace:^|~|*` resolves to the running
    // runtime (always satisfied) and anything else is a plain range. For
    // `engines.dsh` there is no such resolution: the loader documents every
    // workspace: form there as unmet, so the string never becomes a range.
    const resolved = normalizeWorkspaceRange(item.range)
    const normalized = declared.field === 'engines.dsh'
      ? (typeof resolved === 'string' ? resolved : false)
      : resolved

    if (normalized === true) continue // workspace:* peer: always satisfied
    if (normalized === false) { unmet.push(item); continue }
    if (typeof normalized !== 'string') { unknown.push(item); continue }

    const verdict = satisfies(targetVersion, normalized)
    if (verdict === undefined) unknown.push(item)
    else if (verdict === false) unmet.push(item)
  }

  // Name the requirement that failed. Several plugins declare four or five dsh
  // sub-package peers with the same range, so a bare range list printed the same
  // string four times and never said which package rejected the version.
  //
  // Capped: `dsh-pet` declares eight such peers, and an unbounded list turned one
  // CLI row into a paragraph. The count is stated instead, so a truncated list is
  // never mistaken for the whole set.
  const MAX_NAMED = 3
  const describe = (items) => {
    const seen = new Set()
    const out = []
    for (const item of items) {
      const key = `${item.name}\u0000${item.range}`
      if (seen.has(key)) continue
      seen.add(key)
      // Omit the package name only when there is exactly one requirement, so the
      // common case stays readable.
      out.push(ranges.length === 1 ? item.range : `${item.name} ${item.range}`)
    }
    const head = out.slice(0, MAX_NAMED).join(' / ')
    return out.length > MAX_NAMED ? `${head} 等 ${out.length} 项` : head
  }

  if (unmet.length > 0) {
    return {
      ok: false,
      kind: 'range-mismatch',
      detail: `声明支持 ${describe(unmet)}，实际要装 ${targetVersion}`,
    }
  }
  if (unknown.length > 0) {
    return {
      ok: false,
      kind: 'unknown-range',
      detail: `版本范围写法未识别: ${describe(unknown)}`,
    }
  }
  return { ok: true }
}

/**
 * Check every installed plugin's declared range against a target version.
 * @param {string} profileDir
 * @param {string} targetVersion
 * @returns {{checked: number, findings: object[], undeclared: string[]}}
 */
export function checkDeclaredRanges (profileDir, targetVersion) {
  const pkgPath = join(profileDir, 'package.json')
  let bundles = []
  try {
    const m = JSON.parse(readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, ''))
    bundles = Array.isArray(m?.dsh?.profile?.bundles) ? m.dsh.profile.bundles : []
  } catch { /* no profile: nothing to check */ }

  const findings = []
  const undeclared = []
  let checked = 0

  for (const rawName of bundles) {
    if (typeof rawName !== 'string' || rawName.length === 0) {
      findings.push({ plugin: String(rawName), kind: 'invalid-package-name', detail: 'profile bundle 名称不是有效字符串' })
      continue
    }
    const name = rawName
    if (name.startsWith('@deepseek-ai/')) continue
    const dir = resolvePackageDir(profileDir, name)
    if (dir === undefined) {
      findings.push({ plugin: name, kind: 'invalid-package-name', detail: 'profile bundle 名称不是安全的 npm 包路径' })
      continue
    }
    const manifestPath = join(dir, 'package.json')
    if (!existsSync(manifestPath)) continue
    let manifest
    try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '')) } catch { continue }

    const declared = declaredRange(manifest)
    if (declared === undefined) {
      undeclared.push(name)
      continue
    }
    checked++
    const verdict = evaluate(targetVersion, declared)
    if (verdict.ok) continue

    if (verdict.kind === 'range-mismatch') {
      // Only downgrade when the prerelease tag is the *reason* the range fails.
      //
      // The loader evaluates with `includePrerelease: true`, and this module now
      // does the same, so the ambiguity window is much narrower than it was. It
      // is kept for the residual case: a range that mentions no prerelease at
      // all while the target carries one. If the release form of the target
      // satisfies the range and only the prerelease does not, the answer depends
      // on which side normalises first, so report unknown rather than a breakage.
      const targetIsPrerelease = /-/.test(targetVersion)
      const rangeMentionsPrerelease = /-/.test(declared.range)
      if (targetIsPrerelease && !rangeMentionsPrerelease) {
        const baseVersion = targetVersion.split('-')[0]
        if (satisfies(baseVersion, declared.range) === true) {
          findings.push({
            plugin: name,
            kind: 'prerelease-ambiguous',
            field: declared.field,
            range: declared.range,
            detail: `目标 ${targetVersion} 是预发布版本；正式版会满足，加载器是否接受预发布未确认`,
          })
          continue
        }
      }
    }

    findings.push({
      plugin: name,
      kind: verdict.kind,
      field: declared.field,
      range: declared.range,
      detail: verdict.detail,
    })
  }

  return { checked, findings, undeclared }
}

/** Installed plugin directories, for callers that need the list too. */
export function thirdPartyBundles (profileDir) {
  let bundles = []
  try {
    const m = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8').replace(/^\uFEFF/, ''))
    bundles = Array.isArray(m?.dsh?.profile?.bundles) ? m.dsh.profile.bundles : []
  } catch { return [] }
  return bundles.filter(n => typeof n === 'string' && !n.startsWith('@deepseek-ai/') && resolvePackageDir(profileDir, n) !== undefined)
}

/** Whether a directory looks like a mounted plugin. */
export function isMounted (dir) {
  try { return statSync(dir).isDirectory() } catch { return false }
}
