import fs from 'node:fs/promises';
import path from 'node:path';

export const PENDING_MEDIA_TTL_MS = 5 * 60 * 1000;

export async function removeFiles(paths = []) {
  await Promise.all(paths.filter(Boolean).map((filePath) => fs.rm(filePath, { force: true })));
}

export function startPendingMediaCleaner(pendingMedia, intervalMs = 30_000) {
  const timer = setInterval(async () => {
    const now = Date.now();
    for (const [key, pending] of pendingMedia) {
      if (pending.expiresAt <= now) {
        pendingMedia.delete(key);
        try {
          await removeFiles([pending.imagePath, pending.audioPath]);
        } catch (error) {
          console.error('Failed to remove expired pending media:', error);
        }
      }
    }
  }, intervalMs);
  timer.unref();
  return timer;
}

export async function createTempDirectory(baseDirectory) {
  await fs.mkdir(baseDirectory, { recursive: true });
  return fs.mkdtemp(path.join(baseDirectory, 'sticker-'));
}
