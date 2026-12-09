import { defineConfig } from 'vite'

// Dev: vite servira stranice na :5173 i proksira /sig na signalizacioni
// server (port 3001). Prod: `vite build` pravi dist/, koji signaling.ts
// servira sam na :3001 (statika + signalizacija iza istog porekla).
// Referentni WS POC (server.ts + /ws) ostaje netaknut ali se više ne
// uključuje u dev — WebRTC grana ne koristi hub na serveru.
export default defineConfig({
  build: {
    rollupOptions: {
      input: {
        host: 'host.html',
        play: 'play.html',
        lan: 'lan.html',
      },
    },
  },
  server: {
    proxy: {
      '/sig': {
        target: 'ws://localhost:3001',
        ws: true,
      },
    },
  },
})
