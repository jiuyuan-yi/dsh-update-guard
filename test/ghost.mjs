import { writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { detectGhost } from '../lib/ghost.mjs'

let failures = 0
function check (label, condition, detail = '') {
  console.log(`  ${condition ? 'PASS' : 'FAIL'}  ${label}${detail ? '  ' + detail : ''}`)
  if (!condition) failures++
}

try {
  console.log('\n[1] 路径不可读')
  const missing = detectGhost('Z:/definitely/not/here/app.asar')
  check('返回 unknown', missing.status === 'unknown', missing.status)
  check('原因是 stat 失败', /cannot stat/.test(missing.reason), missing.reason.slice(0, 40))
  check('asarMtime 为 null', missing.asarMtime === null)
  check('进程列表为空数组', Array.isArray(missing.processes) && missing.processes.length === 0)

  // A readable archive does not have to be a real one: detectGhost reads its
  // mtime and compares it with process start times. Pinning this test to one
  // machine's `D:/deep/resources/app.asar` made it fail on every other machine —
  // including every CI runner — for a reason that has nothing to do with ghost
  // detection.
  console.log('\n[2] 可读归档（临时文件）')
  const fake = join(tmpdir(), `ghost-${process.pid}-${Date.now()}.asar`)
  writeFileSync(fake, 'not really an asar')
  try {
    const real = detectGhost(fake)
    check('状态在三值之内', ['ghost', 'clean', 'unknown'].includes(real.status), real.status)
    check('asarMtime 可解析为日期', real.asarMtime !== null && !Number.isNaN(new Date(real.asarMtime).getTime()), String(real.asarMtime))
    check('reason 非空', typeof real.reason === 'string' && real.reason.length > 0)
    check('processes 是数组', Array.isArray(real.processes))
    if (real.processes.length > 0) {
      console.log('\n[3] 进程条目结构')
      const p = real.processes[0]
      check('含 id', 'id' in p, JSON.stringify(p.id))
      check('含 name', 'name' in p, String(p.name))
      check('含 start', 'start' in p, String(p.start))
      check('start 可解析为日期', p.start !== null && !Number.isNaN(new Date(p.start).getTime()))
      check('所有条目字段已归一化', real.processes.every(x => 'id' in x && 'name' in x && 'start' in x))
    } else {
      console.log('\n[3] 无运行进程（跳过结构检查）')
    }

    console.log('\n[4] 状态与说明自洽')
    if (real.status === 'clean') check('clean 时说明提到 started after', /started after/.test(real.reason), real.reason.slice(0, 40))
    if (real.status === 'ghost') check('ghost 时说明提到 previous build', /previous build/.test(real.reason))
    if (real.status === 'unknown') check('unknown 时说明给出原因', real.reason.length > 0)

    // Only when the fixture is older than every running process can the answer be
    // "clean"; otherwise the archive is newer than the host and the honest answer
    // is "ghost". Both are valid, so assert the invariant that ties them together:
    // a decided answer must agree with the timestamps it was derived from.
    if (real.status !== 'unknown') {
      const asarAt = new Date(real.asarMtime).getTime()
      const anyStale = real.processes.some(x => x.start && new Date(x.start).getTime() < asarAt)
      check('判定与时间戳一致', (real.status === 'ghost') === anyStale,
        `status=${real.status} anyStale=${anyStale}`)
    }
  } finally {
    rmSync(fake, { force: true })
  }

  // Directory-mode install (unpacked resources/app/, no asar). On this machine
  // that is the only shape that exists, and it used to report "cannot stat a file
  // that was never there" — an unknown that looked like a failure of the check
  // rather than a different layout.
  console.log('\n[5] 目录形态：没有 asar 时用 app/ 树的时间戳')
  const dirRoot = join(tmpdir(), `ghost-dir-${process.pid}-${Date.now()}`)
  const appDir = join(dirRoot, 'resources', 'app')
  mkdirSync(appDir, { recursive: true })
  try {
    writeFileSync(join(appDir, 'package.json'), '{"name":"x","version":"0.0.1"}')
    mkdirSync(join(appDir, 'lib'), { recursive: true })
    writeFileSync(join(appDir, 'lib', 'index.js'), 'export default 1')

    const r = detectGhost(join(dirRoot, 'resources', 'app.asar'))
    check('不再报 cannot stat', !/cannot stat/.test(r.reason), r.reason.slice(0, 50))
    if (r.status === 'unknown') {
      // No host process visible to this account: the honest answer, and it must
      // say so rather than blame a missing archive.
      check('unknown 的原因是没有运行中的宿主', /no running host/.test(r.reason), r.reason.slice(0, 60))
      check('仍然给出了时间戳', r.asarMtime !== null)
    } else {
      check('说明里指出看的是 app/ 树', /unpacked app\/ tree/.test(r.reason), r.reason.slice(0, 70))
    }

    // An empty app/ tree is genuinely unknowable: do not invent a timestamp.
    const emptyRoot = join(tmpdir(), `ghost-empty-${process.pid}-${Date.now()}`)
    mkdirSync(join(emptyRoot, 'resources', 'app'), { recursive: true })
    try {
      const e = detectGhost(join(emptyRoot, 'resources', 'app.asar'))
      check('空 app/ 树仍报 cannot stat', e.status === 'unknown' && /cannot stat/.test(e.reason), e.reason.slice(0, 50))
    } finally {
      rmSync(emptyRoot, { recursive: true, force: true })
    }
  } finally {
    rmSync(dirRoot, { recursive: true, force: true })
  }
} catch (error) {
  console.log(`\n  FAIL  未捕获异常: ${error?.message ?? error}`)
  failures++
}

console.log(`\n${failures === 0 ? 'ALL PASS' : failures + ' FAILURES'}`)
process.exit(failures === 0 ? 0 : 1)
