import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { UserService } from '../src/services/userService.js';

const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'thegodvaloi-tests-'));
const databasePath = path.join(tempDirectory, 'database.json');
let currentDate = new Date('2026-01-10T12:00:00');
let users;

before(() => {
  users = new UserService({ databasePath, now: () => new Date(currentDate) });
});

after(() => {
  fs.rmSync(tempDirectory, { recursive: true, force: true });
});

test('registers a user and allows three creations but blocks the fourth', () => {
  const user = users.registerUser({ jid: '15551234567@s.whatsapp.net', phone: '15551234567', pushName: 'Valoi' });
  assert.equal(user.dailyCount, 0);
  assert.equal(user.totalCreated, 0);
  for (let count = 1; count <= 3; count += 1) {
    const result = users.recordCreation(user.phone + '@s.whatsapp.net');
    assert.equal(result.allowed, true);
    assert.equal(result.user.dailyCount, count);
  }
  assert.deepEqual(users.canCreate(user.phone + '@s.whatsapp.net'), { allowed: false, reason: 'limit' });
  assert.equal(users.recordCreation(user.phone + '@s.whatsapp.net').allowed, false);
});

test('resets the daily counter when the local date changes', () => {
  users.registerUser({ jid: '15557654321@s.whatsapp.net', phone: '15557654321' });
  users.recordCreation('15557654321@s.whatsapp.net');
  currentDate = new Date('2026-01-11T00:01:00');
  users.resetDailyCounts();
  const user = users.getUser('15557654321@s.whatsapp.net');
  assert.equal(user.dailyCount, 0);
  assert.equal(user.lastResetDate, '2026-01-11');
  assert.equal(user.totalCreated, 1);
});

test('supports block, unblock, and temporary suspension', () => {
  const jid = '15559876543@s.whatsapp.net';
  users.registerUser({ jid, phone: '15559876543' });
  assert.equal(users.setBlocked(jid, true).blocked, true);
  assert.deepEqual(users.canCreate(jid), { allowed: false, reason: 'blocked' });
  assert.equal(users.setBlocked(jid, false).blocked, false);
  const suspended = users.suspend(jid, 2);
  assert.equal(new Date(suspended.suspendedUntil).getTime(), currentDate.getTime() + 2 * 60 * 60 * 1000);
  assert.equal(users.canCreate(jid).reason, 'suspended');
  currentDate = new Date(currentDate.getTime() + 3 * 60 * 60 * 1000);
  assert.equal(users.canCreate(jid).allowed, true);
});

test('adds a per-user daily creation bonus up to the maximum of 100', () => {
  const jid = '15551112222@s.whatsapp.net';
  users.registerUser({ jid, phone: '15551112222' });
  assert.equal(users.getDailyLimit(jid), 3);
  for (let count = 0; count < 3; count += 1) {
    assert.equal(users.recordCreation(jid).allowed, true);
  }
  assert.equal(users.canCreate(jid).allowed, false);

  const increased = users.increaseDailyLimit(jid, 2);
  assert.equal(increased.dailyLimit, 5);
  assert.equal(increased.dailyLimitBonus, 2);
  assert.equal(users.recordCreation(jid).allowed, true);
  assert.equal(users.recordCreation(jid).allowed, true);
  assert.equal(users.recordCreation(jid).allowed, false);

  users.increaseDailyLimit(jid, 95);
  assert.equal(users.getDailyLimit(jid), 100);
  assert.throws(() => users.increaseDailyLimit(jid, 1), /cannot exceed 100/);
});

test('stores a user-specific sticker aspect ratio', () => {
  const jid = '15553334444@s.whatsapp.net';
  users.registerUser({ jid, phone: '15553334444' });
  assert.equal(users.getUser(jid).aspectRatio, '1:1');
  assert.equal(users.setAspectRatio(jid, '9:16').aspectRatio, '9:16');
  assert.equal(users.getUser(jid).aspectRatio, '9:16');
  assert.throws(() => users.setAspectRatio(jid, '2:1'), /Unsupported sticker aspect ratio/);
});

test('tracks subscription promotion once per local calendar day and detects active subscriptions', () => {
  const jid = '15556667777@s.whatsapp.net';
  users.registerUser({ jid, phone: '15556667777' });
  assert.equal(users.hasActiveSubscription(jid), false);
  assert.equal(users.markSubscriptionPromoSent(jid), true);
  assert.equal(users.markSubscriptionPromoSent(jid), false);
  assert.equal(users.getUser(jid).lastSubscriptionPromoDate, '2026-01-11');

  users.storePayment({ provider: 'mpesa', transactionId: 'DLA765432AB', amount: 5 });
  assert.equal(users.redeemPayment('DLA765432AB', jid, 5).status, 'redeemed');
  assert.equal(users.hasActiveSubscription(jid), true);

  currentDate = new Date('2026-01-12T12:00:00');
  assert.equal(users.markSubscriptionPromoSent(jid), true);
  assert.equal(users.getUser(jid).lastSubscriptionPromoDate, '2026-01-12');
});

test('resets the complete JSON database', () => {
  users.resetAll();
  assert.deepEqual(users.getUsers(), {});
  assert.equal(fs.readFileSync(databasePath, 'utf8').trim(), '{}');
});
