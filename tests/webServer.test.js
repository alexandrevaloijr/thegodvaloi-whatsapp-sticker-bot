import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createDashboardServer } from '../src/web/server.js';
import { UserService } from '../src/services/userService.js';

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
