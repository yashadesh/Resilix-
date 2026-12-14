import crypto from 'node:crypto';

export interface ApiKeyAuthOptions {
  /** Plaintext keys (e.g., from RESILIX_API_KEYS). Immediately hashed with SHA-256 at init. */
  apiKeys?: string[];
  /** Pre-computed 64-character lowercase SHA-256 hex digests (from RESILIX_API_KEY_HASHES). */
  apiKeyHashes?: string[];
  /** Force authentication even when no keys are configured (defaults to RESILIX_AUTH_REQUIRED === 'true'). */
  requireAuth?: boolean;
}

export interface ApiKeyVerificationResult {
  authorized: boolean;
  enforced: boolean;
  keyFingerprint: string;
  reason?: string;
}

export interface ApiKeyAuthenticator {
  isEnforced(): boolean;
  verify(rawHeader: string | string[] | undefined): ApiKeyVerificationResult;
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export function hashApiKeySha256(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey, 'utf8').digest('hex');
}

function parseCommaList(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * Constant-time SHA-256 API key authenticator for RESILIX ingestion and DLQ mutation endpoints.
 * Raw API keys are hashed at startup and never retained in plaintext or logged.
 * Supports RESILIX_* env vars with legacy RELIANT_* fallback for zero-downtime migration.
 */
export function createApiKeyAuthenticator(
  options: ApiKeyAuthOptions = {}
): ApiKeyAuthenticator {
  const configuredPlainKeys =
    options.apiKeys ??
    parseCommaList(process.env['RESILIX_API_KEYS'] ?? process.env['RELIANT_API_KEYS']);
  const configuredHexHashes =
    options.apiKeyHashes ??
    parseCommaList(process.env['RESILIX_API_KEY_HASHES'] ?? process.env['RELIANT_API_KEY_HASHES']);

  const digestBuffers: Buffer[] = [];
  const seen = new Set<string>();

  for (const key of configuredPlainKeys) {
    const hex = hashApiKeySha256(key);
    if (!seen.has(hex)) {
      seen.add(hex);
      digestBuffers.push(Buffer.from(hex, 'hex'));
    }
  }

  for (const rawHash of configuredHexHashes) {
    const normalized = rawHash.toLowerCase();
    if (SHA256_HEX_RE.test(normalized) && !seen.has(normalized)) {
      seen.add(normalized);
      digestBuffers.push(Buffer.from(normalized, 'hex'));
    }
  }

  const requireAuth =
    options.requireAuth ??
    (process.env['RESILIX_AUTH_REQUIRED'] ?? process.env['RELIANT_AUTH_REQUIRED']) === 'true';
  const enforced = requireAuth || digestBuffers.length > 0;

  return {
    isEnforced() {
      return enforced;
    },

    verify(rawHeader) {
      const candidate = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
      const trimmed = typeof candidate === 'string' ? candidate.trim() : '';

      if (!enforced) {
        if (!trimmed) {
          return {
            authorized: true,
            enforced: false,
            keyFingerprint: 'dev-unauthenticated',
          };
        }
        return {
          authorized: true,
          enforced: false,
          keyFingerprint: `sha256:${hashApiKeySha256(trimmed).slice(0, 10)}`,
        };
      }

      if (!trimmed) {
        return {
          authorized: false,
          enforced: true,
          keyFingerprint: 'missing',
          reason: 'Missing X-API-Key header.',
        };
      }

      const incomingHex = hashApiKeySha256(trimmed);
      const incomingBuf = Buffer.from(incomingHex, 'hex');

      for (const expectedBuf of digestBuffers) {
        if (
          expectedBuf.length === incomingBuf.length &&
          crypto.timingSafeEqual(expectedBuf, incomingBuf)
        ) {
          return {
            authorized: true,
            enforced: true,
            keyFingerprint: `sha256:${incomingHex.slice(0, 10)}`,
          };
        }
      }

      return {
        authorized: false,
        enforced: true,
        keyFingerprint: 'invalid',
        reason: 'Invalid X-API-Key credentials.',
      };
    },
  };
}

/**
 * Parses strict CORS allowlist origins from CORS_ALLOWED_ORIGINS and APP_URL.
 * Never returns wildcard '*' so authenticated endpoints remain protected.
 */
export function parseAllowedCorsOrigins(
  explicitOrigins?: string[]
): string[] | false {
  const combined = new Set<string>();
  const sources =
    explicitOrigins ?? [
      ...parseCommaList(process.env['CORS_ALLOWED_ORIGINS']),
      ...parseCommaList(process.env['APP_URL']),
    ];

  for (const origin of sources) {
    if (origin === '*' || origin === 'MY_APP_URL') continue;
    try {
      const parsed = new URL(origin);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        combined.add(parsed.origin);
      }
    } catch {
      // Ignore malformed origin entries
    }
  }

  return combined.size > 0 ? Array.from(combined) : false;
}
