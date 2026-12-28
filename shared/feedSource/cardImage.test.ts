import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Jimp} from './jimp.ts';
import {toCardJpeg} from './cardImage.ts';

async function decoded(buffer: Buffer) {
  const image = await Jimp.read(buffer);
  return {width: image.bitmap.width, mime: image.mime};
}

test('toCardJpeg shrinks an image wider than 800 px to 800 px', async () => {
  const jpeg = await toCardJpeg(new Jimp({width: 1600, height: 800, color: 0xff0000ff}));
  assert.deepEqual(await decoded(jpeg), {width: 800, mime: 'image/jpeg'});
});

test('toCardJpeg never upscales a small image', async () => {
  const jpeg = await toCardJpeg(new Jimp({width: 300, height: 200, color: 0xff0000ff}));
  assert.deepEqual(await decoded(jpeg), {width: 300, mime: 'image/jpeg'});
});
