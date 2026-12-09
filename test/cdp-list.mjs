// Izlistaj sve CDP page targete na datom portu i evaluiraj location.href na svakom.
const port = process.argv[2]
const list = await (await fetch(`http://localhost:${port}/json/list`)).json()
const pages = list.filter((t) => t.type === 'page')
console.log('page targeti:', pages.map((t) => t.url))
for (const t of pages) {
  await new Promise((resolve) => {
    let done = false
    const ws = new WebSocket(t.webSocketDebuggerUrl)
    const finish = (label) => {
      if (done) return
      done = true
      console.log(`  ${t.url} --> ${label}`)
      try {
        ws.close()
      } catch {}
      resolve()
    }
    ws.onopen = () =>
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'location.href + " | " + typeof window.__elato', returnByValue: true } }))
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data))
      if (m.id === 1) finish(m.result?.result?.value ?? JSON.stringify(m))
    }
    ws.onerror = () => finish('WS ERROR')
    setTimeout(() => finish('TIMEOUT'), 3000)
  })
}
