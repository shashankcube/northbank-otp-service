import { MIMEType } from 'node:util';

const requestTypes = new Set([
  'application/json',
  'application/vnd.northbank.otp+json',
]);

// Version 1 of the vendor media type shares the original request schema.
export function validateMedia(value) {
  if (!value) return 'json_required';
  let media;
  try {
    media = new MIMEType(value);
  } catch {
    return 'invalid_content_type';
  }
  if (!requestTypes.has(media.essence)) return 'json_required';

  const version = media.params.get('version');
  if (media.essence !== 'application/json' && version !== null && version !== '1') {
    return 'unsupported_media_version';
  }

  const charset = media.params.get('charset') ?? 'utf-8';
  if (charset.toLowerCase() !== 'utf-8') return 'unsupported_charset';
  return null;
}
