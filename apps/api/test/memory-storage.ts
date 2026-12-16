import type { ObjectStorage } from '../src/lib/storage.js';

/** An in-memory stand-in for S3, so the suite runs without a bucket. */
export class MemoryStorage implements ObjectStorage {
  readonly objects = new Map<string, { body: Buffer; contentType: string }>();

  async put(key: string, body: Buffer, contentType: string) {
    if (this.objects.has(key)) {
      return { key, created: false };
    }
    this.objects.set(key, { body: Buffer.from(body), contentType });
    return { key, created: true };
  }

  async exists(key: string) {
    return this.objects.has(key);
  }

  async get(key: string) {
    const object = this.objects.get(key);
    if (!object) throw new Error(`no object at ${key}`);
    return object.body;
  }
}
