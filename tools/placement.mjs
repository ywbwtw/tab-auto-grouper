// 新标签的位置：应当在「当前标签组右侧」，不能因为归组/出组被甩到分组左边
// 运行：node tools/placement.mjs
import { installMock, bootBackground } from './mock-browser.mjs';

const WL = [{ domain: 'baidu.com', groupName: '百度', color: 'blue' }];
const cfg = (mode = 'whitelist') => ({
  mode,
  distinguishSubdomain: false,
  idleSuspend: false,
  idleMinutes: 30,
  mergeWindows: false,
  whitelist: WL
});

const rows = [];
function check(name, expect, actual) {
  rows.push({ name, expect: String(expect), actual: String(actual), ok: String(expect) === String(actual) });
}

async function setup(c, tag) {
  const mock = installMock();
  mock.state.localStorage.tabAutoGrouperConfig = c;
  await bootBackground(mock, tag);
  await mock.flush(30);
  // 左边先放两个未分组标签，让「分组左侧」这个概念有意义
  mock.newTab('https://example.net/a');
  mock.newTab('https://example.net/b');
  await mock.flush(60);
  const opener = mock.newTab('about:blank');
  await mock.flush(30);
  mock.navigate(opener, 'https://www.baidu.com/s?wd=1');
  await mock.flush(250);
  return { mock, opener };
}

/* P1 白名单：组内标签开新标签 -> 未命中域名 -> 出组，位置应仍在组右侧 */
{
  const { mock, opener } = await setup(cfg(), 'P1');
  const base = mock.indexOf(opener);
  const child = mock.newTab('https://example.org/x', { openerTabId: opener, inheritGroup: true });
  await mock.flush(500);
  check('P1a 子标签出组后不在组内', true, mock.groupOf(child) === -1);
  check('P1b 原组标签位置不变', base, mock.indexOf(opener));
  check('P1c 子标签紧挨在「百度」组右侧', base + 1, mock.indexOf(child));
}

/* P2 全域：组内标签开新标签 -> 换域名 -> 新组应在原组右侧 */
{
  const { mock, opener } = await setup(cfg('domain'), 'P2');
  const base = mock.indexOf(opener);
  const child = mock.newTab('https://www.zhihu.com/q/1', { openerTabId: opener, inheritGroup: true });
  await mock.flush(600);
  check('P2a 子标签进了 zhihu.com 组', 'zhihu.com', mock.groupTitle(mock.groupOf(child)));
  check('P2b 原组标签位置不变', base, mock.indexOf(opener));
  check('P2c 子标签紧挨在「baidu.com」组右侧', base + 1, mock.indexOf(child));
}

/* P3 同一标签内跳转：百度 -> 未命中域名 -> 出组，位置不应跳到分组左侧 */
{
  const { mock, opener } = await setup(cfg(), 'P3');
  await mock.flush(200);
  const before = mock.indexOf(opener);
  mock.navigate(opener, 'https://example.org/y');
  await mock.flush(500);
  check('P3 组内标签跳走后出组且位置不变', before, mock.indexOf(opener));
}


/* P4 复刻现场（白名单）：连续多个分组，从组内页面开未命中站点 -> 必须在组右侧，且不能并进别的组 */
{
  const mock = installMock();
  mock.state.localStorage.tabAutoGrouperConfig = {
    mode: 'whitelist',
    distinguishSubdomain: false,
    idleSuspend: false,
    idleMinutes: 30,
    mergeWindows: false,
    whitelist: [
      { domain: '192.168.31.7', groupName: '飞牛', color: 'cyan' },
      { domain: 'javdb.com', groupName: 'JavDB', color: 'red' },
      { domain: 'sehuatang.net', groupName: '色花堂', color: 'purple' }
    ]
  };
  await bootBackground(mock, 'P4');
  await mock.flush(30);

  mock.newTab('chrome://newtab');
  await mock.flush(20);
  const fnos = mock.newTab('about:blank');
  await mock.flush(20);
  mock.navigate(fnos, 'http://192.168.31.7:5666/');
  await mock.flush(250);
  mock.newTab('http://192.168.31.7:3000/', { openerTabId: fnos, inheritGroup: true }); // metacubexd 同 host
  await mock.flush(250);
  const javdb = mock.newTab('https://javdb.com/', { openerTabId: fnos, inheritGroup: true });
  await mock.flush(300);
  const sht = mock.newTab('https://sehuatang.net/', { openerTabId: fnos, inheritGroup: true });
  await mock.flush(300);

  const fnosGroup = mock.groupOf(fnos);
  const before = Math.max(...[...mock.state.tabs.values()].filter(t => t.groupId === fnosGroup).map(t => t.index));

  const google = mock.newTab('https://www.google.com/', { openerTabId: fnos, inheritGroup: true });
  await mock.flush(600);

  const fnosLast = Math.max(
    ...[...mock.state.tabs.values()].filter((t) => t.groupId === fnosGroup).map((t) => t.index)
  );
  check('P4a 谷歌未命中白名单 -> 不在任何分组', -1, mock.groupOf(google));
  check('P4b 谷歌紧邻「飞牛」组右侧（插在飞牛与 JavDB 之间）', fnosLast + 1, mock.indexOf(google));
  check('P4e 谷歌在 JavDB 组之前', true, mock.indexOf(google) < mock.indexOf(javdb));
  check('P4c 其他组未被破坏', 'JavDB', mock.groupTitle(mock.groupOf(javdb)));
  check('P4d 色花堂组未受影响', '色花堂', mock.groupTitle(mock.groupOf(sht)));
}

const w = rows.reduce((m, r) => Math.max(m, r.name.length), 0);
console.log('\n位置断言：\n');
for (const r of rows) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(w)}  期望=${r.expect}  实测=${r.actual}`);
const bad = rows.filter((r) => !r.ok).length;
console.log(`\n合计 ${rows.length} 项，通过 ${rows.length - bad}，失败 ${bad}`);
process.exit(bad === 0 ? 0 : 1);
