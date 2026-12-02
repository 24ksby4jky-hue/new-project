export const EVENT_TYPES = {
  login: '用户登录',
  coupon_receive: '营销领券',
  order_create: '订单创建',
  order_pay: '在线支付',
  after_sale_apply: '售后退款'
} as const;

export type EventType = keyof typeof EVENT_TYPES;

export const ENTITIES = {
  userId: '用户',
  phone: '手机',
  ip: 'IP',
  deviceId: '设备',
  address: '地址'
} as const;

export type EntityField = keyof typeof ENTITIES;

export const FEATURES = {
  userEvents1h: '近 1 小时用户事件',
  deviceOrders1h: '近 1 小时同设备下单',
  devicePayments1h: '近 1 小时同设备支付',
  deviceCouponUsers1h: '近 1 小时同设备领券账号',
  ipCouponUsers1h: '近 1 小时同 IP 领券账号',
  ipNewUsers24h: '近 24 小时同 IP 新账号',
  phoneRefundRate24h: '近 24 小时同手机号退款率',
  addressRefundUsers24h: '近 24 小时同地址退款账号',
  userRefunds24h: '近 24 小时用户退款申请',
  addressUsers24h: '近 24 小时同地址账号',
  deviceUsers24h: '近 24 小时同设备账号',
  ipUsers24h: '近 24 小时同 IP 账号',
  deviceIps24h: '近 24 小时同设备来源 IP',
  userSkuQuantity1h: '近 1 小时同用户同款下单件数',
  deviceId: '设备指纹',
  ip: '来源 IP',
  proxy: '代理网络',
  amount: '请求金额',
  quantity: '商品件数',
  accountAgeDays: '账号注册天数',
  reason: '售后原因'
} as const;

export type FeatureKey = keyof typeof FEATURES;
export type ConditionOp = 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte';
export type RuleMode = 'enforce' | 'shadow';
export type RiskAction = 'Pass' | 'Challenge' | 'Review' | 'Reject';
export type RiskLevel = 'low' | 'medium' | 'high';
export type WatchlistKind = 'black' | 'white' | 'gray';
export type CaseState = 'pending' | 'reviewing' | 'resolved' | 'archived';
export type CaseResolution = 'pass' | 'reject' | 'blacklist';
export type Role = 'reviewer' | 'strategist' | 'admin';

export interface Actor {
  role: Role | 'system';
  name: string;
  label?: string;
}

export interface RiskEvent {
  id: string;
  type: EventType;
  timestamp: string;
  userId: string;
  phone: string;
  ip: string;
  deviceId: string;
  address: string;
  businessId: string;
  amount: number;
  accountAgeDays: number;
  quantity: number;
  sku: string;
  reason: string;
  proxy: boolean;
}

export interface FeatureSnapshot {
  userEvents1h: number;
  deviceOrders1h: number;
  devicePayments1h: number;
  deviceCouponUsers1h: number;
  ipCouponUsers1h: number;
  ipNewUsers24h: number;
  phoneRefundRate24h: number;
  addressRefundUsers24h: number;
  userRefunds24h: number;
  addressUsers24h: number;
  deviceUsers24h: number;
  ipUsers24h: number;
  deviceIps24h: number;
  userSkuQuantity1h: number;
  deviceId: string;
  ip: string;
  proxy: boolean;
  amount: number;
  quantity: number;
  accountAgeDays: number;
  reason: string;
}

export interface LeafCondition {
  field: FeatureKey;
  op: ConditionOp;
  value: string | number | boolean;
}

export interface GroupCondition {
  mode: 'all' | 'any';
  children: RuleCondition[];
}

export type RuleCondition = LeafCondition | GroupCondition;

export interface Rule {
  code: string;
  name: string;
  scene: EventType | '*';
  points: number;
  enabled: boolean;
  mode?: RuleMode;
  condition: RuleCondition;
}

export interface WatchlistEntry {
  id: number;
  kind: WatchlistKind;
  field: EntityField;
  value: string;
  note: string;
  created: string;
}

export interface RiskConfig {
  reviewAt: number;
  rejectAt: number;
  challengeOnLogin: boolean;
  ingestionEnabled: boolean;
}

export interface ModelArtifact {
  version: string;
  weights: number[];
  bias: number;
}

export interface RuleEvidence extends LeafCondition {
  actual: string | number | boolean;
  label: string;
}

export interface RuleHit {
  code: string;
  name: string;
  points: number;
  evidence: RuleEvidence[];
  reason: string;
}

export interface Decision {
  action: RiskAction;
  level: RiskLevel;
  score: number;
  basis: 'list' | 'engines';
  lists: WatchlistEntry[];
  hits: RuleHit[];
  shadowHits?: RuleHit[];
  ruleScore: number;
  grayPoints?: number;
  model: {
    version: string;
    probability: number;
    points: number;
  } | null;
  reason: string;
}

export interface EventResult {
  event: RiskEvent;
  features: FeatureSnapshot;
  decision: Decision;
  caseId?: string | null;
  priorFeatures?: FeatureSnapshot;
}

const condition = (field: FeatureKey, op: ConditionOp, value: string | number | boolean): LeafCondition => ({
  field,
  op,
  value
});

const rule = (
  code: string,
  name: string,
  scene: EventType | '*',
  points: number,
  conditions: LeafCondition[]
): Rule => ({
  code,
  name,
  scene,
  points,
  enabled: true,
  condition: { mode: 'all', children: conditions }
});

export const DEFAULT_RULES: Rule[] = [
  rule('C-101', '同设备领券聚集', 'coupon_receive', 55, [condition('deviceCouponUsers1h', 'gte', 4)]),
  rule('C-102', '同 IP 新户领券', 'coupon_receive', 32, [
    condition('ipCouponUsers1h', 'gte', 4),
    condition('accountAgeDays', 'lte', 2)
  ]),
  rule('C-103', '代理环境领券', 'coupon_receive', 9, [condition('proxy', 'eq', true)]),
  rule('O-201', '同款商品集中下单', 'order_create', 52, [condition('userSkuQuantity1h', 'gte', 7)]),
  rule('O-202', '同设备高频下单', 'order_create', 31, [condition('deviceOrders1h', 'gte', 3)]),
  rule('P-301', '同设备集中支付', 'order_pay', 48, [condition('devicePayments1h', 'gte', 4)]),
  rule('P-302', '支付关联多账号', 'order_pay', 34, [condition('deviceUsers24h', 'gte', 4)]),
  rule('R-401', '地址关联多账号退款', 'after_sale_apply', 36, [condition('addressRefundUsers24h', 'gte', 3)]),
  rule('R-402', '高额未收货退款', 'after_sale_apply', 25, [
    condition('amount', 'gte', 1200),
    condition('reason', 'eq', 'not_received')
  ]),
  rule('R-403', '同手机号高退款率', 'after_sale_apply', 9, [condition('phoneRefundRate24h', 'gte', 0.6)]),
  rule('L-501', '代理网络新账号聚集', 'login', 62, [
    condition('proxy', 'eq', true),
    condition('ipNewUsers24h', 'gte', 4)
  ])
];

export const DEFAULT_CONFIG: RiskConfig = {
  reviewAt: 60,
  rejectAt: 80,
  challengeOnLogin: false,
  ingestionEnabled: true
};

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const ENTITY_FIELDS = Object.keys(ENTITIES) as EntityField[];
