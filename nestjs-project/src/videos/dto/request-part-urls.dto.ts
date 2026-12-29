import { ApiProperty } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsInt,
  Max,
  Min,
} from 'class-validator';
import { MAX_MULTIPART_PARTS } from '../videos.constants';

export class RequestPartUrlsDto {
  @ApiProperty({
    description: '1-based multipart part numbers to presign (max 100 per call)',
    type: [Number],
    example: [1, 2, 3],
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(MAX_MULTIPART_PARTS, { each: true })
  partNumbers: number[];
}
