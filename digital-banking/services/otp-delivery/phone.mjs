// Phone number helpers. Customer records store numbers in several formats
// (with or without the leading "+", sometimes with spaces or dashes);
// carriers and SMS gateways require E.164: "+" then country code and number.

/** Normalises a stored phone number to E.164, e.g. "447700900123" -> "+447700900123". */
export function toE164(raw) {
  let s = String(raw ?? '').trim().replace(/[\s().-]/g, '');
  if (s.startsWith('00')) s = '+' + s.slice(2); // international dialling prefix
  if (!s.startsWith('+')) s = '+' + s;
  return s;
}

// Calling codes for the markets Northbank serves (longest prefix wins).
const CALLING_CODES = {
  1: 'US', 44: 'GB', 91: 'IN', 61: 'AU', 49: 'DE', 65: 'SG', 971: 'AE', 353: 'IE',
};

/** ISO country for a number in any of the stored formats; "unknown" if not recognised. */
export function countryOf(raw) {
  const digits = String(raw ?? '').replace(/\D/g, '').replace(/^00/, '');
  for (const len of [3, 2, 1]) {
    const cc = CALLING_CODES[digits.slice(0, len)];
    if (cc) return cc;
  }
  return 'unknown';
}

/** Masks the subscriber part of a number for logs: "+447700900123" -> "+44770*****23". */
export function maskPhone(raw) {
  const s = String(raw ?? '');
  if (s.length <= 8) return '*'.repeat(s.length);
  return s.slice(0, 6) + '*'.repeat(s.length - 8) + s.slice(-2);
}
