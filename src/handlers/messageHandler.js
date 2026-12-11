import { downloadMediaMessage } from '@whiskeysockets/baileys';
import { DEFAULT_STICKER_ASPECT_RATIO, STICKER_ASPECT_RATIOS } from '../utils/stickerOptions.js';
import { extractTransactionId } from '../services/paymentService.js';

const SIGNATURE = '\n\n— *TheGodValoi*';
const HELP_TEXT = 'Para gerar um sticker, envie um vídeo curto (até 5 segundos) com !s na legenda ou responda a um vídeo com !s.';

function subscriptionPromotionText(isNewContact, planPrice, paymentDetails) {
  const offer = isNewContact
    ? `Bem-vindo ao TheGodValoi! Pode criar até 3 stickers grátis por dia. A subscrição custa ${planPrice} MZN e dá 7 dias de stickers sem limite diário.`
    : `Lembrete: tem 3 criações grátis por dia. Por ${planPrice} MZN, a subscrição dá 7 dias de stickers sem limite diário.`;
  return `${offer}\n\nPara aderir, transfira para:\nTitular: *${paymentDetails.name}*\ne-Mola: ${paymentDetails.emolaNumber}\nM-Pesa: ${paymentDetails.mpesaNumber}\n\nDepois do pagamento, envie aqui o ID da transação ou o SMS completo para ativar. O saldo não usado fica guardado para renovações futuras.`;
}

export function signedText(text) {
  return `${text}${SIGNATURE}`;
}

function getContent(message) {
  let content = message.message ?? {};
  while (true) {
    const wrapped = content.ephemeralMessage?.message
      || content.viewOnceMessage?.message
      || content.viewOnceMessageV2?.message
      || content.audioStickerMessage?.message;
    if (!wrapped) break;
    content = wrapped;
  }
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

function localDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function isFirstMessageOfDay(user, today) {
  if (!user?.lastSeen) return true;
  const lastSeen = new Date(user.lastSeen);
  return Number.isNaN(lastSeen.getTime()) || localDate(lastSeen) !== today;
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

function getTextContent(message) {
  const { type, value } = getContent(message);
  if (type === 'conversation') return value;
  if (type === 'extendedTextMessage') return value?.text ?? '';
  return value?.caption ?? '';
}

function hasStickerCommand(message) {
  return /^!(?:s\b|sticker\b)/i.test(getTextContent(message).trim());
}

function getQuotedVideo(message) {
  const { value } = getContent(message);
  const context = value?.contextInfo;
  const quotedMessage = context?.quotedMessage;
  if (!quotedMessage || getContent({ message: quotedMessage }).type !== 'videoMessage') return null;
  return {
    key: {
      remoteJid: message.key.remoteJid || message.key.remoteJidAlt,
      id: context.stanzaId,
      participant: context.participant
    },
    message: quotedMessage
  };
}

export function createMessageHandler({
  socket,
  logger = console,
  userService,
  mediaService,
  stickerService,
  paymentService,
  subscriptionPaymentDetails = {},
  maxMediaSizeBytes = 50 * 1024 * 1024,
  downloadMedia = downloadMediaMessage,
  now = () => Date.now(),
  keywordHelpCooldownMs = 45_000
}) {
  if (!Number.isFinite(maxMediaSizeBytes) || maxMediaSizeBytes <= 0) {
    throw new RangeError('maxMediaSizeBytes must be positive');
  }
  if (!Number.isFinite(keywordHelpCooldownMs) || keywordHelpCooldownMs <= 0) {
    throw new RangeError('keywordHelpCooldownMs must be positive');
  }
  if (
    paymentService
    && (!subscriptionPaymentDetails.name || !subscriptionPaymentDetails.emolaNumber || !subscriptionPaymentDetails.mpesaNumber)
  ) {
    throw new TypeError('Complete subscription payment details are required when payment service is enabled');
  }
  const userQueues = new Map();
  const keywordHelpCooldowns = new Map();

  async function sendText(jid, text, quotedMessage) {
    const sentMessage = await socket.sendMessage(
      jid,
      { text: signedText(text) },
      quotedMessage ? { quoted: quotedMessage } : undefined
    );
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
      } else if (access.reason === 'blocked') {
        await sendText(chatJid, 'Sua conta está bloqueada e não pode gerar stickers. Fale com TheGodValoi para solicitar uma revisão.');
      } else if (access.reason === 'suspended') {
        const remainingMs = Math.max(0, new Date(access.suspendedUntil).getTime() - Date.now());
        const remainingHours = Math.max(1, Math.ceil(remainingMs / 3_600_000));
        await sendText(chatJid, `Sua conta está suspensa temporariamente. Tempo restante aproximado: ${remainingHours} hora(s). Fale com TheGodValoi se precisar de ajuda.`);
      }
      return;
    }
    await sendText(chatJid, 'Estou a processar e comprimir a mídia para preparar seu sticker. Pode levar até 1 minuto.');
    logger.info({ mediaType: content.type }, 'Starting sticker media processing.');
    const aspectRatio = userService.getUser(jid)?.aspectRatio ?? DEFAULT_STICKER_ASPECT_RATIO;
    const result = await mediaService.processVideo(await download(content.original), aspectRatio);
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
    const dailyLimit = userService.getDailyLimit(jid);
    if (recorded.user.dailyCount >= dailyLimit) {
      await sendText(chatJid, `Você atingiu o limite diário de ${dailyLimit} criações. O limite é reiniciado automaticamente à meia-noite (00:00); para pedir liberação, fale com TheGodValoi.`);
    }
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
    const stickerCommand = hasStickerCommand(message);
    const text = getTextContent(message).trim();
    const hasStickerKeyword = /\bsticker\b/i.test(text);
    const transactionId = extractTransactionId(text);
    if (
      isGroup(chatJid)
      && !isDirectedToBot(message, botJid)
      && !stickerCommand
      && !hasStickerKeyword
      && !transactionId
    ) {
      logger.info('Ignoring group message because the bot was not mentioned or quoted.');
      return;
    }
    const jid = senderJid(message);
    if (!jid || jid.endsWith('@g.us')) {
      logger.warn({ hasSenderJid: Boolean(jid) }, 'Ignoring message without a valid user sender JID.');
      return;
    }
    const existingUser = userService.getUser(jid);
    const isNewContact = !existingUser;
    const firstMessageOfDay = isFirstMessageOfDay(existingUser, userService.getToday());
    userService.registerUser({ jid, phone: phoneFromJid(jid), pushName: message.pushName ?? '' });
    logger.info({ senderDomain: jid.split('@')[1] ?? 'unknown' }, 'Registered or updated a WhatsApp user.');

    const ratioCommand = /^!(?:r|ratio)(?:\s|$)/i.test(text);
    const isCommandMessage = stickerCommand || ratioCommand || Boolean(transactionId);
    const shouldSendDailyHelp = firstMessageOfDay && !isCommandMessage;
    const currentUser = userService.getUser(jid);
    const shouldSendPromotion = Boolean(
      !isGroup(chatJid)
      && paymentService
      && !userService.hasActiveSubscription(jid)
      && currentUser?.lastSubscriptionPromoDate !== userService.getToday()
    );
    let dailyOnboardingSent = false;
    if (!isGroup(chatJid) && (shouldSendDailyHelp || shouldSendPromotion)) {
      const onboarding = [];
      if (isNewContact && firstMessageOfDay && shouldSendDailyHelp && !shouldSendPromotion) onboarding.push('Bem-vindo(a)!');
      if (shouldSendDailyHelp) onboarding.push(HELP_TEXT);
      if (shouldSendPromotion) {
        onboarding.push(subscriptionPromotionText(
          isNewContact,
          paymentService.minimumPlanAmount,
          subscriptionPaymentDetails
        ));
      }
      await sendText(chatJid, onboarding.join('\n\n'), message);
      dailyOnboardingSent = true;
      if (shouldSendPromotion) userService.markSubscriptionPromoSent(jid);
    }

    if (ratioCommand) {
      const currentRatio = userService.getUser(jid)?.aspectRatio ?? DEFAULT_STICKER_ASPECT_RATIO;
      const requestedRatio = text.replace(/^!(?:r|ratio)(?:\s+|$)/i, '').replace(/\s+/g, '');
      if (!requestedRatio) {
        await sendText(chatJid, `Sua proporção atual é ${currentRatio}. Opções: ${STICKER_ASPECT_RATIOS.join(', ')}. Use !r 9:16 para alterar.`);
      } else if (!STICKER_ASPECT_RATIOS.includes(requestedRatio)) {
        await sendText(chatJid, `Proporção inválida. Escolha: ${STICKER_ASPECT_RATIOS.join(', ')}.`);
      } else {
        userService.setAspectRatio(jid, requestedRatio);
        await sendText(chatJid, `Sua proporção de sticker foi alterada para ${requestedRatio}.`);
      }
      return;
    }

    const { type, value } = getContent(message);
    if (stickerCommand) {
      const video = type === 'videoMessage' ? { value, original: message } : (() => {
        const quoted = getQuotedVideo(message);
        return quoted ? { value: getContent(quoted).value, original: quoted } : null;
      })();
      if (!video) {
        await sendText(chatJid, 'Para criar um sticker, envie !s na legenda de um vídeo ou responda a um vídeo com !s.', message);
        return;
      }
      if (Number(video.value.fileLength ?? 0) > maxMediaSizeBytes) {
        await sendText(chatJid, 'Esse vídeo é grande demais para processar. Tente um arquivo menor.', message);
        return;
      }
      await createSticker(jid, chatJid, { type: 'videoMessage', original: video.original });
      return;
    }

    if (transactionId && paymentService) {
      const result = await paymentService.claimTransaction({ transactionId, userJid: jid, chatJid });
      await sendText(chatJid, paymentService.responseForClaim(result), message);
      return;
    }

    if (hasStickerKeyword) {
      const currentTime = now();
      for (const [chat, lastSentAt] of keywordHelpCooldowns) {
        if (currentTime - lastSentAt >= keywordHelpCooldownMs) keywordHelpCooldowns.delete(chat);
      }
      const lastSentAt = keywordHelpCooldowns.get(chatJid);
      if (lastSentAt === undefined || currentTime - lastSentAt >= keywordHelpCooldownMs) {
        keywordHelpCooldowns.set(chatJid, currentTime);
        try {
          if (!dailyOnboardingSent) await sendText(chatJid, HELP_TEXT, message);
        } catch (error) {
          if (keywordHelpCooldowns.get(chatJid) === currentTime) keywordHelpCooldowns.delete(chatJid);
          throw error;
        }
      }
      return;
    }
  }

  async function handle(message, botJid) {
    if (message.key?.fromMe) {
      logger.info('Ignoring self-originated WhatsApp message.');
      return;
    }
    const jid = senderJid(message);
    if (!jid) {
      logger.warn({ keyFields: Object.keys(message.key ?? {}) }, 'Dropping WhatsApp message without a sender JID.');
      return;
    }
    const chatJid = message.key.remoteJid || message.key.remoteJidAlt;
    const isGroupChat = Boolean(chatJid && isGroup(chatJid));
    if (
      hasStickerCommand(message)
      && (getContent(message).type === 'videoMessage' || getQuotedVideo(message))
      && userQueues.has(jid)
      && chatJid
      && (!isGroupChat || isDirectedToBot(message, botJid) || hasStickerCommand(message))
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

  return { handle, close: async () => {} };
}
