export async function getJson(path: string, signal: AbortSignal) {
  const response = await requestApi(path, { signal });
  const body: unknown = await response.json();
  return { status: response.status, body };
}

export function requestApi(path: string, options: RequestInit = {}) {
  const headers = new Headers(options.headers);
  headers.set('Accept', 'application/json');
  const timeout = AbortSignal.timeout(4500);
  return fetch(new URL(path, window.location.origin), {
    ...options,
    headers,
    cache: 'no-store',
    mode: 'same-origin',
    credentials: 'same-origin',
    signal: options.signal
      ? AbortSignal.any([options.signal, timeout])
      : timeout,
  });
}
