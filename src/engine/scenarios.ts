import type { EventType, RiskAction } from './policy.js';

export interface ScenarioEventTemplate {
  type: EventType;
  userId: string;
  deviceId: string;
  ip: string;
  amount: number;
  accountAgeDays?: number;
  proxy?: boolean;
  address?: string;
  reason?: string;
  sku?: string;
  quantity?: number;
}

export interface Scenario {
  id: string;
  name: string;
  expected: RiskAction;
  summary: string;
  events: ScenarioEventTemplate[];
}

const makeEvents = <T>(count: number, step: (index: number) => T): T[] =>
  Array.from({ length: count }, (_, index) => step(index));

export const SCENARIOS: Scenario[] = [
  {
    id: 'coupon',
    name: '批量领券',
    expected: 'Reject',
    summary: '多个新账号通过同一台设备和同一 IP，在短时间内集中领取优惠券。',
    events: makeEvents(6, index => ({
      type: 'coupon_receive',
      userId: '新账号-' + (index + 1),
      deviceId: '共享领券设备',
      ip: '192.0.2.10',
      amount: 80,
      accountAgeDays: 1,
      proxy: true
    }))
  },
  {
    id: 'refund',
    name: '高额退款索赔',
    expected: 'Review',
    summary: '三个账号在同一地址申请售后，最后一笔以未收到货为由申请高额退款。',
    events: [
      { type: 'after_sale_apply' as const, userId: '售后账号-1', deviceId: '售后设备-1', amount: 360 },
      { type: 'after_sale_apply' as const, userId: '售后账号-2', deviceId: '售后设备-2', amount: 560 },
      { type: 'after_sale_apply' as const, userId: '售后账号-3', deviceId: '售后设备-3', amount: 1680 }
    ].map(item => ({ ...item, address: '示例共享收货点', ip: '192.0.2.20', reason: 'not_received' }))
  },
  {
    id: 'stock',
    name: '恶意囤货',
    expected: 'Reject',
    summary: '同一账号和设备连续创建多个限量同款订单，累计购买超过阈值。',
    events: makeEvents(4, () => ({
      type: 'order_create',
      userId: '限量采购账号',
      deviceId: '限量采购设备',
      ip: '192.0.2.30',
      amount: 1197,
      sku: 'LIMITED-01',
      quantity: 3
    }))
  },
  {
    id: 'payment',
    name: '关联账号刷单',
    expected: 'Reject',
    summary: '多个账号使用同一设备对不同订单集中发起支付。',
    events: makeEvents(5, index => ({
      type: 'order_pay',
      userId: '交易账号-' + (index + 1),
      deviceId: '共享支付设备',
      ip: '192.0.2.40',
      amount: 499
    }))
  }
];

export function scenarioEvents(scenario: Scenario, key: string, endTime = Date.now()) {
  return scenario.events.map((event, index) => ({
    ...event,
    id: `${scenario.id}-${key}-${index + 1}`,
    userId: `${key}-${event.userId}`,
    deviceId: `${key}-${event.deviceId}`,
    address: event.address ? `${key}-${event.address}` : '',
    businessId: `BIZ-${scenario.id.toUpperCase()}-${key}-${index + 1}`,
    timestamp: new Date(endTime - (scenario.events.length - 1 - index) * 45_000).toISOString()
  }));
}
