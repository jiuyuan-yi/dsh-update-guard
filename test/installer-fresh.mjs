/**
 * 全新缓存下的真实解包。
 *
 * 这个测试存在的唯一理由：0.3.3 把清理放在解包的 `finally` 里、读取放在后面，
 * 于是一次成功的删除会让 `app.asar` 在读取之前消失。之前所有的测试都跑在
 * 已经有残留缓存的机器上，走的是「复用」分支，根本不进那段 finally ——
 * 缺陷因此在 23/23 的绿灯下隐形。
 *
 * 这里强制用一个空的临时缓存目录，走真正的解包路径，并且检查：
 *   1. 解出来之后确实读到了内容（不是 ENOENT）
 *   2. 解包失败时不留半成品（否则下次会被当成可复用的缓存）
 *   3. 缓存的来源标记与安装包身份绑定（换包必须重新解包）
 */
import { existsSync, readFileSync, writeFileSync, rmSync, mkdirSync, statSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import {
  readShellBundleFromInstaller,
  findPendingUpdate,
  findInstallRoot,
  find7z,
  cacheKeyOf,
  versionFromFileName,
} from '../lib/installer.mjs'

const PKG = dirname(dirname(fileURLToPath(import.meta.url)))

let failures = 0
function check (label, cond, detail = '') {
  console.log(`${cond ? '  PASS' : '  FAIL'}  ${label}${detail ? '  ' + detail : ''}`)
  if (!cond) failures++
}

// This failure-path regression does not need a real DSH install: it only needs a
// two-layer archive whose app.asar is deliberately invalid.
//
// It used to be a POSIX shell script standing in for 7-Zip, so on Windows it
// printed "SKIP（当前测试桩使用 POSIX 脚本）" — and because that line has no `SKIP:`
// marker, the runner counted the suite as fully PASS while this section had never
// executed. Worse, execFileSync cannot launch a .cmd shim on Windows either
// (EINVAL), so the POSIX branch was the only way that stub could ever work.
//
// The fix is to stop faking the extractor. 7-Zip can build the fixture itself:
// `resources/app.asar` -> `app-64.7z` -> `installer.exe`, the exact shape
// readShellBundleFromInstaller expects. The test is then real on every platform
// and exercises the same code path as a shipped installer.
{
  const seven = find7z()
  const label = '\n[0] 解析失败不得留下来源标记（真实两层归档 + 无效 app.asar）'
  if (seven === undefined) {
    console.log(`${label}\n  无法验证：找不到 7-Zip（整份测试随后会因缺少安装包而跳过）`)
  } else {
    console.log(label)
    const fakeRoot = join(tmpdir(), `stamp-fail-${process.pid}`)
    const cacheRoot = join(fakeRoot, 'cache')
    const stage = join(fakeRoot, 'stage')
    rmSync(fakeRoot, { recursive: true, force: true })
    mkdirSync(join(stage, 'resources'), { recursive: true })
    // The cache root must exist before the call: `readShellBundleFromInstaller`
    // takes a lock by mkdir-ing inside it, and a missing parent fails there —
    // which "passes" the throws-a-ParseError check for entirely the wrong reason,
    // with no work directory to inspect afterwards.
    mkdirSync(cacheRoot, { recursive: true })
    writeFileSync(join(stage, 'resources', 'app.asar'), 'not-a-valid-asar')

    // Build: app.asar -> app-64.7z -> installer.exe
    execFileSync(seven, ['a', join(fakeRoot, 'app-64.7z'), join('resources', 'app.asar')], {
      cwd: stage, stdio: 'ignore', windowsHide: true,
    })
    const installer = join(fakeRoot, 'installer.exe')
    execFileSync(seven, ['a', installer, join(fakeRoot, 'app-64.7z')], { stdio: 'ignore', windowsHide: true })

    try {
      let parseFailed = false
      try {
        readShellBundleFromInstaller(installer, { cacheRoot, sevenZip: seven, keepTemp: true })
      } catch { parseFailed = true }
      const work = join(cacheRoot, 'extract-work')
      check('无效 app.asar 确实触发解析失败', parseFailed)
      check('失败后不保留来源标记', !existsSync(join(work, '.source')))
      check('失败现场的 app.asar 保留用于诊断', existsSync(join(work, 'app.asar')))
    } finally { rmSync(fakeRoot, { recursive: true, force: true }) }
  }
}

const root = findInstallRoot()

/**
 * Find an installer to test against.
 *
 * The original condition was `findPendingUpdate(root)` only — a *pending* update
 * sitting in the updater cache. That is the narrowest possible moment: the app
 * deletes it right after installing, so on a normally-updated machine the file is
 * never there, and this suite reported SKIP forever while a perfectly good 300 MB
 * NSIS archive sat in `installers/` the whole time.
 *
 * Order: explicit override, then a pending update (most realistic), then the
 * newest archive the guard itself keeps for runtime self-heal. All three go
 * through the same extraction path, so any of them verifies the thing this test
 * is about.
 */
function findFixtureInstaller () {
  const explicit = process.env.DSH_GUARD_TEST_INSTALLER
  if (explicit && existsSync(explicit)) return { installer: explicit, version: versionFromFileName(basename(explicit)), source: 'env' }

  const pending = root === undefined ? undefined : findPendingUpdate(root)
  if (pending !== undefined) return { ...pending, source: 'pending' }

  // runtime self-heal keeps its own copy here; .gitignore deliberately excludes it
  const dir = join(PKG, 'installers')
  let names = []
  try { names = readdirSync(dir).filter(f => /\.exe$/i.test(f)) } catch { /* none */ }
  const newest = names
    .map(f => ({ f, at: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.at - a.at)[0]
  if (newest === undefined) return undefined
  return {
    installer: join(dir, newest.f),
    version: versionFromFileName(newest.f),
    source: 'installers/',
  }
}

const pending = findFixtureInstaller()
const seven = find7z()

if (pending === undefined || seven === undefined) {
  console.log('SKIP: 找不到任何真实安装包，或找不到 7-Zip')
  console.log('      可以用 DSH_GUARD_TEST_INSTALLER=<path to installer.exe> 指定')
  console.log('ALL PASS (skipped)')
  process.exit(0)
}

console.log(`  安装包: ${pending.installer}  (来源: ${pending.source})`)

// 每次用独立目录，绝不碰真实 .cache，也绝不依赖上一次运行留下的东西。
const cacheRoot = join(tmpdir(), `fresh-${process.pid}`)
rmSync(cacheRoot, { recursive: true, force: true })
mkdirSync(cacheRoot, { recursive: true })

try {
  console.log('\n[1] 全新缓存：解包后必须能读到内容')
  {
    let result
    let error
    const t0 = Date.now()
    try {
      result = readShellBundleFromInstaller(pending.installer, { cacheRoot })
    } catch (e) {
      error = e
    }
    const ms = Date.now() - t0

    check('没有抛错', error === undefined,
      error === undefined ? `${ms}ms` : String(error?.message ?? error))
    check('拿到了 text', typeof result?.text === 'string' && result.text.length > 1000,
      result?.text ? `${result.text.length} chars` : '(no text)')
    check('拿到了 entry', typeof result?.entry === 'string' && result.entry.length > 0)
    check('拿到了 sha256', /^[0-9a-f]{64}$/.test(String(result?.sha256 ?? '')))
    check('services 是对象',
      result?.services !== null && typeof result?.services === 'object')

    // 清理过之后，目录要么整个不在了，要么只剩可复用的缓存。
    // 关键的失败模式是「目录在、asar 没了、却以为成功」——上面已经排除了。
    const work = join(cacheRoot, 'extract-work')
    const asarStill = existsSync(join(work, 'app.asar'))
    const stampStill = existsSync(join(work, '.source'))
    console.log(`  残留: work=${existsSync(work)} asar=${asarStill} stamp=${stampStill}`)
    check('缓存标记与 asar 同存同灭',
      asarStill === stampStill, `asar=${asarStill} stamp=${stampStill}`)
  }

  console.log('\n[2] 第二次调用仍然成功（清理彻底时会重新解，有残留时走复用）')
  {
    const t0 = Date.now()
    let second
    let error
    try {
      second = readShellBundleFromInstaller(pending.installer, { cacheRoot })
    } catch (e) { error = e }
    const ms = Date.now() - t0

    check('第二次没有抛错', error === undefined,
      error === undefined ? `${ms}ms` : String(error?.message ?? error))
    check('第二次仍然拿到内容',
      typeof second?.text === 'string' && second.text.length > 1000)
  }

  console.log('\n[3] 来源标记必须绑定安装包身份（用 keepTemp 造出可复用的缓存）')
  {
    // The previous version only exercised this when cleanup had already failed to
    // delete the asar, so on a clean machine it silently fell back to grepping
    // the source. `keepTemp: true` forces the "extracted and still on disk"
    // state that the reuse logic actually has to handle.
    const keepRoot = join(cacheRoot, 'keep-case')
    mkdirSync(keepRoot, { recursive: true })

    const first = readShellBundleFromInstaller(pending.installer, { cacheRoot: keepRoot, keepTemp: true })
    const work = join(keepRoot, 'extract-work')
    const stamp = join(work, '.source')
    const asar = join(work, 'app.asar')

    check('keepTemp 保留了 app.asar', existsSync(asar))
    check('keepTemp 保留了 .source', existsSync(stamp))
    check('标记等于当前安装包的 cacheKey',
      existsSync(stamp) && readFileSync(stamp, 'utf8').trim() === cacheKeyOf(pending.installer))

    // A matching stamp must reuse the file rather than re-extract it. mtime is
    // the evidence: a re-extraction rewrites the file and moves it.
    const before = existsSync(asar) ? statSync(asar).mtimeMs : 0
    const second = readShellBundleFromInstaller(pending.installer, { cacheRoot: keepRoot, keepTemp: true })
    const after = existsSync(asar) ? statSync(asar).mtimeMs : 0
    check('同包第二次复用缓存（asar 未被重写）', before !== 0 && before === after,
      `${before} -> ${after}`)
    check('复用结果与首次一致', second.sha256 === first.sha256)

    // A stamp naming a different installer must force re-extraction.
    if (existsSync(stamp)) {
      writeFileSync(stamp, 'not-this-installer', 'utf8')
      const third = readShellBundleFromInstaller(pending.installer, { cacheRoot: keepRoot, keepTemp: true })
      check('身份不符时重新解包并成功',
        typeof third.text === 'string' && third.text.length > 1000)
      check('重新解包后标记被改回正确值',
        existsSync(stamp) && readFileSync(stamp, 'utf8').trim() === cacheKeyOf(pending.installer))
    } else {
      check('身份不符时重新解包并成功', false, '缺少 .source，无法验证')
    }
  }

  console.log('\n[4] 解包失败不留半成品')
  {
    const failRoot = join(cacheRoot, 'fail-case')
    mkdirSync(failRoot, { recursive: true })
    const bogus = join(failRoot, 'not-an-installer.exe')
    writeFileSync(bogus, 'this is not a NSIS archive', 'utf8')

    let threw = false
    try {
      readShellBundleFromInstaller(bogus, { cacheRoot: failRoot })
    } catch { threw = true }

    check('非安装包会抛错', threw)

    const work = join(failRoot, 'extract-work')
    const asar = join(work, 'app.asar')
    const stamp = join(work, '.source')
    check('没有留下 app.asar', !existsSync(asar))
    check('没有留下来源标记', !existsSync(stamp))
  }
} finally {
  try { rmSync(cacheRoot, { recursive: true, force: true }) } catch { /* best effort */ }
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
