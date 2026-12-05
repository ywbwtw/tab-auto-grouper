// 域名解析工具：hostname 归一化、主域名(eTLD+1)提取、白名单匹配。
// 纯函数，无副作用，不访问网络。

const MULTI_LABEL_SUFFIXES = new Set([
  // 中国大陆
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn', 'mil.cn',
  'bj.cn', 'sh.cn', 'tj.cn', 'cq.cn', 'gd.cn', 'zj.cn', 'js.cn', 'sc.cn',
  'hb.cn', 'hn.cn', 'fj.cn', 'sd.cn', 'sx.cn', 'ln.cn', 'jl.cn', 'hl.cn',
  'ah.cn', 'jx.cn', 'yn.cn', 'gz.cn', 'gx.cn', 'ha.cn', 'hi.cn', 'nm.cn',
  'nx.cn', 'qh.cn', 'sn.cn', 'gs.cn', 'xz.cn', 'xj.cn', 'mo.cn', 'tw.cn',
  // 中国香港 / 台湾 / 澳门
  'com.hk', 'net.hk', 'org.hk', 'edu.hk', 'gov.hk', 'idv.hk',
  'com.tw', 'net.tw', 'org.tw', 'edu.tw', 'gov.tw', 'idv.tw', 'game.tw',
  'com.mo', 'net.mo', 'org.mo', 'edu.mo', 'gov.mo',
  // 英国 / 澳大利亚 / 新西兰 / 爱尔兰
  'co.uk', 'org.uk', 'me.uk', 'net.uk', 'ac.uk', 'gov.uk', 'sch.uk', 'ltd.uk', 'plc.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'asn.au', 'id.au',
  'co.nz', 'net.nz', 'org.nz', 'edu.nz', 'gov.nz', 'ac.nz', 'maori.nz',
  'co.ie', 'org.ie', 'net.ie', 'edu.ie', 'gov.ie',
  // 日本 / 韩国 / 印度 / 东南亚
  'co.jp', 'or.jp', 'ne.jp', 'ac.jp', 'go.jp', 'ed.jp', 'gr.jp', 'lg.jp',
  'co.kr', 'or.kr', 'ne.kr', 're.kr', 'pe.kr', 'go.kr', 'ac.kr',
  'co.in', 'net.in', 'org.in', 'gen.in', 'firm.in', 'ind.in', 'ac.in', 'edu.in', 'gov.in', 'res.in',
  'com.sg', 'net.sg', 'org.sg', 'edu.sg', 'gov.sg', 'per.sg',
  'com.my', 'net.my', 'org.my', 'edu.my', 'gov.my',
  'co.id', 'or.id', 'ac.id', 'go.id', 'web.id', 'my.id', 'biz.id',
  'co.th', 'in.th', 'ac.th', 'go.th', 'or.th', 'net.th',
  'com.ph', 'net.ph', 'org.ph', 'gov.ph', 'edu.ph',
  'com.vn', 'net.vn', 'org.vn', 'gov.vn', 'edu.vn',
  // 中东 / 非洲
  'co.il', 'org.il', 'net.il', 'ac.il', 'gov.il',
  'com.tr', 'net.tr', 'org.tr', 'gov.tr', 'edu.tr',
  'co.za', 'org.za', 'net.za', 'gov.za', 'ac.za',
  'com.eg', 'edu.eg', 'gov.eg', 'net.eg', 'org.eg',
  'com.ng', 'org.ng', 'gov.ng', 'edu.ng', 'net.ng',
  'co.ke', 'or.ke', 'ne.ke', 'go.ke', 'ac.ke',
  'com.sa', 'net.sa', 'org.sa', 'gov.sa', 'edu.sa',
  'co.ae', 'net.ae', 'org.ae', 'gov.ae', 'ac.ae',
  // 美洲
  'com.br', 'net.br', 'org.br', 'gov.br', 'edu.br',
  'com.mx', 'net.mx', 'org.mx', 'gob.mx', 'edu.mx',
  'com.ar', 'net.ar', 'org.ar', 'gob.ar', 'edu.ar',
  'com.co', 'net.co', 'org.co', 'gov.co', 'edu.co',
  'com.pe', 'net.pe', 'org.pe', 'gob.pe', 'edu.pe',
  'com.cl', 'gob.cl',
  'co.cr', 'go.cr', 'ac.cr',
  // 欧洲其他
  'com.ua', 'net.ua', 'org.ua', 'gov.ua', 'edu.ua', 'in.ua', 'kyiv.ua',
  'com.pl', 'net.pl', 'org.pl', 'gov.pl', 'edu.pl', 'info.pl', 'waw.pl',
  'com.ru', 'net.ru', 'org.ru', 'pp.ru', 'msk.ru', 'spb.ru',
  'co.at', 'or.at', 'ac.at', 'gv.at', 'priv.at',
  'co.hu', 'org.hu', 'info.hu', 'gov.hu',
  'com.gr', 'net.gr', 'org.gr', 'gov.gr', 'edu.gr',
  'com.pt', 'edu.pt', 'gov.pt', 'org.pt',
  'com.es', 'nom.es', 'org.es', 'gob.es', 'edu.es',
  'com.ro', 'org.ro', 'tm.ro', 'nt.ro', 'gov.ro',
  'co.no', 'priv.no',
  'co.dk',
  'com.cy', 'org.cy', 'gov.cy', 'ac.cy',
  // 特殊
  'github.io', 'gitlab.io', 'pages.dev', 'workers.dev', 'vercel.app',
  'netlify.app', 'herokuapp.com', 'cloudfront.net', 'amazonaws.com',
  'azurewebsites.net', 'appspot.com', 'firebaseapp.com', 'web.app',
  'onrender.com', 'fly.dev', 'surge.sh'
]);

export function normalizeHostname(hostname) {
  if (typeof hostname !== 'string') return '';
  return hostname.trim().replace(/\.+$/, '').toLowerCase();
}

export function isIpHostname(hostname) {
  const h = normalizeHostname(hostname);
  if (!h) return false;
  if (h.includes(':')) return true; // IPv6
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(h);
}

export function getRegistrableDomain(hostname) {
  const h = normalizeHostname(hostname);
  if (!h) return '';
  if (isIpHostname(h)) return h;

  const labels = h.split('.');
  if (labels.length <= 2) return h;

  // 从最长的可能后缀开始尝试：3 段 -> 2 段
  for (let take = 3; take >= 2; take--) {
    if (labels.length <= take) continue;
    const suffix = labels.slice(-take).join('.');
    if (MULTI_LABEL_SUFFIXES.has(suffix)) {
      return labels.slice(-(take + 1)).join('.');
    }
  }
  return labels.slice(-2).join('.');
}

export function getGroupableHostname(url) {
  if (typeof url !== 'string' || !url) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = normalizeHostname(parsed.hostname);
  if (!host) return null;
  return host;
}

export function normalizeRuleDomain(input) {
  if (typeof input !== 'string') return '';
  let v = input.trim().toLowerCase();
  if (!v) return '';
  if (v.includes('://')) {
    try {
      v = new URL(v).hostname;
    } catch {
      return '';
    }
  } else {
    v = v.split('/')[0].split('?')[0].split('#')[0];
    if (v.includes('@')) v = v.split('@').pop();
    if (v.includes(':')) v = v.split(':')[0];
  }
  v = v.replace(/^\*\./, '').replace(/^\.+/, '').replace(/\.+$/, '');
  if (!v || v.includes(' ')) return '';
  return v;
}

export function matchWhitelist(hostname, list, distinguishSubdomain) {
  const host = normalizeHostname(hostname);
  if (!host || !Array.isArray(list)) return null;

  for (const item of list) {
    const rule = normalizeRuleDomain(item && item.domain);
    if (!rule) continue;
    if (host === rule) return item;
    if (!distinguishSubdomain && host.endsWith('.' + rule)) return item;
  }
  return null;
}

export function getDomainGroupKey(hostname, distinguishSubdomain) {
  const host = normalizeHostname(hostname);
  if (!host) return '';
  return distinguishSubdomain ? host : getRegistrableDomain(host);
}
