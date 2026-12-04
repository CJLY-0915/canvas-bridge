const DEFAULT_COMMAND_MS = 60_000;
const RECEIPT_GRACE_MS = 5_000;
// Node timers above the signed 32-bit limit fire almost immediately.
const MAX_COMMAND_MS = 2_147_483_647 - RECEIPT_GRACE_MS;
const valid = ms => Number.isInteger(ms) && ms > 0 && ms <= MAX_COMMAND_MS;

export function hubCommandTimeout(raw = process.env.MASTERGO_HUB_COMMAND_TIMEOUT) {
  if (raw === undefined) return DEFAULT_COMMAND_MS;
  const ms = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
  if (!valid(ms)) throw new RangeError(`MASTERGO_HUB_COMMAND_TIMEOUT must be an integer from 1 to ${MAX_COMMAND_MS} ms`);
  return ms;
}

export function commandRequestTimeout(advertised) {
  if (advertised === undefined) return Math.max(DEFAULT_COMMAND_MS, hubCommandTimeout()) + RECEIPT_GRACE_MS;
  if (!valid(advertised)) throw new RangeError('Invalid commandTimeoutMs in Hub state');
  return advertised + RECEIPT_GRACE_MS;
}
