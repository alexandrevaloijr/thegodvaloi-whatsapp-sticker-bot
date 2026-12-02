import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { proto, WAMessageStatus } from '@whiskeysockets/baileys';
import { StickerService } from '../src/services/stickerService.js';

const quietLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {}
};

test('sound sticker protobuf round-trips the wrapper and attached audio', () => {
  new StickerService({ logger: quietLogger });
  const stickerMessage = {
    mimetype: 'image/webp',
    width: 512,
    height: 512,
    isAnimated: true,
    mediaKeyDomain: 1,
    audioMessage: {
      mimetype: 'audio/ogg; codecs=opus',
      mediaKey: Buffer.alloc(32, 2),
      seconds: 4
    }
  };
  const encodedMessage = proto.Message.fromObject({
    audioStickerMessage: {
      message: { stickerMessage }
    },
    messageContextInfo: { messageSecret: Buffer.alloc(32, 1) }
  });
  const message = Object.assign(Object.create({ stickerMessage }), encodedMessage);

  assert.equal(Object.prototype.hasOwnProperty.call(message, 'stickerMessage'), false);
  assert.equal(message.stickerMessage.width, 512);
  const encoded = proto.Message.encode(message).finish();
  const decoded = proto.Message.decode(encoded);
  const sticker = decoded.audioStickerMessage.message.stickerMessage;

  assert.equal(Boolean(decoded.stickerMessage), false);
  assert.equal(sticker.width, 512);
  assert.equal(sticker.isAnimated, true);
  assert.equal(sticker.audioMessage.mimetype, 'audio/ogg; codecs=opus');
  assert.equal(sticker.audioMessage.seconds, 4);
  assert.equal(sticker.mediaKeyDomain, 1);
  assert.ok(sticker.contextInfo);
  assert.equal(decoded.messageContextInfo.messageSecret.length, 32);
});

test('uploads both media parts and relays one sound sticker message', async () => {
  const service = new StickerService({ logger: quietLogger });
  const ev = new EventEmitter();
  const uploads = [];
  const relays = [];
  const sends = [];
  const socket = {
    ev,
    user: { id: '15551234567:1@s.whatsapp.net' },
    async waUploadToServer(_filePath, { mediaType }) {
      uploads.push(mediaType);
      return { mediaUrl: `https://example.invalid/${mediaType}`, directPath: `/media/${mediaType}` };
    },
    async relayMessage(jid, message, options) {
      relays.push({ jid, message, options });
      queueMicrotask(() => ev.emit('messages.update', [{
        key: { id: options.messageId },
        update: { status: WAMessageStatus.DELIVERY_ACK }
      }]));
    },
    async sendMessage(jid, message) {
      sends.push({ jid, message });
    }
  };

  const result = await service.send(socket, '15557654321@s.whatsapp.net', {
    sticker: Buffer.from('webp-test-data'),
    audio: Buffer.from('opus-test-data'),
    audioSeconds: 2,
    animated: true
  });

  assert.deepEqual(uploads.sort(), ['audio', 'sticker']);
  assert.equal(relays.length, 1);
  assert.equal(sends.length, 0);
  assert.ok(relays[0].message.stickerMessage);
  assert.equal(relays[0].message.audioStickerMessage.message.stickerMessage.audioMessage.seconds, 2);
  assert.equal(relays[0].message.messageContextInfo.messageSecret.length, 32);
  assert.deepEqual(result, { soundAttached: true, fallback: false, messageId: relays[0].options.messageId });
});

test('falls back to a normal sticker and logs a relay rejection', async () => {
  const errors = [];
  const logger = { ...quietLogger, error: (...args) => errors.push(args) };
  const service = new StickerService({ logger });
  const sent = [];
  const uploads = [];
  const socket = {
    user: { id: '15551234567:1@s.whatsapp.net' },
    async waUploadToServer(_filePath, { mediaType }) {
      uploads.push(mediaType);
      return { mediaUrl: `https://example.invalid/${mediaType}`, directPath: `/media/${mediaType}` };
    },
    async relayMessage() {
      throw new Error('server rejected sound sticker');
    },
    async sendMessage(jid, message) {
      sent.push({ jid, message });
    }
  };
  const sticker = Buffer.from('webp-test-data');

  const result = await service.send(socket, '15557654321@s.whatsapp.net', {
    sticker,
    audio: Buffer.from('opus-test-data'),
    audioSeconds: 2
  });

  assert.deepEqual(result, { soundAttached: false, fallback: true });
  assert.deepEqual(uploads.sort(), ['audio', 'sticker']);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].message.sticker, sticker);
  assert.equal(errors.length, 1);
  assert.match(errors[0][0].err.message, /server rejected sound sticker/);
});

test('falls back when Baileys reports an asynchronous sound sticker rejection', async () => {
  const errors = [];
  const logger = { ...quietLogger, error: (...args) => errors.push(args) };
  const service = new StickerService({ logger });
  const ev = new EventEmitter();
  const sent = [];
  const socket = {
    ev,
    user: { id: '15551234567:1@s.whatsapp.net' },
    async waUploadToServer(_filePath, { mediaType }) {
      return { mediaUrl: `https://example.invalid/${mediaType}`, directPath: `/media/${mediaType}` };
    },
    async relayMessage(_jid, _message, { messageId }) {
      queueMicrotask(() => {
        ev.emit('messages.update', [{
          key: { id: messageId },
          update: { status: WAMessageStatus.SERVER_ACK }
        }]);
        setTimeout(() => ev.emit('messages.update', [{
          key: { id: messageId },
          update: {
            status: WAMessageStatus.ERROR,
            messageStubParameters: ['479']
          }
        }]), 20);
      });
    },
    async sendMessage(jid, message) {
      sent.push({ jid, message });
    }
  };
  const sticker = Buffer.from('webp-test-data');

  const result = await service.send(socket, '15557654321@s.whatsapp.net', {
    sticker,
    audio: Buffer.from('opus-test-data'),
    audioSeconds: 2
  });

  assert.deepEqual(result, { soundAttached: false, fallback: true });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].message.sticker, sticker);
  assert.equal(errors.length, 1);
  assert.match(errors[0][0].err.message, /ACK 479/);
});
