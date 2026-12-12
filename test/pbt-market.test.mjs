import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { Market, mergeCatalogs, normalizeCatalog, SOURCES } from '../src/host/market.mjs';
import { marketView, themeIndex } from '../src/client/market-view.mjs';
import { themeDetails } from '../src/client/store.mjs';
import { HOST_VERSION } from '../src/shared/protocol.mjs';

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'theme-market-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const king = (id, version, compatibility) => ({ id, name: 'Theme ' + id, package: '@example/' + id, repo: 'https://github.com/example/skins',
  install: { target: '@example/' + id, version }, compatibility: { dsh: compatibility }, tags: [id, 'Demo'], screenshots: ['https://fixture.invalid/' + id] });
const rows = data => normalizeCatalog('king', { skins: data });
const permute = rows => rows.length ? rows.flatMap((row, i) => permute(rows.filter((_, j) => j !== i)).map(rest => [row, ...rest])) : [[]];

// 5e68decb, 9c6ebcbb. Compatibility precedes version, groups preserve all
// candidates, and a retry must not use data mutated by a previous merge.
test('every source order preserves one compatible winner and disjoint alternatives without mutating input', () => {
  const versions = rows([king('a', '1.9.0', '0.0.1'), king('a', '1.8.0'), king('a', '1.1.0', HOST_VERSION), king('a', '1.2.0', HOST_VERSION)]);
  for (const list of permute(versions)) {
    const input = structuredClone(list), result = mergeCatalogs([list]);
    assert.deepEqual(list, input);
    assert.equal(result.length, 1);
    assert.equal(result[0].version, '1.2.0');
    assert.equal(result[0].hostStatus, 'current');
    assert.deepEqual(result[0].alternatives.map(x => x.version).sort(), ['1.1.0', '1.8.0', '1.9.0']);
    assert.deepEqual(mergeCatalogs([result, result]), result);
  }
});

test('a malformed individual record does not discard valid neighbors and distinct root packages stay distinct', () => {
  for (const bad of [null, undefined, 3, false, {}, { name: 'missing install', screenshots: 2 }]) {
    const list = rows([king('a', '1.0.0'), bad, king('b', '1.0.0')]);
    assert.equal(list.length, 2);
    assert.equal(mergeCatalogs([list, list]).length, 2);
  }
  assert.equal(normalizeCatalog('workshop', { items: [{ id: 'a', name: 'A', preview: { a: 2, b: 'http://[' } }] }).length, 1);
});

test('cached losers survive a cold partial outage, and simultaneous refreshes fetch each source once', async t => {
  const root = await temporary(t);
  let phase = 0;
  const calls = [];
  const fetch = async url => {
    const source = SOURCES.find(row => row.url === url).id;
    calls.push(source);
    if (source === 'king') {
      if (phase === 1) throw Error('offline');
      return { skins: [king('a', '1.0.1')] };
    }
    if (source === 'awesome') return { plugins: phase === 1 ? [] : [{ category: 'theme', owner: 'example', name: 'a', npm: '@example/a', version: '1.2.0' }] };
    return source === 'a2h' ? { code: 'OK', data: { items: [], total: 0 } } : { items: [] };
  };
  const first = new Market(root, { fetch });
  const replies = await Promise.all(Array.from({ length: 16 }, () => first.catalog(true)));
  assert(replies.every(reply => reply === replies[0]));
  assert.equal(calls.length, SOURCES.length);
  assert.equal(replies[0].items[0].version, '1.2.0');
  assert.equal(Object.hasOwn(replies[0], 'originals'), false);
  phase = 1;
  const cold = await new Market(root, { fetch }).catalog(true);
  assert.equal(cold.items.length, 1);
  assert.equal(cold.items[0].version, '1.0.1');
  assert.equal(cold.sources.find(source => source.id === 'king').state, 'cached');
  assert.deepEqual(cold.items[0].sources, ['king']);
  phase = 2;
  assert.equal((await new Market(root, { fetch }).catalog(true)).items[0].version, '1.2.0');
});

test('a legacy cache is usable offline, while a local cache-write failure keeps the fresh view', async t => {
  const root = await temporary(t), file = join(root, 'catalog-cache.json');
  await writeFile(file, JSON.stringify({ fetchedAt: Date.now(), sources: [], items: rows([king('old', '1.0.0')]) }));
  const cold = await new Market(root, { fetch: () => assert.fail('unexpected fetch') }).catalog();
  assert.equal(cold.items[0].name, 'Theme old');
  const fresh = await new Market(file, { fetch: async url => {
    if (url === SOURCES[0].url) return { skins: [king('fresh', '1.0.0')] };
    throw Error('offline');
  } }).catalog(true);
  assert.equal(fresh.items[0].name, 'Theme fresh');
  assert(fresh.cacheWarning);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).items[0].name, 'Theme old');
  assert.deepEqual(await readdir(root), ['catalog-cache.json']);
});

test('indexed views agree with independent scans across mixed queries, filters, both orders and package aliases', () => {
  const catalog = rows(Array.from({ length: 37 }, (_, index) => ({ ...king('id' + index, '1.0.0'), updatedAt: String(40 - index),
    description: '中文 ' + index, starsSnapshot: index % 5, screenshots: index % 3 ? [] : ['https://fixture.invalid/a'] })));
  const view = marketView(catalog), state = { catalog: { items: catalog }, themes: catalog.filter((_, i) => i % 2).reverse().map(item =>
    ({ id: 'installed-' + item.id, linked: { packageName: item.packageName }, report: { ok: true } })) };
  const index = { catalog: themeIndex(catalog), installed: themeIndex(state.themes) };
  for (const query of ['ID', '中文 3', 'unknown', '']) for (const tag of ['all', 'Demo', 'id1']) for (const source of ['all', 'king', 'none']) {
    for (const sort of ['latest', 'popular']) {
      const expected = catalog.filter(x => (source === 'all' || x.sources.includes(source)) && (tag === 'all' || x.tags.includes(tag))
        && [x.name, x.author, x.description, ...x.tags].join(' ').toLowerCase().includes(query.toLowerCase()));
      expected.sort((a, b) => sort === 'latest' ? b.updated.localeCompare(a.updated)
        : Number(!!b.screenshots.length) - Number(!!a.screenshots.length) || b.stars - a.stars || b.downloads - a.downloads);
      assert.deepEqual(view.select(query, source, tag, sort), expected);
    }
  }
  for (const item of [...catalog, ...state.themes]) assert.deepEqual(themeDetails(state, item, index), themeDetails(state, item));
});

// ecf5116f. Only accepted rows own a page identity. Neither a malformed
// earlier row nor a repeated page can hide a later valid result.
test('paged catalogs keep each valid id exactly once, or retain the last complete source', async t => {
  const root = await temporary(t);
  const card = skinId => ({skinId, name:'Skin '+skinId,packageName:'@demo/skin-'+skinId,version:'1.0.0'});
  let issue;
  const market = new Market(root, {fetch:async url => {
    const source = SOURCES.find(item=>item.url===url)?.id;
    if (source === 'king') return { skins:[] };
    if (source === 'awesome') return { plugins:[] };
    if (source === 'workshop') return { items:[] };
    const page = Number(new URL(url).searchParams.get('page'));
    const first = Array.from({length:98},(_,i)=>card(i));
    const later = [card(98),card(99),card(99),card(100)];
    const items = page === 1 ? [...first, {skinId:98}, null] : issue === 'empty' ? []
      : issue === 'repeated' ? [...first,{}] : issue === 'malformed' ? [null,{skinId:102}] : later;
    return {code:'OK',data:{total:issue==='invalid-total'?-1:101,items}};
  }});
  for (issue of [null, 'empty','repeated','malformed','invalid-total',null]) {
    const response = await market.catalog(true);
    const source = response.sources.find(s=>s.id==='a2h');
    assert.equal(source.state,issue?'cached':'online',issue);
    assert.equal(source.count,101);
    assert.deepEqual(response.items.map(item=>item.originalId).sort((a,b)=>a-b),Array.from({length:101},(_,i)=>i));
  }
});

test('malformed translated labels or optional fields cannot poison adjacent market cards', () => {
  const valid = king('accepted','1.0.0');
  for (const value of [{zh:{},en:'English'}, {zh:123,en:'English'}, {zh:['bad'],en:'English'}]) {
    const [card, other] = rows([{...valid,name:value,author:value,description:value},king('next','1.0.0')]);
    assert.equal(card.name,'English');
    assert.equal(card.author,'English');
    assert.equal(card.description,'English');
    assert.equal(other.name,'Theme next');
  }
  const source = {category:'theme', owner:'owner', name:'valid',npm:'@owner/valid'};
  for (const install of [{match:'bad'},false,[],null]) {
    const result = normalizeCatalog('awesome',{plugins:[{...source,name:'other',install},source]});
    assert(result.some(card=>card.name==='valid'));
  }
});
