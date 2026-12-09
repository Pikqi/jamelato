// CDP mini-klijent za ručno proveravanje stranica na desktopu.
// Korišćenje:
//   node cdp.mjs <port> <urlFilter> js:<izraz>          → eval na tom page-u
//   node cdp.mjs <port> <urlFilter> touch:<x>,<y>      → touchStart+End
//   node cdp.mjs <port> <urlFilter> touchdown:<x>,<y>  → touchStart
//   node cdp.mjs <port> <urlFilter> touchmove:<x>,<y>  → touchMove
//   node cdp.mjs <port> <urlFilter> touchup            → touchEnd
const port = process.argv[2]
const urlFilter = process.argv[3]
const [cmd, arg] = [process.argv[4]?.split(':')[0], process.argv[4]?.slice(process.argv[4].indexOf(':') + 1)]

const list = await (await fetch(`http://localhost:${port}/json/list`)).json()
const page = list.find((t) => {
  if (t.type !== 'page') return false
  try {
    return new URL(t.url).pathname.startsWith(urlFilter)
  } catch {
    return false
  }
})
if (!page) {
  console.log(JSON.stringify({ err: 'nema targeta za filter', urls: list.filter((t) => t.type === 'page').map((t) => t.url) }))
  process.exit(0)
}

const cdp = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((r) => (cdp.onopen = r))
let done = false
let nextId = 1
const send = (method, params = {}) => {
  const id = nextId++
  const final = id === 2 // druga komanda je ona koja donosi rezultat
  cdp.send(JSON.stringify({ id, method, params }))
  if (final) {
    setTimeout(() => {
      if (!done) {
        console.log(JSON.stringify({ err: 'timeout', cmd }))
        process.exit(1)
      }
    }, 5000)
  }
  return id
}
cdp.onmessage = (e) => {
  const m = JSON.parse(String(e.data))
  if (m.id === 2) {
    done = true
    if (cmd === 'js') console.log(JSON.stringify(m.result?.result?.value ?? m.result ?? m))
    else console.log(JSON.stringify({ ok: !m.error }))
    setTimeout(() => process.exit(0), cmd === 'touch' ? 800 : 50)
  }
}
send('Runtime.enable')

if (cmd === 'js') {
  send('Runtime.evaluate', { expression: arg, returnByValue: true })
} else {
  const [x, y] = arg ? arg.split(',').map(Number) : [0, 0]
  if (cmd === 'touch' || cmd === 'touchdown') {
    setTimeout(() => send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] }), 200)
    if (cmd === 'touch') {
      setTimeout(() => send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }), 500)
    }
  } else if (cmd === 'touchmove') {
    send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] })
  } else if (cmd === 'touchup') {
    send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  }
}
