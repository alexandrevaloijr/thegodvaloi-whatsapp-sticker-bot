import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_STICKER_ASPECT_RATIO, STICKER_ASPECT_RATIOS } from '../utils/stickerOptions.js';

const DEFAULT_DATABASE_PATH = fileURLToPath(new URL('../../data/database.json', import.meta.url));
export const DAILY_CREATION_LIMIT = 3;
export const MAX_DAILY_CREATION_LIMIT = 100;
export const PENDING_CLAIM_TTL_MS = 5 * 60 * 1000;
export const SUBSCRIPTION_DURATION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_DAILY_LIMIT_BONUS = MAX_DAILY_CREATION_LIMIT - DAILY_CREATION_LIMIT;
const RESERVED_DATABASE_KEYS = new Set(['payments', 'pendingClaims']);

function localDate(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function normalizedTransactionId(transactionId) {
  return String(transactionId).trim().toLowerCase();
}

function roundMzn(amount) {
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

export class UserService {
  constructor({
    databasePath = DEFAULT_DATABASE_PATH,
    now = () => new Date(),
    subscriptionPlanPriceMzn = 5
  } = {}) {
    if (!Number.isFinite(subscriptionPlanPriceMzn) || subscriptionPlanPriceMzn <= 0) {
      throw new RangeError('subscriptionPlanPriceMzn must be a positive number');
    }
    this.databasePath = path.resolve(databasePath);
    this.now = now;
    this.subscriptionPlanPriceMzn = subscriptionPlanPriceMzn;
    fs.mkdirSync(path.dirname(this.databasePath), { recursive: true });
    if (!fs.existsSync(this.databasePath)) {
      this.#write({});
    }
    this.#read();
  }

  #read() {
    const raw = fs.readFileSync(this.databasePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Invalid user database format: ${this.databasePath}`);
    }
    return parsed;
  }

  #write(database) {
    const temporaryPath = `${this.databasePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(temporaryPath, `${JSON.stringify(database, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(temporaryPath, this.databasePath);
    } catch (error) {
      if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
      throw error;
    }
  }

  #mutate(mutator) {
    const database = this.#read();
    const result = mutator(database);
    this.#write(database);
    return result;
  }

  #normalizeUser(user) {
    if (!Number.isInteger(user.dailyLimitBonus) || user.dailyLimitBonus < 0 || user.dailyLimitBonus > MAX_DAILY_LIMIT_BONUS) {
      user.dailyLimitBonus = 0;
    }
    if (!STICKER_ASPECT_RATIOS.includes(user.aspectRatio)) {
      user.aspectRatio = DEFAULT_STICKER_ASPECT_RATIO;
    }
    if (typeof user.subscriptionExpiresAt !== 'string') user.subscriptionExpiresAt = null;
    if (typeof user.lastSubscriptionPromoDate !== 'string') user.lastSubscriptionPromoDate = null;
    if (!Number.isFinite(user.subscriptionBalanceMzn) || user.subscriptionBalanceMzn < 0) {
      user.subscriptionBalanceMzn = 0;
    } else {
      user.subscriptionBalanceMzn = roundMzn(user.subscriptionBalanceMzn);
    }
    return user;
  }

  #dailyLimit(user) {
    return DAILY_CREATION_LIMIT + user.dailyLimitBonus;
  }

  #hasActiveSubscription(user) {
    return Boolean(user.subscriptionExpiresAt && new Date(user.subscriptionExpiresAt) > this.now());
  }

  #renewFromBalance(user, now = this.now(), planPriceMzn = this.subscriptionPlanPriceMzn) {
    if (this.#hasActiveSubscription(user) || user.subscriptionBalanceMzn < planPriceMzn) return false;
    user.subscriptionBalanceMzn = roundMzn(user.subscriptionBalanceMzn - planPriceMzn);
    user.subscriptionExpiresAt = new Date(now.getTime() + SUBSCRIPTION_DURATION_MS).toISOString();
    return true;
  }

  #prunePendingClaims(database, now = this.now()) {
    const claims = Array.isArray(database.pendingClaims) ? database.pendingClaims : [];
    const nowMs = now.getTime();
    database.pendingClaims = claims.filter((claim) => {
      const createdAt = Date.parse(claim.createdAt);
      return Number.isFinite(createdAt) && createdAt <= nowMs && nowMs - createdAt < PENDING_CLAIM_TTL_MS;
    });
    return database.pendingClaims;
  }

  #findPayment(database, transactionId) {
    const normalizedId = normalizedTransactionId(transactionId);
    return (Array.isArray(database.payments) ? database.payments : [])
      .find((payment) => normalizedTransactionId(payment.transactionId) === normalizedId);
  }

  getToday() {
    return localDate(this.now());
  }

  registerUser({ jid, phone, pushName }) {
    if (!jid) throw new TypeError('A user JID is required');
    const today = this.getToday();
    return this.#mutate((database) => {
      const current = database[jid] ?? {
        phone: phone ?? jid,
        pushName: pushName ?? '',
        dailyCount: 0,
        lastResetDate: today,
        totalCreated: 0,
        blocked: false,
        suspendedUntil: null,
        lastSeen: this.now().toISOString(),
        dailyLimitBonus: 0,
        aspectRatio: DEFAULT_STICKER_ASPECT_RATIO
      };
      this.#normalizeUser(current);
      if (current.lastResetDate !== today) {
        current.dailyCount = 0;
        current.lastResetDate = today;
      }
      current.phone = phone ?? current.phone;
      current.pushName = pushName ?? current.pushName;
      current.lastSeen = this.now().toISOString();
      this.#renewFromBalance(current);
      database[jid] = current;
      return { ...current };
    });
  }

  getUser(jid) {
    if (RESERVED_DATABASE_KEYS.has(jid)) return null;
    const user = this.#read()[jid];
    return user && typeof user === 'object' && !Array.isArray(user)
      ? { ...this.#normalizeUser(user), dailyLimit: this.#dailyLimit(user) }
      : null;
  }

  hasActiveSubscription(jid) {
    return this.#mutate((database) => {
      const user = database[jid];
      if (!user || typeof user !== 'object' || Array.isArray(user)) return false;
      this.#normalizeUser(user);
      this.#renewFromBalance(user);
      return this.#hasActiveSubscription(user);
    });
  }

  markSubscriptionPromoSent(jid) {
    if (!jid || RESERVED_DATABASE_KEYS.has(jid)) throw new TypeError('A user JID is required');
    return this.#mutate((database) => {
      const user = database[jid];
      if (!user || typeof user !== 'object' || Array.isArray(user)) {
        throw new Error(`Unknown user: ${jid}`);
      }
      this.#normalizeUser(user);
      const today = this.getToday();
      if (user.lastSubscriptionPromoDate === today) return false;
      user.lastSubscriptionPromoDate = today;
      return true;
    });
  }

  getUsers() {
    return Object.fromEntries(Object.entries(this.#read())
      .filter(([jid, user]) => !RESERVED_DATABASE_KEYS.has(jid) && user && typeof user === 'object' && !Array.isArray(user))
      .map(([jid, user]) => {
        this.#normalizeUser(user);
        return [jid, { ...user, dailyLimit: this.#dailyLimit(user) }];
      }));
  }

  getPayments() {
    const payments = this.#read().payments;
    return Array.isArray(payments) ? payments.map((payment) => ({ ...payment })) : [];
  }

  getPendingClaims() {
    const nowMs = this.now().getTime();
    const claims = this.#read().pendingClaims;
    if (!Array.isArray(claims)) return [];
    return claims
      .filter((claim) => {
        const createdAt = Date.parse(claim.createdAt);
        return Number.isFinite(createdAt) && createdAt <= nowMs && nowMs - createdAt < PENDING_CLAIM_TTL_MS;
      })
      .map((claim) => ({ ...claim }));
  }

  getSubscriptions() {
    return this.#mutate((database) => Object.entries(database)
      .filter(([jid, user]) => (
        !RESERVED_DATABASE_KEYS.has(jid)
        && user
        && typeof user === 'object'
        && !Array.isArray(user)
      ))
      .map(([jid, user]) => {
        this.#normalizeUser(user);
        this.#renewFromBalance(user);
        return {
          jid,
          phone: user.phone,
          pushName: user.pushName,
          subscriptionExpiresAt: user.subscriptionExpiresAt,
          subscriptionBalanceMzn: user.subscriptionBalanceMzn,
          active: this.#hasActiveSubscription(user)
        };
      })
      .filter((subscription) => subscription.subscriptionExpiresAt || subscription.subscriptionBalanceMzn > 0));
  }

  storePayment(payment) {
    if (!payment?.transactionId || !Number.isFinite(payment.amount) || payment.amount < 0) {
      throw new TypeError('A payment transaction ID and non-negative amount are required');
    }
    return this.#mutate((database) => {
      if (!Array.isArray(database.payments)) database.payments = [];
      const duplicate = this.#findPayment(database, payment.transactionId);
      const pendingClaims = this.#prunePendingClaims(database)
        .filter((claim) => normalizedTransactionId(claim.transactionId) === normalizedTransactionId(payment.transactionId))
        .map((claim) => ({ ...claim }));
      if (duplicate) return { duplicate: true, payment: { ...duplicate }, pendingClaims };

      const storedPayment = {
        ...payment,
        status: 'available',
        redeemedBy: null,
        redeemedAt: null
      };
      database.payments.push(storedPayment);
      return { duplicate: false, payment: { ...storedPayment }, pendingClaims };
    });
  }

  addPendingClaim({ transactionId, userJid, chatJid }) {
    if (!transactionId || !userJid || !chatJid) {
      throw new TypeError('A transaction ID, user JID, and chat JID are required');
    }
    return this.#mutate((database) => {
      const payment = this.#findPayment(database, transactionId);
      if (payment) return { status: 'payment_exists', payment: { ...payment } };

      const claims = this.#prunePendingClaims(database);
      const existing = claims.find(
        (claim) => normalizedTransactionId(claim.transactionId) === normalizedTransactionId(transactionId)
      );
      if (existing) return { status: 'already_pending', claim: { ...existing } };

      const claim = {
        transactionId: String(transactionId).trim(),
        userJid,
        chatJid,
        createdAt: this.now().toISOString()
      };
      claims.push(claim);
      return { status: 'pending', claim: { ...claim } };
    });
  }

  removePendingClaim(transactionId, userJid) {
    return this.#mutate((database) => {
      const claims = Array.isArray(database.pendingClaims) ? database.pendingClaims : [];
      const remaining = claims.filter((claim) => !(
        normalizedTransactionId(claim.transactionId) === normalizedTransactionId(transactionId)
        && claim.userJid === userJid
      ));
      database.pendingClaims = remaining;
      return remaining.length !== claims.length;
    });
  }

  redeemPayment(transactionId, userJid, minimumAmount) {
    if (!transactionId || !userJid || !Number.isFinite(minimumAmount) || minimumAmount < 0) {
      throw new TypeError('A transaction ID, user JID, and non-negative minimum amount are required');
    }
    return this.#mutate((database) => {
      const payment = this.#findPayment(database, transactionId);
      if (!payment) return { status: 'not_found' };
      if (payment.status === 'redeemed') return { status: 'already_redeemed', payment: { ...payment } };
      if (payment.status !== 'available') return { status: 'unavailable', payment: { ...payment } };
      if (payment.amount < minimumAmount) return { status: 'insufficient_amount', payment: { ...payment } };

      const user = database[userJid];
      if (!user || typeof user !== 'object' || Array.isArray(user)) {
        throw new Error(`Unknown user: ${userJid}`);
      }
      this.#normalizeUser(user);
      const now = this.now();
      this.#renewFromBalance(user, now, minimumAmount);
      user.subscriptionBalanceMzn = roundMzn(user.subscriptionBalanceMzn + payment.amount);
      this.#renewFromBalance(user, now, minimumAmount);
      payment.status = 'redeemed';
      payment.redeemedBy = userJid;
      payment.redeemedAt = now.toISOString();
      payment.creditedAmountMzn = roundMzn(payment.amount);
      payment.balanceAfterMzn = user.subscriptionBalanceMzn;
      return {
        status: 'redeemed',
        payment: { ...payment },
        subscriptionExpiresAt: user.subscriptionExpiresAt,
        subscriptionBalanceMzn: user.subscriptionBalanceMzn
      };
    });
  }

  getDailyLimit(jid) {
    const user = this.getUser(jid);
    return user?.dailyLimit ?? DAILY_CREATION_LIMIT;
  }

  canCreate(jid) {
    const user = this.#mutate((database) => {
      const record = database[jid];
      if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
      this.#normalizeUser(record);
      this.#renewFromBalance(record);
      return { ...record, dailyLimit: this.#dailyLimit(record) };
    });
    if (!user) return { allowed: true, reason: null };
    if (user.blocked) return { allowed: false, reason: 'blocked' };
    if (user.suspendedUntil && new Date(user.suspendedUntil) > this.now()) {
      return { allowed: false, reason: 'suspended', suspendedUntil: user.suspendedUntil };
    }
    if (!this.#hasActiveSubscription(user) && user.dailyCount >= user.dailyLimit) {
      return { allowed: false, reason: 'limit' };
    }
    return { allowed: true, reason: null };
  }

  recordCreation(jid) {
    return this.#mutate((database) => {
      const user = database[jid];
      if (!user) throw new Error(`Cannot record a creation for unknown user: ${jid}`);
      this.#normalizeUser(user);
      this.#renewFromBalance(user);
      if (user.lastResetDate !== this.getToday()) {
        user.dailyCount = 0;
        user.lastResetDate = this.getToday();
      }
      if (user.blocked) return { allowed: false, reason: 'blocked', user: { ...user } };
      if (user.suspendedUntil && new Date(user.suspendedUntil) > this.now()) {
        return { allowed: false, reason: 'suspended', user: { ...user } };
      }
      if (!this.#hasActiveSubscription(user) && user.dailyCount >= this.#dailyLimit(user)) {
        return { allowed: false, reason: 'limit', user: { ...user } };
      }
      user.dailyCount += 1;
      user.totalCreated += 1;
      return { allowed: true, user: { ...user, dailyLimit: this.#dailyLimit(user) } };
    });
  }

  resetDailyCounts() {
    const today = this.getToday();
    this.#mutate((database) => {
      for (const user of Object.values(database)) {
        if (user.lastResetDate !== today) {
          user.dailyCount = 0;
          user.lastResetDate = today;
        }
      }
    });
  }

  resetLimit(jid) {
    return this.#mutate((database) => {
      const user = database[jid];
      if (!user) throw new Error(`Unknown user: ${jid}`);
      this.#normalizeUser(user);
      user.dailyCount = 0;
      user.lastResetDate = this.getToday();
      return { ...user, dailyLimit: this.#dailyLimit(user) };
    });
  }

  setBlocked(jid, blocked) {
    return this.#mutate((database) => {
      const user = database[jid];
      if (!user) throw new Error(`Unknown user: ${jid}`);
      this.#normalizeUser(user);
      user.blocked = blocked;
      return { ...user, dailyLimit: this.#dailyLimit(user) };
    });
  }

  suspend(jid, hours) {
    if (!Number.isFinite(hours) || hours <= 0 || hours > 8760) {
      throw new RangeError('Suspension hours must be between 0 and 8760');
    }
    return this.#mutate((database) => {
      const user = database[jid];
      if (!user) throw new Error(`Unknown user: ${jid}`);
      this.#normalizeUser(user);
      user.suspendedUntil = new Date(this.now().getTime() + hours * 60 * 60 * 1000).toISOString();
      return { ...user, dailyLimit: this.#dailyLimit(user) };
    });
  }

  increaseDailyLimit(jid, amount) {
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new RangeError('Daily limit increase must be a positive integer');
    }
    return this.#mutate((database) => {
      const user = database[jid];
      if (!user) throw new Error(`Unknown user: ${jid}`);
      this.#normalizeUser(user);
      const currentLimit = this.#dailyLimit(user);
      if (currentLimit + amount > MAX_DAILY_CREATION_LIMIT) {
        throw new RangeError(`Daily limit cannot exceed ${MAX_DAILY_CREATION_LIMIT}`);
      }
      user.dailyLimitBonus += amount;
      return { ...user, dailyLimit: this.#dailyLimit(user) };
    });
  }

  setAspectRatio(jid, aspectRatio) {
    if (!STICKER_ASPECT_RATIOS.includes(aspectRatio)) {
      throw new RangeError(`Unsupported sticker aspect ratio: ${aspectRatio}`);
    }
    return this.#mutate((database) => {
      const user = database[jid];
      if (!user) throw new Error(`Unknown user: ${jid}`);
      this.#normalizeUser(user);
      user.aspectRatio = aspectRatio;
      return { ...user };
    });
  }

  resetAll() {
    this.#write({});
  }
}

export function createUserService(options) {
  return new UserService(options);
}
