/**
 * End-to-end test for dsh-update-guard on an ISOLATED fake profile.
 *
 * Proves:
 *   A. a plugin referencing a removed member is detected
 *   B. a plugin referencing existing members produces no false positive
 *   C. `lock` disables exactly that plugin's declared ids, nothing else
 *   D. `unlock` restores the patch byte-for-byte
 *
 * The real profile is never touched: the test copies its config into a temp
 * directory and passes --profile.
 */
import { mkdirSync, writeFileSync, readFileSync, cpSync, rmSync, existsSync, readdirSync, statSync, symlinkSync } from 'node:fs'
import { join, basename } from 'node:path'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname, join as joinPath } from 'node:path'
import { findInstallRoot, versionFromFileName } from '../lib/installer.mjs'

const PKG = dirname(dirname(fileURLToPath(import.meta.url)))
const GUARD = joinPath(PKG, 'bin', 'guard.mjs')

/**
 * The installer this suite extracts. Same search order as
 * `test/installer-fresh.mjs`, so one archive serves both: override, then a real
 * pending update, then the copy the guard keeps in `installers/` for runtime
 * self-heal.
 *
 * Deliberately NOT the installed build: `analyse` short-circuits when the pending
 * version equals the installed one, so using whatever is lying around would land
 * back in `no-pending` and the lock chain would stay untested.
 */
function findFixtureInstaller () {
  const explicit = process.env.DSH_GUARD_TEST_INSTALLER
  if (explicit && existsSync(explicit)) {
    return { installer: explicit, version: versionFromFileName(explicit.split(/[\\/]/).pop()), source: 'env' }
  }
  const root = findInstallRoot()
  if (root !== undefined) {
    const installed = readInstalledVersion(root)
    const cacheName = readUpdaterCacheName(root)
    if (cacheName) {
      const pendingDir = join(process.env.LOCALAPPDATA ?? '', cacheName, 'pending')
      const hit = newestExe(pendingDir)
      if (hit !== undefined) {
        const version = versionFromFileName(hit.name())
        if (version !== installed) return { installer: hit.path, version, source: 'pending' }
      }
    }
  }
  const dir = join(PKG, 'installers')
  const hit = newestExe(dir)
  if (hit === undefined) return undefined
  return { installer: hit.path, version: versionFromFileName(hit.name()), source: 'installers/' }
}

function newestExe (dir) {
  let names = []
  try { names = readdirSync(dir).filter(f => /\.exe$/i.test(f)) } catch { return undefined }
  if (names.length === 0) return undefined
  names.sort((a, b) => statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs)
  return { path: join(dir, names[0]), name: () => names[0] }
}

function readInstalledVersion (root) {
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'resources', 'app', 'package.json'), 'utf8'))
    return pkg.version
  } catch { return undefined }
}

function readUpdaterCacheName (root) {
  for (const f of ['app-update.yml', 'app-update.yml.disabled']) {
    try {
      const text = readFileSync(join(root, 'resources', f), 'utf8')
      const m = /^updaterCacheDirName:\s*(.+)$/m.exec(text)
      if (m) return m[1].trim().replace(/^["']|["']$/g, '')
    } catch { /* next */ }
  }
  return undefined
}

const FIXTURE = findFixtureInstaller()
if (FIXTURE === undefined) {
  console.log('SKIP: 找不到任何真实安装包（可用 DSH_GUARD_TEST_INSTALLER 指定），接口比对与锁定链路无法验证')
  process.exit(0)
}

// A stand-in for "the user's existing patch file". Fabricated on purpose: a test
// must never read somebody's real config, and must never need their machine.
const PATCH_ORIGINAL = [
  '# 用户自己的条目，锁定时必须原样保留',
  '- id: user-plugin-a',
  '  disabled: false',
  '',
  '- id: user-plugin-b',
  '  disabled: true',
  '',
  '- insert:',
  '    - id: user-plugin-c',
  '      name: some-package',
  '',
].join('\n')

const work = join(tmpdir(), `guard-test-${process.pid}`)
const profile = join(work, 'profile')
const nm = join(profile, 'node_modules')

/**
 * A fake DSH install root whose updater cache contains a real installer.
 *
 * `findPendingUpdate` is the only way into Tier-2, and it insists on three
 * things: `<root>/resources/app-update.yml` naming `updaterCacheDirName`, that
 * name joined onto %LOCALAPPDATA%, and a `pending/` subdirectory holding an .exe.
 * None of those exist on a machine that is not mid-update — which is why the
 * lock/unlock chain below never ran anywhere, including CI.
 *
 * So build them, and point %LOCALAPPDATA% at the temp directory for the child
 * process (`run()` passes it through). The name in the yml is therefore a plain
 * relative segment: `path.join` does NOT discard the first argument when the
 * second looks absolute, so an absolute cache name here would silently produce
 * `%LOCALAPPDATA%\C:\...` and the pending lookup would find nothing.
 *
 * The installer is not copied: `pending` is a DIRECTORY JUNCTION onto the archive
 * the guard already keeps in `installers/`, so 300 MB is neither duplicated nor
 * touched. Verified separately that removing a junction — including recursively
 * through its parent — deletes only the link; the target and the .exe survive.
 *
 * The installer must also be a version OTHER than the installed one: `analyse`
 * treats "pending == installed" as no-update and stops.
 */
const CACHE_NAME = 'guard-e2e-updater'

function makeFakeRoot (work, installer) {
  const root = join(work, 'root')
  mkdirSync(join(root, 'resources'), { recursive: true })
  writeFileSync(join(root, 'resources', 'app-update.yml'), [
    'provider: generic',
    'url: https://example.invalid/feeds/test/',
    'channel: test',
    `updaterCacheDirName: ${CACHE_NAME}`,
    '',
  ].join('\n'))

  // `pending` itself must be the junction: that is the directory the lookup
  // enumerates for .exe files. Its target must be a DIRECTORY, so this links the
  // installer's folder (`installers/`), not the .exe — a junction onto a file is
  // rejected outright, which is how the first version silently fell through to the
  // copy branch and then found nothing.
  const cacheDir = join(work, 'localappdata', CACHE_NAME)
  mkdirSync(cacheDir, { recursive: true })
  const pendingDir = join(cacheDir, 'pending')
  if (!linkDirectory(dirname(installer), pendingDir)) {
    // No junction (non-Windows, or a filesystem that refuses): copy instead. It is
    // 300 MB, but correctness beats the optimization.
    mkdirSync(pendingDir, { recursive: true })
    cpSync(installer, join(pendingDir, basename(installer)))
  }
  return root
}

/** Directory junction (Windows) or a best-effort directory symlink. */
function linkDirectory (target, linkPath) {
  try {
    symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    return true
  } catch {
    return false
  }
}

function sha (p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex')
}

function run (args, extraEnv) {
  try {
    const out = execFileSync(process.execPath, [GUARD, ...args], {
      encoding: 'utf8', timeout: 420000, windowsHide: true,
      env: extraEnv === undefined ? process.env : { ...process.env, ...extraEnv },
    })
    return { code: 0, out }
  } catch (e) {
    return { code: e.status ?? 1, out: (e.stdout ?? '') + (e.stderr ?? '') }
  }
}

let failures = 0
function check (label, cond, detail = '') {
  console.log(`${cond ? '  PASS' : '  FAIL'}  ${label}${detail ? '  ' + detail : ''}`)
  if (!cond) failures++
}

try {
  // ---------------------------------------------------------------- setup
  mkdirSync(nm, { recursive: true })
  writeFileSync(join(profile, 'cordis.patch.yml'), PATCH_ORIGINAL)

  const pkg = {
    name: 'fake-profile',
    private: true,
    dsh: {
      profile: {
        bundles: [
          'dsh-fixture-bad',
          'dsh-fixture-good',
          'dsh-fixture-multi',
        ],
      },
    },
    dependencies: {},
  }
  writeFileSync(join(profile, 'package.json'), JSON.stringify(pkg, null, 2))

  // BAD: calls a member rc.5 does not export
  const badDir = join(nm, 'dsh-fixture-bad')
  mkdirSync(join(badDir, 'lib'), { recursive: true })
  writeFileSync(join(badDir, 'package.json'), JSON.stringify({ name: 'dsh-fixture-bad', version: '1.0.0' }))
  writeFileSync(join(badDir, 'cordis.patch.yml'), '- insert:\n    - id: fixture-bad\n      name: dsh-fixture-bad\n')
  writeFileSync(join(badDir, 'lib', 'client.js'),
    "var UiPrimitives = require('@deepseek-ai/dsh-client-ui-primitives')\n" +
    "module.exports = { r: () => UiPrimitives.projectUserText('x', []) }\n")

  // GOOD: only existing members, and a NON-default local name (tests binding resolution)
  const goodDir = join(nm, 'dsh-fixture-good')
  mkdirSync(join(goodDir, 'lib'), { recursive: true })
  writeFileSync(join(goodDir, 'package.json'), JSON.stringify({ name: 'dsh-fixture-good', version: '1.0.0' }))
  writeFileSync(join(goodDir, 'cordis.patch.yml'), '- insert:\n    - id: fixture-good\n      name: dsh-fixture-good\n')
  writeFileSync(join(goodDir, 'lib', 'client.js'),
    "var PRIM = require('@deepseek-ai/dsh-client-ui-primitives')\n" +
    "module.exports = { r: () => PRIM.Tooltip({}) }\n")

  // MULTI: one package declaring two ids, both must be locked
  const multiDir = join(nm, 'dsh-fixture-multi')
  mkdirSync(join(multiDir, 'lib'), { recursive: true })
  writeFileSync(join(multiDir, 'package.json'), JSON.stringify({ name: 'dsh-fixture-multi', version: '1.0.0' }))
  writeFileSync(join(multiDir, 'cordis.patch.yml'),
    '- insert:\n    - id: fixture-multi-a\n      name: dsh-fixture-multi\n' +
    '- insert:\n    - id: fixture-multi-b\n      name: dsh-fixture-multi\n')
  writeFileSync(join(multiDir, 'lib', 'client.js'),
    "const { JsonBlock } = require('@deepseek-ai/dsh-client-ui-primitives')\n" +
    "var Q = require('@deepseek-ai/dsh-client-ui-primitives')\n" +
    "module.exports = { a: () => JsonBlock({}), b: () => Q.notARealMember({}) }\n")

  const patchBefore = join(profile, 'cordis.patch.yml')
  const hashBefore = sha(patchBefore)

  // A synthetic install root with a real installer in its updater cache. This is
  // what makes the lock/unlock chain below reachable at all.
  const root = makeFakeRoot(work, FIXTURE.installer)
  // The child process must resolve the updater cache inside this test's temp
  // directory, not the real one. `run()` passes this through.
  const childEnv = { LOCALAPPDATA: join(work, 'localappdata') }
  console.log(`\n  安装包: ${FIXTURE.installer}\n  来源  : ${FIXTURE.source}  (目标版本 ${FIXTURE.version})`)

  // ---------------------------------------------------------------- A/B: check
  console.log('\n[A/B] check on isolated profile')
  const r1 = run(['check', '--profile', profile, '--root', root, '--cache', join(work, 'cache'), '--json'], childEnv)
  let parsed
  try { parsed = JSON.parse(r1.out.slice(r1.out.indexOf('{'))) } catch { parsed = undefined }
  check('check 返回 JSON', parsed !== undefined, r1.out.slice(0, 120))

  // No longer a possible skip: the pending installer is built by the test itself.
  // If this fails now it is a real failure, not a missing environment.
  check('check 进入了解包层（不是 no-pending）', parsed?.stage === 'analysed',
    `stage=${parsed?.stage ?? '(none)'} note=${parsed?.note ?? ''}`)
  check('tier 是 declared+surface', parsed?.tier === 'declared+surface', String(parsed?.tier))
  check('接口面来自安装包', parsed?.source === 'installer', String(parsed?.source))
  check('目标版本取自安装包', parsed?.version === FIXTURE.version, `${parsed?.version} vs ${FIXTURE.version}`)

  if (parsed?.stage === 'analysed') {
    const names = parsed.findings.map(f => f.plugin)
    check('检出 dsh-fixture-bad', names.includes('dsh-fixture-bad'), `findings=${names.join(',') || '(none)'}`)
    check('检出 dsh-fixture-multi', names.includes('dsh-fixture-multi'))
    check('未误报 dsh-fixture-good', !names.includes('dsh-fixture-good'),
      `findings=${names.join(',') || '(none)'}`)
    const bad = parsed.findings.find(f => f.plugin === 'dsh-fixture-bad')
    check('缺失成员是 projectUserText',
      bad?.broken.some(b => b.missing.includes('projectUserText')) === true,
      JSON.stringify(bad?.broken ?? []).slice(0, 120))
    const multi = parsed.findings.find(f => f.plugin === 'dsh-fixture-multi')
    check('multi 检出 notARealMember 而非 JsonBlock',
      multi?.broken.some(b => b.missing.includes('notARealMember')) === true &&
      !multi?.broken.some(b => b.missing.includes('JsonBlock')))
  }
  check('check 不改动 patch', sha(patchBefore) === hashBefore)

  // ---------------------------------------------------------------- C: lock
  console.log('\n[C] lock')
  const r2 = run(['lock', '--profile', profile, '--root', root, '--cache', join(work, 'cache'), '--json'], childEnv)
  let lockRes
  try { lockRes = JSON.parse(r2.out.slice(r2.out.indexOf('{'))) } catch { lockRes = undefined }
  check('lock 返回 JSON', lockRes !== undefined, r2.out.slice(0, 120))

  const afterLock = readFileSync(patchBefore, 'utf8')
  check('fixture-bad 的 id 已禁用', /- id: fixture-bad\s*\r?\n\s*disabled: true/.test(afterLock))
  check('fixture-multi 的 a 已禁用', /- id: fixture-multi-a\s*\r?\n\s*disabled: true/.test(afterLock))
  check('fixture-multi 的 b 已禁用', /- id: fixture-multi-b\s*\r?\n\s*disabled: true/.test(afterLock))
  check('fixture-good 未被禁用', !/- id: fixture-good[\s\S]{0,60}?disabled: true/.test(afterLock))

  // the user's own existing entries must be untouched
  const origLines = PATCH_ORIGINAL.split(/\r?\n/)
  const nowLines = afterLock.split(/\r?\n/)
  const removed = origLines.filter(l => l.trim() !== '' && !nowLines.includes(l))
  check('原有 patch 行全部保留', removed.length === 0,
    removed.length ? `丢失: ${removed.slice(0, 3).join(' | ')}` : '')

  // ---------------------------------------------------------------- D: unlock
  console.log('\n[D] unlock')
  const r3 = run(['unlock', '--profile', profile, '--json'])
  check('unlock 退出码 0', r3.code === 0)
  const afterUnlock = sha(patchBefore)
  check('unlock 后 patch 与原始逐字节一致', afterUnlock === hashBefore,
    afterUnlock === hashBefore ? '' : '哈希不同')

  if (afterUnlock !== hashBefore) {
    const a = PATCH_ORIGINAL.split(/\r?\n/)
    const b = readFileSync(patchBefore, 'utf8').split(/\r?\n/)
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (a[i] !== b[i]) { console.log(`    line ${i + 1}: orig=${JSON.stringify(a[i])} now=${JSON.stringify(b[i])}`); break }
    }
  }

  console.log('')
  console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`)
} finally {
  try { rmSync(work, { recursive: true, force: true }) } catch { /* best effort */ }
}

process.exit(failures === 0 ? 0 : 1)
