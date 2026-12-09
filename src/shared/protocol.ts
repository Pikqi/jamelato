// Tipovi poruka za POC protokol (vidi PLAN.md).
// Satovi (od faze 3): sva `t`/`t0`/`t1` polja su Date.now() — telefon i
// host dele epohu, pa je jedina nepoznanica ofset satova uređaja, koji
// host estimira Cristianovim algoritmom na ping/pong parovima.

export interface HelloMsg {
  type: 'hello'
  name: string
  t: number
}

export interface NoteMsg {
  type: 'note'
  id: string
  on: boolean
  /** Prisutni samo kad je on: true; release poruka ih ne nosi (PLAN.md). */
  x?: number
  y?: number
  t: number
}

export interface PingMsg {
  type: 'ping'
  t: number
}

export type ClientMsg = HelloMsg | NoteMsg | PingMsg

/** Šta host prima: sve sa telefona, sa ubačenim playerId. */
export type ToHostMsg = (ClientMsg & { playerId: string }) | ByeMsg

export interface ByeMsg {
  type: 'bye'
  playerId: string
}

export interface PongMsg {
  type: 'pong'
  playerId: string
  t0: number // Date.now() kad je ping stigao na host
  t1: number // Date.now() kad je pong poslat
}

/** WebRTC hub (src/host/hub.ts) šalje telefonu kad stigne hello —
 *  telefon od njega zna svoj playerId (za sada samo za debug log). */
export interface WelcomeMsg {
  type: 'welcome'
  playerId: string
}

export type HostMsg = PongMsg | WelcomeMsg

/** Šta telefon prima: pong + welcome sa hub-a kroz ctrl kanal. */
export type ToClientMsg = HostMsg

export type AnyMsg = ToHostMsg | HostMsg
