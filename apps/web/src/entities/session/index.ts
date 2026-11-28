import { queryOptions } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { authSessionSchema } from '@system-integration/contracts';
import type { AuthSession, LoginInput } from '@system-integration/contracts';
import { requestApi } from '../../shared/api';

const sessionKey = ['session'] as const;
export const privateQueryKey = ['private'] as const;

export class AuthError extends Error {
  constructor(readonly status: number) {
    super('Authentication request failed');
  }
}

async function parseSession(response: Response) {
  if (!response.ok) throw new AuthError(response.status);
  const body: unknown = await response.json();
  const parsed = authSessionSchema.safeParse(body);
  if (!parsed.success) throw new Error('Invalid session response');
  return parsed.data;
}

async function readSession(signal?: AbortSignal): Promise<AuthSession | null> {
  const response = await requestApi('/api/auth/me', { signal });
  return response.status === 401 ? null : parseSession(response);
}

function sameSession(
  first: AuthSession | null | undefined,
  second: AuthSession | null,
) {
  return (
    first?.user.id === second?.user.id &&
    first?.user.role === second?.user.role &&
    first?.csrfToken === second?.csrfToken
  );
}

async function withSessionCookieLock(change: () => Promise<void>) {
  if (navigator.locks) {
    await navigator.locks.request('system-integration-auth-cookie', change);
  } else {
    await change();
  }
}

export function sessionQuery(client: QueryClient, enabled: boolean) {
  return queryOptions<AuthSession | null>({
    queryKey: sessionKey,
    enabled,
    retry: false,
    refetchInterval: (query) => (query.state.data ? 15_000 : false),
    refetchOnWindowFocus: 'always',
    queryFn: async ({ signal }): Promise<AuthSession | null> => {
      const session = await readSession(signal);
      signal.throwIfAborted();
      const previous = client.getQueryData<AuthSession | null>(sessionKey);
      if (!sameSession(previous, session))
        client.removeQueries({ queryKey: privateQueryKey });
      return session;
    },
  });
}

export function signIn(client: QueryClient, input: LoginInput) {
  return withSessionCookieLock(async () => {
    const login = (headers: HeadersInit) =>
      requestApi('/api/auth/login', {
        method: 'POST',
        headers,
        body: JSON.stringify(input),
      });
    const headers = new Headers({ 'Content-Type': 'application/json' });
    let response = await login(headers);
    if (response.status === 409) {
      const current = await readSession();
      if (current) {
        await replaceCachedSession(client, current);
        return;
      }
      headers.set('X-Session-Reentry', 'true');
      response = await login(headers);
    }
    await replaceCachedSession(client, await parseSession(response));
  });
}

export function signOut(client: QueryClient, expected: AuthSession) {
  return withSessionCookieLock(async () => {
    const session = await readSession();
    if (session?.csrfToken !== expected.csrfToken) {
      await replaceCachedSession(client, session);
      return;
    }

    const response = await requestApi('/api/auth/logout', {
      method: 'POST',
      headers: { 'X-CSRF-Token': session.csrfToken },
    });
    if (response.status === 401) {
      await replaceCachedSession(client, await readSession());
      return;
    }
    if (response.status !== 204) throw new AuthError(response.status);
    await replaceCachedSession(client, null);
  });
}

export function recheckSession(client: QueryClient, expected: AuthSession) {
  const current = client.getQueryData<AuthSession | null>(sessionKey);
  if (!sameSession(current, expected)) return;
  client.setQueryData(sessionKey, null);
  client.removeQueries({ queryKey: privateQueryKey });
  // Restart any in-flight /me request: it may reflect the previous session or role.
  void client.invalidateQueries({ queryKey: sessionKey });
}

async function replaceCachedSession(
  client: QueryClient,
  session: AuthSession | null,
) {
  await client.cancelQueries({ queryKey: sessionKey });
  client.removeQueries({ queryKey: privateQueryKey });
  client.setQueryData(sessionKey, session);
}
