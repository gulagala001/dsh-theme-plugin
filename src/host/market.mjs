import { fetchJson } from './network.mjs';
import { atomic, json, digest } from './files.mjs';
import { join } from 'node:path';
import { HOST_VERSION, text, ThemeError } from '../shared/protocol.mjs';
import semver from 'semver';
import { hostFit } from './versions.mjs';
export const SOURCES = [
  { id: 'king', name: 'DSH 皮肤市场', url: 'https://raw.githubusercontent.com/kingOfSoySauce/dsh-skin-market/main/data/catalog.json', site: 'https://kingofsoysauce.github.io/dsh-skin-market/' },
  { id: 'workshop', name: '创意工坊', url: 'https://dsh-market.com/manifest/skins.json', fallback: 'https://raw.githubusercontent.com/zhu1090093659/dsh-web/dev/market/dist/manifest/skins.json', site: 'https://dsh-market.com' },
  { id: 'a2h', name: 'A2H 主题市场', url: 'https://dsh.a2hmarket.ai/dsh-skin/api/v1/public/skins?page=1&size=100', site: 'https://dsh.a2hmarket.ai' },
  { id: 'awesome', name: 'DSH 社区主题', url: 'https://awesome-dsh-plugin.com/plugins.json', site: 'https://dshmarket.com' },
];
const http = value => typeof value === 'string' && /^https:\/\//.test(value) ? value : '';
const images = list => [...new Set(list.flat().map(x => typeof x === 'string' ? x : x?.url || x?.full || x?.preview).map(http).filter(Boolean))].slice(0, 12);
const repository = value => {
  const match = String(value || '').match(/github\.com\/([^/]+)\/([^/#]+)(?:\/tree\/([^/]+)\/(.+))?/i);
  return match ? `${match[1]}/${match[2].replace(/\.git$/, '')}`.toLowerCase() + (match[4] ? '/' + match[4].replace(/\/+$/, '') : '') : String(value || '').toLowerCase();
};
const repositoryKey = item => {
  const key = repository(item.repo);
  const path = item.subdir || String(item.spec || '').match(/[#&]path:\/?([^&]+)$/)?.[1];
  return key.split('/').length === 2 && path ? `${key}/${path.replace(/^\/+|\/+$/g, '')}` : key;
};
function entry(source, item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  let result;
  if (source === 'king') {
    result = { originalId: item.id, name: text(item.name), description: text(item.description), author: text(item.author), repo: item.repo,
      packageName: item.package, version: item.install?.version, spec: item.install?.target,
      screenshots: images([item.media?.list?.preview, item.listScreenshot, ...(Array.isArray(item.screenshots) ? item.screenshots : [])]),
      tags: item.tags || [], modes: item.modes || [], stars: item.starsSnapshot || 0, updated: item.releaseUpdatedAt || item.updatedAt,
      license: text(item.license?.code), compatibility: item.compatibility?.dsh, subdir: typeof item.install?.subdir === 'string' ? item.install.subdir : '', kind: 'plugin' };
  } else if (source === 'workshop') {
    result = { originalId: item.id, name: text(item.name), description: item.description || item.tagline, author: text(item.author), repo: item.repo,
      version: item.version, spec: `workshop:${item.id}`, screenshots: images(Object.values(item.preview || {}).filter(p => typeof p === 'string' && URL.canParse(p, 'https://dsh-market.com/')).flatMap(p => [
        new URL(p, 'https://dsh-market.com/').href,
        `https://raw.githubusercontent.com/zhu1090093659/dsh-skins/main/skins/${encodeURIComponent(item.id)}/${p.replace(/^.*\/preview\//, 'preview/')}`,
      ])),
      tags: item.tags || [], updated: '', stars: 0, rank: item.rank, kind: 'skin-center', files: item.files || [], manifest: item };
  } else if (source === 'a2h') {
    result = { originalId: item.skinId, name: item.name, description: item.description || item.tagline, author: item.authorNickname, repo: item.repoUrl,
      packageName: item.packageName, version: item.version, spec: item.installSpec || item.packageName, screenshots: images([item.coverUrl, ...(Array.isArray(item.gallery) ? item.gallery : [])]),
      tags: item.tags || [], updated: item.updatedAt, downloads: item.installCount, stars: 0, kind: 'plugin', license: text(item.license) };
  } else {
    if (item.category !== 'theme') return null;
    const spec = (typeof item.install === 'string' ? item.install : '').match(/\sadd\s+(?:-w\s+)?(.+)$/)?.[1]?.trim()?.replace(/^['"]|['"]$/g, '');
    result = { originalId: `${item.owner}/${item.name}`, name: item.name, description: text(item.description), author: item.owner, repo: item.url,
      packageName: item.npm, version: item.version, spec: spec || (item.npm || `github:${item.owner}/${item.name}`),
      screenshots: images(Array.isArray(item.screenshots) ? item.screenshots : []), tags: [], updated: item.added, stars: item.stars || 0, downloads: item.downloads, kind: 'plugin' };
  }
  if (!result.name || !result.spec) return null;
  if (typeof result.packageName !== 'string') result.packageName = undefined;
  result.name = text(result.name); result.description = text(result.description); result.author = text(result.author);
  result.version = typeof result.version === 'string' ? result.version : '';
  result.compatibility = typeof result.compatibility === 'string' ? result.compatibility : '';
  result.tags = (Array.isArray(result.tags) ? result.tags : []).filter(t => typeof t === 'string').slice(0, 40);
  result.modes = (Array.isArray(result.modes) ? result.modes : []).filter(t => t === 'light' || t === 'dark');
  result.stars = Math.max(0, Number(result.stars) || 0); result.downloads = Math.max(0, Number(result.downloads) || 0);
  if (typeof result.spec !== 'string' || !result.name) return null;
  if (result.spec === result.packageName && semver.valid(result.version)) result.spec += '@' + result.version;
  result.repo = http(result.repo);
  const location = repositoryKey(result);
  const identity = source === 'workshop' ? `skin-center:${result.originalId}` : location.split('/').length > 2 ? `repo:${location}` : result.packageName ? `package:${result.packageName}` : location ? `repo:${location}` : `spec:${result.spec}`;
  return { ...result, hostStatus: hostFit(result.compatibility), id: `market-${digest(identity).slice(0, 24)}`, identity, source, sources: [source], sourceId: `${source}:${result.originalId}` };
}
export function normalizeCatalog(source, data) {
  if (!data || typeof data !== 'object') throw new ThemeError('catalog-format', '主题市场目录结构无法识别');
  if (source === 'a2h' && data.code !== 'OK') throw new ThemeError('catalog-service', text(data.message) || '主题市场返回业务错误');
  const items = source === 'king' ? data.skins : source === 'a2h' ? data.data?.items : source === 'awesome' ? data.plugins : data.items;
  if (!Array.isArray(items)) throw new ThemeError('catalog-format', '主题市场目录结构无法识别');
  const result = [];
  for (const item of items) {
    try {
      const value = entry(source, item);
      if (value) result.push(value);
    } catch (error) {
      // An individual row can contain a malformed URI or locale object.
      if (!(error instanceof URIError || error instanceof TypeError)) throw error;
    }
  }
  return result;
}
const variant = ({ source, spec, version }) => JSON.stringify([source, spec, version]);
const rank = { current: 2, unknown: 1, other: 0 };

// Preserve the first stable card identity, while selecting the best available
// installation. Cached input rows are owned by their individual sources.
export function mergeCatalogs(groups, originals) {
  const buckets = [], byPackage = new Map(), byRepo = new Map(), byIdentity = new Map();
  const fits = new Map();
  const fit = range => {
    if (!fits.has(range)) fits.set(range, hostFit(range));
    return fits.get(range);
  };
  for (const group of groups) for (const item of group) {
    const key = repositoryKey(item), pkg = item.packageName;
    let rows = item.identity && byIdentity.get(item.identity) || pkg && byPackage.get(pkg);
    if (!rows && item.kind !== 'skin-center' && key) {
      const related = byRepo.get(key), other = related?.[0]?.packageName;
      if (!other || !pkg || other === pkg || key.split('/').length > 2) rows = related;
    }
    if (!rows || rows[0].kind !== item.kind) buckets.push(rows = []);
    rows.push(item);
    if (item.identity) byIdentity.set(item.identity, rows);
    if (pkg) byPackage.set(pkg, rows);
    if (key && item.kind !== 'skin-center') byRepo.set(key, rows);
  }
  return buckets.map(rows => {
    const first = rows[0];
    if (rows.length === 1) return first.hostStatus === fit(first.compatibility) ? first : { ...first, hostStatus: fit(first.compatibility) };
    if (originals) originals[first.id] = rows;
    const sources = new Set(), alternatives = new Map(), screenshots = [];
    let best = first, description = first.description, stars = 0, downloads = 0;
    for (const row of rows) {
      for (const name of row.sources ?? [row.source]) sources.add(name);
      for (const alt of row.alternatives ?? []) alternatives.set(variant(alt), alt);
      alternatives.set(variant(row), { source: row.source, spec: row.spec, version: row.version });
      screenshots.push(row.screenshots);
      stars = Math.max(stars, row.stars || 0);
      downloads = Math.max(downloads, row.downloads || 0);
      if ((row.description?.length || 0) > (description?.length || 0)) description = row.description;
      if (row === best) continue;
      const current = rank[fit(best.compatibility)], candidate = rank[fit(row.compatibility)];
      if (candidate > current || candidate === current && semver.valid(row.version)
        && (!semver.valid(best.version) || semver.gt(row.version, best.version))) best = row;
    }
    alternatives.delete(variant(best));
    const item = { ...first, ...best, id: first.id, identity: first.identity, name: first.name,
      hostStatus: fit(best.compatibility), sources: [...sources], screenshots: images(screenshots),
      description, stars, downloads };
    if (alternatives.size) item.alternatives = [...alternatives.values()];
    else delete item.alternatives;
    return item;
  });
}

export class Market {
  constructor(root, { fetch = fetchJson } = {}) {
    this.path = join(root, 'catalog-cache.json');
    this.fetch = fetch;
    this.raw = [];
  }
  async load() {
    const value = await json(this.path, null).catch(() => null);
    const card = row => row && typeof row.id === 'string' && typeof row.source === 'string'
      && Array.isArray(row.tags) && Array.isArray(row.sources) && Array.isArray(row.screenshots);
    const valid = Array.isArray(value?.items) && value.items.every(card) && Array.isArray(value?.sources)
      && value.sources.every(row => typeof row?.id === 'string');
    const items = valid ? value.items : [];
    this.raw = items.flatMap(item => {
      const rows = value.originals?.[item.id];
      return Array.isArray(rows) && rows.length && rows.every(card) ? rows : [item];
    });
    this.data = valid ? { sources: value.sources, fetchedAt: value.fetchedAt,
      items: value.hostVersion === HOST_VERSION ? items : mergeCatalogs([this.raw]) } : { items: [], sources: [], fetchedAt: 0 };
  }
  async catalog(force = false) {
    if (!this.data) await (this.loading ??= this.load());
    const age = Date.now() - this.data.fetchedAt;
    if (!force && this.data.items.length && age >= 0 && age < 15 * 60 * 1000) return this.data;
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      const previous = this.raw;
      const groups = await Promise.all(SOURCES.map(async source => {
        try {
          let data, mirror = false;
          try { data = await this.fetch(source.url, { limit: 12 * 1024 * 1024, timeout: 16000 }); }
          catch (e) { if (!source.fallback) throw e; data = await this.fetch(source.fallback, { timeout: 16000 }); mirror = true; }
          let items = normalizeCatalog(source.id, data);
          if (source.id === 'a2h') {
            const total = Number(data.data.total), seen = new Set();
            if (!Number.isSafeInteger(total) || total < 0) throw new ThemeError('catalog-format', '市场返回的主题总数无效');
            const firstOccurrence = row => {
              const key = row.originalId ?? row.identity;
              if (seen.has(key)) return false;
              seen.add(key);
              return true;
            };
            items = items.filter(firstOccurrence);
            for (let page = 2; (page - 1) * 100 < total; page++) {
              const more = await this.fetch(source.url.replace('page=1', `page=${page}`), { timeout: 16000 });
              const next = normalizeCatalog('a2h', more).filter(firstOccurrence);
              if (!next.length) throw new ThemeError('catalog-format', '市场分页提前结束或重复，请刷新重试');
              items.push(...next);
            }
          }
          return { status: { ...source, state: mirror ? 'mirror' : 'online', count: items.length, updatedAt: Date.now() }, items };
        } catch (e) {
          const items = previous.filter(x => x.source === source.id);
          return { status: { ...source, state: items.length ? 'cached' : 'unavailable', count: items.length, error: e.message }, items };
        }
      }));
      const inputs = groups.map(group => group.items), originals = Object.create(null);
      this.raw = inputs.flat();
      this.data = { fetchedAt: Date.now(), sources: groups.map(g => g.status), items: mergeCatalogs(inputs, originals) };
      // Keep the previous disk format readable. Only overlapping cards need
      // extra rows so a failed source can recover its own version after restart.
      try { await atomic(this.path, { ...this.data, hostVersion: HOST_VERSION, originals }); }
      catch { this.data.cacheWarning = '目录已更新，无法写入本地缓存。'; }
      return this.data;
    })().finally(() => { this.inflight = null; });
    return this.inflight;
  }
  async find(id) { const data = await this.catalog(); const item = data.items.find(x => x.id === id); if (!item) throw new ThemeError('theme-missing', '主题已不在市场目录中，请刷新后重试'); return item; }
}
