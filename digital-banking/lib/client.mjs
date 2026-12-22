// The calling app, as the gateway sees it (x-client-platform / x-app-version
// headers set by Northbank's iOS, Android and web apps). Values are folded to a
// short known list so they are safe as metric labels.
const PLATFORMS = new Set(['ios', 'android', 'web']);

export function clientOf(source = {}) {
  const platform = String(source['x-client-platform'] ?? source.client_platform ?? '').toLowerCase();
  const version = String(source['x-app-version'] ?? source.app_version ?? '');
  return {
    client_platform: PLATFORMS.has(platform) ? platform : 'other',
    app_version: /^[0-9][0-9.]{0,15}$/.test(version) ? version : 'unknown',
  };
}

export const clientHeaders = (c = {}) => ({ 'x-client-platform': c.client_platform || 'other', 'x-app-version': c.app_version || 'unknown' });
