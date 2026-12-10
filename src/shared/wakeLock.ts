// Screen wake lock: a jam runs for minutes with nobody touching the
// screen, and a sleeping screen kills the audio (host) and the touch +
// motion input (phone). Best-effort — unsupported browsers just sleep as
// they would without this. The browser drops the lock when the tab goes
// hidden, so it is re-requested on visibility.
export function keepScreenAwake(): void {
  if (!navigator.wakeLock) return
  const request = () => {
    navigator.wakeLock.request('screen').catch(() => {}) // denied/unavailable — nothing to fall back to
  }
  request()
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') request()
  })
}
