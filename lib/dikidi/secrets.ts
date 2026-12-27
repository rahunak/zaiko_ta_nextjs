import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * Шифрование token и cookies кабинета DIKIDI перед записью в `dikidi_auth`.
 *
 * Формат: `enc:v1:<iv>:<tag>:<ciphertext>` (base64url). Старые значения без
 * префикса читаются как есть и перезаписываются в зашифрованном виде при
 * следующем чтении/сохранении.
 */
const PREFIX = 'enc:v1:';
const IV_BYTES = 12;
const TAG_BYTES = 16;

function keyMaterial(): string | null {
  const explicit = process.env.DIKIDI_ENCRYPTION_KEY?.trim();
  if (explicit) {
    return explicit;
  }

  for (const value of [
    process.env.AI_ADMIN_TOKEN,
    process.env.BOOKING_API_TOKEN,
    process.env.CRON_SECRET,
    process.env.TELEGRAM_CLIENT_WEBHOOK_SECRET,
    process.env.DATABASE_URL,
  ]) {
    const trimmed = value?.trim();
    if (trimmed) {
      return `zaiko-dikidi:${trimmed}`;
    }
  }

  return null;
}

function deriveKey(material: string): Buffer {
  return createHash('sha256').update(material).digest();
}

export function isEncryptedDikidiSecret(value: string): boolean {
  return value.startsWith(PREFIX);
}

export function canEncryptDikidiSecrets(): boolean {
  return keyMaterial() !== null;
}

export function encryptDikidiSecret(value: string): string {
  if (isEncryptedDikidiSecret(value)) {
    return value;
  }

  const material = keyMaterial();
  if (!material) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('DIKIDI_ENCRYPTION_KEY или другой серверный секрет не задан');
    }
    return value;
  }

  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(material), iv, {
    authTagLength: TAG_BYTES,
  });
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return `${PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

export function decryptDikidiSecret(value: string): string {
  if (!isEncryptedDikidiSecret(value)) {
    return value;
  }

  const material = keyMaterial();
  if (!material) {
    throw new Error('DIKIDI_ENCRYPTION_KEY или другой серверный секрет не задан');
  }

  const parts = value.slice(PREFIX.length).split(':');
  if (parts.length !== 3) {
    throw new Error('Некорректный формат зашифрованного секрета DIKIDI');
  }

  const [ivRaw, tagRaw, cipherRaw] = parts;
  const iv = Buffer.from(ivRaw, 'base64url');
  const tag = Buffer.from(tagRaw, 'base64url');
  const data = Buffer.from(cipherRaw, 'base64url');

  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error('Некорректный формат зашифрованного секрета DIKIDI');
  }

  const decipher = createDecipheriv('aes-256-gcm', deriveKey(material), iv, {
    authTagLength: TAG_BYTES,
  });
  decipher.setAuthTag(tag);

  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}
