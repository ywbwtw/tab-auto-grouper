// Service Worker：新标签立即归组 + 托管标签跨域名重新归类 + 定时策略对账。
import { loadConfig, MODE_WHITELIST } from './lib/config.js';
import { groupTab, regroupTab, ungroupTab, resolveTarget, tidyWindow, mergeWindowsByDomain } from './lib/grouper.js';
import { getGroupableHostname, getDomainGroupKey } from './lib/domain.js';
import { suspendIdleTabs } from './lib/suspend.js';

const SUSPEND_ALARM = 'idle-suspend-check';
const SWEEP_ALARM = 'missed-tab-sweep';
const K_MANAGED = 'managedTabs'; // tabId -> { hostname, groupId }；groupId = -1 表示「托管但未分组」
const K_SEEN = 'seenTabs'; // tabId -> 1
const K_ACTIVE = 'lastActiveTabs'; // tabId -> 时间戳

const NO_GROUP_ID = chrome.tabGroups.TAB_GROUP_ID_NONE;

const pendingTabs = new Set(); // 还没拿到 http(s) 地址的标签
const movingTabs = new Set(); // 正被本扩展移动/移出的标签

let configCache = null;

async function getConfig() {
  if (!configCache) configCache = await loadConfig();
  return configCache;
}

/* session 表：内存 Map + 写穿 */
const tables = {};

function table(key, validate) {
  if (!tables[key]) tables[key] = { map: null, validate };
  const t = tables[key];
  return {
    sync: () => t.map,
    async get() {
      if (t.map) return t.map;
      t.map = new Map();
      try {
        const data = await chrome.storage.session.get(key);
        for (const [id, value] of Object.entries((data && data[key]) || {})) {
          if (t.validate(value)) t.map.set(Number(id), value);
        }
      } catch (err) {
        console.warn('[tab-auto-grouper] 读取失败：', key, err);
      }
      return t.map;
    },
    async save() {
      if (!t.map) return;
      try {
        const obj = {};
        for (const [id, value] of t.map) obj[id] = value;
        await chrome.storage.session.set({ [key]: obj });
      } catch (err) {
        console.warn('[tab-auto-grouper] 保存失败：', key, err);
      }
    }
  };
}

const managed = table(K_MANAGED, (v) => v && typeof v.groupId === 'number');
const seen = table(K_SEEN, () => true);
const lastActive = table(K_ACTIVE, (v) => Number.isFinite(Number(v)));

async function setManaged(tabId, entry) {
  (await managed.get()).set(tabId, entry);
  await managed.save();
}

async function dropManaged(tabId) {
  const map = await managed.get();
  if (map.delete(tabId)) await managed.save();
}

async function markSeen(tabId) {
  const map = await seen.get();
  if (map.has(tabId)) return false;
  map.set(tabId, 1);
  await seen.save();
  return true;
}

function isGrouped(tab) {
  return tab.groupId !== undefined && tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE;
}

/* 新标签：立即归组。source != 'created' 时只处理未分组的标签，不动已有分组 */
async function handleNewTab(tabId, tab, source) {
  let t = tab;
  if (!t) {
    try {
      t = await chrome.tabs.get(tabId);
    } catch {
      await markSeen(tabId);
      return;
    }
  }
  if (t.pinned || (source !== 'created' && isGrouped(t))) {
    await markSeen(tabId);
    return;
  }
  if (!(await markSeen(tabId))) return;

  pendingTabs.add(tabId);
  processPending(tabId, t, source);
}

async function processPending(tabId, known, source) {
  if (!pendingTabs.has(tabId)) return;

  let tab = known;
  if (!tab) {
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      pendingTabs.delete(tabId);
      return;
    }
  }

  if (!/^https?:/i.test(tab.url || tab.pendingUrl || '')) return; // 等后续导航

  pendingTabs.delete(tabId);
  try {
    const config = await getConfig();
    // 传 tabId 而不是事件里的 tab 快照：事件对象可能是几毫秒前的，标签可能已经跳走了
    const result = await groupTab(tabId, config);
    if (result && typeof result.groupId === 'number') {
      await setManaged(tabId, { hostname: result.hostname, groupId: result.groupId });
      return;
    }
    if (result && result.action === 'unmatched' && config.mode === MODE_WHITELIST) {
      // 白名单模式下这个域名不该被分组：如果它继承了上一个标签的分组，先摘出来
      const released = await releaseInheritedGroup(tabId, null);
      if (!released) await setManaged(tabId, { hostname: result.hostname, groupId: NO_GROUP_ID });
      if (source === 'created') {
        // 分组继承可能晚于 onCreated 落地（或浏览器没给 openerTabId）：补一次策略对账
        setTimeout(() => {
          getConfig()
            .then((c) => reconcileTab(tabId, c))
            .catch(() => {});
        }, 400);
      }
    }
  } catch (err) {
    console.warn('[tab-auto-grouper] 归组失败：', tabId, err);
  }
}

/* 白名单模式下「未命中」：把标签移出原分组，恢复到「不分组」。
   只处理本扩展托管的分组，用户自己建的分组绝不触碰。返回是否确实动过分组。 */
async function leaveManagerGroup(tabId, hostname, expectedGroupId) {
  if (expectedGroupId === NO_GROUP_ID || expectedGroupId === undefined) {
    await setManaged(tabId, { hostname, groupId: NO_GROUP_ID });
    return false;
  }

  // 动手前再确认一次：分组已经不是我们托管的那一个就不再干预
  let cur = null;
  try {
    cur = await chrome.tabs.get(tabId);
  } catch {
    return false;
  }
  if (!cur || cur.pinned) return false;
  if (typeof cur.groupId === 'number' && cur.groupId !== expectedGroupId) {
    await dropManaged(tabId);
    return false;
  }

  movingTabs.add(tabId);
  try {
    const res = await ungroupTab(tabId);
    const left = res.action === 'ungrouped' || res.action === 'unchanged';
    await setManaged(tabId, { hostname, groupId: left ? NO_GROUP_ID : expectedGroupId });
    return left && res.action === 'ungrouped';
  } finally {
    setTimeout(() => movingTabs.delete(tabId), 500); // 忽略自己移出引发的 groupId 事件
  }
}

/* 新标签从「托管标签」继承了分组，但自身域名未命中白名单：摘出该分组。 */
async function releaseInheritedGroup(tabId, tab) {
  let t = tab;
  if (!t) {
    try {
      t = await chrome.tabs.get(tabId);
    } catch {
      return false;
    }
  }
  if (!t || t.pinned) return false;

  const groupId = typeof t.groupId === 'number' ? t.groupId : NO_GROUP_ID;
  if (groupId === NO_GROUP_ID) return false;

  // 只有「分组来源是受本扩展托管的打开者」才认为这个分组是我们的
  const openerId = t.openerTabId;
  if (typeof openerId !== 'number') return false;
  const openerEntry = (await managed.get()).get(openerId);
  if (!openerEntry || openerEntry.groupId !== groupId) return false;

  const hostname = getGroupableHostname(t.url || t.pendingUrl || '');
  if (!hostname) return false;

  try {
    return await leaveManagerGroup(tabId, hostname, groupId);
  } catch (err) {
    console.warn('[tab-auto-grouper] 摘出继承分组失败：', tabId, err);
    return false;
  }
}

/* ---------- 策略对账 ----------
   不依赖事件是否精确送达：只要「标签此刻在某个组里」，就按当前策略判断它该不该在那里。
   只认组名符合本扩展命名规则的组（白名单模式 = 黑名单里的目标分组名；全域模式 = 主域名/hostname），
   用户自己命名的分组一律不碰。 */
function isOurGroupTitle(title, config) {
  const t = String(title == null ? '' : title).trim();
  if (!t) return false;
  if (config.mode === MODE_WHITELIST) return config.whitelist.some((rule) => rule.groupName === t);
  const lower = t.toLowerCase();
  if (!lower.includes('.')) return false; // 全域模式下组名就是域名，必须含点
  return getDomainGroupKey(lower, config.distinguishSubdomain) === lower;
}

/* 返回是否改动了标签（移动或移出分组） */
async function reconcileTab(tabOrId, config, groupCache) {
  let tab = tabOrId;
  if (typeof tabOrId === 'number') {
    try {
      tab = await chrome.tabs.get(tabOrId);
    } catch {
      return false;
    }
  }
  if (!tab || typeof tab.id !== 'number' || tab.pinned) return false;

  const groupId = typeof tab.groupId === 'number' ? tab.groupId : NO_GROUP_ID;
  if (groupId === NO_GROUP_ID) return false;

  const hostname = getGroupableHostname(tab.url || tab.pendingUrl || '');
  if (!hostname) return false; // chrome:// / about:blank 等不做判断

  let group = groupCache ? groupCache.get(groupId) : null;
  if (!group) {
    try {
      group = await chrome.tabGroups.get(groupId);
    } catch {
      return false;
    }
    if (groupCache) groupCache.set(groupId, group);
  }
  if (!isOurGroupTitle(group && group.title, config)) return false;

  const currentTitle = String((group && group.title) || '').trim();
  const target = resolveTarget(hostname, config);

  if (target && target.title === currentTitle) return false; // 位置正确
  if (!target) {
    if (config.mode !== MODE_WHITELIST) return false;
    return await leaveManagerGroup(tab.id, hostname, groupId); // 未命中白名单：出组
  }

  movingTabs.add(tab.id);
  try {
    const result = await regroupTab(tab.id, config);
    if (result && typeof result.groupId === 'number') {
      await setManaged(tab.id, { hostname: result.hostname, groupId: result.groupId });
      return result.action !== 'unchanged';
    }
    if (result && result.action === 'unmatched') {
      return await leaveManagerGroup(tab.id, hostname, groupId);
    }
    return false;
  } catch (err) {
    console.warn('[tab-auto-grouper] 对账失败：', tab.id, err);
    return false;
  } finally {
    setTimeout(() => movingTabs.delete(tab.id), 500);
  }
}

/* 导航后的对账：处理「托管表里没有、但仍躺在我们组里」的标签 */
async function reconcileAfterNavigation(tabId) {
  const config = await getConfig();
  await reconcileTab(tabId, config);
}

/* 托管标签换域名：重新归类 */
async function handleNavigation(tabId) {
  const fast = managed.sync();
  if (fast && !fast.has(tabId)) return;
  const entry = (await managed.get()).get(tabId);
  if (!entry) return;

  // 一律重新取一次：事件里的 tab 快照可能已经过期（url / groupId 都可能变）
  let current = null;
  try {
    current = await chrome.tabs.get(tabId);
  } catch {
    await dropManaged(tabId);
    return;
  }

  if (current.pinned || current.groupId !== entry.groupId) {
    await dropManaged(tabId); // 用户手动移动 / 解组 / 固定
    return;
  }

  const hostname = getGroupableHostname(current.url || current.pendingUrl || '');
  if (!hostname || hostname === entry.hostname) return;

  movingTabs.add(tabId);
  try {
    const config = await getConfig();
    const result = await regroupTab(tabId, config);
    if (result && typeof result.groupId === 'number') {
      await setManaged(tabId, { hostname: result.hostname, groupId: result.groupId });
    } else if (result && result.action === 'unmatched') {
      if (config.mode === MODE_WHITELIST) {
        // 白名单模式：新域名没命中任何规则 -> 不该留在任何分组里，摘出去
        await leaveManagerGroup(tabId, result.hostname || hostname, entry.groupId);
      } else {
        await setManaged(tabId, { hostname, groupId: entry.groupId });
      }
    }
  } catch (err) {
    console.warn('[tab-auto-grouper] 重新归类失败：', tabId, err);
  } finally {
    setTimeout(() => movingTabs.delete(tabId), 500); // 忽略自己移动引发的 groupId 事件
  }
}

async function handleGroupChange(tabId, groupId) {
  if (movingTabs.has(tabId)) return;
  const entry = (await managed.get()).get(tabId);
  if (entry && groupId !== entry.groupId) await dropManaged(tabId);
}

/* 定时任务 */
async function syncSuspendAlarm() {
  try {
    const config = await getConfig();
    if (config.idleSuspend) chrome.alarms.create(SUSPEND_ALARM, { periodInMinutes: 1, delayInMinutes: 1 });
    else await chrome.alarms.clear(SUSPEND_ALARM);
  } catch (err) {
    console.warn('[tab-auto-grouper] 同步休眠定时器失败：', err);
  }
}

async function runSuspendCheck() {
  const map = await lastActive.get();
  try {
    await suspendIdleTabs(map);
  } catch (err) {
    console.warn('[tab-auto-grouper] 休眠检查失败：', err);
  }
  await lastActive.save();
}

/* 兜底：补上事件丢失的标签；顺带对账「人在我们组里、但按策略不该在」的标签
   （典型来源：浏览器重启恢复会话、继承分组时浏览器没给 opener、事件被 SW 回收吃掉） */
async function sweepMissedTabs() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch {
    return 0;
  }
  const map = await seen.get();
  const config = await getConfig();
  const groupCache = new Map();
  let found = 0;
  for (const tab of tabs) {
    if (typeof tab.id !== 'number' || tab.pinned) continue;

    if (isGrouped(tab)) {
      try {
        await reconcileTab(tab, config, groupCache);
      } catch {
        /* ignore */
      }
      continue;
    }

    if (map.has(tab.id)) continue;
    found++;
    await handleNewTab(tab.id, tab, 'sweep');
  }
  return found;
}

if (chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (!alarm) return;
    if (alarm.name === SUSPEND_ALARM) runSuspendCheck();
    if (alarm.name === SWEEP_ALARM) sweepMissedTabs();
  });
}

if (chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes || !changes.tabAutoGrouperConfig) return;
    configCache = null;
    syncSuspendAlarm();
  });
}

async function touchTab(tabId) {
  if (!(await getConfig()).idleSuspend) return;
  (await lastActive.get()).set(tabId, Date.now());
}

/* 事件监听（顶层同步注册） */
function startAlarms() {
  syncSuspendAlarm();
  try {
    chrome.alarms.create(SWEEP_ALARM, { periodInMinutes: 1, delayInMinutes: 1 });
  } catch {
    /* ignore */
  }
  // 冷启动时最早的一批事件可能丢失：1.5s / 4s 各补扫一次
  setTimeout(sweepMissedTabs, 1500);
  setTimeout(sweepMissedTabs, 4000);
}

chrome.runtime.onStartup.addListener(startAlarms);
chrome.runtime.onInstalled.addListener(startAlarms);

chrome.tabs.onCreated.addListener((tab) => {
  if (typeof tab.id !== 'number') return;
  handleNewTab(tab.id, tab, 'created');
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status === 'loading') touchTab(tabId);

  const map = seen.sync();
  if (!map || !map.has(tabId)) handleNewTab(tabId, tab, 'updated');

  if (pendingTabs.has(tabId) && (changeInfo.url || changeInfo.status === 'loading' || changeInfo.status === 'complete')) {
    processPending(tabId, tab);
  }
  if (changeInfo.url) {
    handleNavigation(tabId);
    reconcileAfterNavigation(tabId).catch(() => {});
  }
  if (changeInfo.groupId !== undefined) handleGroupChange(tabId, changeInfo.groupId);
});

if (chrome.tabs.onActivated) {
  chrome.tabs.onActivated.addListener(({ tabId }) => {
    touchTab(tabId);
    const map = seen.sync();
    if (!map || !map.has(tabId)) handleNewTab(tabId, null, 'activated');
  });
}

chrome.tabs.onRemoved.addListener((tabId) => {
  pendingTabs.delete(tabId);
  movingTabs.delete(tabId);
  dropManaged(tabId);
  seen.get().then((map) => {
    if (map.delete(tabId)) seen.save();
  });
  lastActive.get().then((map) => {
    map.delete(tabId);
  });
});

/* 面板消息 */
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;

  if (message.type === 'sweep-now') {
    sweepMissedTabs().then((found) => sendResponse({ ok: true, found }));
    return true;
  }

  const windowId = message.windowId;
  if (typeof windowId !== 'number') {
    sendResponse({ ok: false, error: '缺少 windowId' });
    return false;
  }

  if (message.type === 'tidy-window') {
    tidyWindow(windowId)
      .then(async (summary) => {
        for (const item of summary.managed || []) {
          await setManaged(item.tabId, { hostname: item.hostname, groupId: item.groupId });
        }
        sendResponse({ ok: true, summary });
      })
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
    return true;
  }

  if (message.type === 'merge-windows') {
    getConfig()
      .then((config) => {
        if (!config.mergeWindows) {
          sendResponse({ ok: false, error: '未开启「允许合并窗口」' });
          return null;
        }
        return mergeWindowsByDomain(windowId).then(async (summary) => {
          for (const item of summary.managed || []) {
            await setManaged(item.tabId, { hostname: item.hostname, groupId: item.groupId });
          }
          sendResponse({ ok: true, summary });
        });
      })
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
    return true;
  }

  return false;
});
