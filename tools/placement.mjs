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

const w = rows.reduce((m, r) => Math.max(m, r.name.length), 0);
console.log('\n位置断言：\n');
for (const r of rows) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(w)}  期望=${r.expect}  实测=${r.actual}`);
const bad = rows.filter((r) => !r.ok).length;
console.log(`\n合计 ${rows.length} 项，通过 ${rows.length - bad}，失败 ${bad}`);
process.exit(bad === 0 ? 0 : 1);
