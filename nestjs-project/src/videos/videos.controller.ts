import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import type { JwtPayload } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import { RequestPartUrlsDto } from './dto/request-part-urls.dto';
import type {
  InitiateUploadResponse,
  RequestPartUrlsResponse,
  UploadCompleteResponse,
  UploadStatusResponse,
  VideoDetailsResponse,
  VideoDownloadResponse,
  VideoStreamResponse,
  VideoThumbnailResponse,
} from './dto/video-responses.dto';
import { VideosService } from './videos.service';

@ApiTags('videos')
@Controller('videos')
export class VideosController {
  constructor(private readonly videosService: VideosService) {}

  @Post('uploads/initiate')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Initiate a multipart video upload (up to 10GB)',
    description:
      'Pre-registers the video as a draft with a unique short URL slug and starts an S3/MinIO multipart upload session.',
  })
  @ApiResponse({
    status: 201,
    description: 'Draft created and multipart upload initiated',
    schema: {
      properties: {
        videoId: { type: 'string', format: 'uuid' },
        slug: { type: 'string', example: 'aB3_k9LmN2q' },
        title: { type: 'string' },
        status: { type: 'string', enum: ['draft'] },
        uploadId: { type: 'string' },
        partSize: { type: 'number' },
        totalParts: { type: 'number' },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 413,
    description: 'File exceeds maximum allowed size (10GB)',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 415,
    description: 'Unsupported video MIME type',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async initiateUpload(
    @CurrentUser() user: JwtPayload,
    @Body() dto: InitiateUploadDto,
  ): Promise<InitiateUploadResponse> {
    return this.videosService.initiateUpload(user.sub, dto);
  }

  @Post(':id/uploads/parts')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('access-token')
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOperation({
    summary: 'Generate presigned PUT URLs for multipart upload parts',
    description:
      'Returns direct-to-storage presigned URLs for uploading specific part numbers (supports resumable uploads).',
  })
  @ApiResponse({
    status: 200,
    description: 'Presigned part URLs generated',
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed or invalid part number',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 403,
    description: 'Caller does not own this video',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not in draft state',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async getUploadPartUrls(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RequestPartUrlsDto,
  ): Promise<RequestPartUrlsResponse> {
    return this.videosService.getUploadPartUrls(user.sub, id, dto);
  }

  @Get(':id/uploads/status')
  @ApiBearerAuth('access-token')
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOperation({
    summary: 'List already uploaded parts for resuming an upload',
  })
  @ApiResponse({
    status: 200,
    description: 'Uploaded multipart parts retrieved',
  })
  @ApiResponse({
    status: 403,
    description: 'Caller does not own this video',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not in draft state',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async getUploadStatus(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<UploadStatusResponse> {
    return this.videosService.getUploadStatus(user.sub, id);
  }

  @Post(':id/uploads/complete')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiBearerAuth('access-token')
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOperation({
    summary: 'Complete a multipart upload and enqueue background processing',
    description:
      'Completes the S3/MinIO multipart upload, transitions the video from draft to processing, and enqueues the BullMQ job.',
  })
  @ApiResponse({
    status: 202,
    description: 'Upload completed and video queued for processing',
  })
  @ApiResponse({
    status: 400,
    description: 'Incomplete or invalid multipart parts',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 403,
    description: 'Caller does not own this video',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not in draft state',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async completeUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CompleteUploadDto,
  ): Promise<UploadCompleteResponse> {
    return this.videosService.completeUpload(user.sub, id, dto);
  }

  @Post(':id/uploads/abort')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiBearerAuth('access-token')
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOperation({
    summary: 'Abort an in-progress draft multipart upload',
  })
  @ApiResponse({ status: 204, description: 'Upload aborted and draft deleted' })
  @ApiResponse({
    status: 403,
    description: 'Caller does not own this video',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Only draft uploads can be aborted',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async abortUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    return this.videosService.abortUpload(user.sub, id);
  }

  @Post(':id/reprocess')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiBearerAuth('access-token')
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOperation({
    summary: 'Re-enqueue a failed video for processing',
  })
  @ApiResponse({ status: 202, description: 'Video re-queued for processing' })
  @ApiResponse({
    status: 403,
    description: 'Caller does not own this video',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Only failed videos can be reprocessed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async reprocessVideo(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<UploadCompleteResponse> {
    return this.videosService.reprocessVideo(user.sub, id);
  }

  @Public()
  @Get(':slug/stream')
  @ApiParam({ name: 'slug', example: 'aB3_k9LmN2q' })
  @ApiOperation({
    summary: 'Get presigned streaming URL (HTTP Range 206 Partial Content)',
    description:
      'Returns a direct-to-storage presigned GET URL supporting HTTP Range streaming without downloading the whole file.',
  })
  @ApiResponse({ status: 200, description: 'Presigned streaming URL issued' })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not ready for streaming (owner view)',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async getStreamUrl(
    @Param('slug') slug: string,
    @CurrentUser() user?: JwtPayload,
  ): Promise<VideoStreamResponse> {
    return this.videosService.getStreamUrl(slug, user?.sub);
  }

  @Public()
  @Get(':slug/download')
  @ApiParam({ name: 'slug', example: 'aB3_k9LmN2q' })
  @ApiOperation({
    summary:
      'Get presigned video download URL (Content-Disposition attachment)',
  })
  @ApiResponse({ status: 200, description: 'Presigned download URL issued' })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not ready for download (owner view)',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async getDownloadUrl(
    @Param('slug') slug: string,
    @CurrentUser() user?: JwtPayload,
  ): Promise<VideoDownloadResponse> {
    return this.videosService.getDownloadUrl(slug, user?.sub);
  }

  @Public()
  @Get(':slug/thumbnail')
  @ApiParam({ name: 'slug', example: 'aB3_k9LmN2q' })
  @ApiOperation({
    summary: 'Get presigned thumbnail URL',
  })
  @ApiResponse({ status: 200, description: 'Presigned thumbnail URL issued' })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Thumbnail not ready (owner view)',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async getThumbnailUrl(
    @Param('slug') slug: string,
    @CurrentUser() user?: JwtPayload,
  ): Promise<VideoThumbnailResponse> {
    return this.videosService.getThumbnailUrl(slug, user?.sub);
  }

  @Public()
  @Get(':slug')
  @ApiParam({ name: 'slug', example: 'aB3_k9LmN2q' })
  @ApiOperation({
    summary: 'Get video details by unique URL slug',
    description:
      'Accessible anonymously for ready videos. Draft, processing, and failed videos are visible only to the authenticated channel owner.',
  })
  @ApiResponse({ status: 200, description: 'Video details returned' })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async findBySlug(
    @Param('slug') slug: string,
    @CurrentUser() user?: JwtPayload,
  ): Promise<VideoDetailsResponse> {
    return this.videosService.findBySlug(slug, user?.sub);
  }
}
