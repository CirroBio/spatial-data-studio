const RETRIES = 3;
const RETRY_DELAY_MS = 500;

/** Runs `request`, again after a short delay when the network fails it. `fetch` and a
 * response body's reads report that as a TypeError, where an abort is an AbortError and
 * an HTTP error status is no rejection at all. `aborted` says whether the caller has
 * given up on the answer, after which the failure stands. */
export async function retryNetworkError<T>(request: () => Promise<T>, aborted: () => boolean): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await request();
    } catch (err) {
      if (attempt === RETRIES || !(err instanceof TypeError) || aborted()) throw err;
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      if (aborted()) throw err;
    }
  }
}
