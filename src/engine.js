import { isIP } from 'node:net';
import { DAY, ENTITIES, EVENT_TYPES, FEATURES, HOUR } from './policy.js';

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function check(condition, message, status = 400) {
  if (!condition) throw new RequestError(status, message);
}

const text = (value, name, required = false, length = 120) => {
  if (value == null && !required) return '';
  check(typeof value === 'string' && value.trim().length <= length, '请检查字段 ' + name);
  const clean = value.trim();
  check(!required || clean, '缺少字段 ' + name);
  return clean;
};

export function entityValue(field, raw, required = false) {
  let value = text(raw, field, required);
  if (field === 'phone') {
    value = value.replace(/[\s()-]/g, '');
    check(!value || /^\+?\d{7,15}$/.test(value), '手机号格式无效');
  }
  if (field === 'address') value = value.normalize('NFKC').replace(/\s+/g, '');
  if (field === 'ip' && value) {
    check(isIP(value), 'IP 地址格式无效');
    if (isIP(value) === 6) value = new URL('http://[' + value + ']').hostname.slice(1, -1);
  }
  return value;
}

const number = (value, field, min, max, fallback, integer = false) => {
  if (value == null) return fallback;
  check(Number.isFinite(value) && value >= min && value <= max && (!integer || Number.isInteger(value)), '请检查数值字段 ' + field);
  return value;
};

export function normalizeEvent(raw) {
  check(raw && typeof raw === 'object' && !Array.isArray(raw), '事件必须为 JSON 对象');
  check(typeof raw.type === 'string' && Object.hasOwn(EVENT_TYPES, raw.type), '事件类型无效');
  const timestamp = text(raw.timestamp, 'timestamp', true);
  const time = Date.parse(timestamp);
  const iso = /^(\d{4}-\d{2}-(\d{2}))T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(timestamp);
  check(iso && Number.isFinite(time) && new Date(iso[1] + 'T00:00:00Z').getUTCDate() === Number(iso[2]),
    '时间必须为有效且含时区的 ISO 8601 时间');
  check(time <= Date.now() + 5 * 60_000, '事件时间超出接入范围');
  const entities = Object.fromEntries(Object.keys(ENTITIES).map(field => [field, entityValue(field, raw[field], field === 'userId')]));
  check(raw.proxy == null || typeof raw.proxy === 'boolean', 'proxy 必须为布尔值');
  return {
    id: text(raw.id, 'id', true, 80), type: raw.type, timestamp: new Date(time).toISOString(),
    ...entities, businessId: text(raw.businessId, 'businessId', raw.type !== 'login'),
    amount: Math.round(number(raw.amount, 'amount', 0, 1e9, 0) * 100) / 100,
    accountAgeDays: number(raw.accountAgeDays, 'accountAgeDays', 0, 36500, 365, true),
    quantity: number(raw.quantity, 'quantity', 1, 10000, 1, true),
    sku: text(raw.sku, 'sku'),
    reason: text(raw.reason, 'reason'),
    proxy: raw.proxy ?? false
  };
}

export function featureSnapshot(event, history, includeCurrent = true) {
  const time = Date.parse(event.timestamp);
  const day = history.filter(item => item.id !== event.id && Date.parse(item.timestamp) >= time - DAY && Date.parse(item.timestamp) <= time);
  if (includeCurrent) day.push(event);
  const hour = day.filter(item => Date.parse(item.timestamp) >= time - HOUR);
  const same = (items, key) => event[key] ? items.filter(item => item[key] === event[key]) : [];
  const type = (items, eventType) => items.filter(item => item.type === eventType);
  const distinct = (items, key) => new Set(items.map(item => item[key]).filter(Boolean)).size;
  const devices = same(day, 'deviceId');
  const deviceHour = same(hour, 'deviceId');
  const phones = same(day, 'phone');
  const addresses = same(day, 'address');
  const ips = same(day, 'ip');
  const refunds = type(phones, 'after_sale_apply');
  const paidCount = distinct(type(phones, 'order_pay'), 'businessId');
  const refundCount = distinct(refunds, 'businessId');
  return {
    userEvents1h: same(hour, 'userId').length,
    deviceOrders1h: type(deviceHour, 'order_create').length,
    devicePayments1h: type(deviceHour, 'order_pay').length,
    deviceCouponUsers1h: distinct(type(deviceHour, 'coupon_receive'), 'userId'),
    ipCouponUsers1h: distinct(type(same(hour, 'ip'), 'coupon_receive'), 'userId'),
    ipNewUsers24h: distinct(ips.filter(item => item.accountAgeDays <= 1), 'userId'),
    phoneRefundRate24h: paidCount ? Math.min(1, refundCount / paidCount) : 0,
    addressRefundUsers24h: distinct(type(addresses, 'after_sale_apply'), 'userId'),
    userRefunds24h: type(same(day, 'userId'), 'after_sale_apply').length,
    addressUsers24h: distinct(addresses, 'userId'),
    deviceUsers24h: distinct(devices, 'userId'),
    ipUsers24h: distinct(ips, 'userId'),
    deviceIps24h: distinct(devices, 'ip'),
    userSkuQuantity1h: event.sku ? type(same(hour, 'userId'), 'order_create')
      .filter(item => item.sku === event.sku).reduce((sum, item) => sum + item.quantity, 0) : 0,
    deviceId: event.deviceId, ip: event.ip, proxy: event.proxy, amount: event.amount,
    quantity: event.quantity, accountAgeDays: event.accountAgeDays, reason: event.reason
  };
}

const operators = {
  eq: (left, right) => left === right,
  ne: (left, right) => left !== right,
  gt: (left, right) => left > right,
  gte: (left, right) => left >= right,
  lt: (left, right) => left < right,
  lte: (left, right) => left <= right
};

export function validateRule(raw) {
  check(raw && typeof raw === 'object', '规则必须为 JSON 对象');
  const code = text(raw.code, 'code', true, 32);
  check(/^[a-zA-Z0-9_-]+$/.test(code), '规则编码仅允许英文、数字、横线或下划线');
  check(raw.scene === '*' || Object.hasOwn(EVENT_TYPES, raw.scene), '规则场景无效');
  check(typeof raw.enabled === 'boolean', '启用状态无效');
  const points = number(raw.points, 'points', 1, 100, 0, true);
  check(points > 0, '请输入规则权重');
  let count = 0;
  const validateNode = (node, depth) => {
    check(node && typeof node === 'object' && depth <= 4 && ++count <= 40, '条件树层级或节点数量无效');
    if (Array.isArray(node.children)) {
      check(['all', 'any'].includes(node.mode) && node.children.length > 0, '条件分组至少包含一个条件');
      return { mode: node.mode, children: node.children.map(item => validateNode(item, depth + 1)) };
    }
    check(typeof node.field === 'string' && typeof node.op === 'string'
      && Object.hasOwn(FEATURES, node.field) && Object.hasOwn(operators, node.op), '条件字段或运算符无效');
    const valueType = ['deviceId', 'ip', 'reason'].includes(node.field) ? 'string' : node.field === 'proxy' ? 'boolean' : 'number';
    check(typeof node.value === valueType, '条件值类型不匹配');
    if (valueType === 'number') check(Number.isFinite(node.value), '条件值必须是有限数值');
    else check(['eq', 'ne'].includes(node.op), '文本和布尔条件仅支持等于和不等于');
    return { field: node.field, op: node.op, value: node.value };
  };
  return { code, name: text(raw.name, 'name', true), scene: raw.scene, points, enabled: raw.enabled, condition: validateNode(raw.condition, 0) };
}

function evaluate(node, features) {
  if (!node.children) {
    const actual = features[node.field];
    const matched = operators[node.op](actual, node.value);
    return { matched, evidence: matched ? [{ ...node, actual, label: FEATURES[node.field] }] : [] };
  }
  const results = node.children.map(child => evaluate(child, features));
  const matched = node.mode === 'all' ? results.every(item => item.matched) : results.some(item => item.matched);
  return { matched, evidence: matched ? results.flatMap(item => item.evidence) : [] };
}

export function modelInputs(event, features) {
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

export const sigmoid = value => 1 / (1 + Math.exp(-value));

export function decide(event, features, rules, list, config, model) {
  const lists = list.filter(item => event[item.field] && item.value === event[item.field]);
  const priority = lists.find(item => item.kind === 'black') ?? lists.find(item => item.kind === 'white');
  if (priority) {
    const blocked = priority.kind === 'black';
    return {
      action: blocked ? 'Reject' : 'Pass', level: blocked ? 'high' : 'low', score: blocked ? 100 : 0,
      basis: 'list', lists, hits: [], ruleScore: 0, model: null,
      reason: ENTITIES[priority.field] + (blocked ? '命中黑名单' : '命中白名单')
    };
  }
  const hits = rules.filter(item => item.enabled && [event.type, '*'].includes(item.scene)).flatMap(item => {
    const result = evaluate(item.condition, features);
    return result.matched ? [{
      code: item.code, name: item.name, points: item.points, evidence: result.evidence,
      reason: result.evidence.map(value => value.label + ' ' + value.op + ' ' + value.value + '（实际 ' + value.actual + '）').join('；')
    }] : [];
  });
  const ruleScore = hits.reduce((sum, item) => sum + item.points, 0);
  const inputs = modelInputs(event, features);
  const probability = sigmoid(inputs.reduce((sum, value, index) => sum + value * model.weights[index], model.bias));
  const modelPoints = Math.round(Math.max(0, probability - 0.5) * 36);
  const grayPoints = lists.some(item => item.kind === 'gray') ? 12 : 0;
  const score = Math.min(100, ruleScore + modelPoints + grayPoints);
  const level = score >= config.rejectAt ? 'high' : score >= config.reviewAt ? 'medium' : 'low';
  const action = level === 'high' ? 'Reject' : level === 'low' ? 'Pass'
    : config.challengeOnLogin && event.type === 'login' ? 'Challenge' : 'Review';
  return {
    action, level, score, basis: 'engines', lists, hits, ruleScore, grayPoints,
    model: { version: model.version, probability: Math.round(probability * 10000) / 10000, points: modelPoints },
    reason: hits.length ? hits.map(item => item.name).join('、') : grayPoints ? '命中灰名单' : '当前特征未命中启用规则'
  };
}
