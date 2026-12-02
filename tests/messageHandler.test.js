import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createMessageHandler } from '../src/handlers/messageHandler.js';
import { UserService } from '../src/services/userService.js';

test('uses alternate sender JID when participant is an empty string', async () => {
  const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'message-handler-test-'));
  const sentMessages = [];
  const userService = new UserService({ databasePath: path.join(tempDirectory, 'database.json') });
  const handler = createMessageHandler({
    socket: {
      async sendMessage(jid, content) {
        sentMessages.push({ jid, content });
        return { key: { id: 'reply-id' } };
      }
    },
    logger: { info() {}, warn() {}, error() {} },
    userService,
    mediaService: {},
    stickerService: {}
  });

  try {
    await handler.handle({
      key: {
        id: 'incoming-id',
        remoteJid: 'opaque-user@lid',
        remoteJidAlt: '15551234567@s.whatsapp.net',
        participant: '',
        fromMe: false
      },
      message: { conversation: 'oi' }
    }, '15557654321@s.whatsapp.net');

    const database = userService.getUsers();
    assert.equal(database['15551234567@s.whatsapp.net'].dailyCount, 0);
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].jid, 'opaque-user@lid');
    assert.match(sentMessages[0].content.text, /TheGodValoi/);
  } finally {
    await handler.close();
    await fs.rm(tempDirectory, { recursive: true, force: true });
  }
});

test('allows each user to set a supported sticker ratio with !ratio', async () => {
  const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'message-handler-ratio-test-'));
  const sentMessages = [];
  const jid = '15551234567@s.whatsapp.net';
  const userService = new UserService({ databasePath: path.join(tempDirectory, 'database.json') });
  const handler = createMessageHandler({
    socket: {
      async sendMessage(chatJid, content) {
        sentMessages.push({ chatJid, content });
        return { key: { id: `reply-${sentMessages.length}` } };
      }
    },
    logger: { info() {}, warn() {}, error() {} },
    userService,
    mediaService: {},
    stickerService: {}
  });

  try {
    await handler.handle({
      key: { id: 'ratio-id', remoteJid: jid, fromMe: false },
      message: { conversation: '!ratio 9:16' }
    }, '15557654321@s.whatsapp.net');
    assert.equal(userService.getUser(jid).aspectRatio, '9:16');
    assert.match(sentMessages[0].content.text, /9:16/);
    assert.match(sentMessages[0].content.text, /TheGodValoi/);

    await handler.handle({
      key: { id: 'invalid-ratio-id', remoteJid: jid, fromMe: false },
      message: { conversation: '!ratio 2:1' }
    }, '15557654321@s.whatsapp.net');
    assert.equal(userService.getUser(jid).aspectRatio, '9:16');
    assert.match(sentMessages[1].content.text, /Proporção inválida/);
  } finally {
    await handler.close();
    await fs.rm(tempDirectory, { recursive: true, force: true });
  }
});

test('rejects another video while the previous sticker is still processing', async () => {
  const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'message-handler-video-throttle-test-'));
  const sentMessages = [];
  const jid = '15551234567@s.whatsapp.net';
  const userService = new UserService({ databasePath: path.join(tempDirectory, 'database.json') });
  let markProcessingStarted;
  let finishProcessing;
  const processingStarted = new Promise((resolve) => { markProcessingStarted = resolve; });
  const processingGate = new Promise((resolve) => { finishProcessing = resolve; });
  let processedVideos = 0;
  let sentStickers = 0;
  const handler = createMessageHandler({
    socket: {
      async sendMessage(chatJid, content) {
        sentMessages.push({ chatJid, content });
        return { key: { id: `reply-${sentMessages.length}` } };
      }
    },
    logger: { info() {}, warn() {}, error() {} },
    userService,
    mediaService: {
      async processVideo() {
        processedVideos += 1;
        markProcessingStarted();
        await processingGate;
        return { sticker: Buffer.from('webp'), audio: null, animated: true };
      }
    },
    stickerService: {
      async send() {
        sentStickers += 1;
        return { soundAttached: false, fallback: false };
      }
    },
    downloadMedia: async () => Buffer.from('video')
  });
  const videoMessage = (id) => ({
    key: { id, remoteJid: jid, fromMe: false },
    message: { videoMessage: { fileLength: 5 } }
  });

  try {
    const firstVideo = handler.handle(videoMessage('video-1'), '15557654321@s.whatsapp.net');
    await processingStarted;

    await handler.handle(videoMessage('video-2'), '15557654321@s.whatsapp.net');
    assert.equal(processedVideos, 1);
    assert.equal(sentStickers, 0);
    assert.match(sentMessages.at(-1).content.text, /Aguarde recebê-lo antes de enviar outro vídeo/);
    assert.match(sentMessages.at(-1).content.text, /TheGodValoi/);

    finishProcessing();
    await firstVideo;

    assert.equal(processedVideos, 1);
    assert.equal(sentStickers, 1);
    assert.equal(userService.getUser(jid).dailyCount, 1);
  } finally {
    finishProcessing();
    await handler.close();
    await fs.rm(tempDirectory, { recursive: true, force: true });
  }
});
