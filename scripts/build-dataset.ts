import { writeFileSync, mkdirSync } from 'node:fs';
import { featureSnapshot, modelInputs, normalizeEvent, sigmoid } from '../src/engine/engine.js';
import { DAY, HOUR, type EventType, type RiskEvent } from '../src/engine/policy.js';
import { SCENARIOS, scenarioEvents } from '../src/engine/scenarios.js';

const anchor = Date.parse('2025-06-01T12:00:00Z');
const samples: Array<Record<string, unknown> & { timestamp: string; label: number }> = [];
const regularTypes: EventType[] = [
  'order_create',
  'login',
  'order_pay',
  'coupon_receive',
  'login',
  'after_sale_apply'
];
let next = 0;

for (let hour = 23; hour >= 0; hour--) {
  const count = 12 + Math.round(7 * (1 + Math.cos((hour + 16) / 4))) + (hour % 4);
  for (let index = 0; index < count; index++) {
    const type = regularTypes[(index + hour) % regularTypes.length]!;
    const user = (hour * 13 + index) % 187;
    samples.push({
      id: 'normal-' + ++next,
      type,
      timestamp: new Date(anchor - hour * HOUR - (count - index) * 115_000).toISOString(),
      userId: 'U-' + (21000 + user),
      deviceId: 'D-' + (34000 + user),
      ip: '198.51.100.' + (1 + user),
      accountAgeDays: 8 + user,
      address: '示例收货点 ' + (user + 101),
      phone: '1550000' + String(user).padStart(4, '0'),
      businessId: type === 'login' ? '' : 'DEMO-' + (310000 + next),
      amount: type === 'login' ? 0 : 29 + index * 16,
      sku: 'ITEM-' + ((index % 15) + 1),
      quantity: 1,
      reason: type === 'after_sale_apply' ? 'changed_mind' : '',
      label: 0
    });
  }
}

const attackHours = [22, 19, 16, 16, 14, 13, 10, 10, 10, 8, 6, 6, 4, 3, 2, 1, 0, 0];
for (const [index, hoursAgo] of attackHours.entries()) {
  const scenario = SCENARIOS[index % SCENARIOS.length]!;
  const rows = scenarioEvents(
    scenario,
    'S-' + (100 + index),
    anchor - hoursAgo * HOUR - ((index % 3) + 1) * 130_000
  );
  rows.forEach((event, step) =>
    samples.push({
      ...event,
      ip: '203.0.113.' + (20 + index),
      label: step >= Math.floor(rows.length / 2) ? 1 : 0,
      scenario: scenario.id
    })
  );
}

samples.sort((left, right) => left.timestamp.localeCompare(right.timestamp));
const history: RiskEvent[] = [];
const training = samples.map(raw => {
  const event = normalizeEvent(raw);
  while (history.length && Date.parse(history[0]!.timestamp) < Date.parse(event.timestamp) - DAY) {
    history.shift();
  }
  const input = modelInputs(event, featureSnapshot(event, history));
  history.push(event);
  return { input, label: raw.label };
});

const weights = Array<number>(training[0]!.input.length).fill(0);
let bias = 0;
for (let iteration = 0; iteration < 900; iteration++) {
  const gradient = Array<number>(weights.length).fill(0);
  let biasGradient = 0;
  for (const { input, label } of training) {
    const prediction = sigmoid(
      input.reduce((sum, value, index) => sum + value * weights[index]!, bias)
    );
    const error = (prediction - label) * (label ? 5 : 1);
    biasGradient += error;
    input.forEach((value, index) => {
      gradient[index] = gradient[index]! + error * value;
    });
  }
  bias -= (0.2 * biasGradient) / training.length;
  weights.forEach((weight, index) => {
    weights[index] = weight - 0.2 * (gradient[index]! / training.length + 0.005 * weight);
  });
}

mkdirSync(new URL('../data/', import.meta.url), { recursive: true });
writeFileSync(
  new URL('../data/events.jsonl', import.meta.url),
  samples.map(event => JSON.stringify(event)).join('\n') + '\n'
);
writeFileSync(
  new URL('../data/model.json', import.meta.url),
  JSON.stringify({ version: 'synthetic-logistic-v1', samples: samples.length, bias, weights }, null, 2) + '\n'
);
console.log(`生成 ${samples.length} 条带标签事件和逻辑回归模型。`);
