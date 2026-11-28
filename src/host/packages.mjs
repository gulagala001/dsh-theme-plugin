import { mkdir, writeFile, readdir, cp, realpath } from 'node:fs/promises';
import { join, dirname, basename, relative } from 'node:path';
import { createGunzip } from 'node:zlib';
import { Readable } from 'node:stream';
import tar from 'tar-stream';
import { unzipSync } from 'fflate';
import { download, fetchJson } from './network.mjs';
import { inside, exists, json, walk, digest } from './files.mjs';
import { ThemeError } from '../shared/protocol.mjs';
const MAX_BYTES = 512 * 1024 * 1024;
export async function publishedFallback(root, target, options = {}) {
  const pkg = await json(join(root, 'package.json'), {});
  const repository = value => String(typeof value === 'string' ? value : value?.url || '').replace(/^git\+/, '').replace(/\.git\/?$/, '').replace(/\/$/, '').toLowerCase();
  if (!pkg.name || !pkg.version || !repository(pkg.repository)) return null;
  let manifest;
  try { manifest = await fetchJson(`https://registry.npmjs.org/${encodeURIComponent(pkg.name)}/${encodeURIComponent(pkg.version)}`, options); }
  catch (e) { if (e.details?.status === 404) return null; throw e; }
  // A package with the same name is not necessarily the same author's theme.
  if (manifest.name !== pkg.name || manifest.version !== pkg.version || repository(manifest.repository) !== repository(pkg.repository)) return null;
  return acquire({ spec: `${pkg.name}@${pkg.version}` }, target, options);
}
export async function extract(bytes, folder, { subdir = '' } = {}) {
  await mkdir(folder, { recursive: true });
  let count = 0, total = 0, archiveRoot;
  if (subdir) inside(folder, subdir);
  const included = name => {
    const clean = name.replace(/^\.\//, ''), parts = clean.split('/');
    inside(folder, clean);
    if (parts.some(part => ['node_modules', '.git', '.local', '__MACOSX'].includes(part))) return false;
    if (!subdir) return true;
    archiveRoot ||= parts[0];
    const relative = parts.slice(1).join('/');
    return relative === subdir || relative.startsWith(subdir.replace(/\/$/, '') + '/');
  };
  const save = async (name, data) => {
    if (!name || name.endsWith('/')) return;
    if (++count > 6000 || (total += data.length) > MAX_BYTES) throw new ThemeError('archive-size', '主题解压后超过大小限制');
    const path = inside(folder, name.replace(/^\.\//, ''));
    await mkdir(dirname(path), { recursive: true }); await writeFile(path, data, { mode: 0o600 });
  };
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    let expanded = 0, entries = 0;
    const files = unzipSync(bytes, { filter: file => {
      if (!included(file.name)) return false;
      expanded += file.originalSize; entries++;
      if (entries > 6000 || expanded > MAX_BYTES) throw new ThemeError('archive-size', '主题压缩包展开大小超过限制');
      return !file.name.endsWith('/');
    } });
    for (const [name, data] of Object.entries(files)) await save(name, data);
  } else {
    const parser = tar.extract();
    await new Promise((resolvePromise, reject) => {
      parser.on('entry', (header, stream, next) => {
        (async () => {
          if (!included(header.name)) { stream.resume(); stream.on('end', next); return; }
          if (!['file', 'directory'].includes(header.type)) throw new ThemeError('archive-type', `不支持的主题归档条目：${header.name}`);
          inside(folder, header.name.replace(/^\.\//, ''));
          if (header.size > MAX_BYTES - total) throw new ThemeError('archive-size', '主题解压后超过大小限制');
          const chunks = [];
          for await (const chunk of stream) chunks.push(chunk);
          if (header.type === 'file') await save(header.name, Buffer.concat(chunks));
          next();
        })().catch(e => { parser.destroy(e); reject(e); });
      });
      parser.on('finish', resolvePromise); parser.on('error', reject);
      const input = Readable.from(bytes);
      if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
        const gunzip = createGunzip(); gunzip.on('error', reject); parser.on('error', () => gunzip.destroy()); input.pipe(gunzip).pipe(parser);
      } else input.pipe(parser);
    });
  }
  let root = subdir ? join(folder, archiveRoot || '', subdir) : folder;
  if (!await exists(root)) throw new ThemeError('package-subdirectory', '主题来源指定的子目录不存在');
  for (let depth = 0; depth < 3; depth++) {
    const entries = await readdir(root, { withFileTypes: true });
    if (entries.length !== 1 || !entries[0].isDirectory()) break;
    root = join(root, entries[0].name);
  }
  return { root, bytes: total, files: count };
}
export function githubSpec(spec, repoUrl = '') {
  let raw = spec?.replace(/^git\+/, '');
  if (!raw?.startsWith('github:')) {
    const match = (repoUrl || raw || '').match(/^https:\/\/github\.com\/([^/]+)\/([^/#]+)(?:\/tree\/([^/]+)(?:\/(.+))?)?\/?$/);
    if (!match) return null;
    return { repo: `${match[1]}/${match[2].replace(/\.git$/, '')}`, ref: match[3] || 'HEAD', subdir: match[4] || '' };
  }
  const match = raw.match(/^github:([^/#]+\/[^/#]+)(?:#(.*))?$/);
  if (!match) throw new ThemeError('install-source', '无法识别 GitHub 主题来源');
  const fragments = (match[2] || '').split('&').filter(Boolean);
  const path = fragments.find(x => x.startsWith('path:'))?.slice(5).replace(/^\/+|\/+$/g, '') || '';
  return { repo: match[1].replace(/\.git$/, ''), ref: fragments.find(x => !x.startsWith('path:')) || 'HEAD', subdir: path };
}
const gitRefs = new Map();
export async function resolveGitRef(repo, ref = 'HEAD', { signal } = {}) {
  if (/^[a-f0-9]{40}$/i.test(ref)) return ref;
  const key = `${repo}#${ref}`;
  if (gitRefs.has(key) && Date.now() - gitRefs.get(key).at >= 600000) gitRefs.delete(key);
  if (!gitRefs.has(key)) gitRefs.set(key, { at: Date.now(), value: (async () => {
    try { const value = await fetchJson(`https://api.github.com/repos/${repo}/commits/${encodeURIComponent(ref)}`, { signal }); if (/^[a-f0-9]{40}$/i.test(value.sha)) return value.sha; }
    catch (error) { if (signal?.aborted) throw error; }
    // Public Git advertisements do not consume the unauthenticated REST quota.
    const { bytes } = await download(`https://github.com/${repo}.git/info/refs?service=git-upload-pack`, { signal, limit: 8 * 1024 * 1024 });
    const refs = new Map([...bytes.toString('utf8').matchAll(/([a-f0-9]{40}) (HEAD|refs\/[^\s\0]+)/g)].map(x => [x[2], x[1]]));
    const sha = refs.get(ref) || refs.get(`refs/heads/${ref}`) || refs.get(`refs/tags/${ref}^{}`) || refs.get(`refs/tags/${ref}`);
    if (!sha) throw new ThemeError('source-version', `无法找到主题的源码版本：${repo}#${ref}`);
    return sha;
  })().catch(e => { gitRefs.delete(key); throw e; }) });
  return gitRefs.get(key).value;
}
export async function acquire(entry, target, { signal } = {}) {
  await mkdir(target, { recursive: true });
  const spec = entry.spec || entry.source?.spec;
  if (entry.kind === 'skin-center' && entry.files?.length) {
    const root = join(target, 'package'); await mkdir(root, { recursive: true });
    let commit;
    const resources = [];
    let total = 0, onlyPinned = true;
    for (const name of entry.files) {
      const path = inside(root, name);
      let data;
      try {
        data = await download(`https://dsh-market.com/assets/skins/${encodeURIComponent(entry.originalId)}/${name}`, { signal, limit: 35 * 1024 * 1024 });
        onlyPinned = false;
      } catch (e) {
        signal?.throwIfAborted();
        commit ??= await resolveGitRef('zhu1090093659/dsh-skins', 'main', { signal });
        data = await download(`https://raw.githubusercontent.com/zhu1090093659/dsh-skins/${commit}/skins/${encodeURIComponent(entry.originalId)}/${name}`, { signal, limit: 35 * 1024 * 1024 });
      }
      resources.push({ name, url: data.url, sha256: digest(data.bytes) });
      total += data.bytes.length; if (total > MAX_BYTES) throw new ThemeError('package-size', '主题资源总大小超过限制');
      await mkdir(dirname(path), { recursive: true }); await writeFile(path, data.bytes);
    }
    resources.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const fingerprint = digest(JSON.stringify(resources.map(({ name, sha256 }) => [name, sha256])));
    const resolved = onlyPinned ? commit : 'sha256:' + fingerprint;
    return { root, resolved, digest: fingerprint, source: { url: entry.repo, spec, resolved, market: entry.source, resources }, bytes: total };
  }
  const git = githubSpec(spec);
  let fetched, resolved = spec, sourceUrl = entry.repo || spec;
  if (git) {
    const ref = await resolveGitRef(git.repo, git.ref, { signal });
    fetched = await download(`https://codeload.github.com/${git.repo}/tar.gz/${encodeURIComponent(ref)}`, { signal, limit: 256 * 1024 * 1024, timeout: 90000 });
    resolved = ref;
  } else if (/^https:\/\//.test(spec || '')) {
    fetched = await download(spec, { signal, limit: 256 * 1024 * 1024, timeout: 90000 });
  } else {
    const match = String(spec || '').match(/^(@[^/@\s]+\/[^/@\s]+|[^/@\s]+)(?:@([^/\s]+))?$/);
    if (!match) throw new ThemeError('install-source', '缺少可识别的主题下载来源');
    const manifest = await fetchJson(`https://registry.npmjs.org/${encodeURIComponent(match[1])}/${encodeURIComponent(match[2] || 'latest')}`, { signal });
    if (!manifest.dist?.tarball) throw new ThemeError('install-source', 'npm 主题缺少发行包');
    fetched = await download(manifest.dist.tarball, { signal, limit: 256 * 1024 * 1024, timeout: 90000 });
    if (manifest.dist.integrity) {
      const { createHash } = await import('node:crypto');
      const values = manifest.dist.integrity.split(/\s+/);
      if (!values.some(item => { const [algorithm, value] = item.split('-'); return ['sha512', 'sha256'].includes(algorithm) && createHash(algorithm).update(fetched.bytes).digest('base64') === value; })) throw new ThemeError('package-integrity', '主题发行包摘要不匹配');
    }
    resolved = `${manifest.name}@${manifest.version}`;
  }
  const unpacked = await extract(fetched.bytes, target, { subdir: git?.subdir });
  const root = unpacked.root;
  if (!await exists(root)) throw new ThemeError('package-subdirectory', '主题来源指定的子目录不存在');
  return { ...unpacked, root, digest: digest(fetched.bytes), resolved, source: { spec, url: sourceUrl, resolved, market: entry.source } };
}
export async function candidates(root, hint = {}) {
  const found = [];
  async function inspect(folder, depth = 0) {
    if (depth > 5 || found.length > 300) return;
    if (await exists(join(folder, 'theme.json'))) {
      const m = await json(join(folder, 'theme.json')).catch(() => null);
      if (m?.format === 'dsh-theme-plugin/v1' || m?.schemaVersion === 1 || m?.format === 'dsh-dream-skin/pack') found.push(folder);
    }
    if (await exists(join(folder, 'skin.json'))) { if (!found.includes(folder)) found.push(folder); return; }
    if (await exists(join(folder, 'package.json'))) {
      const pkg = await json(join(folder, 'package.json'));
      if (pkg.dsh?.client) { if (!found.includes(folder)) found.push(folder); return; }
    }
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (entry.isDirectory() && !['node_modules', '.git', 'test', 'tests', 'docs', 'assets', 'preview'].includes(entry.name)) await inspect(join(folder, entry.name), depth + 1);
      if (entry.isFile() && /\.omd-skin\.json$|\.dsh-theme\.json$/.test(entry.name)) found.push(join(folder, entry.name));
    }
  }
  await inspect(root);
  if (hint.packageName) {
    const match = [];
    for (const dir of found) if ((await json(join(dir, 'package.json'), {}).catch(() => ({}))).name === hint.packageName) match.push(dir);
    if (match.length) return match;
  }
  const idMatch = found.filter(dir => basename(dir) === hint.originalId || basename(dir) === hint.subdir?.split('/').at(-1));
  return idMatch.length ? idMatch : found;
}
export async function copyLocal(input, target) {
  const root = await realpath(input); await walk(root);
  await cp(root, target, { recursive: true, filter: path => !/(^|\/)(node_modules|\.git|\.local)(\/|$)/.test(relative(root, path)) });
  return target;
}
