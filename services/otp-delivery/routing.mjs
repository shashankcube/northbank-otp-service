// Market defaults are used unless a gateway has its own sender registration.
const senders = {
  US: { defaultSender: '74236', overrides: { standby: '74237' } },
  GB: { defaultSender: 'NorthbankGB', overrides: { standby: 'NBankUK' } },
  IN: { defaultSender: 'NBANKS', overrides: { standby: 'NBTOTP' } },
};

const deadlines = { primary: 1500, standby: 900 };

export function marketFor(number) {
  if (typeof number === 'string') {
    const prefix = /^\+(1|44|91)\d{10}$/.exec(number)?.[1];
    if (prefix) return { 1: 'US', 44: 'GB', 91: 'IN' }[prefix];
  }
  throw new TypeError('Expected a supported international number');
}

export function routesFor(market) {
  const profile = senders[market];
  return ['primary', 'standby'].map(provider => ({
    provider,
    sender: profile.overrides[provider] ?? profile.defaultSender,
    timeoutMs: deadlines[provider],
  }));
}
