
export const REDACTED_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  '*.password',
  '*.password_hash',
  '*.token',
  '*.secret',
  '*.access_token',
  '*.refresh_token',
];

export function loggerOptions(level: string) {
  return {
    level,
    redact: {
      paths: REDACTED_PATHS,
      censor: '[redacted]',
    },
  };
}
