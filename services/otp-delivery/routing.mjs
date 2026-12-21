// Each provider provisions sender identities separately for each market.
const senders = {
  US: { primary: '74236', standby: '74237' },
  GB: { primary: 'NorthbankGB', standby: 'NBankUK' },
  IN: { primary: 'NBANKS', standby: 'NBTOTP' },
};

// Regional gateway budgets in milliseconds, ordered by dispatch preference.
const budgets = {
  US: [1500, 900],
  GB: [900, 1500],
  IN: [1500, 900],
};

export function marketFor(number) {
  if (typeof number === 'string') {
    const prefix = /^\+(1|44|91)\d{10}$/.exec(number)?.[1];
    if (prefix) return { 1: 'US', 44: 'GB', 91: 'IN' }[prefix];
  }
  throw new TypeError('Expected a supported international number');
}

export function routesFor(market) {
  return ['primary', 'standby'].map((provider, index) => ({
    provider,
    sender: senders[market][provider],
    timeoutMs: budgets[market][index],
  }));
}
