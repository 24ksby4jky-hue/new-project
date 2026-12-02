import { actions, businessStates, cash, chip, date, empty, evidence, fact, field, h, head, icon, levels, listKinds, options, panelHead, states, table } from './ui.js';

const short = (value, limit) => value.length > limit ? value.slice(0, limit - 1) + '…' : value;

function graph(item) {
  const centers = item.neighbors.map((entity, index) => ({ ...entity, y: 33 + index * 53 }));
  const accounts = [...new Set(centers.flatMap(entity => entity.accounts.slice(0, 2)))].slice(0, 6);
  const accountYs = new Map(accounts.map((value, index) => [value, 22 + index * 37]));
  const links = centers.flatMap(entity => [
    `<line x1="106" y1="106" x2="247" y2="${entity.y}"/>`,
    ...entity.accounts.filter(account => accountYs.has(account)).map(account => `<line x1="247" y1="${entity.y}" x2="416" y2="${accountYs.get(account)}"/>`)
  ]);
  const node = (x, y, r, css, label, title) => `<g><title>${h(title)}</title><circle cx="${x}" cy="${y}" r="${r}" class="${css}"/>
    <text x="${x}" y="${y + r + 14}" text-anchor="middle">${h(label)}</text></g>`;
  return `<svg class="graph" viewBox="0 0 515 234" role="img" aria-label="用户通过共享设备、IP、手机或收货地址关联的账号">
    ${links.join('')}${node(106, 106, 17, 'core', short(item.event.userId, 15), item.event.userId)}
    ${centers.map(entity => node(247, entity.y, 12, 'item', entity.label + ' · ' + entity.count, entity.value)).join('')}
    ${accounts.map(account => node(416, accountYs.get(account), 7, 'neighbor', short(account, 15), account)).join('')}
  </svg>${centers.length ? `<p class="context">${centers.map(entity => h(entity.label + ' ' + entity.value + '：' + entity.count + ' 个其他账号' + (entity.accounts.length ? '（' + entity.accounts.join('、') + '）' : ''))).join('<br>')}</p>` : empty('该事件没有可关联的环境标识')}`;
}

function showDetail(container, item, context, refresh) {
  const { types, features } = context.meta;
  const canResolve = item.state === 'pending' || (item.state === 'reviewing' && item.assignee === context.actor.name);
  const score = item.decision;
  const event = item.event;
  const factItems = [
    ['涉事用户', event.userId], ['注册天数', event.accountAgeDays], ['近 24 小时事件', item.profile.events24h],
    ['历史关联案件', item.profile.cases], ['当前名单', item.profile.list.map(row => listKinds[row.kind]).join('、')],
    ['当前单据', event.businessId], ['业务状态', businessStates[item.businessState]],
    ['订单 / 退款金额', cash(event.amount)], ['商品与件数', event.sku ? event.sku + ' × ' + event.quantity : ''],
    ['收货手机', event.phone], ['收货地址', event.address], ['设备指纹', event.deviceId],
    ['网络 IP', event.ip], ['代理网络', event.proxy ? '是' : '否'], ['审核人', item.assignee]
  ];
  const snapshot = Object.entries(item.features).map(([name, value]) => {
    const display = raw => name === 'phoneRefundRate24h' ? (raw * 100).toFixed(1) + '%' : typeof raw === 'boolean' ? raw ? '是' : '否' : raw;
    return `<tr><td>${h(features[name] ?? name)}</td><td>${h(display(item.priorFeatures[name])) || '—'}</td><td>${h(display(value)) || '—'}</td></tr>`;
  });
  const renderHits = table(['规则', '分值', '命中原因'], score.hits.map(hit =>
    `<tr><td><span class="mono">${h(hit.code)}</span> ${h(hit.name)}</td><td>+${hit.points}</td><td>${h(evidence(hit))}</td></tr>`), score.reason);
  container.innerHTML = `<section class="panel stack" aria-label="案件详情">
    ${panelHead(types[event.type], item.id + ' · ' + date(item.createdAt), chip(states, item.state))}
    <div class="decision-line"><span class="decision-score">${score.score}</span>${chip(levels, score.level)}${chip(actions, score.action)}<span class="context">${h(score.reason)}</span></div>
    ${renderHits}
    <details open><summary>用户画像与当前单据</summary><div class="fact-grid">${factItems.map(([name, value]) => fact(name, value)).join('')}</div>
      ${item.document.length > 1 ? table(['单据环节', '发生时间', '决策'], item.document.map(row =>
        `<tr><td>${h(types[row.type])}</td><td>${date(row.ts)}</td><td>${chip(actions, row.action)}</td></tr>`)) : ''}</details>
    <details open><summary>关联实体图谱 · 24 小时</summary>${graph(item)}</details>
    <details><summary>实时特征快照对比</summary>${table(['指标', '事件前', '计入本事件后'], snapshot)}</details>
    <details><summary>用户历史行为</summary>${table(['时间', '事件', '决策'], item.previous.map(row =>
      `<tr><td>${date(row.event.timestamp)}</td><td>${h(types[row.event.type])}</td><td>${chip(actions, row.decision.action)}</td></tr>`), '当前用户暂无更早的接入记录')}</details>
    ${item.resolvedAt ? `<div class="panel stack">${panelHead('处置记录', (item.assignee ?? '') + ' · ' + date(item.resolvedAt))}
      <p>${h({ pass: '人工放行', reject: '人工拦截', blacklist: '拦截并拉黑' }[item.resolution])} · ${h(item.reason)}</p>
      ${table(['处置动作', '对象'], item.actions.map(action => `<tr><td>${h(businessStates[action.action])}</td><td>${h(action.target)}</td></tr>`), '该结论已记录')}
      ${item.state === 'resolved' ? '<div><button class="btn" id="archive-case">归档案件</button></div>' : ''}</div>` : ''}
    ${canResolve ? `<form id="resolve-case" class="panel stack">${panelHead('研判与处置')}
      <div class="form-grid">
        ${field('处理结论', '<select name="resolution"><option value="pass">人工放行</option><option value="reject">确认拦截</option><option value="blacklist">拦截并拉黑账号</option></select>')}
        ${event.deviceId ? '<label class="check"><input name="blockDevice" type="checkbox" disabled>同时封禁当前设备</label>' : ''}
        ${field('处置原因', '<textarea name="reason" required minlength="2" maxlength="500" placeholder="填写核查依据和处置原因"></textarea>', true)}
      </div><div class="actions"><button class="btn primary" type="submit">执行处置</button>
      ${item.state === 'pending' ? '<button class="btn" id="claim-case" type="button">领取案件</button>' : ''}</div></form>` : ''}
  </section>`;

  const path = '/api/cases/' + item.id;
  container.querySelector('#claim-case')?.addEventListener('click', async () => {
    try { await context.api(path, { action: 'claim' }); await refresh(item.id); context.notify('已领取案件'); }
    catch (error) { context.notify(error.message, true); }
  });
  container.querySelector('#archive-case')?.addEventListener('click', () => context.confirm('归档案件', '案件将从待处理队列移至归档状态。', async () => {
    await context.api(path, { action: 'archive' });
    await refresh(item.id);
  }, '已归档案件'));
  const form = container.querySelector('#resolve-case');
  if (!form) return;
  form.elements.resolution.addEventListener('change', () => {
    const checkbox = form.elements.blockDevice;
    if (!checkbox) return;
    checkbox.disabled = form.elements.resolution.value === 'pass';
    if (checkbox.disabled) checkbox.checked = false;
  });
  form.addEventListener('submit', submit => {
    submit.preventDefault();
    const { resolution, reason, blockDevice } = Object.fromEntries(new FormData(form));
    const message = resolution === 'blacklist' ? '确认拦截并将该账号加入黑名单？'
      : resolution === 'reject' ? '确认执行拦截并更新业务单据？' : '确认解除当前业务单据的风控限制？';
    context.confirm('确认案件处置', message + (blockDevice ? ' 当前设备也将加入黑名单。' : ''), async () => {
      await context.api(path, { action: 'resolve', resolution, reason, blockDevice: Boolean(blockDevice) });
      await refresh(item.id);
    }, '处置已记录，业务状态已同步');
  });
}

export async function workbench(mount, context, initialId) {
  mount.innerHTML = head('风控审核工作台', '筛选案件，核查决策证据与关联实体，并记录处置结论。') + `<div class="stack">
    <form class="panel filters" id="case-filters">
      ${field('风险等级', `<select name="level"><option value="">全部等级</option>${options({ medium: levels.medium, high: levels.high })}</select>`)}
      ${field('事件场景', `<select name="type"><option value="">全部场景</option>${options(context.meta.types)}</select>`)}
      ${field('审核状态', `<select name="state"><option value="">全部状态</option>${options(states)}</select>`)}
      ${field('触发起始', '<input type="datetime-local" name="from">')}
      ${field('触发截止', '<input type="datetime-local" name="until">')}
      <button class="btn primary" type="submit">筛选案件</button>
    </form><div class="cases-layout"><section class="panel" id="case-list" aria-label="案件列表"></section>
    <div id="case-detail"></div></div></div>`;
  const queue = mount.querySelector('#case-list');
  const detail = mount.querySelector('#case-detail');
  const form = mount.querySelector('#case-filters');
  let page = 1, selected = initialId, filters = {}, selection = 0;

  async function load(id = selected) {
    selected = id;
    const version = ++selection;
    const result = await context.api('/api/cases?' + new URLSearchParams({ ...filters, page }));
    if (version !== selection || !queue.isConnected) return;
    selected ??= result.cases[0]?.id;
    queue.innerHTML = panelHead('案件列表', '共 ' + result.total + ' 条') + (result.cases.length ? result.cases.map(item =>
      `<button type="button" class="case-row" data-case="${h(item.id)}" aria-current="${item.id === selected}">
        <strong>${h(context.meta.types[item.event.type])}</strong>${chip(levels, item.decision.level)}
        <small class="mono">${h(item.id)}</small>${chip(states, item.state)}
        <small>${date(item.createdAt)}</small><small>${item.decision.score} 分</small></button>`).join('') : empty('没有符合条件的案件'))
      + `<div class="case-foot"><button class="btn" type="button" data-page="-1" ${page <= 1 ? 'disabled' : ''}>上一页</button>
      <span class="context">${page} / ${Math.max(1, Math.ceil(result.total / result.size))}</span>
      <button class="btn" type="button" data-page="1" ${page * result.size >= result.total ? 'disabled' : ''}>下一页</button></div>`;
    if (!selected) { detail.innerHTML = `<section class="panel">${empty('请选择要审核的案件')}</section>`; return; }
    const item = await context.api('/api/cases/' + selected);
    if (version === selection && detail.isConnected) showDetail(detail, item, context, load);
  }
  const report = error => context.notify(error.message, true);
  form.addEventListener('submit', event => {
    event.preventDefault();
    filters = Object.fromEntries([...new FormData(form)].filter(([, value]) => value).map(([key, value]) =>
      [key, ['from', 'until'].includes(key) ? new Date(value).toISOString() : value]));
    page = 1;
    load(null).catch(report);
  });
  queue.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (button?.dataset.case) load(button.dataset.case).catch(report);
    if (button?.dataset.page) { page += Number(button.dataset.page); load(null).catch(report); }
  });
  await load();
}
