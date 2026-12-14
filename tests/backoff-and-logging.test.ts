import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  calculateExponentialBackoffWithJitter,
  createLogger,
} from '../packages/shared/src/index.ts';

describe('Exponential Backoff with Full Jitter', () => {
  it('doubles the exponential cap on each attempt and respects maxDelayMs ceiling', () => {
    const a1 = calculateExponentialBackoffWithJitter(1, {
      baseDelayMs: 500,
      maxDelayMs: 4000,
      randomFn: () => 0.9999,
    });
    const a2 = calculateExponentialBackoffWithJitter(2, {
      baseDelayMs: 500,
      maxDelayMs: 4000,
      randomFn: () => 0.9999,
    });
    const a3 = calculateExponentialBackoffWithJitter(3, {
      baseDelayMs: 500,
      maxDelayMs: 4000,
      randomFn: () => 0.9999,
    });
    const a5 = calculateExponentialBackoffWithJitter(5, {
      baseDelayMs: 500,
      maxDelayMs: 4000,
      randomFn: () => 0.9999,
    });

    expect(a1.exponentialCapMs).toBe(500);
    expect(a2.exponentialCapMs).toBe(1000);
    expect(a3.exponentialCapMs).toBe(2000);
    expect(a5.exponentialCapMs).toBe(4000);
    expect(a5.delayMs).toBeLessThanOrEqual(4000);
  });

  it('applies full jitter bounded between minDelayMs and exponentialCapMs', () => {
    const minSample = calculateExponentialBackoffWithJitter(2, {
      baseDelayMs: 1000,
      minDelayMs: 50,
      randomFn: () => 0,
    });
    const midSample = calculateExponentialBackoffWithJitter(2, {
      baseDelayMs: 1000,
      minDelayMs: 50,
      randomFn: () => 0.5,
    });

    expect(minSample.delayMs).toBe(50);
    expect(midSample.delayMs).toBe(1000);
  });

  it('throws RangeError on non-positive attempt numbers', () => {
    expect(() => calculateExponentialBackoffWithJitter(0)).toThrow(RangeError);
    expect(() => calculateExponentialBackoffWithJitter(-2)).toThrow(RangeError);
  });
});

describe('Structured Pino Secret & PII Redaction', () => {
  it('redacts req.headers.authorization, password, token, secret, ssn, and apiKey from stdout logs', () => {
    const chunks: string[] = [];
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString('utf8'));
        callback();
      },
    });

    const logger = createLogger('resilix-security-test', sink, 'info');

    const sensitiveValues = {
      auth: 'Bearer eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.SUPER_SECRET_JWT',
      password: 'UltraSecretPassword!2026',
      token: 'tok_live_987654321',
      secret: 'whsec_top_secret_signing_key',
      ssn: '123-45-6789',
      apiKey: 'AIzaSyFakeKeyDoNotLog123456',
    };

    logger.info(
      {
        req: {
          headers: {
            authorization: sensitiveValues.auth,
            'x-request-id': 'req-safe-001',
          },
        },
        credentials: {
          password: sensitiveValues.password,
          token: sensitiveValues.token,
          secret: sensitiveValues.secret,
          ssn: sensitiveValues.ssn,
          apiKey: sensitiveValues.apiKey,
        },
        safeField: 'visible-value',
      },
      'Processing authenticated ingestion request'
    );

    const combinedOutput = chunks.join('');
    const parsed = JSON.parse(combinedOutput.trim());

    expect(parsed.req.headers.authorization).toBe('[REDACTED]');
    expect(parsed.req.headers['x-request-id']).toBe('req-safe-001');
    expect(parsed.credentials.password).toBe('[REDACTED]');
    expect(parsed.credentials.token).toBe('[REDACTED]');
    expect(parsed.credentials.secret).toBe('[REDACTED]');
    expect(parsed.credentials.ssn).toBe('[REDACTED]');
    expect(parsed.credentials.apiKey).toBe('[REDACTED]');
    expect(parsed.safeField).toBe('visible-value');

    // Assert zero raw secrets leaked anywhere in the serialized log stream
    for (const secretVal of Object.values(sensitiveValues)) {
      expect(combinedOutput).not.toContain(secretVal);
    }
  });
});
