import crypto from 'node:crypto';

const SENSITIVE_KEYS = new Set([
  'password',
  'token',
  'secret',
  'ssn',
  'apikey',
  'api_key',
  'authorization',
  'credit_card',
  'card_number',
]);

/**
 * Deterministic recursive key-sorted canonical JSON serialization
 * so equivalent JSON objects always yield identical SHA-256 digests.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record).sort();
  const pairs = sortedKeys.map(
    (key) => `${JSON.stringify(key)}:${canonicalJsonStringify(record[key])}`
  );
  return `{${pairs.join(',')}}`;
}

export function computePayloadHash(payload: unknown): string {
  const canonical = canonicalJsonStringify(payload);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function computeBufferSha256(bytes: Buffer | Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

export function deriveFileIdempotencyKey(fileSha256: string, format: string): string {
  return `file:${format.toLowerCase()}:sha256:${fileSha256}`;
}

export function deriveDeterministicIdempotencyKey(
  sourceSystem: string,
  eventType: string,
  payloadHash: string
): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${sourceSystem}:${eventType}:${payloadHash}`, 'utf8')
    .digest('hex');
  return `sha256:${digest}`;
}

/**
 * Generates an RFC 9562 time-ordered UUIDv7 string for monotonic Postgres B-tree indexing.
 */
export function generateUuidV7(): string {
  const timestampMs = BigInt(Date.now());
  const bytes = crypto.randomBytes(16);

  // 48-bit big-endian Unix timestamp in milliseconds
  bytes[0] = Number((timestampMs >> 40n) & 0xffn);
  bytes[1] = Number((timestampMs >> 32n) & 0xffn);
  bytes[2] = Number((timestampMs >> 24n) & 0xffn);
  bytes[3] = Number((timestampMs >> 16n) & 0xffn);
  bytes[4] = Number((timestampMs >> 8n) & 0xffn);
  bytes[5] = Number(timestampMs & 0xffn);

  // Version 7 (0111)
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  // Variant RFC 4122 (10xx)
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;

  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Deeply redacts sensitive keys before storing sanitized JSONB payloads.
 */
export function redactSensitiveFields<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveFields(item)) as unknown as T;
  }
  const input = value as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(input)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) {
      output[key] = '[REDACTED]';
    } else {
      output[key] = redactSensitiveFields(val);
    }
  }
  return output as T;
}

/**
 * Encrypts raw payloads with AES-256-GCM when PAYLOAD_ENCRYPTION_KEY is configured,
 * or stores a redacted canonical envelope when no encryption key is supplied.
 */
export function protectRawPayload(payload: unknown): string {
  const redactedJson = canonicalJsonStringify(redactSensitiveFields(payload));
  const rawKey = process.env['PAYLOAD_ENCRYPTION_KEY'];

  if (!rawKey || rawKey.trim().length < 16) {
    return `redacted:v1:${redactedJson}`;
  }

  const key = crypto.createHash('sha256').update(rawKey, 'utf8').digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(redactedJson, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `enc:aes256gcm:v1:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}
