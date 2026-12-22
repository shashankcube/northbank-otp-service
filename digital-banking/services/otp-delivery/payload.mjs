// Builds the request we send to the Twilight SMS gateway (v2 messages API).
// v2 carries a message type, so Twilight can route OTP traffic over its
// priority lane, and a client reference for matching delivery receipts.

export const SENDER_ID = 'NORTHBANK';

export function otpText(code) {
  return `Northbank: ${code} is your sign-in code. It expires in 5 minutes. Never share this code.`;
}

// v2 rejects destination numbers containing spaces, dashes or brackets.
const compactNumber = (phone) => String(phone ?? '').trim().replace(/[\s().-]/g, '');

/** Returns { path, destination, body } for POST <provider><path>. */
export function buildSmsRequest({ phone, code, reference }) {
  const destination = compactNumber(phone);
  return {
    path: '/v2/messages',
    destination,
    body: {
      destination: { number: destination },
      message: { text: otpText(code), type: 'otp' },
      sender_id: SENDER_ID,
      client_reference: reference,
    },
  };
}
