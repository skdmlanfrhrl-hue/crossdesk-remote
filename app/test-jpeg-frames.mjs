// Run node --import tsx --test ../app/test-jpeg-frames.mjs from signaling-server.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LatestJpegFrames } from './src/jpegFrames.ts';

function useImages(t) {
  const images = [];
  globalThis.window = globalThis;
  globalThis.Image = class {
    constructor() { images.push(this); }
    removeAttribute(name) { delete this[name]; }
  };
  t.after(() => { delete globalThis.Image; delete globalThis.window; });
  return images;
}

test('JPEG decoding keeps one active image and the latest pending image', t => {
  const images = useImages(t);
  const painted = [];
  const frames = new LatestJpegFrames(image => painted.push(image));
  const jpeg = () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer;
  frames.push(new Uint8Array([1, 2, 3]).buffer);
  assert.equal(images.length, 0);
  frames.push(jpeg());
  for (let i = 0; i < 30; i++) frames.push(jpeg());
  assert.equal(images.length, 1);
  images[0].onload();
  assert.equal(images.length, 2);
  images[1].onload();
  assert.deepEqual(painted, images);
  frames.close();
});

test('a stuck decode is dropped, the latest frame is decoded and closing is clean', t => {
  const images = useImages(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const painted = [];
  const frames = new LatestJpegFrames(image => painted.push(image));
  const jpeg = new Blob([new Uint8Array([0xff, 0xd8])], { type: 'image/jpeg' });
  frames.push(jpeg);
  frames.push(jpeg);
  t.mock.timers.tick(2600);
  assert.equal(images[0].onload, null);
  assert.equal(images.length, 2);
  assert.deepEqual(painted, []);
  images[1].onload();
  assert.deepEqual(painted, [images[1]]);
  frames.push(jpeg);
  frames.close();
  assert.equal(images[2].onload, null);
  assert.equal(images[2].src, undefined);
  t.mock.timers.tick(3000);
  assert.deepEqual(painted, [images[1]]);
});
