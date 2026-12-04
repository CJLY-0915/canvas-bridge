// Diagnostics that cross plugin → hub → MCP must survive every hop intact.
// host errors often carry newlines, so fold control characters instead of dropping the value.
export function printableHint(value) {
  if (typeof value !== 'string') return undefined;
  const hint = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 160);
  return hint || undefined;
}

const diagnosticCode = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : undefined;
const effectKeys = ['operation', 'status', 'returnedId', 'collectionId', 'modeId', 'variableId'];

export function failureReceipt(message, fallbackCode) {
  const rollbackFailed = message.code === 'ROLLBACK_FAILED' || message.causeCode === 'ROLLBACK_FAILED';
  const code = rollbackFailed ? 'RESULT_UNCONFIRMED' : diagnosticCode(message.code) || fallbackCode;
  const receipt = { code };
  if (code === 'RESULT_UNCONFIRMED' || message.resultConfirmed === false) {
    receipt.resultConfirmed = false;
    receipt.safeToRetry = false;
  } else {
    for (const key of ['resultConfirmed', 'safeToRetry']) if (typeof message[key] === 'boolean') receipt[key] = message[key];
  }
  const causeCode = rollbackFailed ? 'ROLLBACK_FAILED' : diagnosticCode(message.causeCode);
  if (causeCode) receipt.causeCode = causeCode;
  if (typeof message.fieldPath === 'string' && /^[A-Za-z][A-Za-z0-9_.[\]]{0,159}$/.test(message.fieldPath)) receipt.fieldPath = message.fieldPath;
  if (receipt.fieldPath && message.suggestion === 'flexMode') {
    receipt.suggestion = 'flexMode';
    receipt.hint = 'Field names are case-sensitive; use the documented property.';
  } else {
    const hint = printableHint(message.hint);
    if (hint) receipt.hint = hint;
  }
  if (Array.isArray(message.partialSideEffects)) {
    receipt.partialSideEffects = message.partialSideEffects.slice(0, 10)
      .filter(effect => effect && typeof effect === 'object' && !Array.isArray(effect))
      .map(effect => Object.fromEntries(effectKeys
        .filter(key => typeof effect[key] === 'string' && effect[key].length <= 128 && /^[A-Za-z0-9_.:-]+$/.test(effect[key]))
        .map(key => [key, effect[key]])));
  }
  return receipt;
}
