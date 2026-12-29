import { randomUUID } from 'node:crypto';
import storageConfig from '../config/storage.config';
import { StorageService } from './storage.service';

describe('StorageService (integration — real MinIO)', () => {
  let service: StorageService;
  const createdKeys: string[] = [];

  beforeAll(async () => {
    const cfg = storageConfig();
    service = new StorageService({
      ...cfg,
      // Ensure presigned URLs are reachable from inside the nestjs-api container
      publicEndpoint: cfg.endpoint,
    });
    await service.ensureBucketExists();
  });

  afterAll(async () => {
    for (const key of createdKeys) {
      await service.deleteObject(key).catch(() => undefined);
    }
    service.onModuleDestroy();
  });

  it('should run full multipart upload, list parts, complete, range 206 stream, and attachment download', async () => {
    const key = `integration-tests/${randomUUID()}/sample.bin`;
    createdKeys.push(key);

    const payload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');

    // 1. Initiate multipart upload
    const uploadId = await service.createMultipartUpload(
      key,
      'application/octet-stream',
    );
    expect(uploadId).toBeTruthy();

    // 2. Presign part 1 and upload directly to MinIO via HTTP PUT
    const { url: partUrl } = await service.getPresignedPartUrl(
      key,
      uploadId,
      1,
    );
    const putResponse = await fetch(partUrl, {
      method: 'PUT',
      body: payload,
    });
    expect(putResponse.status).toBe(200);
    const etag = putResponse.headers.get('etag');
    expect(etag).toBeTruthy();

    // 3. List uploaded parts (resumability check)
    const listedParts = await service.listUploadedParts(key, uploadId);
    expect(listedParts).toHaveLength(1);
    expect(listedParts[0].partNumber).toBe(1);
    expect(listedParts[0].size).toBe(payload.length);

    // 4. Complete multipart upload
    await service.completeMultipartUpload(key, uploadId, [
      { partNumber: 1, etag: etag! },
    ]);

    // 5. Head object confirms size
    const head = await service.headObject(key);
    expect(head).not.toBeNull();
    expect(head!.contentLength).toBe(payload.length);

    // 6. Presigned GET URL supports HTTP Range -> 206 Partial Content
    const { url: streamUrl } = await service.getPresignedGetUrl(key);
    const rangeResponse = await fetch(streamUrl, {
      headers: { Range: 'bytes=0-9' },
    });
    expect(rangeResponse.status).toBe(206);
    expect(rangeResponse.headers.get('accept-ranges')).toBe('bytes');
    expect(rangeResponse.headers.get('content-range')).toBe(
      `bytes 0-9/${payload.length}`,
    );
    const sliceText = await rangeResponse.text();
    expect(sliceText).toBe('0123456789');

    // 7. Presigned download URL returns Content-Disposition: attachment
    const { url: downloadUrl } = await service.getPresignedGetUrl(key, {
      responseContentDisposition: 'attachment; filename="sample-video.mp4"',
    });
    const downloadResponse = await fetch(downloadUrl);
    expect(downloadResponse.status).toBe(200);
    expect(downloadResponse.headers.get('content-disposition')).toContain(
      'attachment',
    );
    expect(downloadResponse.headers.get('content-disposition')).toContain(
      'sample-video.mp4',
    );
  });

  it('should abort an in-progress multipart upload cleanly', async () => {
    const key = `integration-tests/${randomUUID()}/aborted.bin`;
    const uploadId = await service.createMultipartUpload(key, 'video/mp4');

    await service.abortMultipartUpload(key, uploadId);

    const head = await service.headObject(key);
    expect(head).toBeNull();
  });
});
