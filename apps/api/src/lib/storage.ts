import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { AppConfig } from '../config.js';

/**
 object storage and make sure it's exists
 */
export interface ObjectStorage {
  put(key: string, body: Buffer, contentType: string): Promise<{ key: string; created: boolean }>;
  exists(key: string): Promise<boolean>;
  get(key: string): Promise<Buffer>;
}

export function objectKeyFor(workspaceId: string, sha256: string): string {
  return `workspaces/${workspaceId}/sha256/${sha256}`;
}

export async function ensureBucket(config: AppConfig): Promise<{ created: boolean }> {
  const client = s3Client(config);
  try {
    await client.send(new HeadBucketCommand({ Bucket: config.STORAGE_BUCKET }));
    return { created: false };
  } catch {
    try {
      await client.send(new CreateBucketCommand({ Bucket: config.STORAGE_BUCKET }));
      return { created: true };
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name === 'BucketAlreadyOwnedByYou' || name === 'BucketAlreadyExists') {
        return { created: false };
      }
      throw error;
    }
  }
}

function s3Client(config: AppConfig): S3Client {
  return new S3Client({
    endpoint: config.STORAGE_ENDPOINT,
    region: config.STORAGE_REGION,
    forcePathStyle: config.STORAGE_FORCE_PATH_STYLE,
    credentials: {
      accessKeyId: config.STORAGE_ACCESS_KEY,
      secretAccessKey: config.STORAGE_SECRET_KEY,
    },
  });
}

export function createS3Storage(config: AppConfig): ObjectStorage {
  const client = s3Client(config);
  const bucket = config.STORAGE_BUCKET;

  return {
    async exists(key) {
      try {
        await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return true;
      } catch (error) {
        const name = (error as { name?: string }).name;
        if (name === 'NotFound' || name === 'NoSuchKey' || name === '404') return false;
        throw error;
      }
    },

    async put(key, body, contentType) {
      if (await this.exists(key)) {
        return { key, created: false };
      }
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          ContentLength: body.length,
        }),
      );
      return { key, created: true };
    },

    async get(key) {
      const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      const bytes = await response.Body?.transformToByteArray();
      if (!bytes) {
        throw new Error(`object ${key} has no body`);
      }
      return Buffer.from(bytes);
    },
  };
}
