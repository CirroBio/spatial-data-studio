// About half a minute in all: a laptop waking up, or changing networks.
const RETRY_DELAYS_MS = [500, 1000, 2000, 4000, 8000, 15000];
// How many of those a server that has never answered gets: a wrong address, or a server
// that refuses this page (CORS), fails the same way and is reported sooner.
const RETRIES_BEFORE_ANSWER = 2;

/** Runs `request`, again after a growing delay while the network fails it. `aborted` says
 * whether the caller has given up on the answer, after which the failure stands.
 * `received` counts what has arrived so far, for a request that picks up where it broke:
 * one that is getting somewhere is not running out of retries. */
export type NetworkRetry = <T>(
  request: () => Promise<T>, aborted?: () => boolean, received?: () => number,
) => Promise<T>;

/** Retries for the requests made to one server. `fetch` and a response body's reads report
 * a network failure as a TypeError, where an abort is an AbortError and an HTTP error
 * status is no rejection at all. */
export function networkRetry(): NetworkRetry {
  let answered = false;
  return async (request, aborted = () => false, received = () => 0) => {
    for (let attempt = 0; ; attempt++) {
      const before = received();
      try {
        const answer = await request();
        answered = true;
        return answer;
      } catch (err) {
        if (!(err instanceof TypeError) || aborted()) throw err;
        if (received() > before) {
          answered = true;
          attempt = 0;
        }
        if (attempt === (answered ? RETRY_DELAYS_MS.length : RETRIES_BEFORE_ANSWER)) throw err;
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
        if (aborted()) throw err;
      }
    }
  };
}
