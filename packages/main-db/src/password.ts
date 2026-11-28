import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

const options = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const algorithm = `scrypt$${options.N}$${options.r}$${options.p}`;
const keyLength = 32;
const saltLength = 16;
const dummySalt = Buffer.alloc(saltLength);
const dummyKey = Buffer.alloc(keyLength);

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyLength, options, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(saltLength);
  const key = await deriveKey(password, salt);
  return `${algorithm}$${salt.toString('hex')}$${key.toString('hex')}`;
}

export async function verifyPassword(
  password: string,
  passwordHash: string | undefined,
): Promise<boolean> {
  const fields = passwordHash?.split('$') ?? [];
  const saltHex = fields[4] ?? '';
  const keyHex = fields[5] ?? '';
  const valid =
    fields.length === 6 &&
    fields.slice(0, 4).join('$') === algorithm &&
    /^[a-f0-9]{32}$/.test(saltHex) &&
    /^[a-f0-9]{64}$/.test(keyHex);
  const salt = valid ? Buffer.from(saltHex, 'hex') : dummySalt;
  const expected = valid ? Buffer.from(keyHex, 'hex') : dummyKey;
  const matches = timingSafeEqual(await deriveKey(password, salt), expected);
  return valid && matches;
}
