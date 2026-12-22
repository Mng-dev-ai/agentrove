const LONG_HIDDEN_MS = 5000;

// Calls back when the page is both visible and online after either changed. `hiddenLong`
// counts time hidden, not feed silence: a suspended page can't tell a dead socket from a quiet one.
export function subscribePageWake(onWake: (hiddenLong: boolean) => void): () => void {
  let hiddenAt = document.visibilityState === 'visible' ? null : Date.now();
  let hiddenLong = false;

  const handleChange = () => {
    if (document.visibilityState !== 'visible') {
      hiddenAt ??= Date.now();
      return;
    }
    if (hiddenAt !== null) {
      if (Date.now() - hiddenAt >= LONG_HIDDEN_MS) hiddenLong = true;
      hiddenAt = null;
    }
    if (!navigator.onLine) return;
    const wokeAfterLongHide = hiddenLong;
    hiddenLong = false;
    onWake(wokeAfterLongHide);
  };

  window.addEventListener('online', handleChange);
  document.addEventListener('visibilitychange', handleChange);
  return () => {
    window.removeEventListener('online', handleChange);
    document.removeEventListener('visibilitychange', handleChange);
  };
}
