import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { downloadMediaMessage } from '@whiskeysockets/baileys';
import { DEFAULT_STICKER_ASPECT_RATIO, STICKER_ASPECT_RATIOS } from '../utils/stickerOptions.js';
import { PENDING_MEDIA_TTL_MS, removeFiles, startPendingMediaCleaner } from '../utils/tempCleaner.js';

const SIGNATURE = '\n\n— *TheGodValoi*';
const HELP_TEXT = `Envie um vídeo curto (até 10 segundos) ou uma imagem + áudio para gerar um sticker. Ajuste seu enquadramento com !ratio ${STICKER_ASPECT_RATIOS.join(', ')}.`;

export function signedText(text) {
  return `${text}${SIGNATURE}`;
}

function getContent(message) {
  let content = message.message ?? {};
  if (content.ephemeralMessage?.message) content = content.ephemeralMessage.message;
  if (content.viewOnceMessage?.message) content = content.viewOnceMessage.message;
  if (content.viewOnceMessageV2?.message) content = content.viewOnceMessageV2.message;
  if (content.audioStickerMessage?.message) content = content.audioStickerMessage.message;
  for (const type of ['imageMessage', 'videoMessage', 'audioMessage', 'stickerMessage', 'documentMessage', 'conversation', 'extendedTextMessage']) {
    if (content[type]) return { type, value: content[type] };
  }
  return { type: 'unsupported', value: null };
}

function sanitizeStickerDiagnostic(value, key = '') {
  if (/^(url|directPath|mediaKey|fileSha256|fileEncSha256|contextInfo)$/i.test(key)) return '[redacted]';
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return `[bytes:${value.length}]`;
  if (Array.isArray(value)) return value.map((item) => sanitizeStickerDiagnostic(item));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, childValue]) => [
        childKey,
        sanitizeStickerDiagnostic(childValue, childKey)
      ])
    );
  }
  return value;
}

function logIncomingSticker(message) {
  try {
    const outerMessage = message.message ?? {};
    const sticker = getContent(message).value;
    const audioSticker = outerMessage.audioStickerMessage;
    const messageContextInfo = outerMessage.messageContextInfo;
    const diagnostic = {
      messageKeys: Object.keys(outerMessage),
      stickerMessage: sanitizeStickerDiagnostic(sticker),
      audioStickerMessageKeys: Object.keys(audioSticker ?? {}),
      audioStickerInnerMessageKeys: Object.keys(audioSticker?.message ?? {}),
      messageContextInfoKeys: Object.keys(messageContextInfo ?? {}),
      hasMessageSecret: Boolean(messageContextInfo?.messageSecret)
    };
    console.info(`[sticker-diagnostic] ${JSON.stringify(diagnostic)}`);
  } catch (error) {
    console.warn('[sticker-diagnostic] Could not serialize incoming sticker:', error);
  }
}

function senderJid(message) {
  const jid = message.key.participantAlt
    || message.key.remoteJidAlt
    || message.key.participant
    || message.key.remoteJid;
  return jid?.endsWith('@s.whatsapp.net') ? jid.replace(/:\d+@/, '@') : jid;
}

function phoneFromJid(jid) {
  if (!jid.endsWith('@s.whatsapp.net')) return jid;
  return jid.split('@')[0].split(':')[0];
}

function isGroup(jid) {
  return jid.endsWith('@g.us');
}

function isDirectedToBot(message, botJid) {
  const { value } = getContent(message);
  const context = value?.contextInfo;
  if (!context) return false;
  if ((context.mentionedJid ?? []).some((jid) => jid.split(':')[0] === botJid.split(':')[0])) return true;
  return context.participant?.split(':')[0] === botJid.split(':')[0] && Boolean(context.quotedMessage);
}

function mediaKind(type) {
  if (type === 'imageMessage') return 'image';
  if (type === 'audioMessage') return 'audio';
  if (type === 'videoMessage') return 'video';
  return null;
}

function getTextContent(message) {
  const { type, value } = getContent(message);
  if (type === 'conversation') return value;
  if (type === 'extendedTextMessage') return value?.text ?? '';
  return '';
}

export function createMessageHandler({
  socket,
  logger = console,
  userService,
  mediaService,
  stickerService,
  maxMediaSizeBytes = 50 * 1024 * 1024,
  downloadMedia = downloadMediaMessage
}) {
  if (!Number.isFinite(maxMediaSizeBytes) || maxMediaSizeBytes <= 0) {
    throw new RangeError('maxMediaSizeBytes must be positive');
  }
  const pendingMedia = new Map();
  const userQueues = new Map();
  const tempDirectory = path.join(os.tmpdir(), 'thegodvaloi-sticker-bot');
  const cleaner = startPendingMediaCleaner(pendingMedia);

  async function sendText(jid, text) {
    const sentMessage = await socket.sendMessage(jid, { text: signedText(text) });
    logger.info({
      chatType: jid.endsWith('@g.us') ? 'group' : 'private',
      messageId: sentMessage?.key?.id,
      responseReturned: Boolean(sentMessage)
    }, 'Bot text response accepted by Baileys.');
  }

  async function download(message) {
    const buffer = await downloadMedia(message, 'buffer', {}, {
      logger,
      reuploadRequest: socket.updateMediaMessage
    });
    if (buffer.length > maxMediaSizeBytes) throw new Error('MEDIA_TOO_LARGE');
    return buffer;
  }

  async function createSticker(jid, chatJid, content) {
    const access = userService.canCreate(jid);
    if (!access.allowed) {
      if (access.reason === 'limit') {
        await sendText(chatJid, `Você atingiu o limite diário de ${userService.getDailyLimit(jid)} criações. O limite é reiniciado automaticamente à meia-noite (00:00); para pedir liberação, fale com TheGodValoi.`);
      }
      return;
    }
    await sendText(chatJid, 'Estou a processar e comprimir a mídia para preparar seu sticker. Pode levar até 1 minuto.');
    logger.info({ mediaType: content.type }, 'Starting sticker media processing.');
    const aspectRatio = userService.getUser(jid)?.aspectRatio ?? DEFAULT_STICKER_ASPECT_RATIO;
    const result = content.type === 'videoMessage'
      ? await mediaService.processVideo(await download(content.original), aspectRatio)
      : await mediaService.processImageAudio(content.image, content.audio, aspectRatio);
    logger.info({
      stickerBytes: result.sticker.length,
      audioBytes: result.audio?.length ?? 0
    }, 'Sticker media processing completed.');
    const delivery = await stickerService.send(socket, chatJid, result);
    logger.info({
      soundAttached: delivery.soundAttached,
      fallback: delivery.fallback
    }, 'Sticker delivery flow completed.');
    const recorded = userService.recordCreation(jid);
    if (!recorded.allowed) {
      await sendText(chatJid, 'Não foi possível registrar a criação porque sua conta está bloqueada, suspensa ou no limite diário. Fale com TheGodValoi se precisar de ajuda.');
      return;
    }
    await removePending(jid);
    const dailyLimit = userService.getDailyLimit(jid);
    if (recorded.user.dailyCount >= dailyLimit) {
      await sendText(chatJid, `Você atingiu o limite diário de ${dailyLimit} criações. O limite é reiniciado automaticamente à meia-noite (00:00); para pedir liberação, fale com TheGodValoi.`);
    }
  }

  async function removePending(jid) {
    const pending = pendingMedia.get(jid);
    if (!pending) return;
    pendingMedia.delete(jid);
    await removeFiles([pending.imagePath, pending.audioPath]);
  }

  async function storePending(jid, kind, buffer) {
    await fs.mkdir(tempDirectory, { recursive: true });
    const filePath = path.join(tempDirectory, `${Date.now()}-${Math.random().toString(16).slice(2)}.${kind}`);
    await fs.writeFile(filePath, buffer);
    const existing = pendingMedia.get(jid) ?? { expiresAt: Date.now() + PENDING_MEDIA_TTL_MS };
    if (existing[`${kind}Path`]) await removeFiles([existing[`${kind}Path`]]);
    existing[`${kind}Path`] = filePath;
    existing.expiresAt = Date.now() + PENDING_MEDIA_TTL_MS;
    pendingMedia.set(jid, existing);
    return existing;
  }

  async function process(message, botJid) {
    if (!message.message) {
      logger.info('Ignoring WhatsApp event without a message payload.');
      return;
    }
    if (message.key.fromMe) {
      logger.info('Ignoring self-originated WhatsApp message.');
      return;
    }
    const chatJid = message.key.remoteJid || message.key.remoteJidAlt;
    if (!chatJid) {
      logger.warn({ keyFields: Object.keys(message.key ?? {}) }, 'Ignoring message without a remote chat JID.');
      return;
    }
    if (chatJid === 'status@broadcast' || chatJid.endsWith('@broadcast')) {
      logger.info('Ignoring WhatsApp broadcast/status message.');
      return;
    }
    if (getContent(message).type === 'stickerMessage') logIncomingSticker(message);
    if (isGroup(chatJid) && !isDirectedToBot(message, botJid)) {
      logger.info('Ignoring group message because the bot was not mentioned or quoted.');
      return;
    }
    const jid = senderJid(message);
    if (!jid || jid.endsWith('@g.us')) {
      logger.warn({ hasSenderJid: Boolean(jid) }, 'Ignoring message without a valid user sender JID.');
      return;
    }
    userService.registerUser({ jid, phone: phoneFromJid(jid), pushName: message.pushName ?? '' });
    logger.info({ senderDomain: jid.split('@')[1] ?? 'unknown' }, 'Registered or updated a WhatsApp user.');

    const text = getTextContent(message).trim();
    if (/^!ratio(?:\s|$)/i.test(text)) {
      const currentRatio = userService.getUser(jid)?.aspectRatio ?? DEFAULT_STICKER_ASPECT_RATIO;
      const requestedRatio = text.replace(/^!ratio\s*/i, '').replace(/\s+/g, '');
      if (!requestedRatio) {
        await sendText(chatJid, `Sua proporção atual é ${currentRatio}. Opções: ${STICKER_ASPECT_RATIOS.join(', ')}. Use !ratio 9:16 para alterar.`);
      } else if (!STICKER_ASPECT_RATIOS.includes(requestedRatio)) {
        await sendText(chatJid, `Proporção inválida. Escolha: ${STICKER_ASPECT_RATIOS.join(', ')}.`);
      } else {
        userService.setAspectRatio(jid, requestedRatio);
        await sendText(chatJid, `Sua proporção de sticker foi alterada para ${requestedRatio}.`);
      }
      return;
    }

    const access = userService.canCreate(jid);
    if (!access.allowed) {
      if (access.reason === 'blocked') await sendText(chatJid, 'Sua conta está bloqueada e não pode gerar stickers. Fale com TheGodValoi para solicitar uma revisão.');
      if (access.reason === 'suspended') {
        const remainingMs = Math.max(0, new Date(access.suspendedUntil).getTime() - Date.now());
        const remainingHours = Math.max(1, Math.ceil(remainingMs / 3_600_000));
        await sendText(chatJid, `Sua conta está suspensa temporariamente. Tempo restante aproximado: ${remainingHours} hora(s). Fale com TheGodValoi se precisar de ajuda.`);
      }
      if (access.reason === 'limit') {
        await sendText(chatJid, `Você atingiu o limite diário de ${userService.getDailyLimit(jid)} criações. O limite é reiniciado automaticamente à meia-noite (00:00); para pedir liberação, fale com TheGodValoi.`);
      }
      return;
    }

    const { type, value } = getContent(message);
    const kind = mediaKind(type);
    if (type === 'videoMessage' && kind) {
      if (Number(value.fileLength ?? 0) > maxMediaSizeBytes) {
        await sendText(chatJid, 'Esse vídeo é grande demais para processar. Tente um arquivo menor.');
        return;
      }
      await createSticker(jid, chatJid, { type, original: message });
      return;
    }
    if (kind === 'image' || kind === 'audio') {
      if (Number(value.fileLength ?? 0) > maxMediaSizeBytes) {
        await sendText(chatJid, 'Esse arquivo é grande demais para processar. Tente um arquivo menor.');
        return;
      }
      const buffer = await download(message);
      const pending = await storePending(jid, kind, buffer);
      const otherKind = kind === 'image' ? 'audio' : 'image';
      const otherPath = pending[`${otherKind}Path`];
      if (!otherPath) {
        await sendText(chatJid, kind === 'image'
          ? 'Imagem recebida. Agora envie um áudio ou uma nota de voz para criar o sticker.'
          : 'Áudio recebido. Agora envie uma imagem para criar o sticker.');
        return;
      }
      const firstPath = kind === 'image' ? pending.imagePath : otherPath;
      const secondPath = kind === 'audio' ? pending.audioPath : otherPath;
      const image = await fs.readFile(firstPath);
      const audio = await fs.readFile(secondPath);
      await createSticker(jid, chatJid, { type: 'imageAudio', image, audio });
      return;
    }
    await sendText(chatJid, HELP_TEXT);
  }

  async function handle(message, botJid) {
    const jid = senderJid(message);
    if (!jid) {
      logger.warn({ keyFields: Object.keys(message.key ?? {}) }, 'Dropping WhatsApp message without a sender JID.');
      return;
    }
    const chatJid = message.key.remoteJid || message.key.remoteJidAlt;
    const isGroupChat = Boolean(chatJid && isGroup(chatJid));
    if (
      getContent(message).type === 'videoMessage'
      && userQueues.has(jid)
      && chatJid
      && (!isGroupChat || isDirectedToBot(message, botJid))
    ) {
      logger.info({ chatType: isGroupChat ? 'group' : 'private' }, 'Rejecting video because this user already has a message being processed.');
      await sendText(chatJid, 'Ainda estou a preparar o seu sticker anterior. Aguarde recebê-lo antes de enviar outro vídeo.');
      return;
    }
    const previous = userQueues.get(jid) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(() => process(message, botJid));
    userQueues.set(jid, current);
    try {
      await current;
    } catch (error) {
      const chatJid = message.key.remoteJid;
      if (error.message === 'MEDIA_TOO_LARGE') {
        try {
          await sendText(chatJid, 'Esse arquivo é grande demais para processar. Tente um arquivo menor.');
        } catch (sendError) {
          console.error('Failed to send oversized-media response:', sendError);
        }
      } else {
        console.error('Failed to process incoming WhatsApp message:', error);
        try {
          await sendText(chatJid, 'Não foi possível concluir essa solicitação. Tente novamente em alguns instantes.');
        } catch (sendError) {
          console.error('Failed to send media-processing error response:', sendError);
        }
      }
    } finally {
      if (userQueues.get(jid) === current) userQueues.delete(jid);
    }
  }

  async function close() {
    clearInterval(cleaner);
    for (const [jid] of pendingMedia) await removePending(jid);
  }

  return { handle, close, pendingMedia };
}
