// 随机时序浸泡测试：随机创建/跳转/开子标签/手动移组，稳定后检查「分组归属」不变量
// 运行：node tools/soak.mjs [轮数] [每轮事件数]
import { installMock, bootBackground } from './mock-browser.mjs';

// grouper/config 在模块求值时就会读 chrome.tabGroups.TAB_GROUP_ID_NONE
globalThis.chrome = globalThis.chrome || { tabGroups: { TAB_GROUP_ID_NONE: -1 } };
const { resolveTarget } = await import('../lib/grouper.js');
const { sanitizeConfig } = await import('../lib/config.js');

const ROUNDS = Number(process.argv[2] || 6);
const STEPS = Number(process.argv[3] || 60);

const SITES = [
  'https://www.baidu.com/s?wd=x',
  'https://tieba.baidu.com/f?kw=x',
  'https://zhidao.baidu.com/q/1',
  'https://www.zhihu.com/question/1',
  'https://example.org/a',
  'https://news.ycombinator.com/item?id=1',
  'https://github.com/x/y',
  'https://a.b.example.com/p'
];

const WL = [
  { domain: 'baidu.com', groupName: '百度', color: 'blue' },
  { domain: 'example.com', groupName: '示例', color: 'cyan' }
];

function cfg(mode, distinguishSubdomain) {
  return sanitizeConfig({ mode, distinguishSubdomain, whitelist: WL });
}

/* 判定「这个标签此刻的分组归属是否合法」 */
function illegalReason(tab, config, userGroupIds) {
  const gid = tab.groupId;
  if (gid === -1) return null;
  if (userGroupIds.has(gid)) return null; // 用户自己的组：不管

  const host = (() => {
    try {
      const u = new URL(tab.url || tab.pendingUrl || '');
      return u.protocol === 'http:' || u.protocol === 'https:' ? u.hostname.toLowerCase() : null;
    } catch {
      return null;
    }
  })();
  if (!host) return null;

  const target = resolveTarget(host, config);
  if (!target) return `未命中白名单却仍在组 ${gid}（${host}）`;
  return null; // 组名是否等于 target.title 由调用方用 groupTitle 校验
}

async function runRound(round) {
  const mode = round % 2 === 0 ? 'whitelist' : 'domain';
  const distinguishSubdomain = round % 3 === 0;
  const config = cfg(mode, distinguishSubdomain);
  const mock = installMock();
  mock.state.localStorage.tabAutoGrouperConfig = config;
  await bootBackground(mock, `soak-${round}-${mode}`);
  await mock.flush(30);

  let seed = 1234 + round * 7919;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const userGroupIds = new Set();
  const violations = [];
  const flips = new Map();

  const tabs = [];
  const invariant = (label) => {
    for (const id of tabs) {
      const tab = mock.state.tabs.get(id);
      if (!tab || tab.pinned) continue;
      const reason = illegalReason(tab, config, userGroupIds);
      if (reason) violations.push(`${label} tab#${id} ${reason}`);
      if (tab.groupId !== -1 && !userGroupIds.has(tab.groupId)) {
        const title = mock.groupTitle(tab.groupId);
        const host = new URL(tab.url).hostname.toLowerCase();
        const target = resolveTarget(host, config);
        if (target && title !== target.title) {
          violations.push(`${label} tab#${id} 组名错误：在「${title}」，应为「${target.title}」`);
        }
      }
    }
  };

  for (let step = 0; step < STEPS; step++) {
    const op = rnd();
    if (op < 0.35 || tabs.length === 0) {
      const id = mock.newTab('about:blank');
      tabs.push(id);
      await mock.flush(15);
      mock.navigate(id, pick(SITES));
    } else if (op < 0.7) {
      const id = pick(tabs);
      if (mock.state.tabs.has(id)) mock.navigate(id, pick(SITES));
    } else if (op < 0.85) {
      const opener = pick(tabs);
      if (mock.state.tabs.has(opener)) {
        const child = mock.newTab(pick(SITES), { openerTabId: opener, inheritGroup: rnd() > 0.3 });
        tabs.push(child);
      }
    } else if (op < 0.95) {
      // 用户手动把某个标签塞进自己的组
      const id = pick(tabs);
      const tab = mock.state.tabs.get(id);
      if (tab && tab.groupId === -1 && !tab.pinned) {
        const gid = await mock.userGroup(id, '我的组');
        userGroupIds.add(gid);
      }
    } else {
      // 定时补扫（模拟每分钟）
      await mock.send({ type: 'sweep-now' });
    }
    await mock.flush(120);
    invariant(`step${step}`);
    for (const id of tabs) {
      const cur = mock.state.tabs.get(id);
      if (!cur) continue;
      const prev = flips.get(id);
      if (!prev || prev.gid !== cur.groupId) {
        flips.set(id, { gid: cur.groupId, n: (prev ? prev.n : 0) + 1 });
      }
    }
  }

  await mock.flush(400);
  invariant('final');

  const wild = [...flips.entries()].filter(([, v]) => v.n > 12);
  return { round, mode, distinguishSubdomain, violations, tabs: tabs.length, wild };
}

const all = [];
for (let r = 0; r < ROUNDS; r++) all.push(await runRound(r));

let bad = 0;
for (const r of all) {
  const ok = r.violations.length === 0;
  if (!ok) bad++;
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  轮${r.round} 模式=${r.mode}${r.distinguishSubdomain ? '(区分子域名)' : ''} 标签=${r.tabs} 违规=${r.violations.length}` +
      (r.wild.length ? ` 抖动=${r.wild.length}` : '')
  );
  for (const v of r.violations.slice(0, 6)) console.log('      - ' + v);
}
console.log(`\n合计 ${all.length} 轮，通过 ${all.length - bad}，失败 ${bad}`);
process.exit(bad === 0 ? 0 : 1);
