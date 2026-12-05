// 闲置休眠：把「分组内」长时间未访问的标签 discard（释放内存），点回时浏览器自动重新加载。
// 默认关闭；固定标签、正在发声的标签、当前活动标签、未分组的标签一律不休眠。
import { loadConfig } from './config.js';

const NO_GROUP = chrome.tabGroups.TAB_GROUP_ID_NONE;

export async function suspendIdleTabs(lastActive, now = Date.now()) {
  const config = await loadConfig();
  const summary = { suspended: 0, skipped: 0, enabled: !!config.idleSuspend };
  if (!config.idleSuspend) return summary;

  const threshold = Math.max(1, Number(config.idleMinutes) || 30) * 60 * 1000;

  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch (err) {
    console.warn('[tab-auto-grouper] 休眠扫描失败：', err);
    return summary;
  }

  const getLast = (tabId) => {
    if (lastActive instanceof Map) return lastActive.get(tabId);
    return lastActive ? lastActive[tabId] : undefined;
  };

  for (const tab of tabs) {
    if (typeof tab.id !== 'number') {
      summary.skipped++;
      continue;
    }
    if (tab.pinned || tab.active || tab.discarded || tab.audible) {
      summary.skipped++;
      continue;
    }
    if (tab.groupId === undefined || tab.groupId === NO_GROUP) {
      summary.skipped++; // 只休眠分组内的标签
      continue;
    }

    // 优先用浏览器提供的 lastAccessed（Chrome 121+），否则用扩展自己记录的时间
    const own = getLast(tab.id);
    const last = Math.max(Number(own) || 0, Number(tab.lastAccessed) || 0);
    if (!last || now - last < threshold) {
      summary.skipped++;
      continue;
    }

    try {
      const result = await chrome.tabs.discard(tab.id);
      if (result) summary.suspended++;
      else summary.skipped++; // 浏览器拒绝（例如标签正在加载）
    } catch (err) {
      console.warn('[tab-auto-grouper] 休眠标签失败：', tab.id, err);
      summary.skipped++;
    }
  }

  return summary;
}
