import { isIP } from 'node:net';
import {
  DAY,
  ENTITIES,
  ENTITY_FIELDS,
  EVENT_TYPES,
  FEATURES,
  HOUR,
  type ConditionOp,
  type Decision,
  type EntityField,
  type EventType,
  type FeatureKey,
  type FeatureSnapshot,
  type GroupCondition,
  type LeafCondition,
  type ModelArtifact,
  type RiskAction,
  type RiskConfig,
  type RiskEvent,
  type RiskLevel,
  type Rule,
  type RuleCondition,
  type RuleEvidence,
  type RuleHit,
  type WatchlistEntry
} from './policy.js';

export class RequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'RequestError';
    this.status = status;
  }
}

export function check(condition: unknown, message: string, status = 400): asserts condition {
  if (!condition) throw new RequestError(status, message);
}

const text = (value: unknown, name: string, required = false, length = 120): string => {
  if (value == null && !required) return '';
  check(typeof value === 'string' && value.trim().length <= length, '请检查字段 ' + name);
  const clean = value.trim();
  check(!required || clean, '缺少字段 ' + name);
  return clean;
};

export function entityValue(field: EntityField, raw: unknown, required = false): string {
  let value = text(raw, field, required);
  if (field === 'phone') {
    value = value.replace(/[\s()-]/g, '');
    check(!value || /^\+?\d{7,15}$/.test(value), '手机号格式无效');
  }
  if (field === 'address') value = value.normalize('NFKC').replace(/\s+/g, '');
  if (field === 'ip' && value) {
    const version = isIP(value);
    check(version, 'IP 地址格式无效');
    if (version === 6) value = new URL('http://[' + value + ']').hostname.slice(1, -1);
  }
  return value;
}

const numberField = (
  value: unknown,
  field: string,
  min: number,
  max: number,
  fallback: number,
  integer = false
): number => {
  if (value == null) return fallback;
  check(
    typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= min &&
      value <= max &&
      (!integer || Number.isInteger(value)),
    '请检查数值字段 ' + field
  );
  return value;
};

export function normalizeEvent(raw: unknown): RiskEvent {
  check(raw && typeof raw === 'object' && !Array.isArray(raw), '事件必须为 JSON 对象');
  const input = raw as Record<string, unknown>;
  check(typeof input.type === 'string' && Object.hasOwn(EVENT_TYPES, input.type), '事件类型无效');
  const eventType = input.type as EventType;

  const timestamp = text(input.timestamp, 'timestamp', true);
  const time = Date.parse(timestamp);
  const iso =
    /^(\d{4}-\d{2}-(\d{2}))T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(
      timestamp
    );
  check(
    iso && Number.isFinite(time) && new Date(iso[1] + 'T00:00:00Z').getUTCDate() === Number(iso[2]),
    '时间必须为有效且含时区的 ISO 8601 时间'
  );
  check(time <= Date.now() + 5 * 60_000, '事件时间超出接入范围');

  const entities = Object.fromEntries(
    ENTITY_FIELDS.map(field => [field, entityValue(field, input[field], field === 'userId')])
  ) as Record<EntityField, string>;

  check(input.proxy == null || typeof input.proxy === 'boolean', 'proxy 必须为布尔值');

  return {
    id: text(input.id, 'id', true, 80),
    type: eventType,
    timestamp: new Date(time).toISOString(),
    ...entities,
    businessId: text(input.businessId, 'businessId', eventType !== 'login'),
    amount: Math.round(numberField(input.amount, 'amount', 0, 1e9, 0) * 100) / 100,
    accountAgeDays: numberField(input.accountAgeDays, 'accountAgeDays', 0, 36500, 365, true),
    quantity: numberField(input.quantity, 'quantity', 1, 10000, 1, true),
    sku: text(input.sku, 'sku'),
    reason: text(input.reason, 'reason'),
    proxy: input.proxy ?? false
  };
}

export function featureSnapshot(
  event: RiskEvent,
  history: RiskEvent[],
  includeCurrent = true
): FeatureSnapshot {
  const time = Date.parse(event.timestamp);
  const day = history.filter(
    item => item.id !== event.id && Date.parse(item.timestamp) >= time - DAY && Date.parse(item.timestamp) <= time
  );
  if (includeCurrent) day.push(event);
  const hour = day.filter(item => Date.parse(item.timestamp) >= time - HOUR);

  const same = (items: RiskEvent[], key: EntityField): RiskEvent[] =>
    event[key] ? items.filter(item => item[key] === event[key]) : [];
  const byType = (items: RiskEvent[], eventType: EventType): RiskEvent[] =>
    items.filter(item => item.type === eventType);
  const distinct = (items: RiskEvent[], key: keyof RiskEvent): number =>
    new Set(items.map(item => item[key]).filter(Boolean)).size;

  const devices = same(day, 'deviceId');
  const deviceHour = same(hour, 'deviceId');
  const phones = same(day, 'phone');
  const addresses = same(day, 'address');
  const ips = same(day, 'ip');
  const refunds = byType(phones, 'after_sale_apply');
  const paidCount = distinct(byType(phones, 'order_pay'), 'businessId');
  const refundCount = distinct(refunds, 'businessId');

  return {
    userEvents1h: same(hour, 'userId').length,
    deviceOrders1h: byType(deviceHour, 'order_create').length,
    devicePayments1h: byType(deviceHour, 'order_pay').length,
    deviceCouponUsers1h: distinct(byType(deviceHour, 'coupon_receive'), 'userId'),
    ipCouponUsers1h: distinct(byType(same(hour, 'ip'), 'coupon_receive'), 'userId'),
    ipNewUsers24h: distinct(ips.filter(item => item.accountAgeDays <= 1), 'userId'),
    phoneRefundRate24h: paidCount ? Math.min(1, refundCount / paidCount) : 0,
    addressRefundUsers24h: distinct(byType(addresses, 'after_sale_apply'), 'userId'),
    userRefunds24h: byType(same(day, 'userId'), 'after_sale_apply').length,
    addressUsers24h: distinct(addresses, 'userId'),
    deviceUsers24h: distinct(devices, 'userId'),
    ipUsers24h: distinct(ips, 'userId'),
    deviceIps24h: distinct(devices, 'ip'),
    userSkuQuantity1h: event.sku
      ? byType(same(hour, 'userId'), 'order_create')
          .filter(item => item.sku === event.sku)
          .reduce((sum, item) => sum + item.quantity, 0)
      : 0,
    deviceId: event.deviceId,
    ip: event.ip,
    proxy: event.proxy,
    amount: event.amount,
    quantity: event.quantity,
    accountAgeDays: event.accountAgeDays,
    reason: event.reason
  };
}

const operators: Record<ConditionOp, (left: string | number | boolean, right: string | number | boolean) => boolean> =
  {
    eq: (left, right) => left === right,
    ne: (left, right) => left !== right,
    gt: (left, right) => (left as number) > (right as number),
    gte: (left, right) => (left as number) >= (right as number),
    lt: (left, right) => (left as number) < (right as number),
    lte: (left, right) => (left as number) <= (right as number)
  };

function isGroupCondition(node: RuleCondition): node is GroupCondition {
  return 'children' in node && Array.isArray(node.children);
}

export function validateRule(raw: unknown): Rule {
  check(raw && typeof raw === 'object', '规则必须为 JSON 对象');
  const input = raw as Record<string, unknown>;
  const code = text(input.code, 'code', true, 32);
  check(/^[a-zA-Z0-9_-]+$/.test(code), '规则编码仅允许英文、数字、横线或下划线');
  check(input.scene === '*' || (typeof input.scene === 'string' && Object.hasOwn(EVENT_TYPES, input.scene)), '规则场景无效');
  check(typeof input.enabled === 'boolean', '启用状态无效');
  check(
    input.mode == null || input.mode === 'enforce' || input.mode === 'shadow',
    '规则模式无效，仅支持 enforce 或 shadow'
  );
  const points = numberField(input.points, 'points', 1, 100, 0, true);
  check(points > 0, '请输入规则权重');

  let count = 0;
  const validateNode = (node: unknown, depth: number): RuleCondition => {
    check(node && typeof node === 'object' && depth <= 4 && ++count <= 40, '条件树层级或节点数量无效');
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj.children)) {
      check(
        (obj.mode === 'all' || obj.mode === 'any') && obj.children.length > 0,
        '条件分组至少包含一个条件'
      );
      return {
        mode: obj.mode,
        children: obj.children.map(item => validateNode(item, depth + 1))
      };
    }
    check(
      typeof obj.field === 'string' &&
        typeof obj.op === 'string' &&
        Object.hasOwn(FEATURES, obj.field) &&
        Object.hasOwn(operators, obj.op),
      '条件字段或运算符无效'
    );
    const field = obj.field as FeatureKey;
    const op = obj.op as ConditionOp;
    const valueType = ['deviceId', 'ip', 'reason'].includes(field)
      ? 'string'
      : field === 'proxy'
        ? 'boolean'
        : 'number';
    check(typeof obj.value === valueType, '条件值类型不匹配');
    if (valueType === 'number') check(Number.isFinite(obj.value as number), '条件值必须是有限数值');
    else check(['eq', 'ne'].includes(op), '文本和布尔条件仅支持等于和不等于');
    return { field, op, value: obj.value as string | number | boolean };
  };

  return {
    code,
    name: text(input.name, 'name', true),
    scene: input.scene as EventType | '*',
    points,
    enabled: input.enabled,
    ...(input.mode === 'shadow' ? { mode: 'shadow' as const } : {}),
    condition: validateNode(input.condition, 0)
  };
}

function evaluate(
  node: RuleCondition,
  features: FeatureSnapshot
): { matched: boolean; evidence: RuleEvidence[] } {
  if (!isGroupCondition(node)) {
    const leaf = node as LeafCondition;
    const actual = features[leaf.field];
    const matched = operators[leaf.op](actual, leaf.value);
    return {
      matched,
      evidence: matched ? [{ ...leaf, actual, label: FEATURES[leaf.field] }] : []
    };
  }
  const results = node.children.map(child => evaluate(child, features));
  const matched =
    node.mode === 'all' ? results.every(item => item.matched) : results.some(item => item.matched);
  return {
    matched,
    evidence: matched ? results.flatMap(item => item.evidence) : []
  };
}

export function modelInputs(event: RiskEvent, features: FeatureSnapshot): number[] {
  return [
    Number(event.type === 'coupon_receive') * Math.min(1, features.deviceCouponUsers1h / 5),
    Number(event.type === 'order_create') * Math.min(1, features.userSkuQuantity1h / 9),
    Number(event.type === 'order_pay') * Math.min(1, features.devicePayments1h / 5),
    Number(event.type === 'after_sale_apply') * Math.min(1, features.addressRefundUsers24h / 4),
    Math.min(1, features.deviceUsers24h / 6),
    Math.min(1, features.ipUsers24h / 6),
    Number(features.proxy),
    Number(features.accountAgeDays <= 2),
    Number(event.type === 'after_sale_apply') * Math.min(1, features.amount / 2200)
  ];
}

export const sigmoid = (value: number): number => 1 / (1 + Math.exp(-value));

export function decide(
  event: RiskEvent,
  features: FeatureSnapshot,
  rules: Rule[],
  list: WatchlistEntry[],
  config: RiskConfig,
  model: ModelArtifact,
  predictionOverride?: { version: string; probability: number }
): Decision {
  const lists = list.filter(item => event[item.field] && item.value === event[item.field]);
  const priority = lists.find(item => item.kind === 'black') ?? lists.find(item => item.kind === 'white');
  if (priority) {
    const blocked = priority.kind === 'black';
    return {
      action: blocked ? 'Reject' : 'Pass',
      level: blocked ? 'high' : 'low',
      score: blocked ? 100 : 0,
      basis: 'list',
      lists,
      hits: [],
      ruleScore: 0,
      model: null,
      reason: ENTITIES[priority.field] + (blocked ? '命中黑名单' : '命中白名单')
    };
  }

  const hits: RuleHit[] = [];
  const shadowHits: RuleHit[] = [];

  for (const item of rules) {
    if (!item.enabled || ![event.type, '*'].includes(item.scene)) continue;
    const result = evaluate(item.condition, features);
    if (!result.matched) continue;
    const hit: RuleHit = {
      code: item.code,
      name: item.name,
      points: item.points,
      evidence: result.evidence,
      reason: result.evidence
        .map(value => `${value.label} ${value.op} ${value.value}（实际 ${value.actual}）`)
        .join('；')
    };
    if (item.mode === 'shadow') shadowHits.push(hit);
    else hits.push(hit);
  }

  const ruleScore = hits.reduce((sum, item) => sum + item.points, 0);
  const probability = predictionOverride
    ? predictionOverride.probability
    : sigmoid(
        modelInputs(event, features).reduce(
          (sum, value, index) => sum + value * (model.weights[index] ?? 0),
          model.bias
        )
      );
  const modelVersion = predictionOverride?.version ?? model.version;
  const modelPoints = Math.round(Math.max(0, probability - 0.5) * 36);
  const grayPoints = lists.some(item => item.kind === 'gray') ? 12 : 0;
  const score = Math.min(100, ruleScore + modelPoints + grayPoints);
  const level: RiskLevel = score >= config.rejectAt ? 'high' : score >= config.reviewAt ? 'medium' : 'low';
  const action: RiskAction =
    level === 'high'
      ? 'Reject'
      : level === 'low'
        ? 'Pass'
        : config.challengeOnLogin && event.type === 'login'
          ? 'Challenge'
          : 'Review';

  return {
    action,
    level,
    score,
    basis: 'engines',
    lists,
    hits,
    ...(shadowHits.length ? { shadowHits } : {}),
    ruleScore,
    grayPoints,
    model: {
      version: modelVersion,
      probability: Math.round(probability * 10000) / 10000,
      points: modelPoints
    },
    reason: hits.length
      ? hits.map(item => item.name).join('、')
      : grayPoints
        ? '命中灰名单'
        : '当前特征未命中启用规则'
  };
}
