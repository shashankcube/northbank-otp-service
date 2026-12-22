// Builds the request we send to the Twilight SMS gateway.
import { toE164 } from './phone.mjs';

export const SENDER_ID = 'NORTHBANK';

export function otpText(code) {
  return `Northbank: ${code} is your sign-in code. It expires in 5 minutes. Never share this code.`;
}

/** Returns { path, destination, body } for POST <provider><path>. */
export function buildSmsRequest({ phone, code }) {
  const destination = toE164(phone);
  return {
    path: '/v1/sms',
    destination,
    body: { to: destination, from: SENDER_ID, text: otpText(code) },
  };
}
