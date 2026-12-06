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

/* ---------- 位置校正 ----------
   Chromium 的 RemoveFromGroupImpl 会把「单个被摘出的标签」归到 left_of_group，
   移到 first_tab_index（分组起点，视觉上的左侧）。扩展无权决定这个位置，只能事后补一次移动。

   而 chrome.tabs.move 会按目标位置重新推断归属（GetGroupToAssign）：
   目标落在某个分组区间内 -> 被并进该分组；目标在所有分组之外 -> 未分组。
   所以只往「确定不属于任何分组」的位置移动：
     · 首选：旧组最后一个标签之后（紧邻分组右侧）
     · 该位置已被下一个分组占用时，退到窗口末尾（末尾之后必然不属于任何分组）
   无论哪种，落地后再校验 groupId，归属不对就撤销。 */
async function groupSpans(windowId) {
  const spans = new Map();
  try {
    const groups = await chrome.tabGroups.query({ windowId });
    for (const g of groups) {
      const tabs = await chrome.tabs.query({ groupId: g.id });
      const idx = tabs.filter((t) => t.windowId === windowId).map((t) => t.index);
      if (idx.length) spans.set(g.id, { first: Math.min(...idx), last: Math.max(...idx) });
    }
  } catch (err) {
    console.warn('[tab-auto-grouper] 读取分组区间失败：', err);
  }
  return spans;
}

async function groupEdge(groupId, excludeTabId) {
  try {
    const tabs = await chrome.tabs.query({ groupId });
    const idx = tabs.filter((t) => t.id !== excludeTabId).map((t) => t.index);
    return idx.length ? Math.max(...idx) + 1 : undefined;
  } catch {
    return undefined;
  }
}

async function indexInAnyGroup(windowId, index) {
  const spans = await groupSpans(windowId);
  for (const span of spans.values()) {
    if (index >= span.first && index <= span.last) return true;
  }
  return false;
}

/* 把「已经不在分组里」的标签插到原分组右侧（紧邻，插在原组与下一个分组之间）。
   Chrome 有可能把「插到分组边界」当成加入下一个分组：那就把它从那个组里摘出来，
   摘出动作会把它放回那个组的起点 —— 正好就是边界位置。 */
async function placeAfterGroup(tabId, fromGroupId) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return false;
  }
  if (tab.pinned) return false;

  const edge = await groupEdge(fromGroupId, tabId);
  if (edge === undefined) return false; // 原组已经没了：位置本来就在原处

  let count = 0;
  try {
    count = (await chrome.tabs.query({ windowId: tab.windowId })).length;
  } catch {
    count = 0;
  }
  const lastIndex = Math.max(0, count - 1);
  // edge 是在「标签还在原位置」时算出来的；移动会先把它自身抽走，目标索引要相应减 1
  const adjusted = tab.index < edge ? edge - 1 : edge;
  const target = Math.min(Math.max(0, adjusted), lastIndex);

  if (tab.index !== target) {
    try {
      await chrome.tabs.move(tabId, { windowId: tab.windowId, index: target });
    } catch (err) {
      console.warn('[tab-auto-grouper] 调整标签位置失败：', tabId, err);
      return false;
    }
  }

  let after;
  try {
    after = await chrome.tabs.get(tabId);
  } catch {
    return false;
  }

  // 边界插入被当成「加入下一个分组」-> 摘出来，落点就是边界
  if (after.groupId !== NO_GROUP) {
    try {
      await chrome.tabs.ungroup([tabId]);
      after = await chrome.tabs.get(tabId);
    } catch (err) {
      console.warn('[tab-auto-grouper] 边界位置被并组，摘出失败：', tabId, err);
    }
  }

  if (after && after.groupId === NO_GROUP && after.index === target) return true;

  // 仍然不理想：退到窗口末尾（末尾之后一定不属于任何分组）
  try {
    await chrome.tabs.move(tabId, { windowId: after.windowId, index: lastIndex });
    after = await chrome.tabs.get(tabId);
  } catch (err) {
    console.warn('[tab-auto-grouper] 退到窗口末尾失败：', tabId, err);
  }
  if (after && after.groupId !== NO_GROUP) {
    try {
      await chrome.tabs.ungroup([tabId]);
    } catch {
      /* ignore */
    }
    console.warn('[tab-auto-grouper] 落位后仍被并组，已强制摘出：', tabId);
  }
  return !!(after && after.groupId === NO_GROUP);
}

async function joinOrCreateGroup(tab, target) {
  const groups = await chrome.tabGroups.query({ windowId: tab.windowId });
  const existing = groups.find((g) => (g.title || '') === target.title);

  if (existing) {
    if (tab.groupId === existing.id) {
      return { groupId: existing.id, created: false, moved: false };
    }
    await chrome.tabs.group({ tabIds: [tab.id], groupId: existing.id });
    return { groupId: existing.id, created: false, moved: true };
  }

  // 新建分组：全域模式下避开本窗口已占用的颜色，避免相邻分组撞色
  let color = target.color;
  if (target.autoColor) {
    const used = new Set(groups.map((g) => g.color).filter(Boolean));
    color = pickUnusedColor(target.color, used);
  }

  const fromGroup = tab.groupId;
  const groupId = await chrome.tabs.group({ tabIds: [tab.id] });
  await applyGroupProps(groupId, target.title, color);
  if (fromGroup !== undefined && fromGroup !== NO_GROUP) {
    const edge = await groupEdge(fromGroup, tab.id);
    if (edge !== undefined) {
      // 新组自身在 edge 之前时，整组抽走会让目标索引前移
      let groupFirst = edge;
      try {
        const members = await chrome.tabs.query({ groupId });
        if (members.length) groupFirst = Math.min(...members.map((t) => t.index));
      } catch {
        /* ignore */
      }
      const target = groupFirst < edge ? edge - 1 : edge;
      try {
        await chrome.tabGroups.move(groupId, { windowId: tab.windowId, index: target });
      } catch (err) {
        console.warn('[tab-auto-grouper] 移动分组失败：', groupId, err);
      }
    }
  }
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
      await placeAfterGroup(tab.id, fromGroup);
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
