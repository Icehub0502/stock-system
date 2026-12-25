// Runs a whole transaction again when the database rolled it back on a deadlock. The number locks
// (utils/jobDayLock.js, utils/documentNumberLock.js) make that rare; this covers what is left.
const { isDeadlock, deadlockBackoff } = require('./jobDayLock');

const MAX_ATTEMPTS = 3;

// run(canRetry) must open its own transaction, and roll it back and release its connection before it throws.
// canRetry(err) is true for a deadlock that still has an attempt left: a function that answers its errors itself
// (a route) rethrows those instead of answering.
async function retryOnDeadlock(label, run) {
  for (let attempt = 1; ; attempt += 1) {
    const canRetry = (err) => isDeadlock(err) && attempt < MAX_ATTEMPTS;
    try {
      return await run(canRetry);
    } catch (err) {
      if (!canRetry(err)) throw err;
      console.warn(`${label} deadlock (attempt ${attempt}/${MAX_ATTEMPTS}), retrying`);
      await deadlockBackoff(attempt);
    }
  }
}

// the same for an Express handler: handler(req, res, canRetry)
function retryRoute(label, handler) {
  return (req, res) => retryOnDeadlock(label, (canRetry) => handler(req, res, canRetry));
}

module.exports = { retryOnDeadlock, retryRoute };
