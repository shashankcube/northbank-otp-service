import { createHash } from 'node:crypto';

const maxBytes = 32;
const suffixSize = 12;

// Gateway exports reserve underscores for escaped punctuation. Keep the
// prefix of long references readable for reconciliation in the operator UI.
const escape = value => value.replaceAll('_', '_u').replaceAll(':', '_c').replaceAll('.', '_d');

export function encodeReference(reference) {
  const encoded = escape(reference);
  if (Buffer.byteLength(encoded) <= maxBytes) return encoded;

  // Budget the escaped prefix in bytes, without splitting an escape sequence.
  const prefixBudget = maxBytes - suffixSize - 1;
  let prefix = '';
  let prefixBytes = 0;
  for (const character of reference) {
    const part = escape(character);
    const partBytes = Buffer.byteLength(part);
    if (prefixBytes + partBytes > prefixBudget) break;
    prefix += part;
    prefixBytes += partBytes;
  }
  const suffix = createHash('sha256').update(reference).digest('hex').slice(0, suffixSize);
  return `${prefix}-${suffix}`;
}
