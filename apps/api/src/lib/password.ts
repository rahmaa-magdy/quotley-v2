import { hash, verify } from '@node-rs/argon2';

/**
Password Hashing to protect it and try to prevent time attacks
 */
const ARGON2_OPTIONS = {
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

export function hashPassword(password: string): Promise<string> {
  return hash(password, ARGON2_OPTIONS);
}

export function verifyPassword(hashValue: string, password: string): Promise<boolean> {
  return verify(hashValue, password, ARGON2_OPTIONS);
}

export const DUMMY_PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$CleX8A2UT1xyW/dOOJ0bSQ$nxDEblDVzgVea9Fn9hH2lnu1Vy9MAse8m7mnOiSId6I';
