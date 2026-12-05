// 内存版 chrome API 模拟层：只实现本扩展用到的部分，用于离线复现/回归测试。
// 用法：node tools/repro.mjs

const NO_GROUP = -1;

function clone(tab) {
  return { ...tab };
}

export function installMock({ mode = 'whitelist', whitelist = [], distinguishSubdomain = false } = {}) {
  const state = {
    tabs: new Map(),
    groups: new Map(),
    windows: new Map([[1, { id: 1, type: 'normal' }]]),
    nextTabId: 1,
    nextGroupId: 100,
    localStorage: {},
    sessionStorage: {},
    listeners: {
      tabCreated: [],
      tabUpdated: [],
      tabActivated: [],
      tabRemoved: [],
      storageChanged: [],
      alarm: [],
      startup: [],
      installed: [],
      message: []
    },
    alarms: new Map()
  };

  function emitTabUpdated(tabId, changeInfo) {
    const tab = state.tabs.get(tabId);
    if (!tab) return;
    for (const fn of state.listeners.tabUpdated) fn(tabId, changeInfo, clone(tab));
  }

  function dropEmptyGroups() {
    for (const [id, g] of state.groups) {
      const has = [...state.tabs.values()].some((t) => t.groupId === id);
      if (!has) state.groups.delete(id);
    }
  }

  const chrome = {
    runtime: {
      onStartup: { addListener: (fn) => state.listeners.startup.push(fn) },
      onInstalled: { addListener: (fn) => state.listeners.installed.push(fn) },
      onMessage: { addListener: (fn) => state.listeners.message.push(fn) },
      lastError: null,
      sendMessage: async () => undefined
    },
    tabs: {
      onCreated: { addListener: (fn) => state.listeners.tabCreated.push(fn) },
      onUpdated: { addListener: (fn) => state.listeners.tabUpdated.push(fn) },
      onActivated: { addListener: (fn) => state.listeners.tabActivated.push(fn) },
      onRemoved: { addListener: (fn) => state.listeners.tabRemoved.push(fn) },
      async get(tabId) {
        const tab = state.tabs.get(tabId);
        if (!tab) throw new Error('No tab with id: ' + tabId);
        return clone(tab);
      },
      async query(info = {}) {
        let list = [...state.tabs.values()];
        if (info.windowId !== undefined) list = list.filter((t) => t.windowId === info.windowId);
        return list.map(clone);
      },
      async group({ tabIds, groupId }) {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        let gid = groupId;
        let created = false;
        if (gid === undefined) {
          gid = state.nextGroupId++;
          const first = state.tabs.get(ids[0]);
          state.groups.set(gid, { id: gid, windowId: first.windowId, title: '', color: 'grey', collapsed: false });
          created = true;
        } else if (!state.groups.has(gid)) {
          throw new Error('No group with id: ' + gid);
        }
        for (const id of ids) {
          const tab = state.tabs.get(id);
          if (!tab) continue;
          tab.groupId = gid;
          emitTabUpdated(id, { groupId: gid });
        }
        return created ? gid : gid;
      },
      async ungroup(tabIds) {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        for (const id of ids) {
          const tab = state.tabs.get(id);
          if (!tab) continue;
          tab.groupId = NO_GROUP;
          emitTabUpdated(id, { groupId: NO_GROUP });
        }
        dropEmptyGroups();
      },
      async move(tabId, { windowId }) {
        const tab = state.tabs.get(tabId);
        if (!tab) throw new Error('No tab');
        tab.windowId = windowId;
        return clone(tab);
      },
      async discard(tabId) {
        const tab = state.tabs.get(tabId);
        if (!tab || tab.active || tab.pinned) return false;
        tab.discarded = true;
        return tab;
      }
    },
    tabGroups: {
      TAB_GROUP_ID_NONE: NO_GROUP,
      async query(info = {}) {
        let list = [...state.groups.values()];
        if (info.windowId !== undefined) list = list.filter((g) => g.windowId === info.windowId);
        return list.map((g) => ({ ...g }));
      },
      async get(groupId) {
        const g = state.groups.get(groupId);
        if (!g) throw new Error('No group with id: ' + groupId);
        return { ...g };
      },
      async update(groupId, props) {
        const g = state.groups.get(groupId);
        if (!g) throw new Error('No group with id: ' + groupId);
        Object.assign(g, props);
        return { ...g };
      }
    },
    windows: {
      async get(windowId) {
        const w = state.windows.get(windowId);
        if (!w) throw new Error('No window');
        return { ...w };
      },
      async getAll() {
        return [...state.windows.values()].map((w) => ({
          ...w,
          tabs: [...state.tabs.values()]
            .filter((t) => t.windowId === w.id)
            .map(clone)
        }));
      },
      async getCurrent() {
        return { id: 1, type: 'normal' };
      }
    },
    storage: {
      local: {
        async get(key) {
          if (typeof key === 'string') return key in state.localStorage ? { [key]: state.localStorage[key] } : {};
          return { ...state.localStorage };
        },
        async set(obj) {
          const changes = {};
          for (const [k, v] of Object.entries(obj)) {
            changes[k] = { oldValue: state.localStorage[k], newValue: v };
            state.localStorage[k] = v;
          }
          for (const fn of state.listeners.storageChanged) fn(changes, 'local');
        }
      },
      session: {
        async get(key) {
          if (typeof key === 'string') return key in state.sessionStorage ? { [key]: state.sessionStorage[key] } : {};
          return { ...state.sessionStorage };
        },
        async set(obj) {
          Object.assign(state.sessionStorage, obj);
        }
      },
      onChanged: { addListener: (fn) => state.listeners.storageChanged.push(fn) }
    },
    alarms: {
      create(name, info) {
        state.alarms.set(name, info);
      },
      async clear(name) {
        state.alarms.delete(name);
      },
      onAlarm: { addListener: (fn) => state.listeners.alarm.push(fn) }
    }
  };

  /* ---- 用户行为模拟 ---- */
  function newTab(url, { openerTabId, windowId = 1, active = false, inheritGroup = true } = {}) {
    const id = state.nextTabId++;
    let groupId = NO_GROUP;
    if (inheritGroup && openerTabId) {
      const opener = state.tabs.get(openerTabId);
      if (opener && opener.groupId !== NO_GROUP) groupId = opener.groupId;
    }
    const tab = { id, url, pendingUrl: undefined, pinned: false, groupId, windowId, openerTabId, active };
    state.tabs.set(id, tab);
    for (const fn of state.listeners.tabCreated) fn(clone(tab));
    return id;
  }

  function navigate(tabId, url) {
    const tab = state.tabs.get(tabId);
    if (!tab) return;
    tab.url = url;
    emitTabUpdated(tabId, { url, status: 'loading' });
    emitTabUpdated(tabId, { status: 'complete' });
  }

  /* 模拟「浏览器启动时恢复会话」：直接落到某个已有分组里，不触发任何事件 */
  function addRestoredTab(title, url, { windowId = 1, color = 'blue' } = {}) {
    let gid = -1;
    for (const g of state.groups.values()) {
      if (g.title === title && g.windowId === windowId) gid = g.id;
    }
    if (gid === -1) {
      gid = state.nextGroupId++;
      state.groups.set(gid, { id: gid, windowId, title, color, collapsed: false });
    }
    const id = state.nextTabId++;
    state.tabs.set(id, {
      id,
      url,
      pendingUrl: undefined,
      pinned: false,
      groupId: gid,
      windowId,
      openerTabId: undefined,
      active: false
    });
    return id;
  }

  /* 模拟「分组继承晚于 onCreated 落地」 */
  function inheritLater(tabId, afterMs = 120) {
    const tab = state.tabs.get(tabId);
    const opener = tab ? state.tabs.get(tab.openerTabId) : null;
    setTimeout(() => {
      if (!tab || !opener || opener.groupId === -1) return;
      tab.groupId = opener.groupId;
      emitTabUpdated(tabId, { groupId: opener.groupId });
    }, afterMs);
  }

  /* 手动把标签塞进某个已有分组（模拟用户操作） */
  async function userGroup(tabId, title) {
    const tab = state.tabs.get(tabId);
    const gid = await chrome.tabs.group({ tabIds: [tabId] });
    await chrome.tabGroups.update(gid, { title, color: 'grey' });
    tab.groupId = gid;
    return gid;
  }

  /* 向 Service Worker 发消息（直接调用已注册的 onMessage 监听器） */  function send(message) {
    return new Promise((resolve) => {
      let done = false;
      const respond = (v) => {
        if (!done) {
          done = true;
          resolve(v);
        }
      };
      for (const fn of state.listeners.message) fn(message, {}, respond);
      setTimeout(() => respond(undefined), 3000);
    });
  }

  function activate(tabId) {
    for (const t of state.tabs.values()) t.active = t.id === tabId;
    for (const fn of state.listeners.tabActivated) fn({ tabId });
  }

  function groupOf(tabId) {
    const tab = state.tabs.get(tabId);
    return tab ? tab.groupId : undefined;
  }

  function groupTitle(groupId) {
    const g = state.groups.get(groupId);
    return g ? g.title : null;
  }

  function report(tabId) {
    const gid = groupOf(tabId);
    return { tabId, groupId: gid, groupTitle: gid === NO_GROUP ? null : groupTitle(gid) };
  }

  /* 触发定时器（模拟 chrome.alarms 到点） */
  function fireAlarm(name) {
    for (const fn of state.listeners.alarm) fn({ name });
  }

  /* 让串行队列 / 异步链跑完 */
  const flush = (ms = 80) => new Promise((r) => setTimeout(r, ms));

  return {
    chrome,
    state,
    newTab,
    navigate,
    activate,
    addRestoredTab,
    inheritLater,
    userGroup,
    send,
    fireAlarm,
    groupOf,
    groupTitle,
    report,
    flush,
    NO_GROUP
  };
}

export async function bootBackground(mock, tag = String(Date.now())) {
  globalThis.chrome = mock.chrome;
  const url = new URL('../background.js', import.meta.url);
  url.search = '?v=' + tag;
  await import(url.href);
}

export async function bootGrouper(mock, tag = String(Date.now())) {
  globalThis.chrome = mock.chrome;
  const url = new URL('../lib/grouper.js', import.meta.url);
  url.search = '?v=' + tag;
  return import(url.href);
}
