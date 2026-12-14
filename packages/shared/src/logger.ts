import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';

/**
 * Mandatory secret & PII redaction paths enforced across API and Worker loggers.
 * Prevents credentials, bearer tokens, API keys, and SSNs from ever reaching stdout.
 */
export const PINO_REDACT_PATHS: string[] = [
  'req.headers.authorization',
  'headers.authorization',
  'authorization',
  '*.password',
  '*.token',
  '*.secret',
  '*.ssn',
  '*.apiKey',
  '*.*.password',
  '*.*.token',
  '*.*.secret',
  '*.*.ssn',
  '*.*.apiKey',
  'payload.password',
  'payload.token',
  'payload.secret',
  'payload.ssn',
  'payload.apiKey',
];

export function createLoggerOptions(serviceName: string, level?: string): LoggerOptions {
  return {
    name: serviceName,
    level: level ?? process.env['LOG_LEVEL'] ?? 'info',
    redact: {
      paths: PINO_REDACT_PATHS,
      censor: '[REDACTED]',
    },
    base: {
      service: serviceName,
      env: process.env['NODE_ENV'] ?? 'development',
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  };
}

export function createLogger(
  serviceName: string,
  stream?: DestinationStream,
  level?: string
): Logger {
  const options = createLoggerOptions(serviceName, level);
  return stream ? pino(options, stream) : pino(options);
}
