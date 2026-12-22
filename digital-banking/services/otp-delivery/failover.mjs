// Kestrel SMS: the standby SMS gateway. otp-delivery fails over to it only
// when Twilight cannot take the message at all (connection refused or a 5xx).
// A timeout is not failed over: Twilight may still deliver that message, and
// a second code arriving from another sender confuses customers.
import { toE164 } from './phone.mjs';
import { otpText } from './payload.mjs';

export const FAILOVER_VENDOR = 'kestrel-sms';
export const FAILOVER_SENDER_ID = 'NORTHBANK';

/** Returns { path, destination, body } for POST <kestrel><path>. */
export function buildFailoverRequest({ phone, code, reference }) {
  const destination = toE164(phone);
  return {
    path: '/kestrel/v1/messages',
    destination,
    body: { to: destination, sender: FAILOVER_SENDER_ID, body: otpText(code), tag: 'otp', ref: reference },
  };
}
