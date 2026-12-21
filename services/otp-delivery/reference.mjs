import { createHash } from 'node:crypto';

const maxBytes = 32;
const suffixSize = 12;

// Gateway exports reserve underscores for escaped punctuation. Keep the
// prefix of long references readable for reconciliation in the operator UI.
export function encodeReference(reference) {
  let short = reference;
  if (reference.length > maxBytes) {
    const prefix = reference.slice(0, maxBytes - suffixSize - 1);
    const suffix = createHash('sha256').update(reference).digest('hex').slice(0, suffixSize);
    short = `${prefix}-${suffix}`;
  }
  return short.replaceAll('_', '_u').replaceAll(':', '_c').replaceAll('.', '_d');
}
