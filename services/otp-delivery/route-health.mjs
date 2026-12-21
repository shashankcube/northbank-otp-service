const failureLimit = 3;
const cooldownMs = 30_000;
const routes = new Map();

// Reserve one logical delivery, including any standby attempt. When the
// cooldown expires, admit a single probe while other callers still fail fast.
export function reserveRoute(key, now) {
  let state = routes.get(key);
  if (!state) {
    state = { failures: 0, retryAt: null };
    routes.set(key, state);
  }
  if (state.retryAt !== null) {
    if (now() < state.retryAt) return null;
    state.retryAt = Infinity;
  }

  return result => {
    // Late replies from before the trip can't close the new circuit.
    if (routes.get(key) !== state) return;
    if (result !== 'unavailable') {
      state.failures = 0;
      state.retryAt = null;
    } else if (++state.failures >= failureLimit) {
      routes.set(key, { failures: failureLimit, retryAt: now() + cooldownMs });
    }
  };
}
