export async function getJson(path: string, signal: AbortSignal) {
  const response = await fetch(new URL(path, window.location.origin), {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]),
  });
  const body: unknown = await response.json();
  return { status: response.status, body };
}
