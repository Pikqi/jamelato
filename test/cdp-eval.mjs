// CDP mini-klijent: izvrši izraz na datom targetu i ispiši JSON rezultat.
// Korišćenje: node cdp-eval.mjs <debugPort> <jsExpression>
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const port = process.argv[2]
const expr = process.argv[3]

const list = await (await fetch(`http://localhost:${port}/json/list`)).json()
const page = list.find((t) => t.type === 'page' && !t.url.startsWith('chrome'))
if (!page) {
  console.log(JSON.stringify({ err: 'nema page targeta', targets: list.map((t) => t.url) }))
  process.exit(0)
}
const cdp = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((r) => (cdp.onopen = r))
cdp.onmessage = (e) => {
  const m = JSON.parse(String(e.data))
  if (m.id === 1) {
    console.log(JSON.stringify(m.result?.result?.value ?? m, null, 0))
    process.exit(0)
  }
}
cdp.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true } }))
setTimeout(() => {
  console.log(JSON.stringify({ err: 'timeout' }))
  process.exit(1)
}, 5000)
