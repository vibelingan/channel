const key = 'channel.performance.v1';
export const choiceChanged = 'channel:performance-consent-change';
export function invalidatesSample(event: StorageEvent) {
  return (
    event.key === null ||
    event.key === key ||
    event.key === 'channel.user' ||
    event.key === 'channel.token'
  );
}
function blocked(nav: Navigator) {
  return (
    nav.doNotTrack === '1' || ('globalPrivacyControl' in nav && nav.globalPrivacyControl === true)
  );
}

export function performanceAllowed(win: Window) {
  try {
    const store = win.localStorage;
    // Only test the two existing session key names. Never read a token or profile.
    if (
      store.getItem(key) !== 'yes' ||
      'channel.user' in store ||
      'channel.token' in store ||
      blocked(win.navigator)
    )
      return false;
    // An optional site-wide decision can veto, never grant, this local opt-in.
    if (!('channelPerformanceConsent' in win)) return true;
    const decision = win.channelPerformanceConsent?.();
    return decision?.granted === true && decision.audience === 'external';
  } catch {
    return false;
  }
}

export function bindPerformanceChoice(win: Window, box: HTMLInputElement, status: HTMLElement) {
  function refresh() {
    try {
      box.checked = win.localStorage.getItem(key) === 'yes';
      const privacySignal = blocked(win.navigator);
      box.disabled = Boolean(privacySignal && !box.checked);
      status.textContent =
        (privacySignal
          ? status.dataset.blocked
          : box.checked
            ? status.dataset.on
            : status.dataset.off) ?? '';
    } catch {
      box.disabled = true;
      status.textContent = status.dataset.error ?? '';
    }
  }
  box.addEventListener('change', () => {
    const grant = box.checked;
    try {
      if (grant) win.localStorage.setItem(key, 'yes');
      else win.localStorage.removeItem(key);
      win.dispatchEvent(new Event(choiceChanged));
      refresh();
      if (box.checked !== grant) status.textContent = status.dataset.error ?? '';
    } catch {
      refresh();
      status.textContent = status.dataset.error ?? '';
    }
  });
  win.addEventListener('storage', refresh);
  win.addEventListener('pageshow', refresh);
  refresh();
}
