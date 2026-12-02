import express from 'express';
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
  const creationsToday = user.lastResetDate === today ? user.dailyCount : 0;
  if (creationsToday >= (user.dailyLimit ?? DAILY_CREATION_LIMIT)) return 'Limite Atingido';
  return 'Ativo';
}

export function createDashboardServer({ userService, getConnectionStatus, notifyUser, password }) {
  if (!password || password === 'replace-with-a-long-random-password') {
    throw new Error('Set a private DASHBOARD_PASSWORD in .env before starting the dashboard.');
  }
  const app = express();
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
    if (error.message.startsWith('Unknown user:')) return res.status(404).json({ error: 'Usuário não encontrado.' });
    console.error('Dashboard API error:', error);
    return res.status(500).json({ error: 'A operação falhou. Consulte os logs do servidor.' });
  });
  return app;
}
