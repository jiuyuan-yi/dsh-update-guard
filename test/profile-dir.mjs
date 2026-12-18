/**
 * Which profile directory the guard reads when none is passed in.
 *
 * The loader boots profiles from `$DSH_HOME/profiles/<name>`. A host that sets
 * DSH_HOME and also redirects the user home (a portable install, for example)
 * keeps its live profile there, not under `~/.dsh`; reading the home copy would
 * analyse a profile that is not running.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let failures = 0
function check (label, cond, detail = '') {
  console.log(`${cond ? '  PASS' : '  FAIL'}  ${label}${detail ? '  ' + detail : ''}`)
  if (!cond) failures++
}

const runUrl = new URL('../lib/run.mjs', import.meta.url).href
const work = mkdtempSync(join(tmpdir(), 'ug-profile-dir-'))
const home = join(work, 'home')
const legacy = join(home, '.dsh', 'profiles', 'desktop')
const dshHome = join(work, 'dsh-home')
const active = join(dshHome, 'profiles', 'desktop')
const explicit = join(work, 'explicit')
for (const dir of [legacy, active, explicit]) mkdirSync(dir, { recursive: true })

// homedir() is read once per process, so each case runs in its own.
function resolveWith (env) {
  const script = `import { defaultProfileDir } from ${JSON.stringify(runUrl)}; console.log(defaultProfileDir())`
  return execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home, DSH_PROFILE: 'desktop', DSH_PROFILE_DIR: '', DSH_HOME: '', ...env },
  }).trim()
}

try {
  console.log('\n[1] DSH_HOME 下的 profile 优先于用户目录')
  {
    const got = resolveWith({ DSH_HOME: dshHome })
    check('读 $DSH_HOME/profiles/desktop', got === active, got)
  }

  console.log('\n[2] 显式 DSH_PROFILE_DIR 仍然优先')
  {
    const got = resolveWith({ DSH_HOME: dshHome, DSH_PROFILE_DIR: explicit })
    check('读 DSH_PROFILE_DIR', got === explicit, got)
  }

  console.log('\n[3] DSH_HOME 下没有该 profile 时退回用户目录')
  {
    const missing = resolveWith({ DSH_HOME: join(work, 'absent') })
    check('DSH_HOME 下不存在：读 ~/.dsh', missing === legacy, missing)
    const unset = resolveWith({})
    check('未设 DSH_HOME：读 ~/.dsh', unset === legacy, unset)
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}

console.log('')
console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
