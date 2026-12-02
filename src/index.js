import 'dotenv/config';
import makeWASocket, { DisconnectReason, useMultiFileAuthState } from '@whiskeysockets/baileys';
import expressPino from 'pino';
import qrcode from 'qrcode-terminal';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createUserService } from './services/userService.js';
import { MediaService } from './services/mediaService.js';
import { StickerService } from './services/stickerService.js';
import { createMessageHandler } from './handlers/messageHandler.js';
import { createDashboardServer } from './web/server.js';

const rootDirectory = fileURLToPath(new URL('../', import.meta.url));
const authDirectory = path.join(rootDirectory, 'auth_info');
const databasePath = path.join(rootDirectory, 'data', 'database.json');
const logger = expressPino({ level: process.env.LOG_LEVEL || 'info' });
const userService = createUserService({ databasePath });
const mediaService = new MediaService({
  maxDurationSeconds: Number(process.env.MAX_DURATION_SECONDS || 10),
  logger
});
const stickerService = new StickerService();
let connectionStatus = 'Desconectado';
let messageHandler;
let socket;
let server;
let reconnectTimer;
let stopping = false;
let reconnectAttempts = 0;
const maxMediaSizeMb = Number(process.env.MAX_MEDIA_SIZE_MB || 50);

if (!Number.isFinite(maxMediaSizeMb) || maxMediaSizeMb <= 0) {
  throw new RangeError('MAX_MEDIA_SIZE_MB must be a positive number.');
}

function signedWhatsAppText(text) {
  return `${text}\n\n— *TheGodValoi*`;
}

function scheduleReconnect(reason = 'connection closed') {
  if (stopping) return;
  clearTimeout(reconnectTimer);
  const delayMs = Math.min(3000 * (2 ** reconnectAttempts), 60_000);
  reconnectAttempts += 1;
  console.warn(`[WhatsApp] Tentativa de reconexão em ${Math.ceil(delayMs / 1000)}s (${reason}).`);
  reconnectTimer = setTimeout(() => {
    connectWhatsApp().catch((error) => {
      console.error('[WhatsApp] Falha ao criar o socket para reconexão:', error);
      scheduleReconnect(error?.message ?? 'socket initialization failed');
    });
  }, delayMs);
}

async function notifyUser(user, message) {
  if (!socket || connectionStatus !== 'Conectado') throw new Error('WhatsApp is not connected; notification was not sent.');
  const jid = user.phone.includes('@') ? user.phone : `${user.phone}@s.whatsapp.net`;
  await socket.sendMessage(jid, { text: signedWhatsAppText(message) });
}

async function connectWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState(authDirectory);
  const currentSocket = makeWASocket({ auth: state, logger, printQRInTerminal: false });
  socket = currentSocket;
  const currentHandler = createMessageHandler({
    socket: currentSocket,
    logger,
    userService,
    mediaService,
    stickerService,
    maxMediaSizeBytes: maxMediaSizeMb * 1024 * 1024
  });
  messageHandler = currentHandler;
  currentSocket.ev.on('creds.update', saveCreds);
  currentSocket.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      console.log('Escaneie este QR Code com o WhatsApp > Aparelhos conectados:');
      qrcode.generate(qr, { small: true });
    }
    if (connection === 'open') {
      connectionStatus = 'Conectado';
      reconnectAttempts = 0;
      console.log('WhatsApp conectado.');
      return;
    }
    if (connection === 'close') {
      if (socket === currentSocket) connectionStatus = 'Desconectado';
      await currentHandler.close();
      if (messageHandler === currentHandler) messageHandler = undefined;
      const disconnectError = lastDisconnect?.error;
      const statusCode = disconnectError?.output?.statusCode ?? disconnectError?.statusCode;
      const reason = {
        statusCode: statusCode ?? null,
        message: disconnectError?.message ?? 'Baileys did not provide a disconnect error.',
        serverMessage: disconnectError?.output?.payload?.message
      };
      console.error('[WhatsApp] Conexão fechada:', JSON.stringify(reason));

      const nonRetryableCodes = [
        DisconnectReason.loggedOut,
        DisconnectReason.badSession,
        DisconnectReason.forbidden,
        DisconnectReason.multideviceMismatch
      ];
      if (stopping) return;
      if (nonRetryableCodes.includes(statusCode)) {
        if (statusCode === DisconnectReason.loggedOut || statusCode === DisconnectReason.badSession) {
          console.error('[WhatsApp] Sessão inválida. Pare o bot, remova auth_info/ e pareie novamente pelo QR.');
        } else {
          console.error('[WhatsApp] O WhatsApp rejeitou esta sessão. Verifique a conta/aparelho vinculado antes de tentar novamente.');
        }
        return;
      }
      scheduleReconnect(reason.message);
    }
  });
  currentSocket.ev.on('messages.upsert', async ({ messages, type }) => {
    logger.info({ upsertType: type, count: messages?.length ?? 0 }, 'Received WhatsApp messages.upsert event.');
    const botJid = currentSocket.user?.id;
    if (!botJid) {
      logger.warn('Received WhatsApp messages before the connected account JID was available.');
      return;
    }
    for (const message of messages ?? []) {
      logger.info({
        fromMe: Boolean(message.key?.fromMe),
        chatType: message.key?.remoteJid?.endsWith('@g.us') ? 'group' : 'private',
        keyFields: Object.keys(message.key ?? {}),
        hasRemoteJid: Boolean(message.key?.remoteJid),
        hasParticipant: Boolean(message.key?.participant),
        messageKeys: Object.keys(message.message ?? {})
      }, 'Dispatching WhatsApp message to the bot handler.');
      try {
        await currentHandler.handle(message, botJid);
      } catch (error) {
        logger.error({ err: error }, 'Unhandled WhatsApp message handler failure.');
      }
    }
  });
}

function scheduleDailyReset() {
  userService.resetDailyCounts();
  const now = new Date();
  const nextMidnight = new Date(now);
  nextMidnight.setHours(24, 0, 0, 0);
  const timer = setTimeout(() => {
    userService.resetDailyCounts();
    scheduleDailyReset();
  }, nextMidnight.getTime() - now.getTime() + 50);
  timer.unref();
}

async function shutdown() {
  stopping = true;
  clearTimeout(reconnectTimer);
  await messageHandler?.close();
  server?.close();
  process.exit(0);
}

async function main() {
  const port = Number(process.env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError('PORT must be an integer between 1 and 65535.');
  }
  const app = createDashboardServer({
    userService,
    getConnectionStatus: () => connectionStatus,
    notifyUser,
    password: process.env.DASHBOARD_PASSWORD
  });
  server = app.listen(port, '127.0.0.1', () => {
    console.log(`Dashboard disponível em http://localhost:${port}`);
  });
  scheduleDailyReset();
  await connectWhatsApp();
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
main().catch((error) => {
  console.error('Application startup failed:', error);
  server?.close();
  process.exitCode = 1;
});
