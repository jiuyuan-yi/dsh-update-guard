/**
 * Range semantics, checked against the semver the host itself ships.
 *
 * Two layers, because they fail differently:
 *
 *   1. A built-in table transcribed from the real `semver` bundled with DSH
 *      (`semver.satisfies(v, range, { includePrerelease: true })`, the exact call
 *      `dsh-app-boot` makes). Always runs, needs nothing installed.
 *   2. When this machine has a DSH install, every installed plugin's real
 *      manifest is evaluated by BOTH this module and the host's own
 *      `evaluatePluginCompatibility`, across a spread of target versions. That
 *      is the only test that can catch "we agree with our own reading of the
 *      docs but not with the code that actually rejects plugins."
 *
 * The second layer is what matters. Rules 1–3 in lib/compat.mjs (engines wins,
 * every dsh peer counts, workspace: handling) were each written from the
 * loader's source, and a wrong reading of any of them is invisible to a table.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { satisfies } from '../lib/version.mjs'
import { checkDeclaredRanges } from '../lib/compat.mjs'
import { findInstallRoot } from '../lib/installer.mjs'

let failures = 0
function check (label, cond, detail = '') {
  console.log(`${cond ? '  PASS' : '  FAIL'}  ${label}${detail ? '  ' + detail : ''}`)
  if (!cond) failures++
}

/**
 * Transcribed VERBATIM from `semver@<the one in DSH>` with
 * `{ includePrerelease: true }` — the exact call `dsh-app-boot` makes.
 *
 * Do not hand-derive a row. This table was first written by reasoning about the
 * spec and three rows were wrong (`1` admitted 0.2.x, `>0.2.3` dropped the 0.3.0
 * prereleases); the whole point of the table is to be the answer, so it is
 * copied from running the real thing. Column order matches VERSIONS.
 */
const VERSIONS = ['0.2.0-rc.1', '0.2.1', '0.2.1-rc.5', '0.2.2-rc.5', '0.2.3', '0.2.5', '0.3.0-0', '0.3.0-alpha.1', '0.3.0', '0.10.0', '1.0.0', '1.2.0-rc.1', '1.2.0', '1.9.9', '2.0.0']

const TABLE = {
  '1': [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 0],
  '1.2': [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0],
  '0.2': [1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  '0.2.x': [1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  '1.x': [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 0],
  '^0.2': [1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  '^1': [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 0],
  '^1.2': [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0],
  '~0.2': [1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  '~1': [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 0],
  '~1.2': [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0],
  '>=0.2.0': [0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
  '<0.3.0': [1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0],
  '>=0.2.2-rc.3 <0.3.0': [0, 0, 0, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0],
  '>0.2.3 <0.3.0': [0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0],
  '0.2.2-rc.5': [0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  '*': [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
}

console.log('\n[1] 内置基准表（来自宿主同款 semver，includePrerelease: true）')
for (const [range, want] of Object.entries(TABLE)) {
  const got = VERSIONS.map(v => (satisfies(v, range) === true ? 1 : 0))
  const mismatched = got
    .map((g, i) => (g === want[i] ? null : `${VERSIONS[i]}(期望${want[i] ? '真' : '假'}实得${g ? '真' : '假'})`))
    .filter(Boolean)
  check(range.padEnd(24), mismatched.length === 0, mismatched.join(' '))
}

console.log('\n[2] 看不懂的范围必须是 undefined，不能是 false')
{
  for (const range of ['banana', '>=x.y.z', '1.2.3.4.5', 'workspace:1.2.3']) {
    check(range.padEnd(24), satisfies('0.2.5', range) === undefined, String(satisfies('0.2.5', range)))
  }
}

console.log('\n[3] 与宿主真实判定函数逐条对拍')
{
  const profileDir = process.env.DSH_PROFILE_DIR ??
    join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.dsh', 'profiles', process.env.DSH_PROFILE ?? 'desktop')

  let boot
  try {
    // Only present on a machine with the desktop app installed. Loaded by URL so
    // the ESM entry resolves its own package.json sibling.
    boot = await import('file:///' + join(findBootPath(), '').replace(/\\/g, '/').replace(/\/+$/, '') + '/lib/index.js')
  } catch {
    boot = undefined
  }

  if (boot === undefined || typeof boot.evaluatePluginCompatibility !== 'function') {
    console.log('  --  本机没有可加载的 dsh-app-boot，跳过对拍（不影响前面两节）')
  } else {
    let bundles
    try {
      bundles = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')).dsh?.profile?.bundles ?? []
    } catch {
      bundles = []
    }
    if (bundles.length === 0) {
      console.log('  --  找不到 profile 的 bundles，跳过对拍')
    } else {
      const targets = ['0.2.0-rc.1', '0.2.1-rc.5', '0.2.2-rc.5', '0.2.5', '0.3.0-0', '0.3.0', '0.10.0', '1.0.0']
      let compared = 0
      const disagreements = []
      for (const target of targets) {
        const ours = new Map(
          checkDeclaredRanges(profileDir, target).findings.map(f => [f.plugin, f.kind]),
        )
        for (const name of bundles) {
          if (typeof name !== 'string' || name.startsWith('@deepseek-ai/')) continue
          const dir = resolveDir(profileDir, name)
          if (dir === undefined) continue
          let manifest
          try { manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) } catch { continue }

          let hostUnmet
          try {
            hostUnmet = boot.evaluatePluginCompatibility(manifest, {}, target) !== undefined
          } catch {
            // The host throws on a malformed manifest (non-string engines.dsh and
            // friends). Treat it as unmet, which is what mounting would do.
            hostUnmet = true
          }
          const kind = ours.get(name)
          const ourUnmet = kind === 'range-mismatch' || kind === 'unknown-range'
          compared++
          if (hostUnmet !== ourUnmet) disagreements.push(`${target} ${name} host=${hostUnmet} ours=${kind ?? 'ok'}`)
        }
      }
      check(`比对 ${compared} 组判定，全部一致`, disagreements.length === 0, disagreements.slice(0, 5).join(' | '))
      check('确实比对到了东西', compared > 0, String(compared))
    }
  }
}

/** Where dsh-app-boot lives inside this machine's install, if anywhere. */
function findBootPath () {
  // Reuse the guard's own resolver: it already knows the registry entry, the
  // running executable, DSH_DESKTOP_ROOT and the conventional paths. Hardcoding
  // Program Files here made this section skip on an install at D:\deep — which is
  // the one layout this machine actually has.
  const roots = []
  try { roots.push(findInstallRoot()) } catch { /* no install */ }
  for (const root of roots.filter(Boolean)) {
    const candidate = join(root, 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-app-boot')
    try {
      readFileSync(join(candidate, 'package.json'))
      return candidate
    } catch { /* next */ }
  }
  throw new Error('dsh-app-boot not found')
}

/** Minimal plugin-directory resolver: the profile's node_modules layout only. */
function resolveDir (profileDir, name) {
  if (typeof name !== 'string' || name.length === 0) return undefined
  // Reject anything that could escape the profile (mirrors lib/package-path.mjs).
  const parts = name.split('/').filter(Boolean)
  if (parts.some(p => p === '.' || p === '..')) return undefined
  const dir = join(profileDir, 'node_modules', ...parts)
  try {
    readFileSync(join(dir, 'package.json'))
    return dir
  } catch {
    return undefined
  }
}

console.log('')
console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
