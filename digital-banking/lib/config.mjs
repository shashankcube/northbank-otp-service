// Ports and peer URLs. PORT_BASE shifts every port (tests use this to avoid
// colliding with a running demo). The original sign-in services keep
// base+1 ... base+4; the rest of the estate follows.
const base = Number(process.env.PORT_BASE || 7100);

export const OFFSETS = {
  login: 1,
  'otp-generation': 2,
  'otp-delivery': 3,
  'sms-provider': 4,
  'api-gateway': 5,
  identity: 6,
  'customer-profile': 7,
  session: 8,
  'fraud-risk': 9,
  'notification-hub': 16,
  'audit-consumer': 11,
  accounts: 12,
  payments: 13,
  'statement-batch': 14,
  sandbox: 15,
};

export const PORTS = Object.fromEntries(Object.entries(OFFSETS).map(([s, o]) => [s, base + o]));

// Start order: shared infrastructure and leaf services first, the edge last,
// so nothing takes traffic before what it calls is listening.
export const START_ORDER = [
  'sandbox', 'sms-provider', 'otp-generation', 'otp-delivery', 'notification-hub', 'identity',
  'customer-profile', 'session', 'fraud-risk', 'accounts', 'payments', 'audit-consumer',
  'statement-batch', 'login', 'api-gateway',
];

export const url = (service) => `http://127.0.0.1:${PORTS[service]}`;
