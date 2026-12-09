// WebRTC grana: signalizacija (signaling.ts, port 3001) + Vite dev server,
// obe sa prefixom u logu. Kraj = Ctrl-C gasi oba.
import { spawn } from 'node:child_process'

const procs = []
function run(prefix, args) {
  const p = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  const tag = (s) => (stream) =>
    stream.on('data', (d) => s.write(`[${prefix}] ${d}`.replace(/\n(?=.)/g, `\n[${prefix}] `)))
  tag(process.stdout)(p.stdout)
  tag(process.stderr)(p.stderr)
  p.on('exit', (code) => {
    console.log(`[${prefix}] izašao (${code}) — gasim ostale`)
    procs.forEach((q) => q !== p && q.kill('SIGINT'))
    process.exit(code ?? 0)
  })
  procs.push(p)
  return p
}

// node signalizacija (signaling.ts) + Vite; Vite mora --host da telefoni
// sa WiFi-a dohvate :5173. Višak CLI argumenata se prosleđuje Vite-u.
run('sig', ['--experimental-strip-types', 'signaling.ts'])
run('vite', ['node_modules/vite/bin/vite.js', '--host', ...process.argv.slice(2)])

process.on('SIGINT', () => {
  procs.forEach((p) => p.kill('SIGINT'))
  process.exit(0)
})
