import {test} from 'node:test';
import assert from 'node:assert/strict';
import {resolveImage, resolveImageUrl} from './imageResolver.ts';

test('resolveImageUrl returns the enclosure URL when imageField is "enclosure"', () => {
  const item = {enclosures: [{url: 'https://example.com/a.jpg', length: 100, type: 'image/jpeg'}]};
  assert.equal(resolveImageUrl(item, 'enclosure'), 'https://example.com/a.jpg');
});

test('resolveImageUrl returns the media:content URL when imageField is "media:content"', () => {
  const item = {media: {contents: [{url: 'https://example.com/b.jpg'}]}};
  assert.equal(resolveImageUrl(item, 'media:content'), 'https://example.com/b.jpg');
});

test('resolveImageUrl finds a media:content URL nested inside a media:group', () => {
  const item = {media: {groups: [{contents: [{url: 'https://example.com/c.jpg'}]}]}};
  assert.equal(resolveImageUrl(item, 'media:content'), 'https://example.com/c.jpg');
});

test('resolveImageUrl returns undefined when imageField is unset', () => {
  const item = {enclosures: [{url: 'https://example.com/a.jpg', length: 100, type: 'image/jpeg'}]};
  assert.equal(resolveImageUrl(item, undefined), undefined);
});

test('resolveImageUrl returns undefined when imageField is unset and empty', () => {
  const item = {enclosures: [{url: 'https://example.com/a.jpg', length: 100, type: 'image/jpeg'}]};
  assert.equal(resolveImageUrl(item, ''), undefined);
});

test('resolveImageUrl falls back to undefined for an unrecognized imageField value, not an error', () => {
  const item = {enclosures: [{url: 'https://example.com/a.jpg', length: 100, type: 'image/jpeg'}]};
  assert.equal(resolveImageUrl(item, 'itunes:image'), undefined);
});

test('resolveImageUrl returns undefined when the named location is present but empty', () => {
  assert.equal(resolveImageUrl({enclosures: []}, 'enclosure'), undefined);
  assert.equal(resolveImageUrl({media: {}}, 'media:content'), undefined);
});

test('resolveImageUrl ignores a non-image enclosure', () => {
  // Break caught: a podcast <enclosure type="audio/mpeg"> handed to the image
  // downloader as a post image. Pre-migration only accepted image/* or no type.
  const item = {enclosures: [{url: 'https://example.com/ep.mp3', type: 'audio/mpeg'}]};
  assert.equal(resolveImageUrl(item, 'enclosure'), undefined);
});

test('resolveImageUrl skips a non-image enclosure and takes a later image one', () => {
  const item = {
    enclosures: [
      {url: 'https://example.com/ep.mp3', type: 'audio/mpeg'},
      {url: 'https://example.com/cover.jpg', type: 'image/jpeg'},
    ],
  };
  assert.equal(resolveImageUrl(item, 'enclosure'), 'https://example.com/cover.jpg');
});

test('resolveImageUrl ignores a non-image media:content', () => {
  const item = {media: {contents: [{url: 'https://example.com/clip.mp4', type: 'video/mp4'}]}};
  assert.equal(resolveImageUrl(item, 'media:content'), undefined);
});

test('resolveImageUrl skips a non-image media:content and takes a later image one', () => {
  const item = {
    media: {
      contents: [
        {url: 'https://example.com/clip.mp4', type: 'video/mp4'},
        {url: 'https://example.com/still.png', type: 'image/png'},
      ],
    },
  };
  assert.equal(resolveImageUrl(item, 'media:content'), 'https://example.com/still.png');
});

test('resolveImageUrl accepts an entry with no type at all', () => {
  // media:content routinely omits type; dropping those would be a regression too.
  assert.equal(
    resolveImageUrl({media: {contents: [{url: 'https://example.com/b.jpg'}]}}, 'media:content'),
    'https://example.com/b.jpg',
  );
});

// Guardian items list a 140-px media:content first and a 460-px one second; taking the first
// stretched a 140-px thumbnail to an 800-px card.
test('resolveImageUrl takes the widest declared media:content, not the first', () => {
  const item = {
    media: {
      contents: [
        {url: 'https://example.com/140.jpg', width: 140},
        {url: 'https://example.com/460.jpg', width: 460},
      ],
    },
  };
  assert.equal(resolveImageUrl(item, 'media:content'), 'https://example.com/460.jpg');
});

test('resolveImageUrl ranks a media:content without a width after one with a width', () => {
  const item = {
    media: {
      contents: [
        {url: 'https://example.com/none.jpg'},
        {url: 'https://example.com/300.jpg', width: 300},
      ],
    },
  };
  assert.equal(resolveImageUrl(item, 'media:content'), 'https://example.com/300.jpg');
});

test('resolveImageUrl keeps the first media:content when none declares a width', () => {
  const item = {
    media: {contents: [{url: 'https://example.com/a.jpg'}, {url: 'https://example.com/b.jpg'}]},
  };
  assert.equal(resolveImageUrl(item, 'media:content'), 'https://example.com/a.jpg');
});

test('resolveImageUrl keeps the first of two equally wide media:content images', () => {
  const item = {
    media: {
      contents: [
        {url: 'https://example.com/a.jpg', width: 460},
        {url: 'https://example.com/b.jpg', width: 460},
      ],
    },
  };
  assert.equal(resolveImageUrl(item, 'media:content'), 'https://example.com/a.jpg');
});

test('resolveImageUrl reads a string width and ignores a non-numeric one', () => {
  const item = {
    media: {
      contents: [
        {url: 'https://example.com/junk.jpg', width: 'wide'},
        {url: 'https://example.com/460.jpg', width: 460},
        {url: 'https://example.com/1200.jpg', width: '1200'},
      ],
    },
  };
  assert.equal(resolveImageUrl(item, 'media:content'), 'https://example.com/1200.jpg');
  assert.deepEqual(resolveImage(item, 'media:content'), {
    imageUrl: 'https://example.com/1200.jpg',
    imageWidth: 1200,
  });
});

test('resolveImageUrl skips a wider non-image media:content', () => {
  const item = {
    media: {
      contents: [
        {url: 'https://example.com/clip.mp4', type: 'video/mp4', width: 1920},
        {url: 'https://example.com/460.jpg', width: 460},
      ],
    },
  };
  assert.equal(resolveImageUrl(item, 'media:content'), 'https://example.com/460.jpg');
});

test('resolveImageUrl takes the widest media:content inside media:group when there is no top-level one', () => {
  const item = {
    media: {
      groups: [
        {contents: [{url: 'https://example.com/140.jpg', width: 140}]},
        {contents: [{url: 'https://example.com/460.jpg', width: 460}]},
      ],
    },
  };
  assert.equal(resolveImageUrl(item, 'media:content'), 'https://example.com/460.jpg');
});

test('resolveImage gives no width for an enclosure', () => {
  const item = {enclosures: [{url: 'https://example.com/a.jpg', type: 'image/jpeg'}]};
  assert.deepEqual(resolveImage(item, 'enclosure'), {imageUrl: 'https://example.com/a.jpg'});
});
