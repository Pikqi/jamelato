// Runs the e2e suites sequentially (they share default ports) and prints a
// per-suite summary of checks passed. Pass suite names to run a subset:
//   node scripts/e2e-all.mjs e2e-sig e2e-rtc
// Chromium comes from CHROME, then the system chromium on the PATH, then
// the nix store. SIG_PORT/HTTP_PORT/CDP_BASE pass through to shift
// all ports off the defaults when another agent/worktree is running.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'

const ALL = ['e2e-sig', 'e2e-rtc', 'e2e-drums', 'e2e-bass', 'e2e-shaker', 'e2e-pedal', 'e2e-prod']
const requested = process.argv.slice(2).map((a) => a.replace(/^test\//, '').replace(/\.mjs$/, ''))
const suites = requested.length ? requested : ALL
for (const s of suites) {
  if (!ALL.includes(s)) {
    console.log(`unknown suite "${s}" — known: ${ALL.join(', ')}`)
    process.exit(1)
  }
}

function findChrome() {
  if (process.env.CHROME) return process.env.CHROME
  // system chromium first — installed globally in this environment
  if (spawnSync('chromium', ['--version'], { stdio: 'ignore' }).status === 0) return 'chromium'
  try {
    // store name: <32-char hash>-chromium-<version> — skips -unwrapped and
    // -sandbox packages; verified by the binary actually being there
    const hits = readdirSync('/nix/store')
      .filter((d) => /^.{32}-chromium-[\d.]+$/.test(d))
      .sort()
    for (const d of hits) {
      const bin = `/nix/store/${d}/bin/chromium`
      if (existsSync(bin)) return bin
    }
  } catch {}
  return 'chromium' // fall back to PATH — the suites fail loudly if missing
}
const CHROME = findChrome()

function run(label, cmd, env = {}) {
  console.log(`\n=== ${label} ===`)
  const r = spawnSync(cmd[0], cmd.slice(1), {
    stdio: 'inherit',
    env: { ...process.env, CHROME, ...env },
  })
  return r.status === 0
}

// Runs one suite, echoing its output and returning the check counts parsed
// from its PASS/FAIL lines.
function runSuite(name) {
  console.log(`\n=== ${name} ===`)
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [`test/${name}.mjs`], { env: { ...process.env, CHROME } })
    let out = ''
    const emit = (d) => {
      out += d
      process.stdout.write(d)
    }
    child.stdout.on('data', emit)
    child.stderr.on('data', emit)
    child.on('close', (code) => {
      const total = out.match(/^PASS (\d+)\/\d+/m)
      resolve({
        name,
        ok: code === 0,
        passed: total ? Number(total[1]) : (out.match(/^PASS /gm) ?? []).length,
        failed: (out.match(/^FAIL /gm) ?? []).length,
      })
    })
  })
}

const failed = []
const results = []
if (suites.includes('e2e-prod')) {
  console.log('\n=== pnpm build (dist/ for e2e-prod) ===')
  const r = spawnSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build'], { stdio: 'inherit' })
  if (r.status !== 0) failed.push('build')
}
for (const s of suites) {
  const r = await runSuite(s)
  results.push(r)
  if (!r.ok) failed.push(s)
}

console.log('\n=== summary ===')
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(12)} ${r.passed} checks passed${r.failed ? `, ${r.failed} failed` : ''}`)
}
const totalChecks = results.reduce((n, r) => n + r.passed, 0)
const suitesFailed = failed.filter((f) => f !== 'build').length
console.log(`\n${failed.length === 0 ? 'ALL PASS' : `FAILED: ${failed.join(', ')}`} (${suites.length - suitesFailed}/${suites.length} suites, ${totalChecks} checks)`)
process.exit(failed.length === 0 ? 0 : 1)
