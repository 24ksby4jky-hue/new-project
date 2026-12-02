import { chip, count, date, empty, field, h, head, icon, listKinds, operators, options, panelHead, pretty, table } from './ui.js';

const CONTROL = { all: '全部满足 (AND)', any: '任一满足 (OR)' };
const valueKind = key => key === 'proxy' ? 'boolean' : ['deviceId', 'ip', 'reason'].includes(key) ? 'string' : 'number';
const newLeaf = () => ({ field: 'userEvents1h', op: 'gte', value: 5 });
const newGroup = () => ({ mode: 'all', children: [newLeaf()] });
const shortInput = (name, type, value, attributes = '') =>
  `<input name="${name}" type="${type}" value="${h(value)}" ${attributes}>`;

function leafFields(key, op, value) {
  const kind = valueKind(key);
  const ops = kind === 'number' ? operators : { eq: operators.eq, ne: operators.ne };
  return `<select class="input op" aria-label="运算符">${options(ops, op)}</select>
    ${kind === 'boolean' ? `<select class="input value" aria-label="比较值">${options({ true: '是', false: '否' }, String(value))}</select>`
      : `<input class="input value" aria-label="比较值" type="${kind === 'number' ? 'number' : 'text'}" step="any" value="${h(value)}" required>`}`;
}

function editor(context, scenes, rule, refresh) {
  const original = rule?.code;
  const current = rule ?? { code: '', name: '', scene: '*', points: 10, enabled: false, condition: newGroup() };
  const dialog = context.modal(original ? '编辑风控规则' : '新增风控规则', `<form id="rule-editor" class="stack">
    <div class="form-grid">
      ${field('规则编码', shortInput('code', 'text', current.code, original ? 'readonly' : 'required maxlength="32" pattern="[a-zA-Z0-9_\\-]+"'))}
      ${field('规则名称', shortInput('name', 'text', current.name, 'required maxlength="120"'))}
      ${field('适用场景', `<select name="scene">${options(scenes, current.scene)}</select>`)}
      ${field('命中权重', shortInput('points', 'number', current.points, 'required min="1" max="100"'))}
    </div>
    <label class="check"><input name="enabled" type="checkbox" ${current.enabled ? 'checked' : ''}> 保存后启用</label>
    <div><h3 class="step-title">条件表达式</h3><div id="condition-root"></div></div>
    <div class="dialog-actions"><button class="btn" type="button" data-close>取消</button><button class="btn primary" type="submit">保存规则</button></div>
  </form>`);
  const form = dialog.querySelector('#rule-editor');
  const root = form.querySelector('#condition-root');
  function render(node, depth = 0) {
    if (!node.children) return `<div class="condition-row">
      <select class="input condition-field" aria-label="特征字段">${options(context.meta.features, node.field)}</select>
      <div class="leaf-fields">${leafFields(node.field, node.op, node.value)}</div>
      <button class="btn ghost" data-remove type="button" aria-label="移除条件">${icon('close')}</button>
    </div>`;
    return `<div class="condition-group">
      <div class="actions"><select class="input group-mode" aria-label="条件组合方式">${options(CONTROL, node.mode)}</select>
      <button class="btn" type="button" data-add="leaf">添加条件</button>
      ${depth < 3 ? '<button class="btn" type="button" data-add="group">添加分组</button>' : ''}
      ${depth ? '<button class="btn ghost" type="button" data-remove>删除组</button>' : ''}</div>
      <div class="condition-children">${node.children.map(child => render(child, depth + 1)).join('')}</div>
    </div>`;
  }

  function read(node) {
    if (node.classList.contains('condition-group')) return {
      mode: node.querySelector(':scope > .actions > select').value,
      children: [...node.querySelector(':scope > .condition-children').children].map(read)
    };
    const fieldName = node.querySelector('.condition-field').value;
    const op = node.querySelector('.op').value;
    const value = node.querySelector('.value').value;
    const kind = valueKind(fieldName);
    return { field: fieldName, op, value: kind === 'number' ? (value === '' ? '' : Number(value)) : kind === 'boolean' ? value === 'true' : value };
  }

  root.innerHTML = render(current.condition.children ? current.condition : { mode: 'all', children: [current.condition] });
  root.addEventListener('change', event => {
    if (event.target.matches('.condition-field')) {
      const key = event.target.value;
      event.target.nextElementSibling.innerHTML = leafFields(key, valueKind(key) === 'number' ? 'gte' : 'eq', key === 'proxy' ? true : '');
    }
  });
  root.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.hasAttribute('data-remove')) button.closest('.condition-row,.condition-group').remove();
    if (button.dataset.add) {
      const group = button.closest('.condition-group');
      const children = group.querySelector(':scope > .condition-children');
      let depth = 0;
      for (let ancestor = group.parentElement.closest('.condition-group'); ancestor; ancestor = ancestor.parentElement.closest('.condition-group')) depth++;
      children.insertAdjacentHTML('beforeend', render(button.dataset.add === 'group' ? newGroup() : newLeaf(), depth + 1));
      children.lastElementChild.querySelector('select')?.focus();
    }
  });
  context.submit(form, async data => {
    const next = { ...data, points: Number(data.points), enabled: data.enabled === 'on', condition: read(root.firstElementChild) };
    await context.api('/api/rules' + (original ? '/' + original : ''), next, original ? 'PUT' : 'POST');
    dialog.close();
    await refresh();
    context.notify('规则已保存并即时生效');
  });
}

function listDialog(context, refresh, batch) {
  const fields = context.meta.entities;
  const dialog = context.modal(batch ? '批量导入名单' : '添加名单条目', `<form id="list-editor" class="stack">
    ${batch ? `<p class="context">每行填写类型、维度、值及可选备注，用 Tab 分隔。类型使用 black、white 或 gray，维度使用 ${h(Object.keys(fields).join('、'))}。</p>
      ${field('导入内容', '<textarea name="rows" class="code" required placeholder="black&#9;userId&#9;U-1001&#9;复核确认"></textarea>')}`
      : `<div class="form-grid">
        ${field('名单类型', `<select name="kind">${options(listKinds)}</select>`)}
        ${field('实体维度', `<select name="field">${options(fields)}</select>`)}
        ${field('实体值', '<input name="value" required maxlength="120">')}
        ${field('备注', '<input name="note" maxlength="500">')}
      </div>`}
    <div class="dialog-actions"><button class="btn" type="button" data-close>取消</button><button class="btn primary" type="submit">保存名单</button></div>
  </form>`);
  context.submit(dialog.querySelector('form'), async data => {
    const entries = batch ? data.rows.split(/\r?\n/).filter(line => line.trim()).map(line => {
      const [kind, field, value, ...note] = line.split('\t');
      return { kind: kind.trim(), field: field?.trim(), value, note: note.join('\t') };
    }) : [data];
    const saved = await context.api('/api/watchlist', { entries });
    dialog.close();
    await refresh();
    context.notify('已保存 ' + saved.length + ' 条名单');
  });
}

export async function strategy(mount, context, initialTab) {
  const tabs = { rules: '风控规则', watchlist: '多维名单库', policy: '决策阈值' };
  const scenes = { '*': '全部业务场景', ...context.meta.types };
  const active = Object.hasOwn(tabs, initialTab) ? initialTab : 'rules';
  mount.innerHTML = head('策略与规则配置', '管理启用规则、名单与决策阈值。变更将用于后续事件。') + `<div class="stack">
    <nav class="actions" aria-label="策略配置分类">${Object.entries(tabs).map(([key, label]) => `<a class="btn ${key === active ? 'primary' : ''}" aria-current="${key === active ? 'page' : 'false'}" href="#strategy/${key}">${label}</a>`).join('')}</nav>
    <section class="panel" id="policy-content"></section></div>`;
  const body = mount.querySelector('#policy-content');
  const report = error => context.notify(error.message, true);
  let filter = '';
  let enabledFilter = '';
  let listFilter = '';
  let fieldFilter = '';

  async function renderRules() {
    const all = await context.api('/api/rules');
    const rules = all.filter(rule => (!filter || filter === rule.scene) && (!enabledFilter || String(rule.enabled) === enabledFilter));
    body.innerHTML = panelHead('风控规则', all.length + ' 条规则 · ' + all.filter(rule => rule.enabled).length + ' 条启用',
      `<div class="actions"><button class="btn" id="backtest">${icon('play')}运行样本回测</button><button class="btn primary" id="new-rule">${icon('plus')}新增规则</button></div>`)
      + `<div class="actions filter-inline"><label class="field"><span>事件场景</span><select id="rule-filter"><option value="">全部场景</option>${options(scenes, filter)}</select></label>
      <label class="field"><span>规则状态</span><select id="enabled-filter"><option value="">全部状态</option>${options({ true: '已启用', false: '已停用' }, enabledFilter)}</select></label></div>`
      + table(['编码', '规则名称', '适用场景', '权重', '状态', '操作'], rules.map(rule => `<tr>
        <td class="mono">${h(rule.code)}</td><td>${h(rule.name)}</td><td>${h(scenes[rule.scene])}</td><td>+${rule.points}</td>
        <td><label class="check nowrap"><input type="checkbox" role="switch" aria-label="启用 ${h(rule.name)}" data-toggle="${h(rule.code)}" ${rule.enabled ? 'checked' : ''}>${rule.enabled ? '已启用' : '已停用'}</label></td>
        <td class="nowrap"><button class="btn ghost" data-edit="${h(rule.code)}">编辑</button><button class="btn ghost" data-delete="${h(rule.code)}">删除</button></td>
      </tr>`), '没有匹配的规则');
    body.querySelector('#rule-filter').onchange = event => { filter = event.target.value; renderRules().catch(report); };
    body.querySelector('#enabled-filter').onchange = event => { enabledFilter = event.target.value; renderRules().catch(report); };
    body.querySelector('#new-rule').onclick = () => editor(context, scenes, null, renderRules);
    body.querySelector('#backtest').onclick = async event => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        const result = await context.api('/api/backtest', {});
        context.modal('样本回测结果', `<div class="stack"><p class="context">${result.matched} / ${result.results.length} 个样本符合预期，包含正常订单对照。</p>
          ${table(['样本', '预期', '实际', '评分'], result.results.map(row => `<tr><td>${h(row.name)}</td><td>${h(row.expected)}</td><td>${h(row.actual)}</td><td>${row.score}</td></tr>`))}
          <div class="dialog-actions"><button class="btn primary" data-close>关闭</button></div></div>`);
      } catch (error) { report(error); }
      finally { button.disabled = false; }
    };
    const byCode = new Map(rules.map(rule => [rule.code, rule]));
    body.querySelectorAll('[data-edit]').forEach(button => button.onclick = () => editor(context, scenes, byCode.get(button.dataset.edit), renderRules));
    body.querySelectorAll('[data-delete]').forEach(button => button.onclick = () => context.confirm('删除规则', '删除规则 ' + button.dataset.delete + '？', async () => {
      await context.api('/api/rules/' + button.dataset.delete, null, 'DELETE');
      await renderRules();
    }, '规则已删除'));
    body.querySelectorAll('[data-toggle]').forEach(input => input.onchange = async () => {
      input.disabled = true;
      const rule = byCode.get(input.dataset.toggle);
      try {
        await context.api('/api/rules/' + rule.code, { ...rule, enabled: input.checked }, 'PUT');
        await renderRules();
        context.notify('启用状态已更新');
      } catch (error) { input.checked = rule.enabled; input.disabled = false; report(error); }
    });
  }

  async function renderLists() {
    const all = await context.api('/api/watchlist');
    const visible = all.filter(item => (!listFilter || item.kind === listFilter) && (!fieldFilter || item.field === fieldFilter));
    body.innerHTML = panelHead('多维名单库', '黑名单优先拦截，白名单放行，灰名单加 12 分。当前 ' + count(all.length) + ' 条。',
      '<div class="actions"><button class="btn" id="batch-list">批量导入</button><button class="btn primary" id="new-list">添加名单</button></div>')
      + `<div class="actions filter-inline"><label class="field"><span>名单类型</span><select id="type-filter"><option value="">全部类型</option>${options(listKinds, listFilter)}</select></label>
      <label class="field"><span>实体维度</span><select id="field-filter"><option value="">全部维度</option>${options(context.meta.entities, fieldFilter)}</select></label></div>`
      + table(['类型', '维度', '值', '备注', '添加时间', '操作'], visible.map(item => `<tr>
        <td>${chip(listKinds, item.kind)}</td><td>${h(context.meta.entities[item.field])}</td><td class="mono">${h(item.value)}</td>
        <td>${h(item.note) || '—'}</td><td>${date(item.created)}</td><td class="nowrap"><button class="btn ghost" data-list="${item.id}">删除</button></td></tr>`), '没有符合筛选条件的名单');
    body.querySelector('#new-list').onclick = () => listDialog(context, renderLists, false);
    body.querySelector('#batch-list').onclick = () => listDialog(context, renderLists, true);
    body.querySelector('#type-filter').onchange = event => { listFilter = event.target.value; renderLists().catch(report); };
    body.querySelector('#field-filter').onchange = event => { fieldFilter = event.target.value; renderLists().catch(report); };
    body.querySelectorAll('[data-list]').forEach(button => button.onclick = () => context.confirm('删除名单', '确认删除这条名单记录？', async () => {
      await context.api('/api/watchlist/' + button.dataset.list, null, 'DELETE');
      await renderLists();
    }, '名单记录已删除'));
  }

  async function renderConfig() {
    const settings = await context.api('/api/policy');
    body.innerHTML = panelHead('决策阈值', '低于人审阈值时放行，达到拦截阈值时拒绝。') + `<form class="stack" id="policy-form">
      <div class="form-grid">
        ${field('人审阈值', shortInput('reviewAt', 'number', settings.reviewAt, 'required min="1" max="99"'))}
        ${field('拦截阈值', shortInput('rejectAt', 'number', settings.rejectAt, 'required min="2" max="100"'))}
      </div><label class="check"><input type="checkbox" name="challengeOnLogin" ${settings.challengeOnLogin ? 'checked' : ''}>中风险登录返回二次验证建议（Challenge）</label>
      <div><button class="btn primary" type="submit">保存阈值</button></div></form>`;
    context.submit(body.querySelector('form'), async input => {
      await context.api('/api/policy', { reviewAt: Number(input.reviewAt), rejectAt: Number(input.rejectAt), challengeOnLogin: input.challengeOnLogin === 'on' }, 'PUT');
      await renderConfig();
      context.notify('决策阈值已保存');
    });
  }

  await { rules: renderRules, watchlist: renderLists, policy: renderConfig }[active]();
}
