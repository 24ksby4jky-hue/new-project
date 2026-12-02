import { actions, chip, empty, evidence, field, h, head, icon, levels, listKinds, options, panelHead, pretty, table } from './ui.js';

const configuration = [
  ['id', '事件编号', 'text', 'required maxlength="80"'],
  ['userId', '用户编号', 'text', 'required'],
  ['businessId', '业务单据编号', 'text', ''],
  ['timestamp', '请求时间 · ISO 8601', 'text', 'required'],
  ['deviceId', '设备指纹', 'text', ''],
  ['ip', '来源 IP', 'text', ''],
  ['phone', '收货手机号', 'tel', ''],
  ['address', '收货地址', 'text', ''],
  ['accountAgeDays', '账号注册天数', 'number', 'min="0" max="36500"'],
  ['amount', '金额（元）', 'number', 'min="0" step=".01"'],
  ['sku', '商品编号', 'text', ''],
  ['quantity', '商品数量', 'number', 'min="1" max="10000"'],
  ['reason', '退款原因编码', 'text', 'placeholder="not_received"']
];
const newEvent = () => ({
  id: 'simulation-' + Date.now(), type: 'order_create', timestamp: new Date().toISOString(),
  userId: 'DEMO-USER', businessId: 'DEMO-ORDER', quantity: 1, amount: 180, accountAgeDays: 100
});

function trace(result, context) {
  const { decision, features } = result;
  const resultLabel = decision.action + ' · ' + actions[decision.action];
  const matches = decision.lists.length ? decision.lists.map(item => listKinds[item.kind] + ' · ' + context.meta.entities[item.field] + ' = ' + item.value).join('；') : '未命中名单';
  const hits = table(['编码与规则', '分值', '触发条件'], decision.hits.map(hit =>
    `<tr><td><span class="mono">${h(hit.code)}</span> ${h(hit.name)}</td><td>+${hit.points}</td><td>${h(evidence(hit))}</td></tr>`), decision.basis === 'list' ? '名单已决策' : '没有匹配的启用规则');
  return `<div class="stack">
    <div class="step"><h3 class="step-title">最终决策</h3>
      <div class="decision-line"><span class="decision-score">${decision.score}<small class="context"> / 100</small></span>${chip(levels, decision.level)}${chip({ [decision.action]: resultLabel }, decision.action)}</div>
      <p class="context">${h(decision.reason)}${result.expected ? ' · 模板预期 ' + h(result.expected) : ''}</p>
      ${result.caseId ? `<a class="btn primary" href="#cases/${h(result.caseId)}">查看生成的案件 ${icon('arrow')}</a>` : ''}</div>
    <details open><summary>1. 实时特征快照</summary>${table(['特征', '值'], Object.entries(features).map(([key, value]) =>
      `<tr><td>${h(context.meta.features[key] ?? key)}</td><td class="mono">${h(typeof value === 'boolean' ? value ? '是' : '否' : value) || '—'}</td></tr>`))}</details>
    <details open><summary>2. 名单与规则命中</summary><p class="context">${h(matches)}</p>${hits}</details>
    <details open><summary>3. 模型加分与仲裁</summary><p class="context">${decision.model
      ? `规则 ${decision.ruleScore} 分 · 模型 ${decision.model.points} 分 · 灰名单 ${decision.grayPoints} 分<br>模型版本 ${h(decision.model.version)} · 风险概率 ${(decision.model.probability * 100).toFixed(1)}%`
      : '名单短路已完成仲裁。'}</p></details>
    <details><summary>查看响应 JSON</summary><pre>${pretty(result)}</pre></details>
  </div>`;
}

export async function simulation(mount, context) {
  const templates = await context.api('/api/simulation/templates');
  const templateNames = Object.fromEntries(templates.map(item => [item.id, item.name]));
  mount.innerHTML = head('事件仿真测试', '载入典型风险样本，检查实时特征、规则命中和决策结果。') + `<div class="two-col">
    <section class="panel stack" aria-label="事件输入">
      ${panelHead('事件输入')}
      ${field('样本模板', `<select id="template"><option value="">自定义事件</option>${options(templateNames, templates[0].id)}</select>`)}
      <p class="context" id="template-summary"></p>
      <div class="actions"><div class="segment" aria-label="事件输入方式"><button type="button" data-input="form" aria-pressed="true">结构化表单</button><button type="button" data-input="json" aria-pressed="false">JSON</button></div></div>
      <form class="stack" id="simulation-form">
        <div class="form-grid" id="event-fields">
          ${field('事件类型', `<select name="type">${options(context.meta.types)}</select>`, true)}
          ${configuration.map(([name, label, type, attributes]) => field(label, `<input name="${name}" type="${type}" ${attributes}>`)).join('')}
          <label class="check"><input type="checkbox" name="proxy">代理网络</label>
        </div><div id="event-json" hidden>${field('事件 JSON', '<textarea name="raw" class="code" aria-label="事件 JSON" disabled></textarea>')}</div>
        <div class="actions"><button class="btn primary" type="submit">${icon('play')}运行检测</button>
        ${context.demo ? '<button class="btn" type="button" id="replay">回放原始场景</button>' : ''}</div>
      </form>
    </section><section class="panel" aria-label="检测链路" id="trace">
    ${panelHead('检测链路')}${empty('运行检测后，查看决策和证据。')}</section></div>`;
  const form = mount.querySelector('#simulation-form');
  const fields = mount.querySelector('#event-fields');
  const json = mount.querySelector('#event-json');
  const modeButtons = mount.querySelectorAll('[data-input]');
  const chooser = mount.querySelector('#template');
  const replay = mount.querySelector('#replay');
  const summary = mount.querySelector('#template-summary');
  const result = mount.querySelector('#trace');
  let editing = 'form';

  function updateFields() {
    const type = form.elements.type.value;
    const hide = (name, hidden) => {
      const element = form.elements[name];
      element.disabled = hidden || editing === 'json';
      element.closest('label').hidden = hidden;
    };
    form.elements.businessId.required = type !== 'login';
    hide('businessId', type === 'login');
    hide('amount', type === 'login');
    hide('sku', !['order_create', 'order_pay'].includes(type));
    hide('quantity', type !== 'order_create');
    hide('reason', type !== 'after_sale_apply');
  }

  function populate(event) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('事件必须为 JSON 对象');
    if (!Object.hasOwn(context.meta.types, event.type)) throw new Error('请选择有效事件类型');
    form.elements.type.value = event.type;
    for (const [name] of configuration) form.elements[name].value = event[name] ?? '';
    form.elements.proxy.checked = event.proxy === true;
    updateFields();
  }
  function readForm() {
    const event = Object.fromEntries(new FormData(form));
    delete event.raw;
    for (const [field, , type] of configuration) {
      if (event[field] === '') delete event[field];
      if (type === 'number' && event[field] != null) event[field] = Number(event[field]);
    }
    event.proxy = form.elements.proxy.checked;
    return event;
  }
  function setMode(mode) {
    if (mode === editing) return;
    try {
      if (mode === 'json') form.elements.raw.value = JSON.stringify(readForm(), null, 2);
      else populate(JSON.parse(form.elements.raw.value));
    } catch (error) { context.notify(error.message, true); return; }
    editing = mode;
    const useJson = mode === 'json';
    fields.hidden = useJson;
    json.hidden = !useJson;
    for (const element of fields.querySelectorAll('input,select')) element.disabled = useJson;
    form.elements.raw.disabled = !useJson;
    updateFields();
    modeButtons.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.input === mode)));
  }
  function choose() {
    const template = templates.find(item => item.id === chooser.value);
    const event = template ? { ...template.event, timestamp: new Date().toISOString() } : newEvent();
    populate(event);
    form.elements.raw.value = JSON.stringify(event, null, 2);
    summary.textContent = template
      ? template.summary + ' 运行检测使用内置历史样本。'
      : '自定义检测使用库内与事件时间相符的历史记录。';
    if (replay) replay.hidden = !template;
  }
  choose();
  chooser.onchange = choose;
  modeButtons.forEach(button => button.onclick = () => setMode(button.dataset.input));
  form.elements.type.onchange = updateFields;
  context.submit(form, async () => {
    let event;
    try { event = editing === 'form' ? readForm() : JSON.parse(form.elements.raw.value); }
    catch { throw new Error('请检查事件 JSON 格式'); }
    const simulated = await context.api('/api/simulation', { event, scenario: chooser.value || undefined });
    result.innerHTML = panelHead('检测链路', '仿真完成 · 未写入业务记录') + trace(simulated, context);
  });
  if (replay) replay.onclick = () => context.confirm('回放原始场景', '回放会将模板中的事件写入本地演示库，并为命中的中高风险事件创建案件。', async () => {
    const played = await context.api('/api/demo/replay', { scenario: chooser.value });
    result.innerHTML = panelHead('检测链路', '已接入 ' + played.count + ' 条演示事件 · 展示最后一条决策') + trace({ ...played.result, expected: played.expected }, context);
  }, '演示事件已接入');
}
