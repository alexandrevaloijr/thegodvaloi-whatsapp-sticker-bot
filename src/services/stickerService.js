import { randomBytes } from 'node:crypto';
import { generateMessageIDV2, prepareWAMessageMedia, proto, WAMessageStatus } from '@whiskeysockets/baileys';
import WebP from 'node-webpmux';

const PATCH_MARKER = Symbol.for('thegodvaloi.soundStickerProtoFields');
const STICKER_PACK_ID = 'com.thegodvaloi.whatsapp-sticker-bot';
const STICKER_PACK_NAME = 'TheGodValoi';
const STICKER_PACK_PUBLISHER = 'Para gerar stickers com áudio, contacte +258 85 897 0161';
const SOUND_STICKER_MESSAGE_FIELD = 134;
const STICKER_AUDIO_MESSAGE_FIELD = 26;
const STICKER_CONTEXT_INFO_FIELD = 17;
const MEDIA_KEY_DOMAIN_INFO_FIELD = 74;
const SERVER_ACK_TIMEOUT_MS = 5000;
const SERVER_ACK_GRACE_MS = 3000;

async function addStickerPackMetadata(sticker) {
  const image = new WebP.Image();
  await image.load(sticker);
  const metadata = Buffer.from(JSON.stringify({
    'sticker-pack-id': STICKER_PACK_ID,
    'sticker-pack-name': STICKER_PACK_NAME,
    'sticker-pack-publisher': STICKER_PACK_PUBLISHER,
    emojis: []
  }));
  const exifHeader = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00
  ]);
  exifHeader.writeUInt32LE(metadata.length, 14);
  image.exif = Buffer.concat([exifHeader, metadata]);
  return image.save(null);
}

function watchForServerRejection(socket, messageId) {
  const eventEmitter = socket.ev;
  if (!eventEmitter?.on || !eventEmitter?.off) {
    return { promise: Promise.resolve({ timedOut: true }), cancel() {} };
  }

  let resolveResult;
  let timer;
  let listener;
  let settled = false;
  let serverStatus;
  const promise = new Promise((resolve) => {
    resolveResult = resolve;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      eventEmitter.off('messages.update', listener);
      resolve(result);
    };
    listener = (updates) => {
      const update = (Array.isArray(updates) ? updates : [updates])
        .find((entry) => entry.key?.id === messageId);
      if (!update) return;
      if (update.update?.status === WAMessageStatus.ERROR) {
        const code = update.update.messageStubParameters?.[0] ?? 'unknown';
        finish({ error: new Error(`WhatsApp rejected sound sticker ${messageId} (ACK ${code}).`) });
        return;
      }

      const status = update.update?.status;
      if (status >= WAMessageStatus.SERVER_ACK) {
        serverStatus = status;
        if (status >= WAMessageStatus.DELIVERY_ACK) {
          finish({ status });
        } else {
          clearTimeout(timer);
          timer = setTimeout(() => finish({ status: serverStatus }), SERVER_ACK_GRACE_MS);
        }
      }
    };
    eventEmitter.on('messages.update', listener);
    timer = setTimeout(() => finish({ timedOut: true }), SERVER_ACK_TIMEOUT_MS);
  });

  return {
    promise,
    cancel() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      eventEmitter.off('messages.update', listener);
      resolveResult({ timedOut: true });
    }
  };
}

function readVarint(buffer, position, end) {
  let value = 0;
  let multiplier = 1;
  while (position < end) {
    const byte = buffer[position++];
    value += (byte & 0x7f) * multiplier;
    if (byte < 0x80) return [value, position];
    multiplier *= 128;
    if (multiplier > Number.MAX_SAFE_INTEGER) throw new RangeError('Invalid protobuf varint');
  }
  throw new RangeError('Truncated protobuf varint');
}

function skipField(buffer, position, wireType, fieldNumber, end) {
  if (wireType === 0) return readVarint(buffer, position, end)[1];
  if (wireType === 1) return position + 8;
  if (wireType === 2) {
    const [length, afterLength] = readVarint(buffer, position, end);
    return afterLength + length;
  }
  if (wireType === 3) {
    while (position < end) {
      const [tag, afterTag] = readVarint(buffer, position, end);
      const nestedField = Math.floor(tag / 8);
      const nestedWireType = tag % 8;
      position = afterTag;
      if (nestedWireType === 4 && nestedField === fieldNumber) return position;
      position = skipField(buffer, position, nestedWireType, nestedField, end);
    }
    throw new RangeError('Unterminated protobuf group');
  }
  if (wireType === 4) return position;
  if (wireType === 5) return position + 4;
  throw new RangeError(`Unsupported protobuf wire type: ${wireType}`);
}

function findLengthDelimitedField(buffer, start, end, fieldNumber) {
  let position = start;
  let found;
  while (position < end) {
    const [tag, afterTag] = readVarint(buffer, position, end);
    const currentField = Math.floor(tag / 8);
    const wireType = tag % 8;
    position = afterTag;
    if (wireType === 2) {
      const [length, afterLength] = readVarint(buffer, position, end);
      const fieldEnd = afterLength + length;
      if (fieldEnd > end) throw new RangeError('Truncated protobuf field');
      if (currentField === fieldNumber) found = buffer.subarray(afterLength, fieldEnd);
      position = fieldEnd;
    } else {
      position = skipField(buffer, position, wireType, currentField, end);
      if (position > end) throw new RangeError('Truncated protobuf field');
    }
  }
  return found;
}

function addNestedMessageField(outerType, propertyName, fieldNumber, innerType) {
  const patchedFields = outerType[PATCH_MARKER] ?? new Set();
  if (patchedFields.has(propertyName) || propertyName in outerType.prototype) return true;

  Object.defineProperty(outerType.prototype, propertyName, {
    configurable: true,
    writable: true,
    value: null
  });

  const originalEncode = outerType.encode;
  const originalDecode = outerType.decode;
  const originalFromObject = outerType.fromObject;
  const originalToObject = outerType.toObject;
  const tag = fieldNumber * 8 + 2;

  outerType.encode = function encode(message, writer) {
    const result = originalEncode.call(this, message, writer);
    const nestedMessage = message?.[propertyName];
    if (nestedMessage != null) innerType.encode(nestedMessage, result.uint32(tag).fork()).ldelim();
    return result;
  };

  outerType.decode = function decode(reader, length, endGroup) {
    const isReader = reader && reader.buf instanceof Uint8Array && Number.isInteger(reader.pos);
    const buffer = isReader ? reader.buf : reader;
    const start = isReader ? reader.pos : 0;
    const end = length === undefined
      ? (isReader ? reader.len : buffer.length)
      : start + length;
    const message = originalDecode.call(this, reader, length, endGroup);
    if (endGroup === undefined && buffer instanceof Uint8Array) {
      const payload = findLengthDelimitedField(buffer, start, end, fieldNumber);
      if (payload !== undefined) message[propertyName] = innerType.decode(payload);
    }
    return message;
  };

  outerType.fromObject = function fromObject(object) {
    const message = originalFromObject.call(this, object);
    const nestedMessage = object?.[propertyName];
    if (nestedMessage != null) message[propertyName] = innerType.fromObject(nestedMessage);
    return message;
  };

  outerType.toObject = function toObject(message, options) {
    const object = originalToObject.call(this, message, options);
    const nestedMessage = message?.[propertyName];
    if (nestedMessage != null) object[propertyName] = innerType.toObject(nestedMessage, options);
    return object;
  };

  patchedFields.add(propertyName);
  Object.defineProperty(outerType, PATCH_MARKER, { value: patchedFields });
  return true;
}

function installSoundStickerProtoPatch() {
  const { Message } = proto;
  const stickerAudioPatched = addNestedMessageField(
    Message.StickerMessage,
    'audioMessage',
    STICKER_AUDIO_MESSAGE_FIELD,
    Message.AudioMessage
  );
  const audioStickerPatched = addNestedMessageField(
    Message,
    'audioStickerMessage',
    SOUND_STICKER_MESSAGE_FIELD,
    Message.FutureProofMessage
  );
  const stickerType = Message.StickerMessage;
  const metadataMarker = Symbol.for('thegodvaloi.soundStickerMediaKeyDomainInfo');
  if (!stickerType[metadataMarker]) {
    const originalEncode = stickerType.encode;
    stickerType.encode = function encode(message, writer) {
      const result = originalEncode.call(this, message, writer);
      const mediaKey = message?.audioMessage?.mediaKey;
      if (mediaKey && !message.contextInfo) {
        result.uint32(STICKER_CONTEXT_INFO_FIELD * 8 + 2).fork()
          .uint32(MEDIA_KEY_DOMAIN_INFO_FIELD * 8 + 2).fork()
          .uint32(1 * 8).int32(1)
          .uint32(2 * 8 + 2).bytes(mediaKey)
          .ldelim()
          .ldelim();
      }
      return result;
    };
    Object.defineProperty(stickerType, metadataMarker, { value: true });
  }
  return stickerAudioPatched && audioStickerPatched;
}

function errorDetails(error) {
  return {
    name: error?.name ?? 'Error',
    message: error?.message ?? String(error),
    statusCode: error?.output?.statusCode ?? error?.statusCode,
    stack: error?.stack
  };
}

export class StickerService {
  constructor({ logger = console } = {}) {
    this.logger = logger;
    try {
      this.soundStickerSupported = installSoundStickerProtoPatch();
    } catch (error) {
      this.soundStickerSupported = false;
      this.logger.error({ err: errorDetails(error) }, 'Could not patch Baileys protobuf for sound stickers.');
    }
  }

  async send(socket, jid, { sticker, audio, audioSeconds, animated = false }) {
    const stickerWithMetadata = await addStickerPackMetadata(sticker);
    if (!audio || !this.soundStickerSupported) {
      if (audio && !this.soundStickerSupported) {
        this.logger.warn('Sound sticker protobuf patch unavailable; sending a regular sticker instead.');
      }
      await socket.sendMessage(jid, { sticker: stickerWithMetadata });
      return { soundAttached: false, fallback: Boolean(audio) };
    }

    let relayAccepted = false;
    let relayMessageId;
    try {
      if (typeof socket.waUploadToServer !== 'function') {
        throw new Error('Baileys socket does not expose waUploadToServer.');
      }
      const uploadOptions = { upload: socket.waUploadToServer, logger: this.logger };
      const [stickerMedia, audioMedia] = await Promise.all([
        prepareWAMessageMedia({ sticker: stickerWithMetadata }, uploadOptions),
        prepareWAMessageMedia({
          audio,
          mimetype: 'audio/ogg; codecs=opus',
          seconds: audioSeconds,
          ptt: false
        }, uploadOptions)
      ]);

      Object.assign(stickerMedia.stickerMessage, {
        mimetype: 'image/webp',
        isAnimated: Boolean(animated),
        width: 512,
        height: 512,
        stickerSentTs: Date.now(),
        isAvatar: false,
        isAiSticker: false,
        isLottie: false,
        mediaKeyDomain: 1,
        audioMessage: audioMedia.audioMessage
      });

      const encodedMessage = proto.Message.fromObject({
        audioStickerMessage: {
          message: { stickerMessage: stickerMedia.stickerMessage }
        },
        messageContextInfo: { messageSecret: randomBytes(32) }
      });
      // Baileys reads the inherited sticker for mediatype, while protobuf must serialize only audioStickerMessage.
      const soundStickerMessage = Object.assign(
        Object.create({ stickerMessage: stickerMedia.stickerMessage }),
        encodedMessage
      );
      const messageId = generateMessageIDV2(socket.user?.id);
      const ackWatcher = watchForServerRejection(socket, messageId);
      try {
        await socket.relayMessage(jid, soundStickerMessage, { messageId });
        relayAccepted = true;
        relayMessageId = messageId;
        const ack = await ackWatcher.promise;
        if (ack.error) throw ack.error;
        if (ack.timedOut) {
          this.logger.warn({
            jid,
            messageId
          }, 'No final ACK was observed for the sound sticker relay; no regular sticker fallback is sent because delivery state is unknown.');
          return { soundAttached: false, fallback: false, messageId, ackUnconfirmed: true };
        }
        this.logger.info({
          jid,
          messageId,
          ackStatus: WAMessageStatus[ack.status] ?? ack.status
        }, 'Sound sticker relay received a WhatsApp ACK.');
      } finally {
        ackWatcher.cancel();
      }
      return { soundAttached: true, fallback: false, messageId };
    } catch (error) {
      if (relayAccepted) {
        this.logger.warn(
          { jid, err: errorDetails(error), messageId: relayMessageId },
          'Sound sticker relay returned a later server response; no regular sticker fallback is sent because a sticker may arrive later.'
        );
        return { soundAttached: false, fallback: false, messageId: relayMessageId, serverRejected: true };
      }
      this.logger.error(
        { jid, err: errorDetails(error) },
        'Sound sticker upload or relay failed; attempting a regular sticker fallback.'
      );
      try {
        await socket.sendMessage(jid, { sticker: stickerWithMetadata });
        this.logger.warn({ jid }, 'Regular sticker fallback sent without audio.');
        return { soundAttached: false, fallback: true };
      } catch (fallbackError) {
        this.logger.error(
          { jid, err: errorDetails(fallbackError), soundStickerError: errorDetails(error) },
          'Sound sticker and regular sticker fallback both failed.'
        );
        throw new AggregateError(
          [error, fallbackError],
          'Sound sticker and fallback sticker could not be sent.'
        );
      }
    }
  }
}
