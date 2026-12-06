// 分组核心逻辑：只做「把某个标签放进/新建某个命名分组」，不改已有分组的名称与颜色。
import { loadConfig, MODE_WHITELIST, GROUP_COLORS } from './config.js';
import {
  getGroupableHostname,
  getDomainGroupKey,
  matchWhitelist
} from './domain.js';

const NO_GROUP = chrome.tabGroups.TAB_GROUP_ID_NONE;

let queueTail = Promise.resolve();
function enqueue(task) {
  const run = queueTail.then(task, task);
  queueTail = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

export function colorForDomain(name) {
  let hash = 0;
  const s = String(name || '');
  for (let i = 0; i < s.length; i++) {
    hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
  }
  return GROUP_COLORS[hash % GROUP_COLORS.length];
}

export async function isNormalWindow(windowId) {
  try {
    const win = await chrome.windows.get(windowId);
    return !!win && win.type === 'normal';
  } catch {
    return false;
  }
}

export function resolveTarget(hostname, config) {
  if (!hostname) return null;

  if (config.mode === MODE_WHITELIST) {
    const hit = matchWhitelist(hostname, config.whitelist, config.distinguishSubdomain);
    if (!hit) return null; // 未命中白名单：完全不操作
    return { title: hit.groupName, color: hit.color, autoColor: false };
  }

  // 全域域名模式
  const key = getDomainGroupKey(hostname, config.distinguishSubdomain);
  if (!key) return null;
  return { title: key, color: colorForDomain(key), autoColor: true };
}

export function pickUnusedColor(preferred, usedColors) {
  const start = GROUP_COLORS.indexOf(preferred);
  const from = start >= 0 ? start : 0;
  for (let i = 0; i < GROUP_COLORS.length; i++) {
    const candidate = GROUP_COLORS[(from + i) % GROUP_COLORS.length];
    if (!usedColors.has(candidate)) return candidate;
  }
  return preferred;
}

async function applyGroupProps(groupId, title, color) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await chrome.tabGroups.update(groupId, { title, color });
      const group = await chrome.tabGroups.get(groupId);
      if (group && group.title === title && group.color === color) return true;
    } catch (err) {
      console.warn('[tab-auto-grouper] 写入分组属性失败：', groupId, err);
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  console.warn('[tab-auto-grouper] 分组属性未能写入：', groupId, title, color);
  return false;
}

/* Chromium 在 group()/ungroup() 时会重排标签：从分组里摘出的标签可能被丢到「分组起点」，
   也就是视觉上的分组左边。我们统一把标签摆到目标分组的最右端，保证新标签始终出现在组右侧。 */
async function alignToGroupEnd(tabId, groupId) {
  if (groupId === undefined || groupId === NO_GROUP) return;
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return; // 标签已关闭
  }
  let members = [];
  try {
    members = await chrome.tabs.query({ groupId });
  } catch {
    return;
  }
  const others = members.filter((t) => t.id !== tabId && t.windowId === tab.windowId);
  if (!others.length) return; // 组里没有别的标签：位置本就无需调整

  const lastIndex = Math.max(...others.map((t) => t.index));
  const target = lastIndex + 1;
  if (tab.index === target) return;
  try {
    await chrome.tabs.move(tabId, { windowId: tab.windowId, index: target });
  } catch (err) {
    console.warn('[tab-auto-grouper] 调整标签位置失败：', tabId, err);
  }
}

/* 新建分组时，Chromium 会先把标签从原分组摘出（可能落到原组起点）。把标签摆回它原来的位置，
   这样新分组就长在原分组右侧，而不是左侧。 */
async function restoreIndex(tabId, index) {
  if (typeof index !== 'number') return;
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return;
  }
  if (tab.index === index) return;
  try {
    await chrome.tabs.move(tabId, { windowId: tab.windowId, index });
  } catch (err) {
    console.warn('[tab-auto-grouper] 复位标签位置失败：', tabId, err);
  }
}

async function joinOrCreateGroup(tab, target) {
  const startIndex = typeof tab.index === 'number' ? tab.index : undefined;
  const groups = await chrome.tabGroups.query({ windowId: tab.windowId });
  const existing = groups.find((g) => (g.title || '') === target.title);

  if (existing) {
    if (tab.groupId === existing.id) {
      return { groupId: existing.id, created: false, moved: false };
    }
    await chrome.tabs.group({ tabIds: [tab.id], groupId: existing.id });
    await alignToGroupEnd(tab.id, existing.id);
    return { groupId: existing.id, created: false, moved: true };
  }

  // 新建分组：全域模式下避开本窗口已占用的颜色，避免相邻分组撞色
  let color = target.color;
  if (target.autoColor) {
    const used = new Set(groups.map((g) => g.color).filter(Boolean));
    color = pickUnusedColor(target.color, used);
  }

  const groupId = await chrome.tabs.group({ tabIds: [tab.id] });
  await applyGroupProps(groupId, target.title, color);
  await restoreIndex(tab.id, startIndex);
  return { groupId, created: true, moved: true };
}

function isEligible(tab, allowGrouped) {
  if (!tab || typeof tab.id !== 'number') return false;
  if (tab.pinned) return false; // 固定标签一律跳过
  if (!allowGrouped && tab.groupId !== undefined && tab.groupId !== NO_GROUP) return false;
  return true;
}

async function fetchTab(tabOrId) {
  if (typeof tabOrId !== 'number') return tabOrId;
  try {
    return await chrome.tabs.get(tabOrId);
  } catch {
    return null; // 标签已关闭
  }
}

function toResult(target, hostname, result) {
  const action = result.created ? 'created' : result.moved ? 'joined' : 'unchanged';
  return { action, title: target.title, groupId: result.groupId, hostname };
}

export function groupTab(tabOrId, config) {
  return enqueue(async () => {
    const tab = await fetchTab(tabOrId);
    if (!tab || !isEligible(tab, true)) return { action: 'skipped' };

    const hostname = getGroupableHostname(tab.url || tab.pendingUrl || '');
    if (!hostname) return { action: 'skipped' }; // about:blank / chrome:// / edge:// 等

    const target = resolveTarget(hostname, config);
    if (!target) return { action: 'unmatched', hostname };

    if (!(await isNormalWindow(tab.windowId))) return { action: 'skipped' };

    return toResult(target, hostname, await joinOrCreateGroup(tab, target));
  });
}

export function regroupTab(tabOrId, config) {
  return enqueue(async () => {
    const tab = await fetchTab(tabOrId);
    if (!tab || tab.pinned) return { action: 'skipped' };

    const hostname = getGroupableHostname(tab.url || tab.pendingUrl || '');
    if (!hostname) return { action: 'skipped' };

    const target = resolveTarget(hostname, config);
    if (!target) return { action: 'unmatched', hostname };

    if (!(await isNormalWindow(tab.windowId))) return { action: 'skipped' };

    return toResult(target, hostname, await joinOrCreateGroup(tab, target));
  });
}

/* 把标签移出所在分组（只移标签，不动分组的名称与颜色）。
   白名单模式「未命中」时用它恢复「不分组」状态。 */
export function ungroupTab(tabOrId) {
  return enqueue(async () => {
    const tab = await fetchTab(tabOrId);
    if (!tab || typeof tab.id !== 'number' || tab.pinned) return { action: 'skipped' };
    if (tab.groupId === undefined || tab.groupId === NO_GROUP) return { action: 'unchanged' };
    const fromGroup = tab.groupId;
    try {
      await chrome.tabs.ungroup([tab.id]);
      await alignToGroupEnd(tab.id, fromGroup); // 否则会被 Chromium 丢到分组左边
      return { action: 'ungrouped' };
    } catch (err) {
      console.warn('[tab-auto-grouper] 移出分组失败：', tab.id, err);
      return { action: 'skipped' };
    }
  });
}

export function tidyWindow(windowId) {
  return enqueue(async () => {
    const config = await loadConfig();
    const summary = {
      scanned: 0,
      grouped: 0,
      unmatched: 0,
      skipped: 0,
      windowType: 'normal',
      managed: []
    };

    if (!(await isNormalWindow(windowId))) {
      summary.windowType = 'other';
      return summary;
    }

    const tabs = await chrome.tabs.query({ windowId });
    summary.scanned = tabs.length;

    for (const tab of tabs) {
      if (!isEligible(tab, false)) {
        summary.skipped++;
        continue;
      }
      const hostname = getGroupableHostname(tab.url || tab.pendingUrl || '');
      if (!hostname) {
        summary.skipped++;
        continue;
      }
      const target = resolveTarget(hostname, config);
      if (!target) {
        summary.unmatched++;
        continue;
      }
      try {
        const result = await joinOrCreateGroup(tab, target);
        summary.grouped++;
        summary.managed.push({ tabId: tab.id, groupId: result.groupId, hostname });
      } catch (err) {
        console.warn('[tab-auto-grouper] 整理标签失败：', tab.id, err);
        summary.skipped++;
      }
    }
    return summary;
  });
}

export function mergeWindowsByDomain(targetWindowId) {
  return enqueue(async () => {
    const config = await loadConfig();
    const summary = {
      windowType: 'normal',
      otherWindows: 0,
      moved: 0,
      skipped: 0,
      managed: []
    };

    if (!(await isNormalWindow(targetWindowId))) {
      summary.windowType = 'other';
      return summary;
    }

    const targetGroups = await chrome.tabGroups.query({ windowId: targetWindowId });
    const titleToGroupId = new Map();
    for (const g of targetGroups) {
      const title = g.title || '';
      if (title && !titleToGroupId.has(title)) titleToGroupId.set(title, g.id);
    }

    let windows = [];
    try {
      windows = await chrome.windows.getAll({ populate: true });
    } catch (err) {
      console.warn('[tab-auto-grouper] 读取窗口列表失败：', err);
      return summary;
    }

    for (const win of windows) {
      if (!win || win.id === targetWindowId) continue;
      if (win.type !== 'normal') continue; // 弹窗 / 小窗口不动
      summary.otherWindows++;

      for (const tab of win.tabs || []) {
        if (typeof tab.id !== 'number' || tab.pinned) {
          summary.skipped++;
          continue;
        }
        const hostname = getGroupableHostname(tab.url || tab.pendingUrl || '');
        if (!hostname) {
          summary.skipped++;
          continue;
        }
        const target = resolveTarget(hostname, config);
        const groupId = target ? titleToGroupId.get(target.title) : undefined;
        if (groupId === undefined) {
          summary.skipped++; // 当前窗口没有同名分组：不移动
          continue;
        }
        try {
          await chrome.tabs.move(tab.id, { windowId: targetWindowId, index: -1 });
          await chrome.tabs.group({ tabIds: [tab.id], groupId });
          await alignToGroupEnd(tab.id, groupId);
          summary.moved++;
          summary.managed.push({ tabId: tab.id, groupId, hostname });
        } catch (err) {
          console.warn('[tab-auto-grouper] 合并标签失败：', tab.id, err);
          summary.skipped++;
        }
      }
    }

    return summary;
  });
}
