import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsInt,
  IsNotEmpty,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { MAX_MULTIPART_PARTS } from '../videos.constants';

export class CompletedPartDto {
  @ApiProperty({
    description: '1-based part number',
    minimum: 1,
    maximum: MAX_MULTIPART_PARTS,
    example: 1,
  })
  @IsInt()
  @Min(1)
  @Max(MAX_MULTIPART_PARTS)
  partNumber: number;

  @ApiProperty({
    description: 'ETag returned by Object Storage on PUT part upload',
    example: '"9bb58f26192e4ba00f01e2e7b136bbd8"',
  })
  @IsString()
  @IsNotEmpty()
  etag: string;
}

export class CompleteUploadDto {
  @ApiProperty({
    description: 'List of uploaded parts with their ETags',
    type: [CompletedPartDto],
  })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => CompletedPartDto)
  parts: CompletedPartDto[];
}
