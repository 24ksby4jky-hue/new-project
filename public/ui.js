const paths = {
  shield: '<path d="M12 22s7-3 7-10V5l-7-3-7 3v7c0 7 7 10 7 10Z"/><path d="m9 12 2 2 4-4"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  cases: '<rect x="4" y="5" width="16" height="16" rx="2"/><path d="M9 5V3h6v2m-7 5h8m-8 5h6"/>',
  sliders: '<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="2" fill="currentColor"/><circle cx="15" cy="17" r="2" fill="currentColor"/>',
  flask: '<path d="M9 3h6m-5 0v7l-6 8a2 2 0 0 0 1.6 3h12.8a2 2 0 0 0 1.6-3l-6-8V3m-6 13h8"/>',
  server: '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.1m-.1 9h.1m4-9h6m-6 9h6"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  arrow: '<path d="M4 12h15m-6-6 6 6-6 6"/>',
  pulse: '<path d="M2 12h5l3-8 4 16 3-8h5"/>',
  stop: '<path d="m8 3-5 5v8l5 5h8l5-5V8l-5-5H8Zm0 9h8"/>',
  wallet: '<rect x="3" y="5" width="18" height="15" rx="2"/><path d="M3 9h18m-7 6h4"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  play: '<path d="m8 5 12 7-12 7V5Z"/>',
  check: '<path d="m5 12 5 5 9-10"/>'
};

export const icon = name => `<svg aria-hidden="true" class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${paths[name] ?? paths.shield}</svg>`;
export const h = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
export const count = value => Number(value || 0).toLocaleString('zh-CN');
export const cash = value => '¥' + Number(value || 0).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
export const clock = value => new Date(value).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
export const date = value => new Date(value).toLocaleString('zh-CN', { hour12: false });
export const pretty = value => h(JSON.stringify(value, null, 2));
export const levels = { low: '低风险', medium: '中风险', high: '高风险' };
export const actions = { Pass: '放行', Challenge: '挑战', Review: '人审', Reject: '拦截' };
export const states = { pending: '待审', reviewing: '审核中', resolved: '已处置', archived: '已归档' };
export const listKinds = { black: '黑名单', white: '白名单', gray: '灰名单' };
export const businessStates = {
  coupon_issued: '已发券', coupon_denied: '拒绝领券', pending_payment: '待支付', order_cancelled: '订单已取消',
  risk_hold: '风控挂起', paid: '已支付', payment_blocked: '支付已拦截', refund_approved: '退款已批准',
  refund_denied: '退款已拒绝', blacklist: '账户已拉黑', device_blocked: '设备已封禁'
};
export const chip = (map, key) => `<span class="chip ${h(key)}">${h(map[key] ?? key ?? '—')}</span>`;
export const options = (map, selected) => Object.entries(map).map(([key, label]) => `<option value="${h(key)}" ${key === selected ? 'selected' : ''}>${h(label)}</option>`).join('');
export const empty = text => `<p class="empty">${h(text)}</p>`;
export const head = (title, subtitle = '', controls = '') => `<div class="page-head"><div><h1>${h(title)}</h1>${subtitle ? `<p>${h(subtitle)}</p>` : ''}</div>${controls}</div>`;
export const panelHead = (title, description = '', other = '') => `<div class="panel-head"><div><h2>${h(title)}</h2>${description ? `<p>${h(description)}</p>` : ''}</div>${other}</div>`;
export const field = (label, element, wide = false) => `<label class="field${wide ? ' wide' : ''}"><span>${h(label)}</span>${element}</label>`;
export const fact = (label, value) => `<div class="fact"><small>${h(label)}</small><strong>${h(value || value === 0 ? value : '—')}</strong></div>`;

export function table(headers, rows, fallback = '暂无数据') {
  if (!rows.length) return empty(fallback);
  return `<div class="table-scroll" tabindex="0" role="region" aria-label="${h(headers.join('、'))}"><table><thead><tr>${headers.map(label => `<th scope="col">${h(label)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
}

const marks = { eq: '=', ne: '≠', gt: '>', gte: '≥', lt: '<', lte: '≤' };
export const operators = marks;
export const evidence = hit => hit.evidence.map(item => item.label + ' ' + marks[item.op] + ' ' + item.value + '（实际 ' + item.actual + '）').join('；');
