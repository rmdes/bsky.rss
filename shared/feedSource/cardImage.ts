import {JimpMime} from 'jimp';
import type {Jimp} from './jimp.ts';

type JimpImage = Awaited<ReturnType<typeof Jimp.read>>;

export const CARD_IMAGE_WIDTH = 800;

// Below this decoded width a card image looks soft on Bluesky. A smaller image makes both modes
// try the page's og:image (and in fleet mode the card service image) for a sharper one.
export const MIN_SHARP_WIDTH = 600;

// The card JPEG for both modes: shrunk to 800 px wide when wider, never upscaled (stretching a
// small image only adds blur).
export function toCardJpeg(image: JimpImage): Promise<Buffer> {
  if (image.bitmap.width > CARD_IMAGE_WIDTH) image.resize({w: CARD_IMAGE_WIDTH});
  return image.getBuffer(JimpMime.jpeg, {quality: 80});
}
