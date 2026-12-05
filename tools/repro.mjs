// 复现 / 回归：白名单模式下「跳到未命中域名」应如何表现
import { installMock, bootBackground } from './mock-browser.mjs';

const RULE = [{ domain: 'baidu.com', groupName: '百度', color: 'blue' }];

function banner(t) {
  console.log('\n' + '='.repeat(64) + '\n' + t + '\n' + '='.repeat(64));
}

async function caseSameTabWhitelist() {
  banner('A. 白名单模式：同一标签 baidu.com -> www.zhihu.com');
  const mock = installMock();
  mock.state.localStorage.tabAutoGrouperConfig = {
    mode: 'whitelist',
    distinguishSubdomain: false,
    idleSuspend: false,
    idleMinutes: 30,
    mergeWindows: false,
    whitelist: RULE
  };
  await bootBackground(mock, 'A');
  await mock.flush(30);

  const tab = mock.newTab('about:blank');
  await mock.flush();
  mock.navigate(tab, 'https://www.baidu.com/s?wd=test');
  await mock.flush(200);
  console.log('  打开百度后：', mock.report(tab));

  mock.navigate(tab, 'https://www.zhihu.com/question/1');
  await mock.flush(300);
  const after = mock.report(tab);
  console.log('  跳到知乎后：', after);

  mock.navigate(tab, 'https://www.baidu.com/s?wd=again');
  await mock.flush(300);
  console.log('  再回百度后：', mock.report(tab));

  return { after };
}

async function caseNewTabInheritWhitelist() {
  banner('B. 白名单模式：从百度组内点链接，新标签(继承分组) -> 知乎');
  const mock = installMock();
  mock.state.localStorage.tabAutoGrouperConfig = {
    mode: 'whitelist',
    distinguishSubdomain: false,
    idleSuspend: false,
    idleMinutes: 30,
    mergeWindows: false,
    whitelist: RULE
  };
  await bootBackground(mock, 'B');
  await mock.flush(30);

  const src = mock.newTab('about:blank');
  await mock.flush();
  mock.navigate(src, 'https://www.baidu.com/s?wd=test');
  await mock.flush(250);
  console.log('  源标签：', mock.report(src));

  const child = mock.newTab('https://www.zhihu.com/question/2', { openerTabId: src, inheritGroup: true });
  await mock.flush(300);
  const after = mock.report(child);
  console.log('  新标签(知乎)：', after);
  return { after };
}

async function caseDomainMode() {
  banner('C. 全域域名模式：同一标签 baidu.com -> www.zhihu.com（对照组）');
  const mock = installMock();
  mock.state.localStorage.tabAutoGrouperConfig = {
    mode: 'domain',
    distinguishSubdomain: false,
    idleSuspend: false,
    idleMinutes: 30,
    mergeWindows: false,
    whitelist: RULE
  };
  await bootBackground(mock, 'C');
  await mock.flush(30);

  const tab = mock.newTab('about:blank');
  await mock.flush();
  mock.navigate(tab, 'https://www.baidu.com/s?wd=test');
  await mock.flush(250);
  console.log('  打开百度后：', mock.report(tab));

  mock.navigate(tab, 'https://www.zhihu.com/question/3');
  await mock.flush(300);
  const after = mock.report(tab);
  console.log('  跳到知乎后：', after);
  return { after };
}

const a = await caseSameTabWhitelist();
const b = await caseNewTabInheritWhitelist();
const c = await caseDomainMode();

banner('断言');
const checks = [
  ['A 同一标签跳到非白名单域名 -> 已移出分组', a.after.groupId === -1],
  ['B 新标签继承分组后跳到非白名单域名 -> 已移出分组', b.after.groupId === -1],
  ['C 全域模式跳到知乎 -> 归入 zhihu.com 组', c.after.groupTitle === 'zhihu.com']
];
let failed = 0;
for (const [name, ok] of checks) {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failed++;
}
console.log(failed === 0 ? '\n全部通过' : `\n失败 ${failed} 项`);
process.exit(failed === 0 ? 0 : 1);
