// fraud-risk: scores sign-ins and payments for fraud risk (device, velocity,
// geography). Callers treat the score as advisory and fail open when it does
// not answer within their budget: OTP is always required for sign-in, and
// payments above the limit are held for review either way.
//   POST /risk/score {customerId, action, deviceId, amount}
//
// The model's features are refreshed from the feature store every 5 minutes;
// while the refresh runs (about 20 s) scoring reads the store directly and is
// much slower.
import { setTimeout as sleep } from 'node:timers/promises';
import { startTelemetry } from '../../lib/telemetry.mjs';
import { serve, HttpError } from '../../lib/http.mjs';
import { PORTS } from '../../lib/config.mjs';
import { windowAt, onWindow, MINUTE } from '../../lib/schedule.mjs';

const tel = startTelemetry('fraud-risk', { release: '1.42.0' });
const MODEL = 'nb-risk-gbt-2026.11';
const REFRESH = { everyMs: 5 * MINUTE, atMs: 2.5 * MINUTE, forMs: 20_000 };

const decisions = tel.counter('risk.decisions', 'Risk decisions, by action and decision');
const refreshes = tel.counter('risk.model.refreshes', 'Feature refreshes, by result');

onWindow(REFRESH, {
  onOpen: () => tel.log.info('feature refresh started; scoring from feature store', { model: MODEL }),
  onClose: () => {
    refreshes.add(1, { result: 'success' });
    tel.log.info('feature refresh finished', { model: MODEL });
  },
});

serve(tel, PORTS['fraud-risk'], {
  'POST /risk/score': async ({ body }) => {
    const { customerId, action = 'sign_in', amount = 0 } = body;
    if (!customerId) throw new HttpError(400, { error: 'customerId required' });
    const refreshing = windowAt(REFRESH).open;
    await sleep(refreshing ? 250 + Math.random() * 450 : 6 + Math.random() * 22);
    const score = Math.round(Math.random() ** 3 * 100);
    const decision = action === 'payment'
      ? (amount > 5000 || score > 92 ? 'review' : 'allow')
      : 'step_up_otp';
    decisions.add(1, { action, decision });
    return { body: { score, decision, model: MODEL, reasons: score > 80 ? ['new_device_velocity'] : [] } };
  },
});
