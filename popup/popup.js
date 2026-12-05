import { loadConfig, saveConfig, sanitizeRule, GROUP_COLORS, COLOR_LABELS, MODE_WHITELIST, MODE_DOMAIN } from '../lib/config.js';

const els = {
  modeRadios: Array.from(document.querySelectorAll('input[name="mode"]')),
  whitelistBlock: document.getElementById('whitelistBlock'),
  whitelistHint: document.getElementById('whitelistHint'),
  domainHint: document.getElementById('domainHint'),
  ruleBody: document.getElementById('ruleBody'),
  addRuleBtn: document.getElementById('addRuleBtn'),
  distinguish: document.getElementById('distinguishSubdomain'),
  idleSuspend: document.getElementById('idleSuspend'),
  idleMinutes: document.getElementById('idleMinutes'),
  mergeWindows: document.getElementById('mergeWindows'),
  subdomainHint: document.getElementById('subdomainHint'),
  saveBtn: document.getElementById('saveBtn'),
  tidyBtn: document.getElementById('tidyBtn'),
  mergeBtn: document.getElementById('mergeBtn'),
  status: document.getElementById('status')
};

function setStatus(text, kind) {
  els.status.textContent = text || '';
  els.status.className = 'status' + (kind ? ' ' + kind : '');
}

function currentMode() {
  const checked = els.modeRadios.find((r) => r.checked);
  return checked ? checked.value : MODE_WHITELIST;
}

function refreshModeUI() {
  const mode = currentMode();
  const isWhitelist = mode === MODE_WHITELIST;

  els.whitelistBlock.classList.toggle('disabled', !isWhitelist);
  els.whitelistBlock.disabled = !isWhitelist;
  els.whitelistHint.classList.toggle('hidden', !isWhitelist);
  els.domainHint.classList.toggle('hidden', isWhitelist);

  if (isWhitelist) {
    els.subdomainHint.textContent = els.distinguish.checked
      ? '开启后仅 hostname 与白名单域名完全相同时命中，a.example.com 不会命中 example.com。'
      : '关闭时白名单写 example.com 即可覆盖 a.example.com、b.example.com 等全部子域名。';
  } else {
    els.subdomainHint.textContent = els.distinguish.checked
      ? '开启后 a.example.com 与 b.example.com 分为不同的组，组名使用完整 hostname。'
      : '关闭后按主域名分组：a.example.com 与 b.example.com 同属 example.com 组。';
  }

  // 可选功能：未勾选时禁用对应输入/按钮
  els.idleMinutes.disabled = !els.idleSuspend.checked;
  els.mergeBtn.disabled = !els.mergeWindows.checked;
}

function createColorSelect(value) {
  const select = document.createElement('select');
  for (const color of GROUP_COLORS) {
    const opt = document.createElement('option');
    opt.value = color;
    opt.textContent = COLOR_LABELS[color] || color;
    select.appendChild(opt);
  }
  select.value = GROUP_COLORS.includes(value) ? value : 'blue';
  return select;
}

function addRuleRow(rule) {
  const tr = document.createElement('tr');

  const tdDomain = document.createElement('td');
  const domainInput = document.createElement('input');
  domainInput.type = 'text';
  domainInput.className = 'rule-domain';
  domainInput.placeholder = 'example.com';
  domainInput.value = rule ? rule.domain : '';
  tdDomain.appendChild(domainInput);

  const tdName = document.createElement('td');
  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.className = 'rule-name';
  nameInput.placeholder = '分组名';
  nameInput.value = rule ? rule.groupName : '';
  tdName.appendChild(nameInput);

  const tdColor = document.createElement('td');
  tdColor.appendChild(createColorSelect(rule ? rule.color : 'blue'));

  const tdDel = document.createElement('td');
  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'btn del';
  delBtn.title = '删除';
  delBtn.textContent = '×';
  delBtn.addEventListener('click', () => {
    tr.remove();
    refreshEmptyState();
  });
  tdDel.appendChild(delBtn);

  tr.append(tdDomain, tdName, tdColor, tdDel);
  els.ruleBody.appendChild(tr);
  refreshEmptyState();
  return tr;
}

function refreshEmptyState() {
  const existing = els.ruleBody.querySelector('.empty-row');
  if (existing) existing.remove();
  if (els.ruleBody.querySelectorAll('tr').length === 0) {
    const tr = document.createElement('tr');
    tr.className = 'empty-row';
    const td = document.createElement('td');
    td.colSpan = 4;
    td.className = 'empty';
    td.textContent = '白名单为空：任何标签都不会被自动分组。';
    tr.appendChild(td);
    els.ruleBody.appendChild(tr);
  }
}

function renderRules(whitelist) {
  els.ruleBody.innerHTML = '';
  for (const rule of whitelist) addRuleRow(rule);
  refreshEmptyState();
}

function collectRules() {
  const rules = [];
  let invalid = 0;
  for (const tr of els.ruleBody.querySelectorAll('tr')) {
    const domain = tr.querySelector('.rule-domain');
    const name = tr.querySelector('.rule-name');
    const color = tr.querySelector('select');
    if (!domain || !name || !color) continue; // 空状态占位行

    const rawDomain = domain.value.trim();
    const rawName = name.value.trim();
    if (!rawDomain && !rawName) continue; // 整行空白：忽略

    const rule = sanitizeRule({ domain: rawDomain, groupName: rawName, color: color.value });
    if (rule) {
      rules.push(rule);
    } else {
      invalid++;
    }
  }
  return { rules, invalid };
}

async function handleSave() {
  const { rules, invalid } = collectRules();
  const mode = currentMode();

  // 白名单模式下不完整行会阻止保存；全域模式下白名单不生效，直接忽略这些行
  if (invalid > 0 && mode === MODE_WHITELIST) {
    setStatus(`有 ${invalid} 条白名单填写不完整（域名与分组名都不能为空），未保存。`, 'err');
    return;
  }

  els.saveBtn.disabled = true;
  try {
    await saveConfig({
      mode,
      distinguishSubdomain: els.distinguish.checked,
      idleSuspend: els.idleSuspend.checked,
      idleMinutes: Number(els.idleMinutes.value),
      mergeWindows: els.mergeWindows.checked,
      whitelist: rules
    });
    const modeText = mode === MODE_WHITELIST ? '白名单模式' : '全域域名自动分组';
    const dropped = invalid > 0 ? `已忽略 ${invalid} 条不完整的白名单。` : '';
    setStatus(`已保存：${modeText}，白名单 ${rules.length} 条。${dropped}`, 'ok');
  } catch (err) {
    setStatus('保存失败：' + (err && err.message ? err.message : err), 'err');
  } finally {
    els.saveBtn.disabled = false;
  }
}

async function handleTidy() {
  els.tidyBtn.disabled = true;
  setStatus('正在整理当前窗口…');
  try {
    const win = await chrome.windows.getCurrent();
    const res = await chrome.runtime.sendMessage({ type: 'tidy-window', windowId: win.id });
    if (!res || !res.ok) {
      setStatus('整理失败：' + (res && res.error ? res.error : '未知错误'), 'err');
      return;
    }
    const s = res.summary;
    if (s.windowType !== 'normal') {
      setStatus('当前不是普通主窗口，已跳过。', 'err');
      return;
    }
    setStatus(
      `整理完成：扫描 ${s.scanned} 个标签，分组 ${s.grouped} 个，未命中 ${s.unmatched} 个，跳过 ${s.skipped} 个。`,
      'ok'
    );
  } catch (err) {
    setStatus('整理失败：' + (err && err.message ? err.message : err), 'err');
  } finally {
    els.tidyBtn.disabled = false;
  }
}

async function handleMerge() {
  els.mergeBtn.disabled = true;
  setStatus('正在合并同域名标签…');
  try {
    const win = await chrome.windows.getCurrent();
    const res = await chrome.runtime.sendMessage({ type: 'merge-windows', windowId: win.id });
    if (!res || !res.ok) {
      setStatus('合并失败：' + (res && res.error ? res.error : '未知错误'), 'err');
      return;
    }
    const s = res.summary;
    if (s.windowType !== 'normal') {
      setStatus('当前不是普通主窗口，已跳过。', 'err');
      return;
    }
    if (s.otherWindows === 0) {
      setStatus('没有其他普通窗口，无需合并。');
      return;
    }
    setStatus(`合并完成：移动 ${s.moved} 个标签，跳过 ${s.skipped} 个（来自 ${s.otherWindows} 个窗口）。`, 'ok');
  } catch (err) {
    setStatus('合并失败：' + (err && err.message ? err.message : err), 'err');
  } finally {
    els.mergeBtn.disabled = !els.mergeWindows.checked;
  }
}

async function init() {
  const config = await loadConfig();

  for (const radio of els.modeRadios) {
    radio.checked = radio.value === config.mode;
    radio.addEventListener('change', refreshModeUI);
  }
  els.distinguish.checked = config.distinguishSubdomain;
  els.distinguish.addEventListener('change', refreshModeUI);
  els.idleSuspend.checked = config.idleSuspend;
  els.idleMinutes.value = String(config.idleMinutes);
  els.mergeWindows.checked = config.mergeWindows;
  els.idleSuspend.addEventListener('change', refreshModeUI);
  els.mergeWindows.addEventListener('change', refreshModeUI);

  renderRules(config.whitelist);
  refreshModeUI();

  els.addRuleBtn.addEventListener('click', () => {
    addRuleRow(null).querySelector('.rule-domain').focus();
  });
  els.saveBtn.addEventListener('click', handleSave);
  els.tidyBtn.addEventListener('click', handleTidy);
  els.mergeBtn.addEventListener('click', handleMerge);
}

init().catch((err) => {
  setStatus('初始化失败：' + (err && err.message ? err.message : err), 'err');
});
