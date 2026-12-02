import { actions, cash, chip, clock, count, empty, h, head, icon, levels, panelHead, table } from './ui.js';

const periods = { '24h': '近 24 小时', '7d': '近 7 天', '30d': '近 30 天' };
const colors = { low: '#55e2bc', medium: '#b09afe', high: '#ffa56f' };
const pct = fraction => (fraction * 100).toFixed(1) + '%';

function compare(current, previous, rate = false) {
  if (previous == null || (!previous && !rate)) return '<span>上一周期暂无对照</span>';
  const change = rate ? (current - previous) * 100 : (current / previous - 1) * 100;
  const direction = change < 0 ? 'down' : '';
  return `<span class="delta ${direction}">${change < 0 ? '↓' : '↑'} ${Math.abs(change).toFixed(1)}${rate ? ' 个百分点' : '%'}</span><span>较上一周期</span>`;
}

function card(label, value, key, color, footer) {
  return `<article class="card"><div class="card-head"><span class="metric-icon ${color}">${icon(key)}</span>${label}</div><div class="card-value">${value}</div><div class="card-foot">${footer}</div></article>`;
}

function chart(series, range) {
  const width = 640, height = 212, x0 = 30, x1 = 606, y0 = 20, y1 = 174;
  const maxTotal = Math.max(5, Math.ceil(Math.max(...series.map(item => item.total)) / 5) * 5);
  const rate = item => item.total ? item.rejects / item.total : 0;
  const maxRate = Math.max(.1, Math.ceil(Math.max(...series.map(rate)) * 10) / 10);
  const points = series.map((item, index) => ({
    x: x0 + index / (series.length - 1) * (x1 - x0),
    y: y1 - item.total / maxTotal * (y1 - y0),
    r: y1 - rate(item) / maxRate * (y1 - y0),
    item
  }));
  const line = coord => points.map(point => point.x.toFixed(1) + ',' + point[coord].toFixed(1)).join(' ');
  const labels = [0, 1, 2, 3, 4, 5].map((_, index) => Math.round(index * (series.length - 1) / 5));
  return `<svg class="trend" viewBox="0 0 ${width} ${height}" role="img" aria-label="各时段事件量与拦截率折线图">
    <defs><linearGradient id="trend-fill" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stop-color="#55e2bc" stop-opacity=".21"/><stop offset="100%" stop-color="#55e2bc" stop-opacity="0"/></linearGradient></defs>
    ${[0, 1, 2, 3, 4].map(index => {
      const y = y0 + index * (y1 - y0) / 4;
      const ratio = 1 - index / 4;
      return `<line class="grid-line" x1="${x0}" y1="${y}" x2="${x1}" y2="${y}"/>
        <text x="24" y="${y + 4}" text-anchor="end">${Math.round(maxTotal * ratio)}</text>
        <text x="613" y="${y + 4}">${Math.round(maxRate * ratio * 100)}%</text>`;
    }).join('')}
    <polygon points="${x0},${y1} ${line('y')} ${x1},${y1}" fill="url(#trend-fill)"/>
    <polyline class="series-total" points="${line('y')}"/>
    <polyline class="series-rate" points="${line('r')}"/>
    ${points.map(point => {
      const when = new Date(point.item.at);
      return `<circle class="total-dot" cx="${point.x}" cy="${point.y}" r="3"><title>${h(when.toLocaleString('zh-CN'))} · ${point.item.total} 条 · 拦截 ${pct(rate(point.item))}</title></circle>`;
    }).join('')}
    ${labels.map(index => {
      const { item, x } = points[index];
      const when = new Date(item.at);
      const label = range === '24h' ? clock(when).slice(0, 5) : (when.getMonth() + 1) + '/' + when.getDate();
      return `<text x="${x}" y="198" text-anchor="middle">${label}</text>`;
    }).join('')}
  </svg>`;
}

function donut(total, counts) {
  const circumference = 2 * Math.PI * 58;
  let offset = 0;
  const distribution = Object.keys(levels).map(key => {
    const amount = counts.find(item => item.level === key)?.count ?? 0;
    return { key, amount, fraction: total ? amount / total : 0 };
  });
  const arcs = distribution.map(({ key, fraction }) => {
    const length = circumference * fraction;
    const arc = length > 0 ? `<circle cx="72" cy="72" r="58" stroke="${colors[key]}"
      stroke-dasharray="${Math.max(.8, length - (fraction === 1 ? 0 : Math.min(2.5, length * .33)))} ${circumference}" stroke-dashoffset="${-offset}"/>` : '';
    offset += length;
    return arc;
  }).join('');
  return `<div class="donut-area"><svg viewBox="0 0 144 144" aria-hidden="true"><circle cx="72" cy="72" r="58" stroke="#243145"/>${arcs}</svg>
    <div class="donut-center"><strong>${count(total)}</strong><span>事件总量</span></div></div>
    <ul class="risk-legend">${distribution.map(item => `<li><span><svg width="7" height="7" aria-hidden="true"><circle cx="3.5" cy="3.5" r="3.5" fill="${colors[item.key]}"/></svg>${levels[item.key]}</span><strong>${count(item.amount)}</strong><span>${pct(item.fraction)}</span></li>`).join('')}</ul>`;
}

function ranking(items) {
  if (!items.length) return empty('选定时段内暂无规则命中');
  return `<div class="rank-list">${items.map((item, index) => `<div class="rank-item">
    <span class="rank-index">${String(index + 1).padStart(2, '0')}</span><div class="rank-main"><span>${h(item.name)}</span>
    <progress aria-label="${h(item.name)}" max="${items[0].count}" value="${item.count}"></progress></div><strong>${count(item.count)}</strong>
    </div>`).join('')}</div>`;
}

export function dashboard(data, range, types) {
  const rate = data.total ? data.rejected / data.total : 0;
  const previousRate = data.previous.total ? data.previous.rejected / data.previous.total : null;
  const recent = data.recent.slice(0, 8).map(({ event, decision, caseId }) => `<tr>
    <td class="mono nowrap">${clock(event.timestamp)}</td><td class="nowrap">${h(types[event.type])}</td>
    <td class="mono">${h(event.userId)}</td><td>${chip(levels, decision.level)}</td>
    <td class="mono">${decision.score}</td><td>${chip(actions, decision.action)}</td>
    <td>${caseId ? `<a href="#cases/${h(caseId)}" class="btn ghost" aria-label="查看案件 ${h(caseId)}">${icon('arrow')}</a>` : '—'}</td>
  </tr>`);
  const controls = `<div class="actions"><div class="segment" aria-label="统计时间范围">${Object.entries(periods).map(([key, label]) =>
    `<button type="button" data-range="${key}" aria-pressed="${range === key}">${label}</button>`).join('')}</div>
    <a class="btn primary" href="#simulation">${icon('flask')}事件仿真</a></div>`;
  return head('风控态势大盘', '最近同步 ' + clock(data.at) + ' · 每 5 秒刷新', controls)
    + `<div class="cards">
      ${card('事件请求量', count(data.total), 'pulse', '', compare(data.total, data.previous.total))}
      ${card('实时拦截率', pct(rate), 'shield', 'violet', compare(rate, previousRate, true))}
      ${card('待处理案件', count(data.pending), 'cases', 'blue', '<a href="#cases">进入审核工作台 →</a>')}
      ${card('预估挽回资损', cash(data.saved), 'wallet', 'orange', '<span>按已拦截单据金额估算</span>')}
    </div>
    <div class="dashboard-grid">
      <section class="panel">${panelHead('实时事件趋势', '按时段统计事件量与拦截率', '<div class="legend"><span><i></i>事件量</span><span><i class="violet"></i>拦截率</span></div>')}${chart(data.series, range)}</section>
      <section class="panel">${panelHead('风险等级分布', periods[range] + ' · 按风险判定')}${donut(data.total, data.counts)}</section>
      <section class="panel stream-panel">${panelHead('实时事件流', '最新接入事件与处置建议', '<span class="online-tag"><i class="live-dot"></i>实时更新</span>')}
        ${table(['时间', '事件场景', '涉事用户', '风险等级', '评分', '决策', '案件'], recent, '等待首条接入事件')}</section>
      <section class="panel ranking-panel">${panelHead('规则命中排行', '按命中次数排序 · 前 5 条')}${ranking(data.ranking)}</section>
    </div>`;
}
