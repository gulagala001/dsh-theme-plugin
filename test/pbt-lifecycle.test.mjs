import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { setImmediate as tick } from 'node:timers/promises';
import { Library } from '../src/host/store.mjs';
import { createClient } from '../src/client/store.mjs';

async function temporary(t) {
  const folder = await mkdtemp(join(tmpdir(), 'theme-lifecycle-'));
  t.after(() => rm(folder, {recursive:true, force:true}));
  return folder;
}

// 960eaafb. The version used in diagnostics must be the installed package's
// version, independent of the SDK used to compile the distribution.
test('each host target has the exact package and default theme versions in repair instructions', async t => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url)));
  for (const host of ['0.2.2-rc.3', '0.3.0-alpha.1', '0.4.0']) {
    const folder = await temporary(t), src = join(folder,'src/shared'), module = join(src, 'protocol.mjs');
    await mkdir(src, {recursive:true});
    const version = '0.3.14-dsh.' + host;
    await writeFile(join(folder,'package.json'),JSON.stringify({...manifest,version}));
    await copyFile(new URL('../src/shared/protocol.mjs', import.meta.url),module);
    const protocol = await import(pathToFileURL(module));
    assert.equal(protocol.VERSION, version);
    assert.equal(protocol.HOST_VERSION, host);
    const actual = '0.3.0-alpha.3';
    protocol.bindHostVersion(actual);
    assert.equal(protocol.BUILTINS.find(t=>t.native).version,actual);
    assert(protocol.repairTask({}).includes(version));
    assert(protocol.repairTask({}).includes(actual));
  }
});

const item = (id, digest) => ({ id, digest, report:{ok:true}, source:{spec:id + '/' + digest} });

// a7ef6c67, e1c2269a. Preview ownership covers the candidate, its rollback
// predecessor and both digests until a single matching receipt settles.
test('every preview settlement and delayed receipt preserves the committed revision across a cold load', async t => {
  for (const finish of ['commit','fail']) for (const replace of ['first','second']) {
    const folder = await temporary(t), library = new Library(folder);
    await library.initialize();
    for (const id of ['first','second']) await library.add(item(id,'old'));
    const previous = await library.begin('first');
    await library.commit(previous.token);
    const candidate = await library.begin('second');
    const revision = await library.snapshot();
    await assert.rejects(library.begin('first'),{code:'activation-busy'});
    await assert.rejects(library.commit(previous.token),{code:'activation-expired'});
    await library.fail(previous.token, 'late');
    assert.deepEqual(await library.snapshot(),revision);
    await library.add(item(replace,'new'));
    await library[finish](candidate.token,'fixture');
    const expected = finish==='commit'?'second':'first';
    const cold = new Library(folder);
    await cold.initialize();
    const snapshot = await cold.snapshot();
    assert.equal(snapshot.active,expected);
    assert.equal(snapshot.activeDigest,'old');
    assert.equal(snapshot.pending,null);
    const replaced = snapshot.themes.find(t=>t.id===replace);
    assert.equal(replaced.digest,'new');
    assert.equal(replaced.previousRevision.digest,'old');
    await assert.rejects(cold.commit(candidate.token),{code:'activation-expired'});
  }
});

test('a write owns its nested data before it waits and snapshots cannot mutate later state', async t => {
  const library = new Library(await temporary(t));
  await library.initialize();
  for (const [action,field] of [['add','themes'],['issue','issues']]) {
    for (const id of ['first','second','first']) {
      const input = item(id,'valid'), writing = library[action](input);
      input.source.spec = 'after call';
      const result = await writing;
      result[field].find(row=>row.id===id).source.spec = 'after publication';
      input.source.spec = 'after completion';
      const state = await library.snapshot();
      assert.equal(state[field].find(row=>row.id===id).source.spec,id + '/valid');
      assert.equal(state[field].filter(row=>row.id===id).length,1);
    }
  }
});

test('only a live preview may commit, including the exact deadline and a restarted process', async t => {
  const library = new Library(await temporary(t));
  await library.initialize();
  t.mock.method(Date,'now',()=>1000);
  for (const delta of [-1,0,1]) {
    const preview = await library.begin('default');
    library.state.pending.deadline = Date.now()+delta;
    if (delta < 1) {
      await assert.rejects(library.commit(preview.token),{code:'activation-expired'});
      await library.fail(preview.token,'expired');
    } else await library.commit(preview.token);
  }
  const before = await library.begin('default');
  const cold = new Library(library.root);
  await cold.initialize();
  await assert.rejects(cold.commit(before.token), {code:'activation-expired'});
});

function frontend(t, send) {
  const original = new Map(['BroadcastChannel','window','fetch'].map(k => [k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  let broadcast, off = 0;
  const state = { selected:'default', active:true, skins:[] };
  Object.assign(globalThis, { window:new EventTarget(), BroadcastChannel:class {
    constructor() { broadcast = this; }
    postMessage() {}
    close() {}
  }, fetch:async (path, options)=>({ok:true,json:()=>send(path.split('/').at(-1),JSON.parse(options.body))}) });
  const client = createClient({get(){}}, {getSnapshot:()=>state, subscribe:()=>()=>off++, select:id=>{state.selected=id;},reset(){}});
  t.after(async () => {
    try { await client.dispose(); }
    finally { for (const [k,desc] of original) if (desc) Object.defineProperty(globalThis,k,desc); else delete globalThis[k]; }
  });
  return { client, broadcast, state, off:()=>off };
}

// ac0224c6. Coalesce notifications without dropping a change that arrives
// while the earlier revision is still being fetched or applied.
test('a burst of library receipts needs one active read and at most one trailing read', async t => {
  let total = 0;
  const base = { revision:1, active:'default', themes:[] };
  const f = frontend(t, async action => {
    assert.equal(action,'state');
    const n = ++total;
    await tick();
    return {...base,revision:n+1,active:n===1?'default':'glyph-motion'};
  });
  await f.client.start(base);
  for (let i=0;i<30;i++) f.broadcast.onmessage({data:{revision:i?3:2}});
  for (let i=0;i<5;i++) await tick();
  assert.equal(total,2);
  assert.equal(f.client.getSnapshot().revision,3);
  assert.equal(f.state.selected,'glyph-motion');
  for (const revision of [1,3,2,3]) f.broadcast.onmessage({data:{revision}});
  await tick();
  assert.equal(total,2);
});

test('concurrent and repeated disposal has one appearance owner and no late writes', async t => {
  const f = frontend(t, () => assert.fail('unexpected request'));
  await f.client.start({ revision:1,active:'default',themes:[] });
  await Promise.all(Array.from({length:8},()=>f.client.dispose()));
  await f.client.dispose();
  assert.equal(f.off(),1);
});
