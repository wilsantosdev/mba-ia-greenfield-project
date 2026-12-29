import {
  calculateMultipartConfig,
  deriveTitleFromFilename,
  generateVideoSlug,
  resolveVideoExtension,
  sanitizeDownloadFilename,
} from './short-id.util';
import {
  MAX_MULTIPART_PARTS,
  MIN_MULTIPART_SIZE_BYTES,
  SHORT_ID_LENGTH,
} from '../videos.constants';

describe('short-id.util (unit)', () => {
  describe('generateVideoSlug', () => {
    it('should generate an 11-character URL-safe slug', () => {
      const slug = generateVideoSlug();
      expect(slug).toHaveLength(SHORT_ID_LENGTH);
      expect(slug).toMatch(/^[A-Za-z0-9_-]{11}$/);
    });

    it('should produce unique slugs across consecutive calls', () => {
      const set = new Set<string>();
      for (let i = 0; i < 200; i++) {
        set.add(generateVideoSlug());
      }
      expect(set.size).toBe(200);
    });
  });

  describe('calculateMultipartConfig', () => {
    it('should return 1 part for small files (< 10 MiB)', () => {
      const plan = calculateMultipartConfig(1024 * 1024);
      expect(plan.partSize).toBeGreaterThanOrEqual(MIN_MULTIPART_SIZE_BYTES);
      expect(plan.totalParts).toBe(1);
    });

    it('should support 10 GiB files within S3 10,000-part limit', () => {
      const tenGiB = 10 * 1024 * 1024 * 1024;
      const plan = calculateMultipartConfig(tenGiB);
      expect(plan.partSize).toBeGreaterThanOrEqual(MIN_MULTIPART_SIZE_BYTES);
      expect(plan.totalParts).toBeLessThanOrEqual(MAX_MULTIPART_PARTS);
      expect(plan.partSize * plan.totalParts).toBeGreaterThanOrEqual(tenGiB);
    });

    it('should throw for non-positive file size', () => {
      expect(() => calculateMultipartConfig(0)).toThrow();
      expect(() => calculateMultipartConfig(-10)).toThrow();
    });
  });

  describe('deriveTitleFromFilename & sanitizeDownloadFilename', () => {
    it('should strip extension and path segments when deriving title', () => {
      expect(deriveTitleFromFilename('folder/My Holiday Video.mp4')).toBe(
        'My Holiday Video',
      );
    });

    it('should sanitize download filename and enforce safe extension', () => {
      expect(
        sanitizeDownloadFilename(
          'Meu Vídeo: Teste/2026!',
          'video/mp4',
          'orig.mp4',
        ),
      ).toBe('Meu-Video-Teste2026.mp4');
    });

    it('should map known MIME types to extensions', () => {
      expect(resolveVideoExtension('video/webm', 'clip.bin')).toBe('webm');
      expect(resolveVideoExtension('video/quicktime', 'clip.bin')).toBe('mov');
    });
  });
});
