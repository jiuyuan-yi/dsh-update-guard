/**
 * Tier-1 tests: version ranges and the declared-range check.
 *
 * These run without any archive tool, which is the whole point: on a machine
 * with no 7-Zip the guard must still be able to say something true.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { parseVersion, compare, satisfies, normalizeWorkspaceRange } from '../lib/version.mjs'
import { checkDeclaredRanges, declaredRange } from '../lib/compat.mjs'

let failures = 0
function check (label, cond, detail = '') {
  console.log(`${cond ? '  PASS' : '  FAIL'}  ${label}${detail ? '  ' + detail : ''}`)
  if (!cond) failures++
}

console.log('\n[1] 解析与比较')
{
  // parseVersion now reports `partial` and keeps missing numbers as null: `1.2`
  // is a RANGE (`>=1.2.0-0 <1.3.0-0`), not the version 1.2.0, and collapsing the
  // two is how a partial form silently became an exact match.
  const p = parseVersion('0.2.1')
  check('普通版本', p?.major === 0 && p?.minor === 2 && p?.patch === 1 && p.partial === false)
  check('普通版本没有预发布', Array.isArray(p?.pre) && p.pre.length === 0)
  check('带预发布', parseVersion('0.2.1-rc.5')?.pre.join('.') === 'rc.5')
  check('非法版本返回 undefined', parseVersion('abc') === undefined)
  check('空串返回 undefined', parseVersion('') === undefined)
  check('两段式标记为 partial 且 minor 保留', parseVersion('1.2')?.partial === true && parseVersion('1.2')?.minor === 2)
  check('两段式 patch 为 null（不是 0）', parseVersion('1.2')?.patch === null)
  check('x 通配', parseVersion('1.x')?.minor === null)
  check('rc 低于正式版', compare(parseVersion('0.2.1-rc.5'), parseVersion('0.2.1')) === -1)
  check('rc.5 < rc.6', compare(parseVersion('0.2.1-rc.5'), parseVersion('0.2.1-rc.6')) === -1)
  check('0.2.1 > 0.2.0', compare(parseVersion('0.2.1'), parseVersion('0.2.0')) === 1)
}

console.log('\n[2] 范围匹配')
{
  check('* 全接受', satisfies('0.2.1-rc.5', '*') === true)
  check('精确匹配', satisfies('0.2.1', '0.2.1') === true)
  check('精确不匹配', satisfies('0.2.2', '0.2.1') === false)
  check('>= 且 <', satisfies('0.2.1-rc.5', '>=0.2.0-rc.1 <0.3.0-0') === true)
  check('超出上界', satisfies('0.3.0', '>=0.2.0-rc.1 <0.3.0-0') === false)
  check('低于下界', satisfies('0.1.9', '>=0.2.0-rc.1 <0.3.0-0') === false)
  check('^0.2.1 接受 0.2.9', satisfies('0.2.9', '^0.2.1') === true)
  check('^0.2.1 拒绝 0.3.0', satisfies('0.3.0', '^0.2.1') === false)
  check('~0.2.1 拒绝 0.3.0', satisfies('0.3.0', '~0.2.1') === false)
  check('~0.2.1 接受 0.2.5', satisfies('0.2.5', '~0.2.1') === true)
  check('|| 并集', satisfies('0.1.0', '<0.1.5 || >=0.2.0') === true)
  check('看不懂的范围返回 undefined', satisfies('0.2.1', 'banana') === undefined)
  check('^0.0.3 上限是 0.0.4', satisfies('0.0.4', '^0.0.3') === false)
  // npm semantics: the upper bound carries a `-0`, so a prerelease of the NEXT
  // version is outside the range. With a plain `0.3.0` bound, `0.3.0-rc.1`
  // compares below it and slips through — the exact case a project shipping only
  // rc builds hits on every minor bump.
  check('^0.2.3 拒绝下个版本的预发布', satisfies('0.3.0-rc.1', '^0.2.3') === false)
  check('~0.2.3 拒绝 0.3.0-rc.1', satisfies('0.3.0-rc.1', '~0.2.3') === false)
  check('^1.2.3 拒绝 2.0.0-rc.1', satisfies('2.0.0-rc.1', '^1.2.3') === false)
}

// The loader evaluates with `includePrerelease: true`
// (dsh-app-boot: semver.satisfies(v, range, { includePrerelease: true })), and
// the shipped runtime is itself a prerelease. Every expectation below was taken
// from the real semver that ships with DSH, not from a reading of the spec.
console.log('\n[2b] 预发布参与比较（对齐加载器的 includePrerelease）')
{
  check('>=0.2.0 接受 0.2.3-rc.5', satisfies('0.2.3-rc.5', '>=0.2.0') === true)
  check('>0.2.3 接受 0.2.4-rc.1', satisfies('0.2.4-rc.1', '>0.2.3') === true)
  check('^1.0.0 仍拒绝 1.0.0-rc.1', satisfies('1.0.0-rc.1', '^1.0.0') === false)
  check('当前运行时 0.2.2-rc.5 落在 >=0.2.2-rc.3 <0.3.0 内',
    satisfies('0.2.2-rc.5', '>=0.2.2-rc.3 <0.3.0') === true)
}

console.log('\n[2c] 部分版本（1 / 1.2 / 1.x / 0.2.x）')
{
  check('1.2 接受 1.2.0', satisfies('1.2.0', '1.2') === true)
  check('1.2 接受 1.2.9', satisfies('1.2.9', '1.2') === true)
  check('1.2 拒绝 1.3.0', satisfies('1.3.0', '1.2') === false)
  check('1.2 接受 1.2.0-rc', satisfies('1.2.0-rc.1', '1.2') === true)
  check('1.2 拒绝 1.3.0-0', satisfies('1.3.0-0', '1.2') === false)
  check('1 覆盖整条 1.x', satisfies('1.9.9', '1') === true && satisfies('2.0.0', '1') === false)
  check('1 接受 1.0.0-0', satisfies('1.0.0-0', '1') === true)
  check('0.2.x 只覆盖 0.2 线', satisfies('0.2.5', '0.2.x') === true && satisfies('0.3.0', '0.2.x') === false)
  check('^0.2 等价于 0.2 线', satisfies('0.2.5', '^0.2') === true && satisfies('0.3.0', '^0.2') === false)
  check('^0 覆盖 0.x', satisfies('0.3.0', '^0') === true && satisfies('1.0.0', '^0') === false)
  check('^0.0 只覆盖 0.0 线', satisfies('0.0.4', '^0.0') === true && satisfies('0.1.0', '^0.0') === false)
  check('~1 等价于 1.x', satisfies('1.9.9', '~1') === true && satisfies('2.0.0', '~1') === false)
  check('>1.2 从 1.3.0-0 起算', satisfies('1.3.0-0', '>1.2') === true && satisfies('1.2.9', '>1.2') === false)
  check('>=1.2 从 1.2.0-0 起算', satisfies('1.2.0-0', '>=1.2') === true)
  check('<=1.2 含整条 1.2', satisfies('1.2.9', '<=1.2') === true && satisfies('1.3.0', '<=1.2') === false)
  check('<1.2 不含 1.2.0', satisfies('1.2.0', '<1.2') === false && satisfies('1.1.9', '<1.2') === true)
}

console.log('\n[2d] workspace: 协议')
{
  check('peer 的 workspace:* 视为满足', normalizeWorkspaceRange('workspace:*') === true)
  check('peer 的 workspace:^ 视为满足', normalizeWorkspaceRange('workspace:^') === true)
  check('engines 的 workspace:* 不算版本范围', normalizeWorkspaceRange('workspace:*') === true)
  check('普通范围原样返回', normalizeWorkspaceRange('>=1.0.0') === '>=1.0.0')
  check('workspace:1.2.3 不可解析', normalizeWorkspaceRange('workspace:1.2.3') === false)
}

console.log('\n[3] 声明字段优先级')
{
  check('engines.dsh 优先', declaredRange({ engines: { dsh: '>=0.2.0' }, peerDependencies: { '@deepseek-ai/dsh': '>=0.1.0' } })?.field === 'engines.dsh')
  check('退化到 peerDependencies', declaredRange({ peerDependencies: { '@deepseek-ai/dsh': '>=0.2.0' } })?.field === 'peerDependencies')
  check('都没有则 undefined', declaredRange({}) === undefined)
}

console.log('\n[4] 扫描 profile')
{
  const dir = join(tmpdir(), `guard-compat-${process.pid}`)
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  try {
    const mk = (name, manifest) => {
      const d = join(dir, 'node_modules', ...name.split('/'))
      mkdirSync(d, { recursive: true })
      writeFileSync(join(d, 'package.json'), JSON.stringify(manifest))
    }
    mk('fits', { name: 'fits', peerDependencies: { '@deepseek-ai/dsh': '>=0.2.0-rc.1 <0.3.0-0' } })
    mk('too-new', { name: 'too-new', engines: { dsh: '>=0.3.0' } })
    mk('silent', { name: 'silent' })
    mk('weird', { name: 'weird', peerDependencies: { '@deepseek-ai/dsh': 'whatever' } })
    writeFileSync(join(dir, 'outside.json'), JSON.stringify({ name: 'outside', peerDependencies: { '@deepseek-ai/dsh': '<0.1.0' } }))
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'fits', 'too-new', 'silent', 'weird', '../outside', 7] } },
    }))

    const r = checkDeclaredRanges(dir, '0.2.1-rc.5')
    check('检查了 3 个声明过的', r.checked === 3, String(r.checked))
    check('未声明被单列', r.undeclared.includes('silent'), r.undeclared.join(','))
    check('版本不匹配被抓', r.findings.some(f => f.plugin === 'too-new' && f.kind === 'range-mismatch'))
    check('匹配的不报', !r.findings.some(f => f.plugin === 'fits'))
    check('看不懂的范围单列', r.findings.some(f => f.plugin === 'weird' && f.kind === 'unknown-range'))
    check('路径穿越 bundle 被拒绝', r.findings.some(f => f.plugin === '../outside' && f.kind === 'invalid-package-name'))
    check('非字符串 bundle 被拒绝', r.findings.some(f => f.plugin === '7' && f.kind === 'invalid-package-name'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

console.log('\n[5] 预发布：只降级"真的是预发布语义"的那一种')
{
  const dir = join(tmpdir(), `guard-pre-${process.pid}`)
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  try {
    const mk = (name, range) => {
      const d = join(dir, 'node_modules', name)
      mkdirSync(d, { recursive: true })
      writeFileSync(join(d, 'package.json'), JSON.stringify({ name, peerDependencies: { '@deepseek-ai/dsh': range } }))
    }
    // Formal 0.2.3 satisfies ^0.2.3, only the prerelease tag fails -> ambiguous.
    mk('caret', '^0.2.3')
    // Formal 0.2.3 does not satisfy >=0.3.0 either -> a real mismatch.
    mk('floor', '>=0.3.0')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: ['caret', 'floor'] } } }))

    const r = checkDeclaredRanges(dir, '0.2.3-rc.5')
    check('caret 记为预发布歧义',
      r.findings.some(f => f.plugin === 'caret' && f.kind === 'prerelease-ambiguous'),
      JSON.stringify(r.findings.map(f => f.plugin + ':' + f.kind)))
    check('floor 仍是真不匹配',
      r.findings.some(f => f.plugin === 'floor' && f.kind === 'range-mismatch'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

console.log('\n[6] 加载器的三条规则：engines 独占、多 peer、workspace')
{
  const dir = join(tmpdir(), `guard-rules-${process.pid}`)
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  try {
    const mk = (name, manifest) => {
      const d = join(dir, 'node_modules', name)
      mkdirSync(d, { recursive: true })
      writeFileSync(join(d, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...manifest }))
    }
    // Rule 1: engines.dsh decides alone. The peer would accept 0.2.5; the engine
    // rejects it. If both were consulted this would report nothing.
    mk('engine-wins', { engines: { dsh: '>=0.3.0' }, peerDependencies: { '@deepseek-ai/dsh': '*' } })
    // Rule 1, other direction: the engine accepts, the peer would not.
    mk('engine-only', { engines: { dsh: '>=0.2.0' }, peerDependencies: { '@deepseek-ai/dsh': '>=9.0.0' } })
    // Rule 2: every @deepseek-ai/dsh-* peer participates, not just the base.
    mk('sub-peer-fails', { peerDependencies: { '@deepseek-ai/dsh': '*', '@deepseek-ai/dsh-web': '>=9.0.0' } })
    mk('sub-peer-fits', { peerDependencies: { '@deepseek-ai/dsh': '*', '@deepseek-ai/dsh-web': '>=0.1.0' } })
    // Rule 3: workspace: as a peer means "whatever the runtime is".
    mk('ws-peer', { peerDependencies: { '@deepseek-ai/dsh': 'workspace:*' } })
    // Rule 3, engines side: a workspace: range there is unmet.
    mk('ws-engine', { engines: { dsh: 'workspace:^' } })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      dsh: { profile: { bundles: ['engine-wins', 'engine-only', 'sub-peer-fails', 'sub-peer-fits', 'ws-peer', 'ws-engine'] } },
    }))

    const r = checkDeclaredRanges(dir, '0.2.5')
    const kindOf = (name) => r.findings.find(f => f.plugin === name)?.kind ?? 'ok'

    check('engines 独占：peer 通过也不救', kindOf('engine-wins') === 'range-mismatch', kindOf('engine-wins'))
    check('engines 独占：peer 不通过也不罚', kindOf('engine-only') === 'ok', kindOf('engine-only'))
    check('子包 peer 也算：>=9.0.0 被抓', kindOf('sub-peer-fails') === 'range-mismatch', kindOf('sub-peer-fails'))
    check('子包 peer 满足时不报', kindOf('sub-peer-fits') === 'ok', kindOf('sub-peer-fits'))
    check('peer 的 workspace:* 放行', kindOf('ws-peer') === 'ok', kindOf('ws-peer'))
    check('engines 的 workspace: 判为不满足', kindOf('ws-engine') === 'range-mismatch', kindOf('ws-engine'))
    check('六个都算已声明', r.checked === 6, String(r.checked))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

console.log('')
console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
