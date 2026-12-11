import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { extractTransactionId, PaymentService, parseIncomingPaymentSms } from '../src/services/paymentService.js';
import { UserService } from '../src/services/userService.js';

const mpesaSms = 'Confirmado DLA04356PC. Recebeste 1,420.00MT de 258848121695 - Nola aos 10/12/26 as 1:50 PM. O teu novo saldo M-Pesa e de 1,453.00MT. Em caso de duvida, liga 100. M-Pesa e facil!';
const emolaSms = 'ID Trans: PP261210.2219.c78598. Recebeu 1,000.00MT de 872187588, JANIO JAIME DIMANDE as 22:19:03 10/12/2026. Conteudo: JC¥B"nio Jaime Dimande. O seu novo saldo e de 1,000.50MT. Em caso de duvida, ligue para 100.';

async function createUserService(now = () => new Date()) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'payment-service-test-'));
  const userService = new UserService({
    databasePath: path.join(directory, 'database.json'),
    now
  });
  return { directory, userService };
}

test('parses incoming M-Pesa and e-Mola receipts with localized amounts', () => {
  assert.deepEqual(parseIncomingPaymentSms(mpesaSms), {
    provider: 'mpesa',
    transactionId: 'DLA04356PC',
    amount: 1420,
    senderPhone: '258848121695',
    senderName: 'Nola',
    note: null,
    timestamp: '10/12/26 as 1:50 PM'
  });
  assert.deepEqual(parseIncomingPaymentSms(emolaSms), {
    provider: 'emola',
    transactionId: 'PP261210.2219.c78598',
    amount: 1000,
    senderPhone: '258872187588',
    senderName: 'JANIO JAIME DIMANDE',
    note: 'JC¥B"nio Jaime Dimande',
    timestamp: '22:19:03 10/12/2026'
  });
  assert.equal(parseIncomingPaymentSms('Enviou 5.00MT para 258800000000.'), null);
});

test('extracts e-Mola IDs and mixed alphanumeric M-Pesa IDs from chat text', () => {
  assert.equal(extractTransactionId('PP261211.1302.F00575'), 'PP261211.1302.F00575');
  assert.equal(extractTransactionId('Confirmado DLA04356PC. Recebeste 5.00MT'), 'DLA04356PC');
  assert.equal(extractTransactionId('DLA04356PC'), 'DLA04356PC');
  assert.equal(extractTransactionId('ABCDEFGHIJ'), null);
  assert.equal(extractTransactionId('1234567890'), null);
});

test('redeems a payment once, extends a 7-day unlimited subscription, and deduplicates IDs case-insensitively', async () => {
  let now = new Date('2026-12-11T10:00:00.000Z');
  const { directory, userService } = await createUserService(() => new Date(now));
  const jid = '15551234567@s.whatsapp.net';
  const chatJid = jid;

  try {
    const overpaymentSms = mpesaSms.replace('1,420.00MT', '10.00MT');
    userService.registerUser({ jid, phone: '15551234567' });
    for (let count = 0; count < 3; count += 1) userService.recordCreation(jid);
    assert.equal(userService.canCreate(jid).reason, 'limit');

    const stored = userService.storePayment({
      provider: 'mpesa',
      transactionId: 'DLA04356PC',
      amount: 10,
      senderPhone: '258848121695',
      senderName: 'Nola',
      note: null,
      timestamp: '10/12/26 as 1:50 PM',
      rawSms: overpaymentSms
    });
    assert.equal(stored.duplicate, false);

    const service = new PaymentService({ userService, minimumPlanAmount: 5, notifyChat: async () => {} });
    const claim = await service.claimTransaction({ transactionId: 'dla04356pc', userJid: jid, chatJid });
    assert.equal(claim.status, 'redeemed');
    assert.equal(claim.subscriptionExpiresAt, new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString());
    assert.equal(claim.subscriptionBalanceMzn, 5);
    assert.match(service.responseForClaim(claim), /Pagamento de 10 MZN confirmado/);
    assert.match(service.responseForClaim(claim), /Saldo disponível para futuras renovações: 5 MZN/);
    assert.equal(userService.canCreate(jid).allowed, true);
    assert.equal(userService.recordCreation(jid).allowed, true);

    const duplicate = userService.storePayment({ transactionId: 'DLA04356PC', amount: 5 });
    assert.equal(duplicate.duplicate, true);
    assert.equal((await service.claimTransaction({ transactionId: 'DLA04356PC', userJid: jid, chatJid })).status, 'already_redeemed');

    now = new Date(Date.parse(claim.subscriptionExpiresAt));
    assert.equal(userService.canCreate(jid).allowed, true);
    assert.equal(userService.getUser(jid).subscriptionBalanceMzn, 0);
    const renewedUntil = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
    assert.equal(userService.getUser(jid).subscriptionExpiresAt, renewedUntil);
    now = new Date(renewedUntil);
    assert.equal(userService.canCreate(jid).reason, 'limit');
    const database = JSON.parse(await fs.readFile(path.join(directory, 'database.json'), 'utf8'));
    assert.equal(database.payments[0].status, 'redeemed');
    assert.equal(database.payments[0].redeemedBy, jid);
    assert.equal(database.payments[0].creditedAmountMzn, 10);
    assert.equal(database.payments[0].balanceAfterMzn, 5);
    assert.equal(database.payments[0].rawSms, overpaymentSms);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('keeps new funds as balance during an active subscription and renews one week at a time', async () => {
  let now = new Date('2026-12-11T10:00:00.000Z');
  const { directory, userService } = await createUserService(() => new Date(now));
  const jid = '15559876543@s.whatsapp.net';
  userService.registerUser({ jid, phone: '15559876543' });
  const service = new PaymentService({ userService, minimumPlanAmount: 5, notifyChat: async () => {} });

  try {
    userService.storePayment({ transactionId: 'DLA111111AA', amount: 5 });
    const initial = await service.claimTransaction({ transactionId: 'DLA111111AA', userJid: jid, chatJid: jid });
    const firstExpiry = initial.subscriptionExpiresAt;

    now = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);
    userService.storePayment({ transactionId: 'DLB222222BB', amount: 10 });
    const additional = await service.claimTransaction({ transactionId: 'DLB222222BB', userJid: jid, chatJid: jid });
    assert.equal(additional.subscriptionExpiresAt, firstExpiry);
    assert.equal(additional.subscriptionBalanceMzn, 10);

    now = new Date(firstExpiry);
    userService.registerUser({ jid, phone: '15559876543' });
    assert.equal(userService.getUser(jid).subscriptionBalanceMzn, 5);
    const secondExpiry = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
    assert.equal(userService.getUser(jid).subscriptionExpiresAt, secondExpiry);

    now = new Date(secondExpiry);
    userService.registerUser({ jid, phone: '15559876543' });
    assert.equal(userService.getUser(jid).subscriptionBalanceMzn, 0);
    assert.equal(userService.getUser(jid).subscriptionExpiresAt, new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString());
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('fulfills a pending chat claim when the matching webhook SMS arrives', async () => {
  const now = new Date('2026-12-11T10:00:00.000Z');
  const { directory, userService } = await createUserService(() => new Date(now));
  const userJid = '15551234567@s.whatsapp.net';
  const chatJid = '120363000000000000@g.us';
  const notifications = [];
  userService.registerUser({ jid: userJid, phone: '15551234567' });
  const service = new PaymentService({
    userService,
    minimumPlanAmount: 5,
    async notifyChat(target, text) {
      notifications.push({ target, text });
    }
  });

  try {
    assert.equal(
      (await service.claimTransaction({ transactionId: 'DLA04356PC', userJid, chatJid })).status,
      'pending'
    );
    assert.equal(userService.getPendingClaims().length, 1);

    const received = await service.receiveSms({
      sender: 'M-Pesa',
      message: mpesaSms,
      receivedAt: '2026-12-11T10:01:00.000Z'
    });
    assert.equal(received.status, 'stored');
    assert.equal(received.claimResult.status, 'redeemed');
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].target, chatJid);
    assert.match(notifications[0].text, /sem limite diário/);
    assert.equal(userService.getUser(userJid).subscriptionExpiresAt, new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString());
    assert.equal(userService.getPendingClaims().length, 0);

    assert.equal((await service.receiveSms({ sender: 'M-Pesa', message: mpesaSms })).status, 'duplicate');
    assert.equal(notifications.length, 1);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('rejects underpaid claims and expires pending claims after five minutes', async () => {
  let now = new Date('2026-12-11T10:00:00.000Z');
  const { directory, userService } = await createUserService(() => new Date(now));
  const jid = '15551234567@s.whatsapp.net';
  userService.registerUser({ jid, phone: '15551234567' });
  const service = new PaymentService({ userService, minimumPlanAmount: 5, notifyChat: async () => {} });

  try {
    userService.storePayment({
      provider: 'mpesa',
      transactionId: 'DLB1D358MV',
      amount: 4.99,
      senderPhone: '258846492830',
      senderName: 'ABIATAR',
      note: null,
      timestamp: '11/12/26 as 8:42 AM',
      rawSms: 'underpaid'
    });
    const underpaid = await service.claimTransaction({
      transactionId: 'DLB1D358MV',
      userJid: jid,
      chatJid: jid
    });
    assert.equal(underpaid.status, 'insufficient_amount');
    assert.equal(userService.getUser(jid).subscriptionExpiresAt, null);

    assert.equal(
      (await service.claimTransaction({ transactionId: 'PP261211.1302.F00575', userJid: jid, chatJid: jid })).status,
      'pending'
    );
    now = new Date(now.getTime() + 5 * 60 * 1000);
    assert.equal(userService.getPendingClaims().length, 0);
    const received = await service.receiveSms({
      sender: 'e-Mola',
      message: 'ID Trans: PP261211.1302.F00575. Recebeu 5.00MT de 864932830, GERTRUDES L M M G VALOI as 13:02:04 11/12/2026. Conteudo: guardar. O seu novo saldo e de 10.00MT.'
    });
    assert.equal(received.status, 'stored');
    assert.equal(received.claimResult, undefined);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
