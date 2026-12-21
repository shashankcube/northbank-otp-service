// Use the brand for alphanumeric originators. Dedicated codes and
// provider-specific registrations take precedence in their local markets.
const profiles = {
  primary: {
    brand: 'Northbank',
    overrides: { US: '74236', GB: 'NorthbankGB', IN: 'NBANKS' },
  },
  standby: {
    brand: 'NBankUK',
    overrides: { US: '74237', IN: 'NBTOTP' },
  },
};

function senderFor(provider, market) {
  const profile = profiles[provider];
  return profile.overrides[market] ?? profile.brand;
}

const deadlines = { primary: 1500, standby: 900 };

export function marketFor(number) {
  if (typeof number === 'string') {
    const prefix = /^\+(1|44|91)\d{10}$/.exec(number)?.[1];
    if (prefix) return { 1: 'US', 44: 'GB', 91: 'IN' }[prefix];
  }
  throw new TypeError('Expected a supported international number');
}

export function routesFor(market) {
  return ['primary', 'standby'].map(provider => ({
    provider,
    sender: senderFor(provider, market),
    timeoutMs: deadlines[provider],
  }));
}
