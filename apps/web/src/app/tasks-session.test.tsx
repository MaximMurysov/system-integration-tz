import { QueryClient } from '@tanstack/react-query';
import type { AuthSession } from '@system-integration/contracts';
import { expect, it } from 'vitest';
import { recheckSession } from '../entities/session';
import { session, task } from './tasks-test-fixture';

it('ignores a late mismatch from a different role with the same session token', () => {
  const client = new QueryClient();
  const active = {
    ...session,
    user: { ...session.user, role: 'OPERATOR' },
  } satisfies AuthSession;
  const key = ['private', active.user.id, active.user.role, 'tasks'];
  client.setQueryData(['session'], active);
  client.setQueryData(key, [task]);

  recheckSession(client, session);

  expect(client.getQueryData(['session'])).toEqual(active);
  expect(client.getQueryData(key)).toEqual([task]);
  client.clear();
});
