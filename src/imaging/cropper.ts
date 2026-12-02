import sharp from 'sharp';
import { EVIDENCE } from '../constants/index.js';
import { clamp } from '../domain/geometry.js';
import type { Box } from '../domain/types.js';

export interface Crop {
  png: Buffer;
  // The region actually cut from the source, after padding and clamping to the image.
  source: Box;
  width: number;
  height: number;
}

export interface CropOptions {
  maxEdge: number;
  maxBytes: number;
}

export interface ImageCropper {
  crop(image: Buffer, region: Box, options?: Partial<CropOptions>): Promise<Crop | null>;
  size(image: Buffer): Promise<{ width: number; height: number } | null>;
}

const DEFAULTS: CropOptions = { maxEdge: EVIDENCE.MAX_CROP_EDGE_PX, maxBytes: EVIDENCE.MAX_IMAGE_BYTES };

// Huge full-page PNGs are legitimate; this only stops a corrupt or hostile file from exhausting memory.
const MAX_INPUT_PIXELS = 268_402_689;

export class SharpCropper implements ImageCropper {
  async size(image: Buffer): Promise<{ width: number; height: number } | null> {
    const { width, height } = await sharp(image, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
    return width && height ? { width, height } : null;
  }

  async crop(image: Buffer, region: Box, options: Partial<CropOptions> = {}): Promise<Crop | null> {
    const { maxEdge, maxBytes } = { ...DEFAULTS, ...options };
    const metadata = await sharp(image, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
    if (!metadata.width || !metadata.height) return null;
    const source = clamp(region, { width: metadata.width, height: metadata.height });
    if (!source) return null;

    let edge = Math.min(maxEdge, Math.max(source.width, source.height));
    for (;;) {
      const png = await sharp(image, { limitInputPixels: MAX_INPUT_PIXELS })
        .extract({ left: source.x, top: source.y, width: source.width, height: source.height })
        .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
        .png({ compressionLevel: 9 })
        .toBuffer({ resolveWithObject: true });
      if (png.data.length <= maxBytes || edge <= 128) {
        return { png: png.data, source, width: png.info.width, height: png.info.height };
      }
      edge = Math.floor(edge * 0.75);
    }
  }
}
