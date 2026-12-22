// Wall-clock schedules (cron-like), so jobs keep their slots across restarts
// and deploys: a window opens every `everyMs`, `atMs` into the period, and
// stays open for `forMs`.
export function windowAt({ everyMs, atMs = 0, forMs }, now = Date.now()) {
  const into = (now - atMs) % everyMs;
  const open = into >= 0 && into < forMs;
  return { open, startedAt: open ? now - into : null, nextAt: now - into + everyMs };
}

/** Calls onOpen / onClose as a window opens and closes (checked every second). */
export function onWindow(spec, { onOpen, onClose }) {
  let wasOpen = false;
  const timer = setInterval(() => {
    const { open, startedAt } = windowAt(spec);
    if (open && !wasOpen) onOpen?.(startedAt);
    if (!open && wasOpen) onClose?.();
    wasOpen = open;
  }, 1000);
  timer.unref();
  return timer;
}

export const MINUTE = 60_000;
