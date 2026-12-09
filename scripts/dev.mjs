// Signaling (src/server/signaling.ts, port 3001) + Vite dev server, both
// prefixed in the log. Ctrl-C stops both.
import { spawn } from 'node:child_process'

const procs = []
function run(prefix, args) {
  const p = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  const tag = (s) => (stream) =>
    stream.on('data', (d) => s.write(`[${prefix}] ${d}`.replace(/\n(?=.)/g, `\n[${prefix}] `)))
  tag(process.stdout)(p.stdout)
  tag(process.stderr)(p.stderr)
  p.on('exit', (code) => {
    console.log(`[${prefix}] exited (${code}) — stopping the others`)
    procs.forEach((q) => q !== p && q.kill('SIGINT'))
    process.exit(code ?? 0)
  })
  procs.push(p)
  return p
}

// Node signaling + Vite; Vite needs --host so phones on the WiFi can
// reach :5173. Extra CLI arguments are passed through to Vite.
run('sig', ['--experimental-strip-types', 'src/server/signaling.ts'])
run('vite', ['node_modules/vite/bin/vite.js', '--host', ...process.argv.slice(2)])

process.on('SIGINT', () => {
  procs.forEach((p) => p.kill('SIGINT'))
  process.exit(0)
})
