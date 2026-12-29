import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';

export class InitiateUploadDto {
  @ApiPropertyOptional({
    description:
      'Optional video title (defaults to sanitized filename without extension)',
    maxLength: 150,
    example: 'Introdução ao StreamTube',
  })
  @IsOptional()
  @IsString()
  @MaxLength(150)
  title?: string;

  @ApiProperty({
    description: 'Original video filename',
    maxLength: 255,
    example: 'intro-streamtube.mp4',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  filename: string;

  @ApiProperty({
    description: 'Video MIME type',
    maxLength: 100,
    example: 'video/mp4',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  mimeType: string;

  @ApiProperty({
    description: 'Total file size in bytes (supports up to 10 GiB)',
    minimum: 1,
    example: 104857600,
  })
  @IsInt()
  @Min(1)
  fileSizeBytes: number;
}
