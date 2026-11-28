import { ThemeError } from '../shared/protocol.mjs';
import { BlockList, isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';

const excluded = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) excluded.addSubnet(address, prefix, 'ipv4');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]])
  excluded.addSubnet(address, prefix, 'ipv6');
export function isPublicAddress(address) {
  const family = isIP(address);
  return family === 4 ? !excluded.check(address, 'ipv4')
    : family === 6 && globalV6.check(address, 'ipv6') && !excluded.check(address, 'ipv6');
}
export function publicUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port)
    throw new ThemeError('source-url', '主题来源必须是公开 HTTPS 地址');
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || (isIP(host) && !isPublicAddress(host)))
    throw new ThemeError('source-url', '市场下载不能访问私有网络');
  return url;
}
// Validate the answers used by this socket. HTTPS still verifies the URL hostname.
export function publicLookup(host, options, callback) {
  lookup(host, { all: true, family: options.family || 0 }).then(addresses => {
    if (!addresses.length || !addresses.every(row => isPublicAddress(row.address)))
      throw new ThemeError('source-url', '市场下载不能访问私有网络');
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  }).catch(callback);
}
export async function download(url, { limit = 30 * 1024 * 1024, timeout = 25000, signal, headers = {}, method = 'GET' } = {}) {
  let target = publicUrl(url);
  const combined = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
  let outgoing = new Headers({ 'User-Agent': 'dsh-theme-plugin/0.2', ...headers });
  for (let redirects = 0; redirects < 6; redirects++) {
    const response = await new Promise((done, fail) => {
      request(target, { method, agent: false, lookup: publicLookup, signal: combined, headers: Object.fromEntries(outgoing) }, done).on('error', fail).end();
    });
    try {
      const status = response.statusCode;
      if ([301, 302, 303, 307, 308].includes(status)) {
        if (!response.headers.location) throw new ThemeError('download', '下载重定向缺少地址');
        const next = publicUrl(new URL(response.headers.location, target));
        if (next.origin !== target.origin) {
          for (const field of ['authorization', 'cookie', 'proxy-authorization']) outgoing.delete(field);
        }
        target = next; continue;
      }
      if (status < 200 || status >= 300) throw new ThemeError('download', `来源返回 HTTP ${status}`, { status, url: target.origin + target.pathname });
      if (Number(response.headers['content-length']) > limit) throw new ThemeError('package-size', '下载文件超过大小限制');
      const parts = []; let size = 0;
      for await (const part of response) {
        size += part.length; if (size > limit) throw new ThemeError('package-size', '下载文件超过大小限制');
        parts.push(part);
      }
      return { bytes: Buffer.concat(parts, size), url: target.href, type: response.headers['content-type'] || '', status, headers: response.headers };
    } finally { response.destroy(); }
  }
  throw new ThemeError('download', '来源重定向过多');
}
export const fetchJson = async (url, options) => {
  const data = await download(url, options);
  try { return JSON.parse(data.bytes.toString('utf8')); }
  catch { throw new ThemeError('catalog-format', '来源返回的内容不是有效 JSON'); }
};
