export type ReconciliationConfig =
  { enabled: false } | { enabled: true; url: string; secret: string };

const secretPattern = /^[\x21-\x7e]{32,}$/;

export function readReconciliationConfig(
  env: NodeJS.ProcessEnv,
): ReconciliationConfig {
  const rawEnabled = env.RECONCILIATION_ENABLED;
  if (rawEnabled === undefined || rawEnabled === '' || rawEnabled === 'false') {
    return { enabled: false };
  }
  if (rawEnabled !== 'true') {
    throw new Error('RECONCILIATION_ENABLED must be true or false');
  }

  const rawUrl = env.RECONCILIATION_URL;
  if (!rawUrl) {
    throw new Error(
      'RECONCILIATION_URL is required when RECONCILIATION_ENABLED=true',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('RECONCILIATION_URL must be a valid http(s) URL');
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== '/api/operations'
  ) {
    throw new Error(
      'RECONCILIATION_URL must be an http(s) URL with exact pathname /api/operations',
    );
  }

  const secret = env.RECONCILIATION_SECRET;
  if (!secret || !secretPattern.test(secret)) {
    throw new Error(
      'RECONCILIATION_SECRET must be at least 32 printable ASCII characters',
    );
  }

  return {
    enabled: true,
    url: `${parsed.origin}${parsed.pathname}`,
    secret,
  };
}
