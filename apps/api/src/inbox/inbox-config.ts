export type InboxConfig = {
  enabled: boolean;
  secret: string;
};

export const inboxConfigKey = Symbol('inboxConfig');

const printableAscii = /^[\x21-\x7e]{32,}$/;

export function readInboxConfig(env: NodeJS.ProcessEnv): InboxConfig {
  const enabled = env.INBOX_ENABLED === 'true';
  if (!enabled) return { enabled: false, secret: '' };
  const secret = env.INBOX_WEBHOOK_SECRET ?? '';
  if (!printableAscii.test(secret)) {
    throw new Error('Invalid inbox webhook secret');
  }
  return { enabled: true, secret };
}
