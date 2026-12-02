import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createTempDirectory } from '../utils/tempCleaner.js';
import { DEFAULT_STICKER_ASPECT_RATIO, getStickerViewport } from '../utils/stickerOptions.js';

const MAX_ANIMATED_STICKER_BYTES = 500_000;
const MAX_STATIC_STICKER_BYTES = 100_000;

const STICKER_PROFILES = {
  animated: [
    { fps: 10, quality: 50, contentSize: 512 },
    { fps: 8, quality: 40, contentSize: 448 },
    { fps: 6, quality: 30, contentSize: 384 },
    { fps: 5, quality: 20, contentSize: 320 },
    { fps: 4, quality: 15, contentSize: 256 }
  ],
  static: [
    { quality: 60, contentSize: 512 },
    { quality: 50, contentSize: 448 },
    { quality: 40, contentSize: 384 },
    { quality: 30, contentSize: 320 },
    { quality: 20, contentSize: 256 }
  ]
};

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', (error) => reject(new Error(`Unable to run ${command}: ${error.message}`)));
    child.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} exited with code ${code}: ${stderr.trim() || 'no diagnostic output'}`));
    });
  });
}

function runCapture(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', (error) => reject(new Error(`Unable to run ${command}: ${error.message}`)));
    child.once('close', (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`${command} exited with code ${code}: ${stderr.trim() || 'no diagnostic output'}`));
    });
  });
}

export class MediaService {
  constructor({
    maxDurationSeconds = 10,
    ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg',
    ffprobePath = process.env.FFPROBE_PATH || 'ffprobe',
    tempDirectory = path.join(os.tmpdir(), 'thegodvaloi-sticker-bot'),
    logger = console
  } = {}) {
    if (!Number.isFinite(maxDurationSeconds) || maxDurationSeconds <= 0) {
      throw new RangeError('maxDurationSeconds must be positive');
    }
    this.maxDurationSeconds = maxDurationSeconds;
    this.ffmpegPath = ffmpegPath;
    this.ffprobePath = ffprobePath;
    this.tempDirectory = tempDirectory;
    this.logger = logger;
  }

  async #withFiles(files, operation) {
    const directory = await createTempDirectory(this.tempDirectory);
    try {
      const paths = {};
      for (const [name, buffer] of Object.entries(files)) {
        paths[name] = path.join(directory, `${randomUUID()}${name === 'image' ? '.img' : name === 'video' ? '.mp4' : '.audio'}`);
        await fs.writeFile(paths[name], buffer);
      }
      return await operation(paths, directory);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }

  async #hasAudio(videoPath) {
    const output = await runCapture(this.ffprobePath, [
      '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=index', '-of', 'csv=p=0', videoPath
    ]);
    return Boolean(output.trim());
  }

  async #getAudioDuration(audioPath) {
    const output = await runCapture(this.ffprobePath, [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', audioPath
    ]);
    const duration = Number(output.trim());
    if (!Number.isFinite(duration) || duration <= 0) {
      throw new Error(`Could not determine audio duration for ${audioPath}`);
    }
    return Math.max(1, Math.round(Math.min(this.maxDurationSeconds, duration)));
  }

  async #makeSticker(inputPath, outputPath, animated, aspectRatio) {
    const profiles = STICKER_PROFILES[animated ? 'animated' : 'static'];
    const maxBytes = animated ? MAX_ANIMATED_STICKER_BYTES : MAX_STATIC_STICKER_BYTES;
    let outputBytes = 0;

    for (const [index, profile] of profiles.entries()) {
      this.logger.info({
        animated,
        attempt: index + 1,
        fps: profile.fps ?? null,
        quality: profile.quality,
        contentSize: profile.contentSize
      }, 'Encoding WebP sticker.');
      const filters = ['setpts=PTS-STARTPTS'];
      if (animated) filters.push(`fps=${profile.fps}`);
      const viewport = getStickerViewport(aspectRatio, profile.contentSize);
      filters.push(
        `scale=${viewport.width}:${viewport.height}:force_original_aspect_ratio=increase:flags=lanczos`,
        `crop=${viewport.width}:${viewport.height}`,
        'format=rgba',
        'pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
        'format=yuva420p'
      );
      const args = [
        '-hide_banner', '-loglevel', 'error', '-y', '-i', inputPath,
        '-t', String(this.maxDurationSeconds)
      ];
      if (animated) args.push('-an');
      else args.push('-frames:v', '1');
      args.push(
        '-vf', filters.join(','),
        '-c:v', 'libwebp', '-lossless', '0',
        '-q:v', String(profile.quality), '-compression_level', '4',
        '-loop', '0', '-fps_mode', 'passthrough',
        '-avoid_negative_ts', 'make_zero', '-f', 'webp', outputPath
      );
      await run(this.ffmpegPath, args);
      outputBytes = (await fs.stat(outputPath)).size;
      if (outputBytes <= maxBytes) {
        this.logger.info({
          animated,
          attempt: index + 1,
          stickerBytes: outputBytes,
          maxBytes
        }, 'WebP sticker meets the size limit.');
        return fs.readFile(outputPath);
      }
      this.logger.warn({
        animated,
        attempt: index + 1,
        stickerBytes: outputBytes,
        maxBytes
      }, 'WebP sticker exceeds the size limit; retrying with stronger compression.');
    }

    throw new Error(
      `Compressed ${animated ? 'animated' : 'static'} WebP is ${outputBytes} bytes; maximum is ${maxBytes} bytes.`
    );
  }

  async #makeAudio(inputPath, outputPath, isVideo = false) {
    const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', inputPath];
    args.push('-map', '0:a:0');
    if (isVideo) args.push('-vn');
    args.push(
      '-t', String(this.maxDurationSeconds), '-ac', '1', '-ar', '48000',
      '-af', 'asetpts=PTS-STARTPTS', '-c:a', 'libopus', '-b:a', '48k',
      '-application', 'audio', '-vbr', 'on', '-compression_level', '10',
      '-frame_duration', '20', '-avoid_negative_ts', 'make_zero', '-f', 'ogg', outputPath
    );
    await run(this.ffmpegPath, args);
    return fs.readFile(outputPath);
  }

  async processVideo(videoBuffer, aspectRatio = DEFAULT_STICKER_ASPECT_RATIO) {
    return this.#withFiles({ video: videoBuffer }, async ({ video }, directory) => {
      const stickerPath = path.join(directory, 'sticker.webp');
      const hasAudio = await this.#hasAudio(video);
      const sticker = await this.#makeSticker(video, stickerPath, true, aspectRatio);
      let audio = null;
      let audioSeconds;
      if (hasAudio) {
        const audioPath = path.join(directory, 'audio.ogg');
        audio = await this.#makeAudio(video, audioPath, true);
        audioSeconds = await this.#getAudioDuration(audioPath);
      }
      return { sticker, audio, audioSeconds, animated: true };
    });
  }

  async processImageAudio(imageBuffer, audioBuffer, aspectRatio = DEFAULT_STICKER_ASPECT_RATIO) {
    return this.#withFiles({ image: imageBuffer, audio: audioBuffer }, async ({ image, audio }, directory) => {
      const sticker = await this.#makeSticker(image, path.join(directory, 'sticker.webp'), false, aspectRatio);
      const audioPath = path.join(directory, 'audio.ogg');
      const audioFile = await this.#makeAudio(audio, audioPath);
      const audioSeconds = await this.#getAudioDuration(audioPath);
      return { sticker, audio: audioFile, audioSeconds, animated: false };
    });
  }
}
