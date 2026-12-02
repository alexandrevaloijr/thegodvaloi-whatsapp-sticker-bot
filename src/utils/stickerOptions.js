export const DEFAULT_STICKER_ASPECT_RATIO = '1:1';
export const STICKER_ASPECT_RATIOS = Object.freeze(['1:1', '9:16', '16:9', '4:3', '3:4']);

export function getStickerViewport(aspectRatio, maxDimension) {
  if (!STICKER_ASPECT_RATIOS.includes(aspectRatio)) {
    throw new RangeError(`Unsupported sticker aspect ratio: ${aspectRatio}`);
  }
  if (!Number.isInteger(maxDimension) || maxDimension <= 0) {
    throw new RangeError('maxDimension must be a positive integer');
  }

  const [ratioWidth, ratioHeight] = aspectRatio.split(':').map(Number);
  if (ratioWidth >= ratioHeight) {
    return {
      width: maxDimension,
      height: Math.round(maxDimension * ratioHeight / ratioWidth)
    };
  }
  return {
    width: Math.round(maxDimension * ratioWidth / ratioHeight),
    height: maxDimension
  };
}
