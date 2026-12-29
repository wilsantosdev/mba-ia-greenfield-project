import { registerAs } from '@nestjs/config';

export default registerAs('storage', () => {
  const endpoint = process.env.STORAGE_ENDPOINT || 'http://minio:9000';
  return {
    endpoint,
    publicEndpoint: process.env.STORAGE_PUBLIC_ENDPOINT || endpoint,
    region: process.env.STORAGE_REGION || 'us-east-1',
    bucket: process.env.STORAGE_BUCKET || 'streamtube-videos',
    accessKey: process.env.STORAGE_ACCESS_KEY || 'minioadmin',
    secretKey: process.env.STORAGE_SECRET_KEY || 'minioadmin',
    forcePathStyle: (process.env.STORAGE_FORCE_PATH_STYLE || 'true') === 'true',
    presignedUploadExpirationSeconds: parseInt(
      process.env.STORAGE_PRESIGNED_UPLOAD_EXPIRATION_SECONDS || '3600',
      10,
    ),
    presignedReadExpirationSeconds: parseInt(
      process.env.STORAGE_PRESIGNED_READ_EXPIRATION_SECONDS || '3600',
      10,
    ),
  };
});
