import { PENDING_CLAIM_TTL_MS } from './userService.js';

const CLAIM_WAIT_TEXT = `Comprovativo recebido e em verificação. A confirmação automática pode demorar até ${Math.ceil(PENDING_CLAIM_TTL_MS / 60_000)} minutos; se não receber uma resposta, envie o código novamente.`;

function parseAmount(value) {
  const amount = Number(value.replace(/,/g, ''));
  return Number.isFinite(amount) ? amount : null;
}

function parseMpesaMessage(message) {
  const match = /Confirmado\s+([A-Z0-9]+)\.\s*Recebeste\s+([\d,]+(?:\.\d+)?)MT\s+de\s+(\d+)\s+-\s+([\s\S]+?)\s+aos\s+([\s\S]+?)\.\s*O teu novo saldo/i.exec(message);
  if (!match) return null;
  const amount = parseAmount(match[2]);
  if (amount === null) return null;
  return {
    provider: 'mpesa',
    transactionId: match[1],
    amount,
    senderPhone: match[3],
    senderName: match[4].trim(),
    note: null,
    timestamp: match[5].trim()
  };
}

function parseEmolaMessage(message) {
  const match = /ID Trans:\s*([A-Z0-9.]+)\.\s*Recebeu\s+([\d,]+(?:\.\d+)?)MT\s+de\s+(\d+),\s*([\s\S]+?)\s+as\s+([\s\S]+?)\.\s*Conteudo:\s*([\s\S]*?)\.\s*O seu novo saldo/i.exec(message);
  if (!match) return null;
  const amount = parseAmount(match[2]);
  if (amount === null) return null;
  const senderPhone = match[3].length === 9 ? `258${match[3]}` : match[3];
  return {
    provider: 'emola',
    transactionId: match[1].replace(/\.$/, ''),
    amount,
    senderPhone,
    senderName: match[4].trim(),
    note: match[6].trim(),
    timestamp: match[5].trim()
  };
}

export function parseIncomingPaymentSms(message) {
  if (typeof message !== 'string') return null;
  return parseMpesaMessage(message) ?? parseEmolaMessage(message);
}

export function extractTransactionId(text) {
  if (typeof text !== 'string') return null;
  const emolaId = /\bPP\d+\.\d+\.[A-Z0-9]+\b/i.exec(text);
  if (emolaId) return emolaId[0];
  const mpesaMessageId = /\bConfirmado\s+([A-Z0-9]{10})\b/i.exec(text);
  if (mpesaMessageId) return mpesaMessageId[1];
  const standaloneId = /\b(?=[A-Z0-9]{10}\b)(?=[A-Z0-9]*[A-Z])(?=[A-Z0-9]*\d)[A-Z0-9]{10}\b/i.exec(text);
  return standaloneId?.[0] ?? null;
}

function confirmationText(paymentAmountMzn, subscriptionExpiresAt, subscriptionBalanceMzn) {
  const amount = Number(paymentAmountMzn ?? 0).toLocaleString('pt-MZ', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2
  });
  const expiry = new Date(subscriptionExpiresAt).toLocaleString('pt-MZ');
  const balance = Number(subscriptionBalanceMzn ?? 0).toLocaleString('pt-MZ', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2
  });
  return `Pagamento de ${amount} MZN confirmado! A sua subscrição está ativa até ${expiry} e permite criar stickers sem limite diário. Saldo disponível para futuras renovações: ${balance} MZN.`;
}

function insufficientAmountText(amount, minimumAmount) {
  return `O valor confirmado foi ${amount} MZN, abaixo do preço do plano semanal (${minimumAmount} MZN).`;
}

export class PaymentService {
  constructor({ userService, minimumPlanAmount = 5, notifyChat, logger = console } = {}) {
    if (!userService) throw new TypeError('userService is required');
    if (!Number.isFinite(minimumPlanAmount) || minimumPlanAmount <= 0) {
      throw new RangeError('minimumPlanAmount must be positive');
    }
    if (typeof notifyChat !== 'function') throw new TypeError('notifyChat is required');
    this.userService = userService;
    this.minimumPlanAmount = minimumPlanAmount;
    this.notifyChat = notifyChat;
    this.logger = logger;
  }

  async #fulfillPendingClaim(payment, pendingClaim) {
    let result;
    let text;
    if (payment.status === 'redeemed') {
      if (payment.redeemedBy === pendingClaim.userJid) {
        this.userService.hasActiveSubscription(pendingClaim.userJid);
        const user = this.userService.getUser(pendingClaim.userJid);
        result = { status: 'already_redeemed', payment };
        if (user?.subscriptionExpiresAt) {
          text = confirmationText(payment.amount, user.subscriptionExpiresAt, user.subscriptionBalanceMzn);
        }
      } else {
        result = { status: 'already_redeemed', payment };
        text = 'Este comprovativo já foi utilizado.';
      }
    } else {
      result = this.userService.redeemPayment(
        payment.transactionId,
        pendingClaim.userJid,
        this.minimumPlanAmount
      );
      if (result.status === 'redeemed') {
        text = confirmationText(result.payment.amount, result.subscriptionExpiresAt, result.subscriptionBalanceMzn);
      } else if (result.status === 'insufficient_amount') {
        text = insufficientAmountText(payment.amount, this.minimumPlanAmount);
      } else if (result.status === 'already_redeemed') {
        text = 'Este comprovativo já foi utilizado.';
      }
    }

    if (text) {
      await this.notifyChat(pendingClaim.chatJid, text);
      this.userService.removePendingClaim(payment.transactionId, pendingClaim.userJid);
    }
    return result;
  }

  async claimTransaction({ transactionId, userJid, chatJid }) {
    const result = this.userService.redeemPayment(transactionId, userJid, this.minimumPlanAmount);
    if (result.status !== 'not_found') return result;

    const pending = this.userService.addPendingClaim({ transactionId, userJid, chatJid });
    if (pending.status === 'payment_exists') {
      return this.userService.redeemPayment(transactionId, userJid, this.minimumPlanAmount);
    }
    if (pending.status === 'already_pending') {
      return pending.claim.userJid === userJid
        ? { status: 'pending' }
        : { status: 'pending_elsewhere' };
    }
    return { status: 'pending' };
  }

  async receiveSms({ sender, message, receivedAt }) {
    const payment = parseIncomingPaymentSms(message);
    if (!payment) return { status: 'ignored' };

    const stored = this.userService.storePayment({
      ...payment,
      rawSms: message,
      smsSender: sender,
      webhookReceivedAt: receivedAt ?? null
    });
    if (stored.duplicate) {
      this.logger.info({ provider: payment.provider, transactionId: payment.transactionId }, 'Ignoring duplicate payment SMS.');
      const pendingClaim = stored.pendingClaims[0];
      if (pendingClaim) {
        const claimResult = await this.#fulfillPendingClaim(stored.payment, pendingClaim);
        return { status: 'duplicate', claimResult };
      }
      return { status: 'duplicate' };
    }

    let claimResult;
    const pendingClaim = stored.pendingClaims[0];
    if (pendingClaim) {
      claimResult = await this.#fulfillPendingClaim(stored.payment, pendingClaim);
    }

    return { status: 'stored', payment: stored.payment, claimResult };
  }

  responseForClaim(result) {
    if (result.status === 'redeemed') {
      return confirmationText(result.payment.amount, result.subscriptionExpiresAt, result.subscriptionBalanceMzn);
    }
    if (result.status === 'already_redeemed') return 'Este comprovativo já foi utilizado.';
    if (result.status === 'insufficient_amount') {
      return insufficientAmountText(result.payment.amount, this.minimumPlanAmount);
    }
    if (result.status === 'pending_elsewhere') {
      return 'Este comprovativo já está em verificação. Aguarde a confirmação antes de o enviar novamente.';
    }
    if (result.status === 'pending') return CLAIM_WAIT_TEXT;
    return 'Não foi possível validar este comprovativo. Tente novamente.';
  }
}
