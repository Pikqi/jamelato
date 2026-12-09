// Zatvori tab čiji URL odgovara filteru. Korišćenje: node cdp-close.mjs <port> <urlFilter>
const port = process.argv[2]
const filter = process.argv[3]
const list = await (await fetch(`http://localhost:${port}/json/list`)).json()
const page = list.find((t) => t.type === 'page' && new URL(t.url).pathname.startsWith(filter))
if (!page) {
  console.log('nema targeta za', filter)
  process.exit(0)
}
const r = await fetch(`http://localhost:${port}/json/close/${page.id}`)
console.log('close', page.url, '→', r.status)
