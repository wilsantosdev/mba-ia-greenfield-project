import {
  CompleteMultipartUploadCommand,
  HeadObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { StorageService } from './storage.service';

describe('StorageService (unit)', () => {
  const baseConfig = {
    endpoint: 'http://minio:9000',
    publicEndpoint: 'http://localhost:9000',
    region: 'us-east-1',
    bucket: 'streamtube-videos',
    accessKey: 'minioadmin',
    secretKey: 'minioadmin',
    forcePathStyle: true,
    presignedUploadExpirationSeconds: 3600,
    presignedReadExpirationSeconds: 1800,
  };

  it('should sign public GET URLs with publicEndpoint and internal GET URLs with internal endpoint', async () => {
    const service = new StorageService(baseConfig);

    const publicResult = await service.getPresignedGetUrl('videos/c/v/s.mp4');
    const internalResult = await service.getPresignedGetUrl(
      'videos/c/v/s.mp4',
      { internal: true },
    );

    expect(publicResult.url).toContain('http://localhost:9000/');
    expect(internalResult.url).toContain('http://minio:9000/');
    expect(new Date(publicResult.expiresAt).getTime()).toBeGreaterThan(
      Date.now(),
    );

    service.onModuleDestroy();
  });

  it('should include response-content-disposition when requested on download URL', async () => {
    const service = new StorageService(baseConfig);

    const result = await service.getPresignedGetUrl('videos/c/v/s.mp4', {
      responseContentDisposition: 'attachment; filename="demo.mp4"',
    });

    expect(result.url).toContain('response-content-disposition=');
    service.onModuleDestroy();
  });

  it('should sort parts ascending before sending CompleteMultipartUploadCommand', async () => {
    const sendSpy = jest
      .spyOn(S3Client.prototype, 'send')
      .mockResolvedValue({} as never);
    const service = new StorageService(baseConfig);

    await service.completeMultipartUpload('videos/c/v/s.mp4', 'up-1', [
      { partNumber: 3, etag: '"e3"' },
      { partNumber: 1, etag: '"e1"' },
      { partNumber: 2, etag: '"e2"' },
    ]);

    const sentCommand = sendSpy.mock
      .calls[0][0] as CompleteMultipartUploadCommand;
    expect(sentCommand.input.MultipartUpload?.Parts).toEqual([
      { PartNumber: 1, ETag: '"e1"' },
      { PartNumber: 2, ETag: '"e2"' },
      { PartNumber: 3, ETag: '"e3"' },
    ]);

    sendSpy.mockRestore();
    service.onModuleDestroy();
  });

  it('should return null from headObject when object does not exist (404)', async () => {
    const notFoundError = Object.assign(new Error('NotFound'), {
      name: 'NotFound',
      $metadata: { httpStatusCode: 404 },
    });
    const sendSpy = jest
      .spyOn(S3Client.prototype, 'send')
      .mockRejectedValue(notFoundError as never);
    const service = new StorageService(baseConfig);

    const head = await service.headObject('videos/missing.mp4');
    expect(head).toBeNull();
    expect(sendSpy.mock.calls[0][0]).toBeInstanceOf(HeadObjectCommand);

    sendSpy.mockRestore();
    service.onModuleDestroy();
  });
});
