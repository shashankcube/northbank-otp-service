// Mobile number ranges for the markets Northbank serves, and the carrier that
// holds each range (from the numbering plans; ported numbers are rare enough
// for routing and reporting). Longest prefix wins. Prefixes are digits after
// the country calling code is included, without "+".
export const CARRIER_RANGES = {
  US: { '1415': 'verizon', '1206': 'verizon', '1212': 'att', '1617': 'att', '1312': 't-mobile' },
  GB: { '447700': 'ee', '447800': 'vodafone-uk', '447900': 'o2-uk', '447400': 'three-uk' },
  IN: { '9197': 'jio', '9198': 'airtel', '9194': 'vi' },
  AU: { '6141': 'telstra', '6142': 'optus', '6143': 'vodafone-au' },
  DE: { '49151': 'telekom-de', '49172': 'vodafone-de', '49176': 'o2-de' },
};

const ALL = Object.values(CARRIER_RANGES).flatMap((t) => Object.entries(t)).sort((a, b) => b[0].length - a[0].length);

/** Carrier for a number in any stored format; "unknown" if the range is not listed. */
export function carrierOf(raw) {
  const digits = String(raw ?? '').replace(/\D/g, '').replace(/^00/, '');
  return ALL.find(([prefix]) => digits.startsWith(prefix))?.[1] || 'unknown';
}
