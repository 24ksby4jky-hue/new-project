import { dashboard } from './dashboard.js';
import { simulation } from './simulation.js';
import { strategy } from './strategy.js';
import { workbench } from './workbench.js';
import { count, date, empty, fact, field, h, head, icon, options, panelHead, pretty, table } from './ui.js';

const routes = {
  dashboard: { name: '风控态势大盘', nav: '态势大盘', icon: 'grid' },
  cases: { name: '风控审核工作台', nav: '审核工作台', icon: 'cases', role: 'reviewer', render: workbench },
  strategy: { name: '策略与规则配置', nav: '策略配置', icon: 'sliders', role: 'strategist', render: strategy },
  simulation: { name: '事件仿真测试', nav: '事件仿真', icon: 'flask', role: ['reviewer', 'strategist'], render: simulation },
  admin: { name: '运行监控与审计', nav: '系统管理', icon: 'server', role: 'admin', render: admin }
};
const main = document.querySelector('#main');
const dialog = document.querySelector('#dialog');
const profile = document.querySelector('#profile');
const toast = document.querySelector('#toast');
const status = document.querySelector('#system-status');
const state = { actor: null, demo: false, roles: [], meta: null, range: '24h' };
let toastTimer;
let dashboardJob = 0;
let dashboardTimer;

async function api(path, body = null, method = body === null ? 'GET' : 'POST') {
  const response = await fetch(path, {
    method, ...(body === null ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? '请求失败（' + response.status + '）');
  return result;
}

function notify(text, error = false) {
  toast.textContent = text;
  toast.hidden = false;
  toast.classList.toggle('error', error);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, error ? 5500 : 3000);
}

function modal(title, html) {
  if (dialog.open) dialog.close();
  dialog.innerHTML = `<div class="dialog-header"><h2 id="dialog-title">${h(title)}</h2><button type="button" class="btn ghost" aria-label="关闭对话框" data-close>${icon('close')}</button></div>${html}`;
  dialog.querySelectorAll('[data-close]').forEach(button => button.onclick = () => dialog.close());
  dialog.showModal();
  return dialog;
}

function submit(form, callback) {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const button = event.submitter ?? form.querySelector('[type="submit"]');
    if (button?.disabled) return;
    if (button) button.disabled = true;
    try { await callback(Object.fromEntries(new FormData(form))); }
    catch (error) {
      if (dialog.open && dialog.contains(form)) {
        let message = form.querySelector('[data-form-error]');
        if (!message) {
          message = document.createElement('p');
          message.className = 'error-text';
          message.setAttribute('data-form-error', '');
          message.setAttribute('role', 'alert');
          form.append(message);
        }
        message.textContent = error.message;
      } else notify(error.message, true);
    } finally { if (button) button.disabled = false; }
  });
}

function confirm(title, description, action, success) {
  modal(title, `<form class="stack"><p>${h(description)}</p><div class="dialog-actions">
    <button type="button" class="btn" data-close autofocus>取消</button>
    <button type="submit" class="btn primary">确认执行</button></div></form>`);
  submit(dialog.querySelector('form'), async () => {
    await action();
    dialog.close();
    if (success) notify(success);
  });
}

function currentRoute() {
  const [path, param] = location.hash.slice(1).split('/');
  return [Object.hasOwn(routes, path) ? path : 'dashboard', param];
}

function switchRole(preferred, destination = null) {
  const roleChoices = Object.fromEntries(state.roles.map(item => [item.role, item.label]));
  modal(state.actor ? '切换工作角色' : '登录风控台', `<form class="stack">
    ${field('工作角色', `<select name="role">${options(roleChoices, preferred || state.actor?.role)}</select>`)}
    ${state.demo ? '<p class="context">演示环境可切换角色，操作会按角色记录到审计。</p>' : field('访问口令', '<input type="password" name="token" required autocomplete="current-password">')}
    <div class="dialog-actions"><button type="button" class="btn" data-close>取消</button>
    <button type="submit" class="btn primary">${state.actor ? '切换角色' : '登录'}</button></div></form>`);
  submit(dialog.querySelector('form'), async values => {
    const response = await api('/api/session', values);
    state.actor = response.actor;
    state.meta ??= await api('/api/metadata');
    dialog.close();
    if (destination && location.hash !== destination) location.hash = destination;
    else await route();
    notify('当前角色 · ' + state.actor.label);
  });
}

function shell(active) {
  document.querySelector('#crumb').textContent = routes[active].name;
  document.title = routes[active].name + ' · 鉴衡风控台';
  document.querySelector('#navigation').innerHTML =
    '<p class="nav-label">工作空间</p>' + Object.entries(routes).map(([key, view]) =>
      (key === 'admin' ? '<p class="nav-label">系统</p>' : '') + `<a href="#${key}" class="nav-link" ${key === active ? 'aria-current="page"' : ''}>${icon(view.icon)}${view.nav}</a>`).join('');
  const { actor } = state;
  profile.innerHTML = `<span class="avatar" aria-hidden="true">${h(actor?.name[0] ?? '登')}</span>
    <span><strong>${h(actor?.name ?? '登录')}</strong><small>${h(actor?.label ?? '工作角色')}</small></span>${icon('chevron')}`;
  document.querySelector('#sidebar-footer').innerHTML = `<div class="environment"><span class="environment-icon">${icon('server')}</span>
    <span><strong>${state.demo ? '本地演示环境' : '本地服务'}</strong><small>${state.demo ? '模拟数据 · SQLite' : 'SQLite'}</small></span></div>`;
}

function connection(connected) {
  status.classList.toggle('offline', !connected);
  status.innerHTML = '<i></i>' + (connected ? '服务在线' : '连接中断');
}

async function renderDashboard(mount) {
  const job = ++dashboardJob;
  const range = state.range;
  try {
    const data = await api('/api/dashboard?range=' + range);
    if (job !== dashboardJob || !mount.isConnected) return;
    const active = document.activeElement?.dataset.range;
    const scroll = mount.querySelector('.stream-panel .table-scroll')?.scrollTop ?? 0;
    mount.innerHTML = dashboard(data, range, state.meta.types);
    if (scroll) mount.querySelector('.stream-panel .table-scroll')?.scrollTo(0, scroll);
    if (active) mount.querySelector('[data-range="' + active + '"]')?.focus({ preventScroll: true });
    connection(true);
  } catch (error) {
    if (job !== dashboardJob || !mount.isConnected) return;
    connection(false);
    if (!mount.querySelector('.cards')) throw error;
  }
}

async function admin(mount, context) {
  mount.innerHTML = head('运行监控与审计', '查看事件网关健康度和可校验的操作记录。') + `<div class="stack">
    <section class="panel stack" id="admin-health"></section><section class="panel" id="admin-audit"></section></div>`;
  const healthView = mount.querySelector('#admin-health');
  const auditView = mount.querySelector('#admin-audit');
  const descriptions = {
    'case.created': '系统创建案件', 'case.claimed': '领取案件', 'case.resolved': '执行案件处置', 'case.archived': '归档案件',
    'rule.created': '新增规则', 'rule.updated': '更新规则', 'rule.deleted': '删除规则', 'list.upserted': '保存名单',
    'list.deleted': '删除名单', 'config.updated': '配置变更', 'demo.replayed': '回放演示'
  };
  let previous = [null];

  async function loadHealth() {
    const health = await context.api('/api/admin');
    healthView.innerHTML = panelHead('事件网关', '启动于 ' + date(health.startedAt), '<button class="btn" type="button" id="refresh-health">刷新</button>')
      + `<div class="fact-grid">
      ${fact('近 1 分钟接入请求', count(health.ingestPerMin))}${fact('近 1 分钟 5xx', count(health.gateway5xx))}
      ${fact('P95 接入耗时', health.p95Ms + ' ms')}</div>
      <form class="actions"><label class="check"><input name="enabled" type="checkbox" ${health.ingestionEnabled ? 'checked' : ''}>接收业务事件</label>
      <button class="btn primary" type="submit">保存运行配置</button></form>`;
    healthView.querySelector('#refresh-health').onclick = () => Promise.all([loadHealth(), loadAudit()]).catch(error => notify(error.message, true));
    context.submit(healthView.querySelector('form'), async input => {
      await context.api('/api/admin', { ingestionEnabled: input.enabled === 'on' }, 'PUT');
      await Promise.all([loadHealth(), loadAudit()]);
      notify('运行配置已保存');
    });
  }
  async function loadAudit() {
    const before = previous.at(-1);
    const result = await context.api('/api/audit' + (before ? '?before=' + before : ''));
    auditView.innerHTML = panelHead('操作审计流水', result.valid ? '哈希链校验通过 · 已检查 ' + result.checked + ' 条记录' : '哈希链校验失败 · 序号 ' + result.failedAt)
      + table(['时间', '操作人', '操作', '对象', '记录'], result.records.map(item => `<tr>
        <td class="nowrap">${date(item.at)}</td><td>${h(item.actor)}</td><td>${h(descriptions[item.action] ?? item.action)}</td>
        <td class="mono">${h(item.target)}</td><td><button class="btn ghost" data-audit="${item.sequence}">详情</button></td></tr>`))
      + `<div class="case-foot"><button class="btn" type="button" id="audit-prev" ${previous.length <= 1 ? 'disabled' : ''}>较新记录</button>
      <button class="btn" type="button" id="audit-next" ${result.records.length === 50 && result.records.at(-1).sequence > 1 ? '' : 'disabled'}>较早记录</button></div>`;
    auditView.querySelector('#audit-prev').onclick = () => { previous.pop(); loadAudit().catch(error => notify(error.message, true)); };
    auditView.querySelector('#audit-next').onclick = () => { previous.push(result.records.at(-1).sequence); loadAudit().catch(error => notify(error.message, true)); };
    const records = new Map(result.records.map(item => [String(item.sequence), item]));
    auditView.querySelectorAll('[data-audit]').forEach(button => button.onclick = () => modal('操作审计详情', `<pre>${pretty(records.get(button.dataset.audit))}</pre>`));
  }
  await Promise.all([loadHealth(), loadAudit()]);
}

async function route() {
  const [name, param] = currentRoute();
  const view = routes[name];
  shell(name);
  clearInterval(dashboardTimer);
  const mount = document.createElement('div');
  main.replaceChildren(mount);
  mount.innerHTML = '<p class="loading">正在加载…</p>';
  const permitted = [view.role].flat().filter(Boolean);
  if (!state.actor || (permitted.length && !permitted.includes(state.actor.role))) {
    const expected = state.roles.find(role => role.role === permitted[0]);
    mount.innerHTML = head(view.name, expected ? '此页面需要 ' + expected.label + ' 权限。' : '登录后访问当前工作空间。')
      + '<button class="btn primary" type="button">' + (state.actor ? '切换工作角色' : '登录风控台') + '</button>';
    mount.querySelector('button').onclick = () => switchRole(expected?.role);
    return;
  }
  const context = { ...state, api, notify, modal, confirm, submit };
  try {
    if (name === 'dashboard') {
      mount.addEventListener('click', event => {
        const button = event.target.closest('[data-range]');
        if (!button || button.dataset.range === state.range) return;
        state.range = button.dataset.range;
        renderDashboard(mount).catch(error => notify(error.message, true));
      });
      await renderDashboard(mount);
      if (mount.isConnected) dashboardTimer = setInterval(() => {
        if (document.visibilityState !== 'hidden' && !dialog.open
            && (!mount.contains(document.activeElement) || document.activeElement?.hasAttribute('data-range'))) {
          renderDashboard(mount).catch(error => notify(error.message, true));
        }
      }, 5000);
    } else await view.render(mount, context, param);
  } catch (error) {
    if (!mount.isConnected) return;
    mount.innerHTML = head(view.name) + `<section class="panel">${empty(error.message)}<button class="btn" type="button" id="retry-view">重试</button></section>`;
    mount.querySelector('#retry-view').onclick = route;
    notify(error.message, true);
  }
}

document.querySelector('#brand-mark').innerHTML = icon('shield');
profile.onclick = () => switchRole();
window.addEventListener('hashchange', () => {
  if (dialog.open) dialog.close();
  route();
  main.focus({ preventScroll: true });
  window.scrollTo(0, 0);
});
try {
  Object.assign(state, await api('/api/session'));
  if (state.actor) state.meta = await api('/api/metadata');
  connection(true);
  await route();
} catch (error) {
  connection(false);
  main.innerHTML = head('风控台连接失败') + empty(error.message);
}
