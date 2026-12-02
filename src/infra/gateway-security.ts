import { createHmac, timingSafeEqual } from 'node:crypto';
import { check } from '../engine/engine.js';
import type { EventResult, FeatureSnapshot, RiskEvent } from '../engine/policy.js';

export type FailMode = 'off' | 'open' | 'closed';

const DEFAULT_MAX_SKEW_MS = 5 * 60_000;

export function signGatewayPayload(secret: string, timestamp: string, rawBody: string): string {
  const digest = createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
  return `sha256=${digest}`;
}

export function verifyHmacSignature(params: {
  secret: string;
  timestampHeader: unknown;
  signatureHeader: unknown;
  rawBody: string;
  maxSkewMs?: number;
  nowMs?: number;
}): void {
  const {
    secret,
    timestampHeader,
    signatureHeader,
    rawBody,
    maxSkewMs = DEFAULT_MAX_SKEW_MS,
    nowMs = Date.now()
  } = params;

  check(
    typeof timestampHeader === 'string' && timestampHeader.trim().length > 0,
    '缺少网关签名时间戳 X-Risk-Timestamp',
    401
  );
  check(
    typeof signatureHeader === 'string' && signatureHeader.startsWith('sha256='),
    '缺少或无效的网关签名 X-Risk-Signature',
    401
  );

  const tsRaw = timestampHeader.trim();
  const parsedMs = /^\d+$/.test(tsRaw)
    ? tsRaw.length <= 10
      ? Number(tsRaw) * 1000
      : Number(tsRaw)
    : Date.parse(tsRaw);
  check(Number.isFinite(parsedMs), '网关签名时间戳格式无效', 401);
  check(Math.abs(nowMs - parsedMs) <= maxSkewMs, '网关签名已过期或超出时间窗口', 401);

  const expected = signGatewayPayload(secret, tsRaw, rawBody);
  const actualBuf = Buffer.from(signatureHeader);
  const expectedBuf = Buffer.from(expected);
  check(
    actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf),
    '网关 HMAC 签名校验失败',
    401
  );
}

export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  if (timeoutMs <= 0) return promise;
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function buildDegradedResult(
  event: RiskEvent,
  mode: 'open' | 'closed',
  reason: string
): EventResult {
  const emptyFeatures: FeatureSnapshot = {
    userEvents1h: 0,
    deviceOrders1h: 0,
    devicePayments1h: 0,
    deviceCouponUsers1h: 0,
    ipCouponUsers1h: 0,
    ipNewUsers24h: 0,
    phoneRefundRate24h: 0,
    addressRefundUsers24h: 0,
    userRefunds24h: 0,
    addressUsers24h: 0,
    deviceUsers24h: 0,
    ipUsers24h: 0,
    deviceIps24h: 0,
    userSkuQuantity1h: 0,
    deviceId: event.deviceId,
    ip: event.ip,
    proxy: event.proxy,
    amount: event.amount,
    quantity: event.quantity,
    accountAgeDays: event.accountAgeDays,
    reason: event.reason
  };

  const blocked = mode === 'closed';
  return {
    event,
    features: emptyFeatures,
    decision: {
      action: blocked ? 'Reject' : 'Pass',
      level: blocked ? 'high' : 'low',
      score: blocked ? 100 : 0,
      basis: 'engines',
      lists: [],
      hits: [],
      ruleScore: 0,
      model: null,
      reason: `引擎降级（fail-${mode}）：${reason}`
    },
    caseId: null
  };
}
