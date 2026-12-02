import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_STICKER_ASPECT_RATIO, STICKER_ASPECT_RATIOS } from '../utils/stickerOptions.js';

const DEFAULT_DATABASE_PATH = fileURLToPath(new URL('../../data/database.json', import.meta.url));
export const DAILY_CREATION_LIMIT = 3;
export const MAX_DAILY_CREATION_LIMIT = 100;
const MAX_DAILY_LIMIT_BONUS = MAX_DAILY_CREATION_LIMIT - DAILY_CREATION_LIMIT;

function localDate(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export class UserService {
  constructor({ databasePath = DEFAULT_DATABASE_PATH, now = () => new Date() } = {}) {
    this.databasePath = path.resolve(databasePath);
    this.now = now;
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
    return user;
  }

  #dailyLimit(user) {
    return DAILY_CREATION_LIMIT + user.dailyLimitBonus;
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
      database[jid] = current;
      return { ...current };
    });
  }

  getUser(jid) {
    const user = this.#read()[jid];
    return user ? { ...this.#normalizeUser(user), dailyLimit: this.#dailyLimit(user) } : null;
  }

  getUsers() {
    return Object.fromEntries(Object.entries(this.#read()).map(([jid, user]) => {
      this.#normalizeUser(user);
      return [jid, { ...user, dailyLimit: this.#dailyLimit(user) }];
    }));
  }

  getDailyLimit(jid) {
    const user = this.getUser(jid);
    return user?.dailyLimit ?? DAILY_CREATION_LIMIT;
  }

  canCreate(jid) {
    const user = this.getUser(jid);
    if (!user) return { allowed: true, reason: null };
    if (user.blocked) return { allowed: false, reason: 'blocked' };
    if (user.suspendedUntil && new Date(user.suspendedUntil) > this.now()) {
      return { allowed: false, reason: 'suspended', suspendedUntil: user.suspendedUntil };
    }
    if (user.dailyCount >= user.dailyLimit) return { allowed: false, reason: 'limit' };
    return { allowed: true, reason: null };
  }

  recordCreation(jid) {
    return this.#mutate((database) => {
      const user = database[jid];
      if (!user) throw new Error(`Cannot record a creation for unknown user: ${jid}`);
      this.#normalizeUser(user);
      if (user.lastResetDate !== this.getToday()) {
        user.dailyCount = 0;
        user.lastResetDate = this.getToday();
      }
      if (user.blocked) return { allowed: false, reason: 'blocked', user: { ...user } };
      if (user.suspendedUntil && new Date(user.suspendedUntil) > this.now()) {
        return { allowed: false, reason: 'suspended', user: { ...user } };
      }
      if (user.dailyCount >= this.#dailyLimit(user)) {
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
