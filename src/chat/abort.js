/**
 * Abort helpers shared by the chat controller, the MCP client and the
 * sub-agent runner.
 *
 * Kept dependency-free so it can be unit-tested without pulling in `vscode`
 * and so every call site agrees on what "the request was cancelled" means.
 */

/**
 * Check whether an unknown thrown value represents request cancellation.
 * Supports both Error and DOMException abort values without assuming a shape
 * for arbitrary values thrown by providers or tools.
 *
 * @param {unknown} err
 * @returns {err is { name: string }}
 */
function isAbortError(err) {
  return typeof err === "object" && err !== null && "name" in err && err.name === "AbortError";
}

/**
 * Create the standard cancellation error. The chat loop matches on
 * `name === "AbortError"` (deliberately without `instanceof Error`, since
 * fetch's abort DOMException also carries this name).
 * @returns {Error}
 */
function createAbortError() {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

/**
 * The reason an aborted signal carries, falling back to a standard AbortError
 * for signals whose reason is unset.
 * @param {AbortSignal} signal
 * @returns {unknown}
 */
function abortReason(signal) {
  return signal.reason === undefined ? createAbortError() : signal.reason;
}

/**
 * Settle with `promise`, or reject with the signal's abort reason as soon as
 * `signal` aborts. This keeps an await that is not abort-aware (a host prompt,
 * an older stub, a future dependency) from wedging Stop until it happens to
 * finish: the turn unwinds at once and the late result is simply discarded.
 * The abandoned promise always has a handler attached, so a late failure can
 * never surface as an unhandled rejection.
 *
 * @template T
 * @param {Promise<T> | T} promise
 * @param {AbortSignal | undefined} [signal]
 * @returns {Promise<T>}
 */
function withAbort(promise, signal) {
  if (!signal) return Promise.resolve(promise);
  const pending = Promise.resolve(promise);
  if (signal.aborted) {
    pending.catch(() => {});
    return Promise.reject(abortReason(signal));
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      cleanup();
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      }
    );
  });
}

module.exports = { isAbortError, createAbortError, abortReason, withAbort };
