import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createMessageHandler } from '../src/handlers/messageHandler.js';
import { UserService } from '../src/services/userService.js';

test('sends instructions on the first message of each local day and uses the alternate sender JID', async () => {
  const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'message-handler-test-'));
  const sentMessages = [];
  let now = new Date(2026, 11, 11, 12);
  const userService = new UserService({
    databasePath: path.join(tempDirectory, 'database.json'),
    now: () => new Date(now)
  });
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
    const incomingMessage = (id, text) => ({
      key: {
        id,
        remoteJid: 'opaque-user@lid',
        remoteJidAlt: '15551234567@s.whatsapp.net',
        participant: '',
        fromMe: false
      },
      message: { conversation: text }
    });

    await handler.handle(
      incomingMessage('incoming-id', 'oi, tudo bem? Este é um texto longo sem pedido.'),
      '15557654321@s.whatsapp.net'
    );
    assert.equal(sentMessages.length, 1);
    assert.match(sentMessages[0].content.text, /!s/);

    await handler.handle(
      incomingMessage('same-day-message', 'mais uma mensagem sem comando'),
      '15557654321@s.whatsapp.net'
    );
    assert.equal(sentMessages.length, 1);

    now = new Date(2026, 11, 12, 12);
    await handler.handle(
      incomingMessage('next-day-message', 'novo dia, ainda sem comando'),
      '15557654321@s.whatsapp.net'
    );

    const database = userService.getUsers();
    assert.equal(database['15551234567@s.whatsapp.net'].dailyCount, 0);
    assert.equal(sentMessages.length, 2);
  } finally {
    await handler.close();
    await fs.rm(tempDirectory, { recursive: true, force: true });
  }
});

test('only explains sticker usage to new contacts and does not promote subscriptions proactively', async () => {
  const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'message-handler-subscription-promo-test-'));
  const sentMessages = [];
  let now = new Date(2026, 11, 11, 12);
  const userService = new UserService({
    databasePath: path.join(tempDirectory, 'database.json'),
    now: () => new Date(now)
  });
  const handler = createMessageHandler({
    socket: {
      async sendMessage(jid, content) {
        sentMessages.push({ jid, content });
        return { key: { id: `reply-${sentMessages.length}` } };
      }
    },
    logger: { info() {}, warn() {}, error() {} },
    userService,
    mediaService: {},
    stickerService: {},
    paymentService: { minimumPlanAmount: 5 },
    subscriptionPaymentDetails: {
      name: 'Alexandre Francisco Valoi Júnior',
      emolaNumber: '86 060 1329',
      mpesaNumber: '85 897 0161'
    }
  });
  const botJid = '15557654321@s.whatsapp.net';
  const message = (id, jid, text) => ({
    key: { id, remoteJid: jid, fromMe: false },
    message: { conversation: text }
  });
  const newContact = '15550000006@s.whatsapp.net';

  try {
    await handler.handle(message('welcome', newContact, 'Olá'), botJid);
    assert.equal(sentMessages.length, 1);
    assert.match(sentMessages[0].content.text, /Bem-vindo/);
    assert.match(sentMessages[0].content.text, /!s/);
    assert.match(sentMessages[0].content.text, /até 10 segundos/);
    assert.doesNotMatch(sentMessages[0].content.text, /MZN|subscrição|M-Pesa|e-Mola/i);

    await handler.handle(message('same-day', newContact, 'Outra mensagem'), botJid);
    assert.equal(sentMessages.length, 1);

    now = new Date(2026, 11, 12, 12);
    await handler.handle(message('next-day', newContact, 'Bom dia'), botJid);
    assert.equal(sentMessages.length, 2);
    assert.match(sentMessages[1].content.text, /até 10 segundos/);
    assert.doesNotMatch(sentMessages[1].content.text, /MZN|subscrição|M-Pesa|e-Mola/i);

    const activeContact = '15550000007@s.whatsapp.net';
    userService.registerUser({ jid: activeContact, phone: '15550000007' });
    userService.storePayment({ provider: 'mpesa', transactionId: 'DLA123456AB', amount: 5 });
    userService.redeemPayment('DLA123456AB', activeContact, 5);
    await handler.handle(message('active-subscriber', activeContact, 'Olá'), botJid);
    assert.equal(sentMessages.length, 2);
  } finally {
    await handler.close();
    await fs.rm(tempDirectory, { recursive: true, force: true });
  }
});

test('responds to the sticker keyword and only processes videos requested with !s', async () => {
  const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'message-handler-sticker-command-test-'));
  const sentMessages = [];
  const downloadedMessages = [];
  const processedVideos = [];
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
    mediaService: {
      async processVideo(video) {
        processedVideos.push(video);
        return { sticker: Buffer.from('webp'), audio: null, animated: true };
      }
    },
    stickerService: {
      async send() {
        return { soundAttached: false, fallback: false };
      }
    },
    downloadMedia: async (message) => {
      downloadedMessages.push(message);
      return Buffer.from('video');
    }
  });
  const message = (id, content) => ({
    key: { id, remoteJid: jid, fromMe: false },
    message: content
  });
  const botJid = '15557654321@s.whatsapp.net';

  try {
    await handler.handle(message('plain-text', { conversation: 'um vídeo muito interessante' }), botJid);
    await handler.handle(message('unrequested-video', { videoMessage: { fileLength: 5 } }), botJid);
    assert.equal(sentMessages.length, 1);
    assert.match(sentMessages[0].content.text, /!s/);
    assert.equal(processedVideos.length, 0);

    await handler.handle(message('keyword', { conversation: 'quero fazer um sticker' }), botJid);
    assert.equal(sentMessages.length, 2);
    assert.match(sentMessages[1].content.text, /!s/);

    await handler.handle(message('command-without-video', { conversation: '!s' }), botJid);
    assert.equal(sentMessages.length, 3);
    assert.match(sentMessages[2].content.text, /selecione o vídeo já enviado/);
    assert.match(sentMessages[2].content.text, /escreva !s/);
    assert.equal(processedVideos.length, 0);

    await handler.handle(message('legacy-command-without-video', { conversation: '!sticker' }), botJid);
    assert.equal(sentMessages.length, 4);
    assert.match(sentMessages[3].content.text, /selecione o vídeo já enviado/);

    await handler.handle(message('caption-video', {
      ephemeralMessage: {
        message: {
          viewOnceMessageV2: {
            message: { videoMessage: { caption: '!s', fileLength: 5 } }
          }
        }
      }
    }), botJid);
    assert.equal(processedVideos.length, 1);
    assert.equal(downloadedMessages[0].key.id, 'caption-video');

    await handler.handle(message('quoted-video-command', {
      extendedTextMessage: {
        text: '!s',
        contextInfo: {
          stanzaId: 'original-video',
          participant: jid,
          quotedMessage: { viewOnceMessage: { message: { videoMessage: { fileLength: 5 } } } }
        }
      }
    }), botJid);
    assert.equal(processedVideos.length, 2);
    assert.equal(downloadedMessages[1].key.id, 'original-video');
    assert.equal(downloadedMessages[1].key.remoteJid, jid);
    assert.equal(userService.getUser(jid).dailyCount, 2);
    assert.ok(sentMessages.every(({ content }) => content.text?.includes('TheGodValoi')));
  } finally {
    await handler.close();
    await fs.rm(tempDirectory, { recursive: true, force: true });
  }
});

test('quotes sticker help and applies its cooldown per chat in groups', async () => {
  const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'message-handler-keyword-cooldown-test-'));
  const sentMessages = [];
  const jid = '120363000000000001@g.us';
  const userService = new UserService({ databasePath: path.join(tempDirectory, 'database.json') });
  let now = 1_000;
  const handler = createMessageHandler({
    socket: {
      async sendMessage(chatJid, content, options) {
        sentMessages.push({ chatJid, content, options });
        return { key: { id: `reply-${sentMessages.length}` } };
      }
    },
    logger: { info() {}, warn() {}, error() {} },
    userService,
    mediaService: {},
    stickerService: {},
    now: () => now,
    keywordHelpCooldownMs: 45_000
  });
  const groupMessage = (id, participant, text) => ({
    key: { id, remoteJid: jid, participant, fromMe: false },
    message: { conversation: text }
  });
  const botJid = '15557654321@s.whatsapp.net';

  try {
    await handler.handle(groupMessage('first', '15550000001@s.whatsapp.net', 'sticker'), botJid);
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].options.quoted.key.id, 'first');

    now += 20_000;
    await handler.handle(groupMessage('cooldown', '15550000002@s.whatsapp.net', 'Quero um sticker'), botJid);
    assert.equal(sentMessages.length, 1);

    now += 26_000;
    await handler.handle(groupMessage('after-cooldown', '15550000003@s.whatsapp.net', 'sticker'), botJid);
    assert.equal(sentMessages.length, 2);
    assert.equal(sentMessages[1].options.quoted.key.id, 'after-cooldown');

    await handler.handle({
      key: { id: 'private-chat', remoteJid: '15550000004@s.whatsapp.net', fromMe: false },
      message: { conversation: 'sticker' }
    }, botJid);
    assert.equal(sentMessages.length, 3);
    assert.equal(sentMessages[2].chatJid, '15550000004@s.whatsapp.net');
  } finally {
    await handler.close();
    await fs.rm(tempDirectory, { recursive: true, force: true });
  }
});

test('offers subscription details only after reaching the private-chat daily limit', async () => {
  const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'message-handler-limit-offer-test-'));
  const sentMessages = [];
  const jid = '15550000008@s.whatsapp.net';
  const userService = new UserService({ databasePath: path.join(tempDirectory, 'database.json') });
  userService.registerUser({ jid, phone: '15550000008' });
  for (let count = 0; count < 3; count += 1) userService.recordCreation(jid);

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
    stickerService: {},
    paymentService: { minimumPlanAmount: 5 },
    subscriptionPaymentDetails: {
      name: 'Alexandre Francisco Valoi Júnior',
      emolaNumber: '86 060 1329',
      mpesaNumber: '85 897 0161'
    }
  });

  try {
    await handler.handle({
      key: { id: 'limit-video', remoteJid: jid, fromMe: false },
      message: { videoMessage: { caption: '!s', fileLength: 5 } }
    }, '15557654321@s.whatsapp.net');

    assert.equal(sentMessages.length, 1);
    assert.match(sentMessages[0].content.text, /atingiu o limite diário/);
    assert.match(sentMessages[0].content.text, /5 MZN por 7 dias/);
    assert.match(sentMessages[0].content.text, /86 060 1329/);
    assert.match(sentMessages[0].content.text, /85 897 0161/);
  } finally {
    await handler.close();
    await fs.rm(tempDirectory, { recursive: true, force: true });
  }
});

test('processes an explicit sticker command on a group video', async () => {
  const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'message-handler-group-command-test-'));
  const sentMessages = [];
  const userJid = '15550000005@s.whatsapp.net';
  const chatJid = '120363000000000002@g.us';
  const userService = new UserService({ databasePath: path.join(tempDirectory, 'database.json') });
  let processedVideos = 0;
  const handler = createMessageHandler({
    socket: {
      async sendMessage(target, content) {
        sentMessages.push({ target, content });
        return { key: { id: `reply-${sentMessages.length}` } };
      }
    },
    logger: { info() {}, warn() {}, error() {} },
    userService,
    mediaService: {
      async processVideo() {
        processedVideos += 1;
        return { sticker: Buffer.from('webp'), audio: null, animated: true };
      }
    },
    stickerService: {
      async send() {
        return { soundAttached: false, fallback: false };
      }
    },
    downloadMedia: async () => Buffer.from('video')
  });

  try {
    await handler.handle({
      key: { id: 'group-video', remoteJid: chatJid, participant: userJid, fromMe: false },
      message: { videoMessage: { caption: '!s', fileLength: 5 } }
    }, '15557654321@s.whatsapp.net');

    assert.equal(processedVideos, 1);
    assert.equal(sentMessages[0].target, chatJid);
    assert.equal(userService.getUser(userJid).dailyCount, 1);
  } finally {
    await handler.close();
    await fs.rm(tempDirectory, { recursive: true, force: true });
  }
});

test('allows each user to set a supported sticker ratio with !r', async () => {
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
      message: { conversation: '!r 9:16' }
    }, '15557654321@s.whatsapp.net');
    assert.equal(userService.getUser(jid).aspectRatio, '9:16');
    assert.match(sentMessages[0].content.text, /9:16/);
    assert.match(sentMessages[0].content.text, /TheGodValoi/);

    await handler.handle({
      key: { id: 'legacy-ratio-id', remoteJid: jid, fromMe: false },
      message: { conversation: '!ratio 4:3' }
    }, '15557654321@s.whatsapp.net');
    assert.equal(userService.getUser(jid).aspectRatio, '4:3');
    assert.match(sentMessages[1].content.text, /4:3/);

    await handler.handle({
      key: { id: 'invalid-ratio-id', remoteJid: jid, fromMe: false },
      message: { conversation: '!r 2:1' }
    }, '15557654321@s.whatsapp.net');
    assert.equal(userService.getUser(jid).aspectRatio, '4:3');
    assert.match(sentMessages[2].content.text, /Proporção inválida/);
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
    message: { videoMessage: { caption: '!s', fileLength: 5 } }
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
