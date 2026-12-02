export type EmulatorControlConfig =
  { enabled: false } | { enabled: true; url: string; secret: string };

const secretPattern = /^[\x21-\x7e]{32,}$/;

export function readEmulatorControlConfig(
  env: NodeJS.ProcessEnv,
): EmulatorControlConfig {
  const rawEnabled = env.EMULATOR_CONTROL_ENABLED;
  if (rawEnabled === undefined || rawEnabled === '' || rawEnabled === 'false') {
    return { enabled: false };
  }
  if (rawEnabled !== 'true') {
    throw new Error('EMULATOR_CONTROL_ENABLED must be true or false');
  }

  const rawUrl = env.EMULATOR_CONTROL_URL;
  if (!rawUrl) {
    throw new Error(
      'EMULATOR_CONTROL_URL is required when EMULATOR_CONTROL_ENABLED=true',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('EMULATOR_CONTROL_URL must be a valid http(s) URL');
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== '/api/control'
  ) {
    throw new Error(
      'EMULATOR_CONTROL_URL must be an http(s) URL with exact pathname /api/control',
    );
  }

  const secret = env.EMULATOR_CONTROL_SECRET;
  if (!secret || !secretPattern.test(secret)) {
    throw new Error(
      'EMULATOR_CONTROL_SECRET must be at least 32 printable ASCII characters',
    );
  }

  return {
    enabled: true,
    url: `${parsed.origin}${parsed.pathname}`,
    secret,
  };
}
