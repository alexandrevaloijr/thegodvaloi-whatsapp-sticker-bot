import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DAILY_CREATION_LIMIT, MAX_DAILY_CREATION_LIMIT } from '../services/userService.js';

const publicDirectory = fileURLToPath(new URL('../../public/', import.meta.url));

function basicAuth(password) {
  return (req, res, next) => {
    const header = req.headers.authorization ?? '';
    const [scheme, token] = header.split(' ');
    if (scheme === 'Basic' && token) {
      const decoded = Buffer.from(token, 'base64').toString('utf8');
      const separator = decoded.indexOf(':');
      const supplied = separator >= 0 ? decoded.slice(separator + 1) : '';
      if (supplied === password) return next();
    }
    res.set('WWW-Authenticate', 'Basic realm="TheGodValoi Dashboard", charset="UTF-8"');
    return res.status(401).send('Autenticação necessária.');
  };
}

function userStatus(user, today) {
  if (user.blocked) return 'Bloqueado';
  if (user.suspendedUntil && new Date(user.suspendedUntil) > new Date()) return 'Suspenso';
  if (user.subscriptionExpiresAt && new Date(user.subscriptionExpiresAt) > new Date()) return 'Assinante';
  const creationsToday = user.lastResetDate === today ? user.dailyCount : 0;
  if (creationsToday >= (user.dailyLimit ?? DAILY_CREATION_LIMIT)) return 'Limite Atingido';
  return 'Ativo';
}

function isLoopbackAddress(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function matchesWebhookToken(supplied, expected) {
  if (typeof supplied !== 'string' || typeof expected !== 'string') return false;
  const suppliedBuffer = Buffer.from(supplied);
  const expectedBuffer = Buffer.from(expected);
  return suppliedBuffer.length === expectedBuffer.length && timingSafeEqual(suppliedBuffer, expectedBuffer);
}

export function createDashboardServer({
  userService,
  getConnectionStatus,
  notifyUser,
  password,
  paymentService,
  smsWebhookToken,
  subscriptionPlanPriceMzn = 5,
  logger = console
}) {
  if (!password || password === 'replace-with-a-long-random-password') {
    throw new Error('Set a private DASHBOARD_PASSWORD in .env before starting the dashboard.');
  }
  const app = express();
  app.use((req, res, next) => {
    if (req.path === '/webhook/sms' && req.method === 'POST') {
      logger.info({ remoteAddress: req.socket.remoteAddress }, 'SMS webhook request received.');
      return next();
    }
    if (isLoopbackAddress(req.socket.remoteAddress)) return next();
    return res.sendStatus(404);
  });

  app.post(
    '/webhook/sms',
    (req, res, next) => {
      if (!smsWebhookToken || !paymentService) {
        logger.error({ remoteAddress: req.socket.remoteAddress }, 'SMS webhook rejected: not configured.');
        return res.status(503).json({ error: 'Webhook SMS não configurado.' });
      }
      if (!matchesWebhookToken(req.get('x-webhook-token'), smsWebhookToken)) {
        logger.warn({ remoteAddress: req.socket.remoteAddress }, 'SMS webhook rejected: invalid token.');
        return res.status(401).json({ error: 'Token do webhook inválido.' });
      }
      return next();
    },
    express.json({ limit: '16kb' }),
    async (req, res, next) => {
      const sender = req.body?.sender;
      const message = req.body?.message;
      if (typeof sender !== 'string' || !sender.trim() || typeof message !== 'string' || !message.trim()) {
        logger.warn({ remoteAddress: req.socket.remoteAddress }, 'SMS webhook rejected: sender or message is missing.');
        return res.status(400).json({ error: 'Os campos sender e message são obrigatórios.' });
      }
      try {
        const result = await paymentService.receiveSms({
          sender: sender.trim(),
          message,
          receivedAt: typeof req.body.receivedAt === 'string' ? req.body.receivedAt : null
        });
        logger.info({ status: result.status }, 'SMS webhook request processed.');
        return res.json({ ok: true, status: result.status });
      } catch (error) {
        return next(error);
      }
    }
  );

  app.use(express.json({ limit: '16kb' }));
  app.use(basicAuth(password));
  app.use(express.static(publicDirectory));

  app.get('/api/state', (_req, res) => {
    const users = userService.getUsers();
    const today = userService.getToday();
    const rows = Object.entries(users).map(([jid, user]) => ({
      jid,
      ...user,
      dailyCount: user.lastResetDate === today ? user.dailyCount : 0,
      status: userStatus(user, today)
    }));
    res.json({
      connection: getConnectionStatus(),
      metrics: {
        totalUsers: rows.length,
        creationsToday: rows.reduce((total, user) => total + user.dailyCount, 0),
        suspended: rows.filter((user) => user.status === 'Suspenso').length,
        blocked: rows.filter((user) => user.status === 'Bloqueado').length
      },
      users: rows
    });
  });

  app.get('/api/subscriptions', (_req, res) => {
    const subscriptions = userService.getSubscriptions();
    const payments = userService.getPayments().map((payment) => ({
      provider: payment.provider,
      transactionId: payment.transactionId,
      amount: payment.amount,
      senderPhone: payment.senderPhone,
      senderName: payment.senderName,
      note: payment.note,
      timestamp: payment.timestamp,
      status: payment.status,
      redeemedBy: payment.redeemedBy,
      redeemedAt: payment.redeemedAt,
      webhookReceivedAt: payment.webhookReceivedAt,
      creditedAmountMzn: payment.creditedAmountMzn,
      balanceAfterMzn: payment.balanceAfterMzn
    }));
    const pendingClaims = userService.getPendingClaims();
    res.json({
      planPriceMzn: subscriptionPlanPriceMzn,
      metrics: {
        active: subscriptions.filter((subscription) => subscription.active).length,
        expired: subscriptions.filter((subscription) => subscription.subscriptionExpiresAt && !subscription.active).length,
        availableBalanceMzn: subscriptions.reduce((total, subscription) => total + subscription.subscriptionBalanceMzn, 0),
        availablePayments: payments.filter((payment) => payment.status === 'available').length,
        pendingClaims: pendingClaims.length
      },
      subscriptions,
      payments,
      pendingClaims
    });
  });

  app.post('/api/users/:jid/reset-limit', async (req, res, next) => {
    try {
      const user = userService.resetLimit(req.params.jid);
      await notifyUser(user, 'Seu limite diário foi resetado pelo administrador; você já pode criar stickers novamente.');
      res.json({ ok: true });
    } catch (error) { next(error); }
  });

  app.post('/api/users/:jid/increase-limit', async (req, res, next) => {
    try {
      const amount = Number(req.body?.amount);
      if (!Number.isInteger(amount) || amount <= 0) {
        return res.status(400).json({ error: 'Informe um número inteiro positivo de criações para adicionar.' });
      }
      const currentLimit = userService.getDailyLimit(req.params.jid);
      if (currentLimit + amount > MAX_DAILY_CREATION_LIMIT) {
        return res.status(400).json({ error: `O limite diário não pode ultrapassar ${MAX_DAILY_CREATION_LIMIT}.` });
      }
      const user = userService.increaseDailyLimit(req.params.jid, amount);
      await notifyUser(user, `O administrador adicionou ${amount} criação(ões) ao seu limite diário. Seu novo limite é ${user.dailyLimit} criações por dia.`);
      res.json({ ok: true, dailyLimit: user.dailyLimit });
    } catch (error) { next(error); }
  });

  app.post('/api/users/:jid/suspend', async (req, res, next) => {
    try {
      const hours = Number(req.body?.hours);
      if (!Number.isFinite(hours) || hours <= 0 || hours > 8760) {
        return res.status(400).json({ error: 'Informe uma duração entre 1 e 8760 horas.' });
      }
      const user = userService.suspend(req.params.jid, hours);
      await notifyUser(user, `Sua conta foi suspensa por ${hours} hora(s) pelo administrador.`);
      res.json({ ok: true });
    } catch (error) { next(error); }
  });

  app.post('/api/users/:jid/block', async (req, res, next) => {
    try {
      if (typeof req.body?.blocked !== 'boolean') return res.status(400).json({ error: 'O campo blocked deve ser booleano.' });
      const user = userService.setBlocked(req.params.jid, req.body.blocked);
      await notifyUser(user, user.blocked
        ? 'Sua conta foi bloqueada pelo administrador.'
        : 'Sua conta foi desbloqueada pelo administrador.');
      res.json({ ok: true });
    } catch (error) { next(error); }
  });

  app.post('/api/database/reset', (req, res) => {
    if (req.body?.confirmation !== 'RESETAR') {
      return res.status(400).json({ error: 'Confirmação inválida. Envie confirmation: "RESETAR".' });
    }
    userService.resetAll();
    res.json({ ok: true });
  });

  app.use((error, _req, res, _next) => {
    if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'Corpo JSON inválido.' });
    if (error.type === 'entity.too.large') return res.status(413).json({ error: 'Corpo do webhook demasiado grande.' });
    if (error.message.startsWith('Unknown user:')) return res.status(404).json({ error: 'Usuário não encontrado.' });
    console.error('Dashboard API error:', error);
    return res.status(500).json({ error: 'A operação falhou. Consulte os logs do servidor.' });
  });
  return app;
}
