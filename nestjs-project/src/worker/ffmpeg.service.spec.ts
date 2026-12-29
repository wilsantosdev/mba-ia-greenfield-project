import {
  InvalidMediaError,
  parseFfprobeOutput,
  parseFrameRate,
} from './ffmpeg.service';

describe('ffmpeg.service parsing (unit)', () => {
  describe('parseFrameRate', () => {
    it('should parse fractional frame rates accurately', () => {
      expect(parseFrameRate('30000/1001')).toBe(29.97);
      expect(parseFrameRate('24/1')).toBe(24);
      expect(parseFrameRate('0/0')).toBeNull();
      expect(parseFrameRate(undefined)).toBeNull();
    });
  });

  describe('parseFfprobeOutput', () => {
    it('should extract duration, dimensions, and codecs from valid ffprobe JSON', () => {
      const json = JSON.stringify({
        streams: [
          {
            codec_type: 'video',
            codec_name: 'h264',
            width: 1920,
            height: 1080,
            avg_frame_rate: '30000/1001',
          },
          {
            codec_type: 'audio',
            codec_name: 'aac',
          },
        ],
        format: {
          duration: '12.3456',
          bit_rate: '1500000',
          format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
        },
      });

      const result = parseFfprobeOutput(json);

      expect(result).toEqual({
        durationSeconds: 12.346,
        width: 1920,
        height: 1080,
        metadata: {
          videoCodec: 'h264',
          audioCodec: 'aac',
          fps: 29.97,
          bitrate: 1500000,
          formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
        },
      });
    });

    it('should reject files with no video stream (audio-only)', () => {
      const json = JSON.stringify({
        streams: [{ codec_type: 'audio', codec_name: 'mp3' }],
        format: { duration: '10.0' },
      });

      expect(() => parseFfprobeOutput(json)).toThrow(InvalidMediaError);
    });

    it('should reject malformed JSON output', () => {
      expect(() => parseFfprobeOutput('not-json')).toThrow(InvalidMediaError);
    });
  });
});
