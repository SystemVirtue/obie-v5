// Bounded HTTP plumbing shared by the keyless providers.
//
// Two behaviours matter here:
//   * every request carries a timeout, because a dead public instance must not
//     hold a guest search open indefinitely;
//   * redirects are refused. Instance URLs are operator-supplied and validated
//     for SSRF, but a redirect would let an instance point the request at an
//     address that was never validated, so a 3xx is treated as a failure.

import { YouTubeSearchError, type SearchFailureKind, type SearchProviderName } from './types.ts';

export interface FetchOptions {
  timeoutMs: number;
  provider: SearchProviderName;
  /** Instance URL the request is aimed at; included in error text only. */
  instance?: string;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  /** Injectable for tests. Defaults to the global fetch. */
  fetchImpl?: typeof fetch;
}

/** Map a non-2xx status onto the failure taxonomy the fallback policy uses. */
export function classifyHttpStatus(status: number): SearchFailureKind {
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 403) return 'unavailable';
  if (status >= 500) return 'server';
  return 'other';
}

/**
 * Fetch with a bounded timeout. Throws `YouTubeSearchError` for every failure
 * mode so callers never have to interpret raw fetch errors.
 */
export async function fetchWithTimeout(url: string, options: FetchOptions): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs);

  const external = options.signal;
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    const doFetch = options.fetchImpl ?? fetch;
    const response = await doFetch(url, {
      method: 'GET',
      headers: options.headers,
      signal: controller.signal,
      // See the header comment: an unvalidated redirect bypasses the SSRF guard.
      redirect: 'manual',
    });

    if (response.status >= 300 && response.status < 400) {
      throw new YouTubeSearchError(
        'unavailable',
        `${options.provider} instance redirected (${response.status}); redirects are not followed`,
        options.provider
      );
    }

    return response;
  } catch (error) {
    if (error instanceof YouTubeSearchError) throw error;
    if (timedOut) {
      throw new YouTubeSearchError(
        'timeout',
        `${options.provider} request timed out after ${options.timeoutMs}ms`,
        options.provider
      );
    }
    throw new YouTubeSearchError(
      'network',
      `${options.provider} request failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      options.provider
    );
  } finally {
    clearTimeout(timer);
    external?.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * Assert a 2xx status, without caring about the body.
 *
 * Liveness probes use this: Piped's `/healthcheck` answers `text/plain`, so
 * forcing it through `readJson` reported a perfectly healthy instance as
 * malformed — and in turn made `system-health` claim the fallback was down.
 */
export function readOk(
  response: Response,
  provider: SearchProviderName,
  instance?: string
): void {
  if (response.ok) return;
  const kind = classifyHttpStatus(response.status);
  throw new YouTubeSearchError(
    kind,
    `${provider} instance returned ${response.status}${instance ? ` (${instance})` : ''}`,
    provider
  );
}

/**
 * Read a JSON body, translating a non-2xx status or unparseable body into a
 * typed failure.
 */
export async function readJson(
  response: Response,
  provider: SearchProviderName,
  instance?: string
): Promise<unknown> {
  readOk(response, provider, instance);

  try {
    return await response.json();
  } catch {
    throw new YouTubeSearchError('malformed', `${provider} returned a non-JSON response`, provider);
  }
}
