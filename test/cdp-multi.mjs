// Multi-eval: sveža CDP veza po strani (bez Runtime.enable — videti
// napomenu u cdp-list.mjs), evaluira izraz na svakom page targetu.
// Korišćenje: node cdp-multi.mjs <port> <izraz>
const port = process.argv[2]
const expr = process.argv[3]
const list = await (await fetch(`http://localhost:${port}/json/list`)).json()
for (const t of list.filter((x) => x.type === 'page' && !x.url.startsWith('chrome'))) {
  await new Promise((resolve) => {
    let done = false
    const ws = new WebSocket(t.webSocketDebuggerUrl)
    ws.onopen = () =>
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true } }))
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data))
      if (m.id === 1) {
        done = true
        console.log(t.url.slice(0, 90))
        console.log('  →', m.result?.result?.value ?? m.result?.exception?.description ?? JSON.stringify(m.result))
        ws.close()
        resolve()
      }
    }
    setTimeout(() => {
      if (!done) {
        console.log(t.url.slice(0, 90), '→ TIMEOUT')
        resolve()
      }
    }, 4000)
  })
}
