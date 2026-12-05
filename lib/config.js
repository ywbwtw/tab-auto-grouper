// 配置存取（chrome.storage.local，纯本地）。
import { normalizeRuleDomain } from './domain.js';

export const STORAGE_KEY = 'tabAutoGrouperConfig';

export const MODE_WHITELIST = 'whitelist';
export const MODE_DOMAIN = 'domain';

export const GROUP_COLORS = [
  'grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'
];

export const COLOR_LABELS = {
  grey: '灰',
  blue: '蓝',
  red: '红',
  yellow: '黄',
  green: '绿',
  pink: '粉',
  purple: '紫',
  cyan: '青',
  orange: '橙'
};

export const DEFAULT_CONFIG = Object.freeze({
  mode: MODE_WHITELIST, // 'whitelist' | 'domain'，二选一，互斥
  distinguishSubdomain: false, // 是否区分子域名
  idleSuspend: false, // 是否闲置自动休眠（仅分组内标签）
  idleMinutes: 30, // 闲置多少分钟后休眠
  mergeWindows: false, // 是否允许「合并同域名标签到当前窗口」
  whitelist: [] // [{ domain, groupName, color }]
});

export const IDLE_MINUTES_MIN = 1;
export const IDLE_MINUTES_MAX = 1440;

export function sanitizeRule(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const domain = normalizeRuleDomain(raw.domain);
  const groupName = String(raw.groupName == null ? '' : raw.groupName).trim();
  if (!domain || !groupName) return null;
  const color = GROUP_COLORS.includes(raw.color) ? raw.color : 'blue';
  return { domain, groupName, color };
}

export function sanitizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const mode = src.mode === MODE_DOMAIN ? MODE_DOMAIN : MODE_WHITELIST;
  const distinguishSubdomain = src.distinguishSubdomain === true;
  const idleSuspend = src.idleSuspend === true;
  const mergeWindows = src.mergeWindows === true;

  let idleMinutes = Number(src.idleMinutes);
  if (!Number.isFinite(idleMinutes)) idleMinutes = DEFAULT_CONFIG.idleMinutes;
  idleMinutes = Math.min(IDLE_MINUTES_MAX, Math.max(IDLE_MINUTES_MIN, Math.round(idleMinutes)));

  const whitelist = [];
  if (Array.isArray(src.whitelist)) {
    for (const item of src.whitelist) {
      const rule = sanitizeRule(item);
      if (rule) whitelist.push(rule);
    }
  }
  return {
    mode,
    distinguishSubdomain,
    idleSuspend,
    idleMinutes,
    mergeWindows,
    whitelist
  };
}

export async function loadConfig() {
  try {
    const data = await chrome.storage.local.get(STORAGE_KEY);
    return sanitizeConfig(data ? data[STORAGE_KEY] : null);
  } catch (err) {
    console.warn('[tab-auto-grouper] 读取配置失败，使用默认配置：', err);
    return sanitizeConfig(null);
  }
}

export async function saveConfig(config) {
  const clean = sanitizeConfig(config);
  await chrome.storage.local.set({ [STORAGE_KEY]: clean });
  return clean;
}
