// 内存版 chrome API 模拟层：只实现本扩展用到的部分，用于离线复现/回归测试。
// 用法：node tools/repro.mjs

const NO_GROUP = -1;

function clone(tab) {
  return { ...tab };
}

/* 标签在窗口标签栏里的顺序（真实浏览器用 index 表示） */
function stripIndex(state, tabId) {
  const tab = state.tabs.get(tabId);
  if (!tab) return -1;
  const arr = state.strip.get(tab.windowId) || [];
  return arr.indexOf(tabId);
}

function reindex(state) {
  for (const [windowId, arr] of state.strip) {
    arr.forEach((id, i) => {
      const t = state.tabs.get(id);
      if (t) {
        t.index = i;
        t.windowId = windowId;
      }
    });
  }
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
    strip: new Map(), // windowId -> [tabId]，真实顺序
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
        return { ...clone(tab), index: stripIndex(state, tabId) };
      },
      async query(info = {}) {
        let list = [...state.tabs.values()];
        if (info.windowId !== undefined) list = list.filter((t) => t.windowId === info.windowId);
        if (info.groupId !== undefined) list = list.filter((t) => t.groupId === info.groupId);
        return list
          .map((t) => ({ ...clone(t), index: stripIndex(state, t.id) }))
          .sort((a, b) => a.index - b.index);
      },
      async group({ tabIds, groupId }) {
        const ids = (Array.isArray(tabIds) ? tabIds : [tabIds]).filter((id) => state.tabs.has(id));
        if (!ids.length) throw new Error('No tabs');
        ids.sort((a, b) => stripIndex(state, a) - stripIndex(state, b));
        const windowId = state.tabs.get(ids[0]).windowId;
        const arr = state.strip.get(windowId) || [];
        let gid = groupId;

        if (gid === undefined) {
          // 新建组：先按 Chromium 的 RemoveFromGroupImpl 把标签从旧组摘出（可能落到旧组起点）
          for (const id of ids) {
            const tab = state.tabs.get(id);
            const oldGid = tab.groupId;
            if (oldGid === NO_GROUP) continue;
            const members = [...state.tabs.values()].filter((t) => t.groupId === oldGid);
            if (members.length <= 1) continue;
            const remain = members.filter((t) => t.id !== id).map((t) => t.id)
              .sort((a, b) => stripIndex(state, a) - stripIndex(state, b));
            const firstIndex = stripIndex(state, remain[0]);
            const at = arr.indexOf(id);
            if (at >= 0) arr.splice(at, 1);
            arr.splice(firstIndex, 0, id);
            reindex(state);
          }
          gid = state.nextGroupId++;
          state.groups.set(gid, { id: gid, windowId, title: '', color: 'grey', collapsed: false });
        } else if (!state.groups.has(gid)) {
          throw new Error('No group with id: ' + gid);
        } else {
          // 加入已有组：chromium 的 add_to_end 行为 —— 追加到该组末尾
          const others = [...state.tabs.values()].filter((t) => t.groupId === gid && !ids.includes(t.id));
          for (const id of ids) {
            const at = arr.indexOf(id);
            if (at >= 0) arr.splice(at, 1);
          }
          let insertAt = arr.length;
          if (others.length) {
            const lastId = others.map((t) => t.id).sort((a, b) => stripIndex(state, a) - stripIndex(state, b)).pop();
            insertAt = arr.indexOf(lastId) + 1;
          }
          arr.splice(insertAt, 0, ...ids);
        }

        for (const id of ids) {
          const tab = state.tabs.get(id);
          if (!tab) continue;
          tab.groupId = gid;
          emitTabUpdated(id, { groupId: gid });
        }
        reindex(state);
        return gid;
      },
      async ungroup(tabIds) {
        const ids = (Array.isArray(tabIds) ? tabIds : [tabIds]).filter((id) => state.tabs.has(id));
        for (const id of ids) {
          const tab = state.tabs.get(id);
          const gid = tab.groupId;
          if (gid === NO_GROUP) continue;
          const members = [...state.tabs.values()].filter((t) => t.groupId === gid);
          tab.groupId = NO_GROUP;
          emitTabUpdated(id, { groupId: NO_GROUP });
          if (members.length <= 1) continue; // 组就地解散，位置不变

          // 复刻 Chromium RemoveFromGroupImpl：被移出的标签按视觉位置分区，
          // 左侧分区落到 first_tab_index（组起点，即分组左边）
          const arr = state.strip.get(tab.windowId) || [];
          const remain = members.filter((t) => t.id !== id).map((t) => t.id)
            .sort((a, b) => stripIndex(state, a) - stripIndex(state, b));
          const firstIndex = stripIndex(state, remain[0]);
          const at = arr.indexOf(id);
          if (at >= 0) arr.splice(at, 1);
          arr.splice(firstIndex, 0, id);
        }
        reindex(state);
        dropEmptyGroups();
      },
      async move(tabId, { windowId, index }) {
        const tab = state.tabs.get(tabId);
        if (!tab) throw new Error('No tab');
        const from = tab.windowId;
        const arrFrom = state.strip.get(from) || [];
        const at = arrFrom.indexOf(tabId);
        if (at >= 0) arrFrom.splice(at, 1);
        if (windowId !== undefined) tab.windowId = windowId;
        const arrTo = state.strip.get(tab.windowId) || [];
        const target = index === undefined || index < 0 || index > arrTo.length ? arrTo.length : index;
        arrTo.splice(target, 0, tabId);
        reindex(state);

        // Chromium 的 GetGroupToAssign：移动后按「新位置」重新推断归属。
        const nowIndex = stripIndex(state, tabId);

        // (a) 落在别的分组区间内 -> 并进那个分组
        let absorbed = false;
        for (const [gid, g] of [...state.groups]) {
          if (g.windowId !== tab.windowId || gid === tab.groupId) continue;
          const mem = [...state.tabs.values()]
            .filter((t) => t.groupId === gid)
            .sort((a, b) => stripIndex(state, a) - stripIndex(state, b));
          if (!mem.length) continue;
          const first = stripIndex(state, mem[0].id);
          const last = stripIndex(state, mem[mem.length - 1].id);
          if (nowIndex >= first && nowIndex <= last) {
            const oldGid = tab.groupId;
            tab.groupId = gid;
            emitTabUpdated(tabId, { groupId: gid });
            if (oldGid !== NO_GROUP) {
              const left = [...state.tabs.values()].filter((t) => t.groupId === oldGid);
              if (!left.length) state.groups.delete(oldGid);
            }
            absorbed = true;
            break;
          }
        }

        // (b) 没被并组、但离开自己分组的区间 -> 脱组
        if (!absorbed && tab.groupId !== NO_GROUP) {
          const own = [...state.tabs.values()]
            .filter((t) => t.groupId === tab.groupId && t.id !== tabId)
            .sort((a, b) => stripIndex(state, a) - stripIndex(state, b));
          if (own.length) {
            const first = stripIndex(state, own[0].id);
            const last = stripIndex(state, own[own.length - 1].id);
            if (nowIndex < first || nowIndex > last) {
              const oldGid = tab.groupId;
              tab.groupId = NO_GROUP;
              emitTabUpdated(tabId, { groupId: NO_GROUP });
              const left = [...state.tabs.values()].filter((t) => t.groupId === oldGid);
              if (!left.length) state.groups.delete(oldGid);
            }
          }
        }

        dropEmptyGroups();
        return { ...clone(tab), index: stripIndex(state, tabId) };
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
      async move(groupId, { windowId, index } = {}) {
        const g = state.groups.get(groupId);
        if (!g) throw new Error('No group with id: ' + groupId);
        const members = [...state.tabs.values()]
          .filter((t) => t.groupId === groupId)
          .sort((a, b) => stripIndex(state, a) - stripIndex(state, b));
        if (!members.length) return { ...g };
        const ids = members.map((t) => t.id);
        const arr = state.strip.get(g.windowId) || [];
        const insertAt = ids.map((id) => arr.indexOf(id)).sort((a, b) => a - b)[0];
        for (const id of ids) {
          const at = arr.indexOf(id);
          if (at >= 0) arr.splice(at, 1);
        }
        let target = index === undefined || index < 0 ? insertAt : index;
        if (target > arr.length) target = arr.length;
        arr.splice(target, 0, ...ids);
        if (windowId !== undefined) g.windowId = windowId;
        reindex(state);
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
    if (!state.strip.has(windowId)) state.strip.set(windowId, []);
    const arr = state.strip.get(windowId);
    const openerAt = openerTabId ? arr.indexOf(openerTabId) : -1;
    if (openerAt >= 0) arr.splice(openerAt + 1, 0, id);
    else arr.push(id);
    reindex(state);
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
    if (!state.strip.has(windowId)) state.strip.set(windowId, []);
    state.strip.get(windowId).push(id);
    reindex(state);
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

  function indexOf(tabId) {
    return stripIndex(state, tabId);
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
    indexOf,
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
