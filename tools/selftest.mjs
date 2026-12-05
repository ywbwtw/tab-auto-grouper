// 回归自测：白名单/全域两种模式 + 跨域名 + 继承分组 + 手动干预
// 运行：node tools/selftest.mjs
import { installMock, bootBackground } from './mock-browser.mjs';

const RULES = [
  { domain: 'baidu.com', groupName: '百度', color: 'blue' },
  { domain: 'zhihu.com', groupName: '知乎', color: 'cyan' }
];
const RULES_BAIDU = [{ domain: 'baidu.com', groupName: '百度', color: 'blue' }];

function config(over = {}) {
  return {
    mode: 'whitelist',
    distinguishSubdomain: false,
    idleSuspend: false,
    idleMinutes: 30,
    mergeWindows: false,
    whitelist: RULES,
    ...over
  };
}

async function boot(tag, cfg) {
  const mock = installMock();
  mock.state.localStorage.tabAutoGrouperConfig = cfg;
  await bootBackground(mock, tag);
  await mock.flush(30);
  return mock;
}

const results = [];
function check(name, expect, actual) {
  const ok = JSON.stringify(expect) === JSON.stringify(actual);
  results.push({ name, expect: JSON.stringify(expect), actual: JSON.stringify(actual), ok });
}

/* A. 白名单：同一标签 百度 -> 未命中域名 应摘出 */
{
  const mock = await boot('A', config({ whitelist: RULES_BAIDU }));
  const tab = mock.newTab('about:blank');
  await mock.flush();
  mock.navigate(tab, 'https://www.baidu.com/s?wd=1');
  await mock.flush(200);
  check('A1 打开百度 -> 进「百度」组', '百度', mock.groupTitle(mock.groupOf(tab)));

  mock.navigate(tab, 'https://example.org/news/1');
  await mock.flush(300);
  check('A2 跳到未命中域名 -> 移出分组', -1, mock.groupOf(tab));

  mock.navigate(tab, 'https://www.baidu.com/s?wd=2');
  await mock.flush(300);
  check('A3 再回百度 -> 重新进「百度」组', '百度', mock.groupTitle(mock.groupOf(tab)));
}

/* B. 白名单：同一标签 百度 -> 知乎（知乎在一条 B 规则里）应改投「知乎」组，不是摘出 */
{
  const mock = await boot('B', config());
  const tab = mock.newTab('about:blank');
  await mock.flush();
  mock.navigate(tab, 'https://www.baidu.com/s?wd=1');
  await mock.flush(200);
  mock.navigate(tab, 'https://www.zhihu.com/question/2');
  await mock.flush(300);
  check('B 跳到另一条白名单域名 -> 改投「知乎」组', '知乎', mock.groupTitle(mock.groupOf(tab)));
}

/* C. 白名单：子域名不区分时 baidu.com 覆盖 tieba.baidu.com，不得摘出 */
{
  const mock = await boot('C', config());
  const tab = mock.newTab('about:blank');
  await mock.flush();
  mock.navigate(tab, 'https://www.baidu.com/s?wd=1');
  await mock.flush(200);
  mock.navigate(tab, 'https://tieba.baidu.com/f?kw=1');
  await mock.flush(300);
  check('C 同域名换子域（不区分子域名）-> 仍在「百度」组', '百度', mock.groupTitle(mock.groupOf(tab)));
}

/* D. 白名单 + 区分子域名：www.baidu.com 之外的子域未命中 -> 摘出 */
{
  const mock = await boot(
    'D',
    config({ distinguishSubdomain: true, whitelist: [{ domain: 'www.baidu.com', groupName: '百度', color: 'blue' }] })
  );
  const tab = mock.newTab('about:blank');
  await mock.flush();
  mock.navigate(tab, 'https://www.baidu.com/s?wd=1');
  await mock.flush(200);
  check('D1 打开 www.baidu.com（精确规则）-> 进组', '百度', mock.groupTitle(mock.groupOf(tab)));
  mock.navigate(tab, 'https://tieba.baidu.com/f?kw=1');
  await mock.flush(300);
  check('D2 开启区分子域名后 tieba.baidu.com 未命中 -> 摘出', -1, mock.groupOf(tab));
}

/* E. 白名单：从组内标签点链接开新标签（继承分组）到未命中域名 -> 摘出 */
{
  const mock = await boot('E', config({ whitelist: RULES_BAIDU }));
  const src = mock.newTab('about:blank');
  await mock.flush();
  mock.navigate(src, 'https://www.baidu.com/s?wd=1');
  await mock.flush(200);
  const child = mock.newTab('https://example.org/post/3', { openerTabId: src, inheritGroup: true });
  await mock.flush(350);
  check('E 继承分组的新标签落到未命中域名 -> 摘出', -1, mock.groupOf(child));
}

/* F. 白名单：从组内标签开新标签到同域名 -> 保持在该组 */
{
  const mock = await boot('F', config());
  const src = mock.newTab('about:blank');
  await mock.flush();
  mock.navigate(src, 'https://www.baidu.com/s?wd=1');
  await mock.flush(200);
  const child = mock.newTab('https://baike.baidu.com/item/1', { openerTabId: src, inheritGroup: true });
  await mock.flush(350);
  check('F 继承分组的新标签仍是白名单域名 -> 留在「百度」组', '百度', mock.groupTitle(mock.groupOf(child)));
}

/* G. 白名单：用户手动把托管标签移到自己的组 -> 之后不再被扩展干预 */
{
  const mock = await boot('G', config());
  const tab = mock.newTab('about:blank');
  await mock.flush();
  mock.navigate(tab, 'https://www.baidu.com/s?wd=1');
  await mock.flush(600);

  const mine = await mock.chrome.tabs.group({ tabIds: [tab] });
  await mock.chrome.tabGroups.update(mine, { title: '我的组', color: 'grey' });
  await mock.flush(300);
  mock.navigate(tab, 'https://www.zhihu.com/question/4');
  await mock.flush(300);
  check('G 用户手动移组后 -> 跳到哪都留在用户自己的组', '我的组', mock.groupTitle(mock.groupOf(tab)));
}

/* H. 白名单：同组还有别的标签时，摘出一个不应该拆掉整个组 */
{
  const mock = await boot('H', config({ whitelist: RULES_BAIDU }));
  const t1 = mock.newTab('about:blank');
  await mock.flush();
  mock.navigate(t1, 'https://www.baidu.com/s?wd=1');
  await mock.flush(200);
  const t2 = mock.newTab('https://www.baidu.com/s?wd=2', { openerTabId: t1, inheritGroup: true });
  await mock.flush(300);
  mock.navigate(t2, 'https://example.org/post/5');
  await mock.flush(300);
  check('H1 被摘出的标签已不在分组', -1, mock.groupOf(t2));
  check('H2 组内另一个标签仍在「百度」组', '百度', mock.groupTitle(mock.groupOf(t1)));
}

/* I. 白名单：未命中的新标签，之后导航到白名单域名 -> 会归组 */
{
  const mock = await boot('I', config());
  const tab = mock.newTab('https://example.org/page');
  await mock.flush(200);
  check('I1 新标签未命中 -> 不分组', -1, mock.groupOf(tab));
  mock.navigate(tab, 'https://www.baidu.com/s?wd=1');
  await mock.flush(300);
  check('I2 之后导航到白名单域名 -> 进「百度」组', '百度', mock.groupTitle(mock.groupOf(tab)));
}

/* J. 全域模式：跨域名重新归类 + 用户手动移组后不再干预 */
{
  const mock = await boot('J', config({ mode: 'domain' }));
  const tab = mock.newTab('about:blank');
  await mock.flush();
  mock.navigate(tab, 'https://www.baidu.com/s?wd=1');
  await mock.flush(200);
  check('J1 全域模式: baidu.com 组', 'baidu.com', mock.groupTitle(mock.groupOf(tab)));
  mock.navigate(tab, 'https://www.zhihu.com/question/6');
  await mock.flush(300);
  check('J2 全域模式: 跳到知乎 -> 改投 zhihu.com 组', 'zhihu.com', mock.groupTitle(mock.groupOf(tab)));

  const mine = await mock.chrome.tabs.group({ tabIds: [tab] });
  await mock.chrome.tabGroups.update(mine, { title: '我的组', color: 'grey' });
  await mock.flush(300);
  mock.navigate(tab, 'https://www.baidu.com/s?wd=3');
  await mock.flush(300);
  check('J3 全域模式: 手动移组后不再被拖走', '我的组', mock.groupTitle(mock.groupOf(tab)));
}

/* K. 白名单：内置页面（chrome://）不触发摘出 */
{
  const mock = await boot('K', config());
  const tab = mock.newTab('about:blank');
  await mock.flush();
  mock.navigate(tab, 'https://www.baidu.com/s?wd=1');
  await mock.flush(200);
  mock.navigate(tab, 'chrome://settings');
  await mock.flush(300);
  check('K 跳到 chrome:// 保留原分组（无法提取 hostname）', '百度', mock.groupTitle(mock.groupOf(tab)));
}

/* 输出 */
const width = results.reduce((m, r) => Math.max(m, r.name.length), 0);
console.log('\n期望/实测对照：\n');
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(width)}  期望=${r.expect}  实测=${r.actual}`);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n合计 ${results.length} 项，通过 ${results.length - failed}，失败 ${failed}`);
process.exit(failed === 0 ? 0 : 1);
