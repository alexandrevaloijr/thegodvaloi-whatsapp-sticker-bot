import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createDashboardServer } from '../src/web/server.js';
import { UserService } from '../src/services/userService.js';
import { PaymentService } from '../src/services/paymentService.js';

test('dashboard increases a user limit, notifies them, and enforces the maximum', async () => {
  const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-limit-test-'));
  const userService = new UserService({ databasePath: path.join(tempDirectory, 'database.json') });
  const jid = '15551234567@s.whatsapp.net';
  const user = userService.registerUser({ jid, phone: '15551234567', pushName: 'Valoi' });
  const notifications = [];
  const app = createDashboardServer({
    userService,
    getConnectionStatus: () => 'Conectado',
    async notifyUser(target, message) {
      notifications.push({ target, message });
    },
    password: 'test-password'
  });

  test('authenticates SMS webhooks and exposes sanitized subscription management data', async () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-payments-test-'));
    const userService = new UserService({ databasePath: path.join(tempDirectory, 'database.json') });
    const jid = '15551234567@s.whatsapp.net';
    userService.registerUser({ jid, phone: '15551234567', pushName: 'Valoi' });
    const notifications = [];
    const webhookLogs = [];
    const paymentService = new PaymentService({
      userService,
      minimumPlanAmount: 5,
      async notifyChat(target, text) {
        notifications.push({ target, text });
      }
    });
    const app = createDashboardServer({
      userService,
      getConnectionStatus: () => 'Conectado',
      async notifyUser() {},
      password: 'test-password',
      paymentService,
      smsWebhookToken: 'test-webhook-token',
      subscriptionPlanPriceMzn: 5,
      logger: {
        info: (...args) => webhookLogs.push(args),
        warn: (...args) => webhookLogs.push(args),
        error: (...args) => webhookLogs.push(args)
      }
    });
    const server = app.listen(0, '127.0.0.1');
    const sms = 'Confirmado DLB1D358MV. Recebeste 450.00MT de 258846492830 - ABIATAR aos 11/12/26 as 8:42 AM. O teu novo saldo M-Pesa e de 457.00MT. Em caso de duvida, liga 100.';

    try {
      await new Promise((resolve, reject) => {
        server.once('listening', resolve);
        server.once('error', reject);
      });
      const baseUrl = `http://127.0.0.1:${server.address().port}`;
      const unauthorized = await fetch(`${baseUrl}/webhook/sms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-webhook-token': 'wrong-token' },
        body: '{'
      });
      assert.equal(unauthorized.status, 401);

      const missingFields = await fetch(`${baseUrl}/webhook/sms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-webhook-token': 'test-webhook-token' },
        body: JSON.stringify({ sender: 'M-Pesa' })
      });
      assert.equal(missingFields.status, 400);

      assert.equal(
        (await paymentService.claimTransaction({
          transactionId: 'DLB1D358MV',
          userJid: jid,
          chatJid: jid
        })).status,
        'pending'
      );
      const received = await fetch(`${baseUrl}/webhook/sms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-webhook-token': 'test-webhook-token' },
        body: JSON.stringify({
          sender: 'M-Pesa',
          message: sms,
          receivedAt: '2026-12-11T08:42:00.000Z'
        })
      });
      assert.equal(received.status, 200);
      assert.deepEqual(await received.json(), { ok: true, status: 'stored' });
      assert.equal(notifications.length, 1);
      assert.match(notifications[0].text, /Saldo disponível para futuras renovações: 445 MZN/);
      assert.equal(userService.getUser(jid).subscriptionExpiresAt !== null, true);
      assert.equal(userService.getUser(jid).subscriptionBalanceMzn, 445);

      const duplicate = await fetch(`${baseUrl}/webhook/sms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-webhook-token': 'test-webhook-token' },
        body: JSON.stringify({ sender: 'M-Pesa', message: sms })
      });
      assert.deepEqual(await duplicate.json(), { ok: true, status: 'duplicate' });
      assert.equal(notifications.length, 1);
      assert.equal(webhookLogs.filter((args) => args[1] === 'SMS webhook request received.').length, 4);
      assert.equal(webhookLogs.filter((args) => args[1] === 'SMS webhook request processed.').length, 2);
      assert.equal(webhookLogs.filter((args) => String(args[1]).startsWith('SMS webhook rejected:')).length, 2);

      const adminHeaders = {
        Authorization: `Basic ${Buffer.from('admin:test-password').toString('base64')}`
      };
      const subscriptions = await fetch(`${baseUrl}/api/subscriptions`, { headers: adminHeaders });
      assert.equal(subscriptions.status, 200);
      const data = await subscriptions.json();
      assert.equal(data.planPriceMzn, 5);
      assert.equal(data.metrics.active, 1);
      assert.equal(data.metrics.availableBalanceMzn, 445);
      assert.equal(data.payments.length, 1);
      assert.equal(Object.hasOwn(data.payments[0], 'rawSms'), false);
      assert.equal(data.payments[0].creditedAmountMzn, 450);
      assert.equal(data.payments[0].balanceAfterMzn, 445);
      assert.equal(data.subscriptions[0].subscriptionBalanceMzn, 445);

      const page = await fetch(`${baseUrl}/subscriptions.html`, { headers: adminHeaders });
      assert.equal(page.status, 200);
      const pageContent = await page.text();
      assert.match(pageContent, /Gestão de subscrições/);
      assert.match(pageContent, /Saldo para renovações/);
      assert.match(pageContent, /Saldo após resgate/);
    } finally {
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
      fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
  });
  const server = app.listen(0, '127.0.0.1');

  try {
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const headers = {
      Authorization: `Basic ${Buffer.from('admin:test-password').toString('base64')}`,
      'Content-Type': 'application/json'
    };
    const response = await fetch(`${baseUrl}/api/users/${encodeURIComponent(jid)}/increase-limit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ amount: 4 })
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, dailyLimit: 7 });
    assert.equal(userService.getDailyLimit(jid), 7);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].target.phone, user.phone);
    assert.match(notifications[0].message, /novo limite é 7/);

    const overflow = await fetch(`${baseUrl}/api/users/${encodeURIComponent(jid)}/increase-limit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ amount: 94 })
    });
    assert.equal(overflow.status, 400);
    assert.equal(userService.getDailyLimit(jid), 7);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  }
});
