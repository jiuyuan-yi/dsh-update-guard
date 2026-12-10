/**
 * `check --remote` output.
 *
 * This exists because the remote report was the one path with no test, and it
 * shipped two silently-empty fields for several releases: a count read from
 * `tier1.declared` (the field is `checked`) always printed 0, and a per-row
 * explanation read from `f.reason` (the field is `detail`) always printed
 * nothing. Neither crashed, and both looked like a clean result.
 */
import { renderRemoteReport } from '../lib/remote-report.mjs'

let failures = 0
function check (label, cond, detail = '') {
  console.log(`${cond ? '  PASS' : '  FAIL'}  ${label}${detail ? '  ' + detail : ''}`)
  if (!cond) failures++
}

const join = (lines) => lines.join('\n')

console.log('\n[1] 已是最新时不渲染检查段')
{
  const lines = renderRemoteReport({
    channel: 'nightly',
    installed: '0.2.2-rc.5',
    available: '0.2.2-rc.5',
    distance: { kind: 'same', label: 'same version' },
    upToDate: true,
    installer: { size: 300000000 },
    tier1: null,
  }, 'C:/x/bin/guard.mjs')
  const text = join(lines)
  check('说已是最新', text.includes('已是最新'))
  check('不出现声明范围段', !text.includes('声明范围检查'))
  check('不出现 check 提示', !text.includes('下载完成后运行'))
}

console.log('\n[2] 声明计数读的是 checked，不是不存在的 declared')
{
  const lines = renderRemoteReport({
    channel: 'nightly',
    installed: '0.2.2-rc.5',
    available: '0.3.0',
    distance: { kind: 'minor', label: '0.2 → 0.3' },
    upToDate: false,
    installer: { size: 300000000, releaseDate: '2026-12-01T00:00:00.000Z' },
    tier1: { checked: 4, undeclared: [], findings: [] },
  }, 'C:/x/bin/guard.mjs')
  const text = join(lines)
  check('声明数量是 4，不是 0', text.includes('声明了支持范围的插件: 4 个'), text.includes('声明了支持范围的插件: 0 个') ? '仍然打印 0' : '')
  check('给出跨度', text.includes('0.2 → 0.3'))
  check('给出大小（四舍五入到 MB）', text.includes('大小     : 286 MB'), (lines.find(l => l.includes('大小')) ?? ''))
  check('无命中时给出明确结论', text.includes('没有插件会被这个版本排除'))
}

console.log('\n[3] 每行解释读的是 detail，不是不存在的 reason')
{
  const lines = renderRemoteReport({
    channel: 'nightly',
    installed: '0.2.2-rc.5',
    available: '0.3.0',
    distance: { kind: 'minor', label: '0.2 → 0.3' },
    upToDate: false,
    installer: { size: 1 },
    tier1: {
      checked: 1,
      undeclared: [],
      findings: [{
        plugin: 'dsh-ops',
        kind: 'range-mismatch',
        range: '>=0.2.2-rc.1 <0.2.3-0',
        detail: '声明支持 >=0.2.2-rc.1 <0.2.3-0，实际要装 0.3.0',
      }],
    },
  }, 'C:/x/bin/guard.mjs')
  const row = lines.find(l => l.includes('dsh-ops')) ?? ''
  check('行里带插件名', row.includes('dsh-ops'))
  check('行里带范围', row.includes('>=0.2.2-rc.1'))
  check('行里带解释文字（detail）', row.includes('实际要装 0.3.0'), row)
}

console.log('\n[4] 没声明范围的插件要被点名，不能算通过')
{
  const lines = renderRemoteReport({
    channel: 'nightly',
    installed: '1.0.0',
    available: '1.1.0',
    distance: { kind: 'minor', label: '1.0 → 1.1' },
    upToDate: false,
    installer: { size: 1 },
    tier1: { checked: 0, undeclared: ['dsh-pet', 'dshmarket'], findings: [] },
  }, 'C:/x/bin/guard.mjs')
  const text = join(lines)
  check('点出没声明的数量', text.includes('2 个没有声明范围'))
  check('列出名字', text.includes('dsh-pet') && text.includes('dshmarket'))
}

console.log('\n[5] 坏/缺字段不抛')
{
  let threw
  let lines
  try {
    lines = renderRemoteReport({
      channel: 'nightly',
      installed: '1.0.0',
      available: '1.1.0',
      distance: { kind: 'minor', label: 'x' },
      upToDate: false,
      tier1: { findings: [{ plugin: 'p', kind: 'unknown-range' }] },
    })
  } catch (e) { threw = e }
  check('没有抛错', threw === undefined, String(threw?.message ?? ''))
  check('缺 checked 时按 0 处理', join(lines ?? []).includes('声明了支持范围的插件: 0 个'))
  check('缺 detail 时回退到 kind', join(lines ?? []).includes('unknown-range'))
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
