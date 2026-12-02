import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getStickerViewport } from '../src/utils/stickerOptions.js';

test('maps supported aspect ratios into the fixed 512 square sticker canvas', () => {
  assert.deepEqual(getStickerViewport('1:1', 512), { width: 512, height: 512 });
  assert.deepEqual(getStickerViewport('9:16', 512), { width: 288, height: 512 });
  assert.deepEqual(getStickerViewport('16:9', 512), { width: 512, height: 288 });
  assert.deepEqual(getStickerViewport('4:3', 512), { width: 512, height: 384 });
  assert.deepEqual(getStickerViewport('3:4', 512), { width: 384, height: 512 });
  assert.throws(() => getStickerViewport('2:1', 512), /Unsupported sticker aspect ratio/);
});
