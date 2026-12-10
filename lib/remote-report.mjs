/**
 * Rendering for `check --remote`, kept out of the CLI so it can be tested.
 *
 * The CLI is a top-level script: importing `bin/guard.mjs` runs it. That made
 * the remote report the one output path with no coverage at all, and it is how
 * two wrong field names survived several releases — `tier1.declared` (the real
 * field is `checked`) printed "0 plugins declared a range" for every profile,
 * and `finding.reason` (the real field is `detail`) printed an empty tail on
 * every row. Both were silently plausible, which is exactly why nobody noticed.
 *
 * Nothing here reads the filesystem or the network: it takes the body the CLI
 * already assembled and returns lines.
 */

const formatMb = (size) => (typeof size === 'number' && Number.isFinite(size)
  ? Math.round(size / 1024 / 1024) + ' MB'
  : '(未知)')

/**
 * @param {object} body - the same object `check --remote --json` emits
 * @returns {string[]} lines to print, without a trailing newline
 */
export function renderRemoteReport (body, guardBinPath) {
  const lines = []
  const push = (s = '') => lines.push(s)

  push('')
  push('=== 线上版本 ===')
  push('')
  push(`渠道     : ${body.channel}`)
  push(`已装     : ${body.installed}`)
  push(`线上     : ${body.available}`)
  push(`跨度     : ${body.distance.label}（${body.distance.kind}）`)
  push(`大小     : ${formatMb(body.installer?.size)}`)
  if (body.installer?.releaseDate) push(`发布     : ${body.installer.releaseDate}`)
  push('')

  if (body.upToDate) {
    push('已是最新，没有可比的东西。')
    push('')
    return lines
  }

  const tier1 = body.tier1 ?? {}
  const checked = tier1.checked ?? 0
  const undeclared = Array.isArray(tier1.undeclared) ? tier1.undeclared : []
  const findings = Array.isArray(tier1.findings) ? tier1.findings : []

  push('--- 声明范围检查（不需要下载） ---')
  push('')
  push(`声明了支持范围的插件: ${checked} 个`)
  push(`没声明（不受版本约束）: ${undeclared.length} 个`)

  if (findings.length === 0) {
    push('')
    push('声明范围里没有插件会被这个版本排除。')
  } else {
    push('')
    push(`以下 ${findings.length} 个插件的声明范围不覆盖 ${body.available}：`)
    for (const f of findings) push(`  · ${f.plugin}  ${f.range ?? ''}  ${f.detail ?? f.kind ?? ''}`)
  }

  // A plugin with no declared range is not "compatible" — the loader will mount
  // it and nothing was compared. Saying so is the difference between this
  // command being a check and being a formality.
  if (undeclared.length > 0) {
    push('')
    push(`以下 ${undeclared.length} 个没有声明范围，这一层查不到它们：`)
    push('  ' + undeclared.join(', '))
  }

  push('')
  push('注意：这只是版本声明层。插件到底会不会坏，要等安装包下载完做接口面比对。')
  if (guardBinPath) push(`下载完成后运行：node "${guardBinPath}" check`)
  push('')
  return lines
}
