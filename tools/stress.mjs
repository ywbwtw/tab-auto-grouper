// 长时序压力模拟：找出「白名单模式下未命中域名仍留在组里」的所有触发路径
// 运行：node tools/stress.mjs
import { installMock, bootBackground } from './mock-browser.mjs';

const WL = [{ domain: 'baidu.com', groupName: '百度', color: 'blue' }];

function cfg(over = {}) {
  return {
    mode: 'whitelist',
    distinguishSubdomain: false,
    idleSuspend: false,
    idleMinutes: 30,
    mergeWindows: false,
    whitelist: WL,
    ...over
  };
}

async function boot(tag, c = cfg()) {
  const mock = installMock();
  mock.state.localStorage.tabAutoGrouperConfig = c;
  await bootBackground(mock, tag);
  await mock.flush(30);
  return mock;
}

const res = [];
function check(name, expect, actual) {
  const ok = JSON.stringify(expect) === JSON.stringify(actual);
  res.push({ name, expect: JSON.stringify(expect), actual: JSON.stringify(actual), ok });
}
const stateOf = (mock, id) => {
  const t = mock.state.tabs.get(id);
  const gid = t ? t.groupId : undefined;
  return gid === -1 ? 'ungrouped' : mock.groupTitle(gid);
};

/* S1 子标签先 about:blank 再导航到未命中域名（source 在后续 processPending 里丢失） */
{
  const mock = await boot('S1');
  const src = mock.newTab('about:blank');
  await mock.flush();
  mock.navigate(src, 'https://www.baidu.com/s?wd=1');
  await mock.flush(250);

  const child = mock.newTab('', { openerTabId: src, inheritGroup: true });
  await mock.flush(60);
  mock.navigate(child, 'https://example.org/a');
  await mock.flush(600);
  check('S1 子标签 about:blank -> 未命中域名', 'ungrouped', stateOf(mock, child));
}

/* S2 分组继承晚于 onCreated（120ms 后才落到 百度 组） */
{
  const mock = await boot('S2');
  const src = mock.newTab('about:blank');
  await mock.flush();
  mock.navigate(src, 'https://www.baidu.com/s?wd=1');
  await mock.flush(250);

  const child = mock.newTab('https://example.org/b', { openerTabId: src, inheritGroup: false });
  mock.inheritLater(child, 120);
  await mock.flush(900);
  check('S2 继承晚到 120ms -> 未命中域名', 'ungrouped', stateOf(mock, child));
}

/* S3 浏览器重启恢复会话：标签原本就在「百度」组里，URL 是未命中域名 */
{
  const mock = installMock();
  mock.state.localStorage.tabAutoGrouperConfig = cfg();
  mock.addRestoredTab('百度', 'https://example.org/c');
  mock.addRestoredTab('百度', 'https://www.baidu.com/s?wd=1');
  await bootBackground(mock, 'S3');
  await mock.flush(30);
  await mock.send({ type: 'sweep-now' });
  await mock.flush(400);
  const tabs = [...mock.state.tabs.keys()];
  check('S3a 恢复的非白名单标签应出组', 'ungrouped', stateOf(mock, tabs[0]));
  check('S3b 恢复的白名单标签留在「百度」', '百度', stateOf(mock, tabs[1]));
}

/* S4 新标签继承了分组但没有 openerTabId（浏览器 UI 行为） */
{
  const mock = await boot('S4');
  const src = mock.newTab('about:blank');
  await mock.flush();
  mock.navigate(src, 'https://www.baidu.com/s?wd=1');
  await mock.flush(250);
  const child = mock.newTab('https://example.org/d', { inheritGroup: true });
  const childTab = mock.state.tabs.get(child);
  childTab.groupId = mock.state.tabs.get(src).groupId; // 浏览器把新标签塞进当前组，但没有 opener 信息
  await mock.flush(600);
  check('S4 无 openerTabId 的继承分组 -> 未命中域名', 'ungrouped', stateOf(mock, child));
}

/* S5 托管记录丢失后（等价于 SW 重启、session 表为空）在组内导航到未命中域名 */
{
  const mock = await boot('S5');
  const tab = mock.newTab('about:blank');
  await mock.flush();
  mock.navigate(tab, 'https://www.baidu.com/s?wd=1');
  await mock.flush(250);
  mock.state.sessionStorage.managedTabs = {}; // 托管表丢失
  await mock.flush(10);
  mock.navigate(tab, 'https://example.org/e');
  await mock.flush(400);
  check('S5 托管表丢失后导航到未命中域名', 'ungrouped', stateOf(mock, tab));
}

/* S6 休眠（discard）本身是否影响分组；被休眠的标签跳到未命中域名是否仍能出组 */
{
  const mock = await boot('S6', cfg({ idleSuspend: true, idleMinutes: 1 }));
  const tab = mock.newTab('about:blank');
  await mock.flush();
  mock.navigate(tab, 'https://www.baidu.com/s?wd=1');
  await mock.flush(250);
  mock.state.tabs.get(tab).active = false;

  const before = stateOf(mock, tab);
  mock.state.tabs.get(tab).discarded = true; // 模拟 suspendIdleTabs 的 chrome.tabs.discard
  await mock.flush(120);
  check('S6a 标签被休眠后分组不变', before, stateOf(mock, tab));

  mock.navigate(tab, 'https://example.org/f'); // 点回后重新加载并跳到别的站
  await mock.flush(500);
  check('S6b 休眠标签跳到未命中域名后应出组', 'ungrouped', stateOf(mock, tab));
}

/* D 全域模式对照：重启恢复后标签是否还留在旧域名组里 */
{
  const mock = installMock();
  mock.state.localStorage.tabAutoGrouperConfig = cfg({ mode: 'domain' });
  const stale = mock.addRestoredTab('baidu.com', 'https://www.zhihu.com/question/9');
  const right = mock.addRestoredTab('baidu.com', 'https://www.baidu.com/s?wd=9');
  const userT = mock.addRestoredTab('我的组', 'https://www.zhihu.com/question/10');
  await bootBackground(mock, 'D');
  await mock.flush(30);
  await mock.send({ type: 'sweep-now' });
  await mock.flush(500);
  check('D1 全域模式: 恢复的旧域名组标签纠正到 zhihu.com 组', 'zhihu.com', stateOf(mock, stale));
  check('D2 全域模式: 域名正确的标签不动', 'baidu.com', stateOf(mock, right));
  check('D3 全域模式: 用户自建组不碰', '我的组', stateOf(mock, userT));
}

const width = res.reduce((m, r) => Math.max(m, r.name.length), 0);
console.log('\n压力场景期望/实测：\n');
for (const r of res) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(width)}  期望=${r.expect}  实测=${r.actual}`);
const failed = res.filter((r) => !r.ok).length;
console.log(`\n合计 ${res.length} 项，通过 ${res.length - failed}，失败 ${failed}`);
process.exit(failed === 0 ? 0 : 1);
