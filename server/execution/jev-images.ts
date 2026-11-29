import { loadSharp } from '../illustration/image-processing.js';
import { JudgmentError, type JudgmentRequest } from './judgment.js';

export async function prepareJevImage(
  bytes: Uint8Array
): Promise<NonNullable<JudgmentRequest['assets']>[string]> {
  try {
    const sharp = await loadSharp();
    const jpeg = await sharp(bytes, { animated: false })
      .autoOrient()
      .resize({ width: 512, height: 512, fit: 'contain', background: '#ffffff' })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 82, progressive: false })
      .toBuffer();
    return { type: 'image', format: 'jpeg', data_base64: jpeg.toString('base64') };
  } catch {
    throw new JudgmentError('JEV_IMAGE_INVALID');
  }
}
