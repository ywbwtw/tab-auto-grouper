// 冒烟：最核心的功能不能被破坏 —— 开新标签就要归组（两种模式）
// 运行：node tools/smoke.mjs
import { installMock, bootBackground } from './mock-browser.mjs';

const WL = [
  { domain: 'baidu.com', groupName: '百度', color: 'blue' },
  { domain: 'zhihu.com', groupName: '知乎', color: 'cyan' }
];
const cfg = (mode) => ({ mode, distinguishSubdomain: false, idleSuspend: false, idleMinutes: 30, mergeWindows: false, whitelist: WL });

const rows = [];
const check = (name, expect, actual) =>
  rows.push({ name, expect: String(expect), actual: String(actual), ok: String(expect) === String(actual) });

/* M1 白名单：组里已有 3 个标签，再开一个别的白名单站点 -> 必须进「知乎」组 */
{
  const mock = installMock();
  mock.state.localStorage.tabAutoGrouperConfig = cfg('whitelist');
  await bootBackground(mock, 'M1');
  await mock.flush(30);

  const base = mock.newTab('about:blank');
  await mock.flush(30);
  mock.navigate(base, 'https://www.baidu.com/s?wd=1');
  await mock.flush(250);
  // 再从这个组内标签开两个百度标签（Chrome 原生继承分组）
  mock.newTab('https://www.baidu.com/s?wd=2', { openerTabId: base, inheritGroup: true });
  mock.newTab('https://www.baidu.com/s?wd=3', { openerTabId: base, inheritGroup: true });
  await mock.flush(400);

  const newTab = mock.newTab('https://www.zhihu.com/q/1', { openerTabId: base, inheritGroup: true });
  await mock.flush(500);
  check('M1 组里 3 个百度标签后再开知乎 -> 进「知乎」组', '知乎', mock.groupTitle(mock.groupOf(newTab)));
}

/* M2 全域：组里已有 3 个标签，再开别的域名 -> 必须新建对应域名组 */
{
  const mock = installMock();
  mock.state.localStorage.tabAutoGrouperConfig = cfg('domain');
  await bootBackground(mock, 'M2');
  await mock.flush(30);

  const base = mock.newTab('about:blank');
  await mock.flush(30);
  mock.navigate(base, 'https://www.baidu.com/s?wd=1');
  await mock.flush(250);
  mock.newTab('https://www.baidu.com/s?wd=2', { openerTabId: base, inheritGroup: true });
  mock.newTab('https://www.baidu.com/s?wd=3', { openerTabId: base, inheritGroup: true });
  await mock.flush(400);

  const newTab = mock.newTab('https://www.zhihu.com/q/1', { openerTabId: base, inheritGroup: true });
  await mock.flush(500);
  check('M2 组里 3 个标签后再开知乎 -> 进 zhihu.com 组', 'zhihu.com', mock.groupTitle(mock.groupOf(newTab)));

  const another = mock.newTab('https://example.org/z', { openerTabId: base, inheritGroup: true });
  await mock.flush(500);
  check('M3 再开另一个域名 -> 进 example.org 组', 'example.org', mock.groupTitle(mock.groupOf(another)));
}

const w = rows.reduce((m, r) => Math.max(m, r.name.length), 0);
console.log('\n冒烟（核心功能）：\n');
for (const r of rows) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(w)}  期望=${r.expect}  实测=${r.actual}`);
const bad = rows.filter((r) => !r.ok).length;
console.log(`\n合计 ${rows.length} 项，通过 ${rows.length - bad}，失败 ${bad}`);
process.exit(bad === 0 ? 0 : 1);
