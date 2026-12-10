import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { archiveHls } from '../api/download-hls.mjs';
import { createDownloads, downloadSelection } from '../api/downloads.mjs';

const signal = new AbortController().signal;
const user = { id: 'viewer-test', role: 'viewer' };
async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), 'watchlocal-download-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function until(check) {
  for (let i = 0; i < 200; i++) { if (await check()) return; await wait(10); }
  assert.fail('Download did not reach the expected state');
}
const leaf = file => '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\n' + file + '\n#EXT-X-ENDLIST\n';

test('downloads retain video, selected audio, captions, byte ranges, HLS keys and relative playlist locations', async t => {
  const dir = await temporary(t), fetched = [], ticks = [];
  const master = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",URI="audio.m3u8"\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="English",URI="sub.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=200,RESOLUTION=1280x720,AUDIO="a",SUBTITLES="s"\nvideo.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=100,RESOLUTION=320x180\nlow.m3u8\n';
  const content = {
    'master.m3u8': master, 'audio.m3u8': leaf('audio.aac'), 'sub.m3u8': leaf('sub.vtt'),
    'video.m3u8': '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXT-X-MAP:URI="media.mp4",BYTERANGE="16@0"\n#EXTINF:6,\n#EXT-X-BYTERANGE:32@16\nmedia.mp4\n#EXTINF:6,\n#EXT-X-BYTERANGE:32\nmedia.mp4\n#EXT-X-ENDLIST\n',
    'audio.aac': Buffer.alloc(12, 1), 'sub.vtt': 'WEBVTT\n', 'key.bin': Buffer.alloc(16, 2), 'media.mp4': Buffer.alloc(80, 3),
  };
  const fetchResource = async (url, { headers }) => {
    assert.equal(headers.referer, 'https://movies.example/');
    assert.equal(headers.cookie, undefined);
    const file = new URL(url).pathname.slice(1); fetched.push(file);
    return Object.hasOwn(content,file) ? new Response(content[file]) : new Response('', { status: 404 });
  };
  const size = await archiveHls({ master: 'https://download.example/master.m3u8', headers: { Referer: 'https://movies.example/', Cookie: 'fixture' } }, dir, { signal, progress: p => ticks.push(p), fetchResource });
  assert.equal(size, 115); assert.equal(ticks.at(-1).complete, ticks.at(-1).total);
  assert.equal(fetched.filter(f => f === 'media.mp4').length, 1); assert.ok(!fetched.includes('low.m3u8'));
  const files = await readdir(dir);
  for (const f of files.filter(n => n.endsWith('.m3u8'))) {
    const text = await readFile(join(dir,f),'utf8'); assert.doesNotMatch(text,/https?:|key\.bin|media\.mp4|low\.m3u8/);
    for (const match of text.matchAll(/(?:URI="|^)((?:p|a)\d+\.\w+)/gm)) assert.ok(files.includes(match[1]));
  }
  assert.ok((await Promise.all(files.filter(n=>n.endsWith('.m3u8')).map(f=>readFile(join(dir,f),'utf8')))).some(text=>text.includes('#EXT-X-BYTERANGE:32@16')));
});

test('only complete public VOD resources can enter the saved library', async t => {
  const dir = await temporary(t), source = { master:'https://archive.example/index.m3u8' };
  const dangling = leaf('seg.ts').replace('#EXTINF', '#EXT-X-MAP:URI=https://archive.example/init.mp4\n#EXTINF');
  for (const playlist of [leaf('https://127.0.0.1/private'),leaf('file:///tmp/media'),leaf('seg.ts').replace('#EXT-X-ENDLIST',''),dangling]) {
    let calls = 0;
    await assert.rejects(archiveHls(source, dir, { signal, progress:()=>{}, fetchResource:async()=>{ calls++; return new Response(playlist); } }));
    assert.equal(calls,1);
  }
});

test('a temporary media failure is retried and sidecar captions are stored as seekable local files', async t => {
  const directory = await temporary(t);
  const base = 'https://captions.example/index.m3u8';
  const playlist = leaf('video.ts').replace('#EXTINF:6,', '#EXTINF:121,');
  const track = { name: 'English', language: 'en', url: 'https://captions.example/english.vtt' };
  const subtitles = {
    tracks: async () => [track],
    timeline: async (master, origin) => { assert.equal(master, playlist); assert.equal(origin, base); return { duration: 121, pts: 90000 }; },
    cues: async url => { assert.equal(url, track.url); return [{ start: 59, end: 61, body: 'Across the minute' }]; },
  };
  let attempts = 0;
  await archiveHls({ master: base }, directory, { signal, progress() {}, subtitles, fetchResource: async url => {
    if (url === base) return new Response(playlist);
    return ++attempts === 1 ? new Response('', { status: 503 }) : new Response('video');
  } });
  assert.equal(attempts, 2);
  assert.equal(await readFile(join(directory, 'a0.ts'), 'utf8'), 'video');
  assert.match(await readFile(join(directory, 'index.m3u8'), 'utf8'), /URI="c0\.m3u8"[\s\S]+video\.m3u8/);
  assert.match(await readFile(join(directory, 'video.m3u8'), 'utf8'), /a0\.ts/);
  const list = await readFile(join(directory, 'c0.m3u8'), 'utf8');
  const data = await readFile(join(directory, 'c0.vtt'));
  const segments = [...list.matchAll(/#EXT-X-BYTERANGE:(\d+)@(\d+)\nc0\.vtt/g)].map(([, length, offset]) => data.subarray(+offset, +offset + +length).toString());
  assert.equal(segments.length, 3);
  for (const segment of segments) assert.match(segment, /^WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:90000/);
  assert.match(segments[0], /Across the minute/);
  assert.match(segments[1], /Across the minute/);
  assert.doesNotMatch(segments[2], /Across the minute/);
});

test('season and episode requests coalesce, publish atomically, survive a restart and enforce removal ownership', async t => {
  const directory = await temporary(t);
  const metadata = async path => path.includes('/season/') ? { name: 'Specials', episodes: [
    { id: 11, episode_number: 1, air_date: '2020-01-01' }, { id: 12, episode_number: 2, air_date: '2020-01-02' }, { id: 13, episode_number: 3, air_date: '2999-01-01' },
  ] } : { id: 95, name: 'A show' };
  const hold = Promise.withResolvers(), started = Promise.withResolvers(), attempts = [];
  const resolve = async (id,kind,s,e,server,fresh,{exclude}) => ({provider: exclude.length ? 'backup' : 'first', master:'unused', episode:e});
  const archive = async (source, dir) => {
    attempts.push([source.episode,source.provider]); await writeFile(join(dir,'index.m3u8'),leaf('a0.ts'));
    if (source.episode===1 && source.provider==='first') { started.resolve(); await hold.promise; throw Error('broken segment'); }
    await writeFile(join(dir,'a0.ts'),'media'); return 5;
  };
  const deps = { directory, metadata, resolve, archive }, store = createDownloads(deps);
  const season = downloadSelection({type:'tv',id:95,season:0}), ep = {...season,episode:1};
  await Promise.all([store.enqueue(season,user),store.enqueue(ep,user)]);
  await started.promise; assert.equal(await store.ready(ep),null); assert.equal(store.status(season,user).length,2);
  hold.resolve(); await until(()=>store.readyItems().length===2);
  assert.deepEqual(attempts,[[1,'first'],[1,'backup'],[2,'first']]);
  const reboot = createDownloads(deps); await reboot.initialize();
  assert.equal(reboot.readyItems().length,2); assert.equal((await reboot.ready(ep)).episodeId,11);
  assert.equal(reboot.status(ep,{id:'other',role:'viewer'})[0].canRemove,false);
  await assert.rejects(reboot.remove(ep,{id:'other',role:'viewer'}),{status:403});
  await reboot.remove(ep,{id:'admin',role:'admin'}); assert.equal(await reboot.ready(ep),null);
  assert.equal((await reboot.ready({...ep,episode:2})).state,'ready');
  await assert.rejects(reboot.enqueue({...season,episode:3},user),{status:409});
});

test('disk failures clean partial files and queued work resumes after restart', async t => {
  const directory=await temporary(t), selection=downloadSelection({type:'movie',id:'4'});
  const deps={directory,metadata:async()=>({title:'Fixture'}),resolve:async()=>({provider:'first'}),archive:async(_,dir)=>{
    await writeFile(join(dir,'a0.ts'),'partial');throw Object.assign(Error(),{code:'ENOSPC'});
  }};
  const store=createDownloads(deps);await store.enqueue(selection,user);
  await until(()=>store.status(selection,user)[0]?.state==='failed');
  assert.equal(await store.ready(selection),null);assert.match(store.status(selection,user)[0].error,/space/);
  const file=join(directory,'library.json'), [record]=JSON.parse(await readFile(file,'utf8'));
  await writeFile(file,JSON.stringify([{...record,state:'queued'}]));
  await mkdir(join(directory,record.storage+'.part'),{recursive:true});
  const restored=createDownloads({...deps,archive:async(_,dir)=>{await writeFile(join(dir,'index.m3u8'),leaf('a0.ts'));await writeFile(join(dir,'a0.ts'),'ok');return 2;}});
  await restored.initialize();await until(()=>restored.readyItems().length===1);
  await assert.rejects(access(join(directory,record.storage+'.part')),{code:'ENOENT'});
});

test('cancelling a running job lets the same title be saved again immediately', async t => {
  const directory = await temporary(t), request = downloadSelection({ type: 'movie', id: 1 });
  const started = Promise.withResolvers(), aborted = Promise.withResolvers();
  let attempts = 0;
  const store = createDownloads({
    directory, metadata: async () => ({ title: 'Fixture movie' }), resolve: async () => ({ provider: 'first' }),
    archive: async (_, path, { signal }) => {
      if (++attempts === 1) {
        started.resolve();
        await new Promise((_, reject) => signal.addEventListener('abort', () => { aborted.resolve(); reject(signal.reason); }, { once: true }));
      }
      await writeFile(join(path, 'index.m3u8'), leaf('a0.ts'));
      await writeFile(join(path, 'a0.ts'), 'video');
      return 5;
    },
  });
  await store.enqueue(request, user);
  await started.promise;
  await store.remove(request, user);
  await store.enqueue(request, user);
  await aborted.promise;
  await until(() => store.readyItems().length === 1);
  assert.equal(attempts, 2);
  assert.equal(await readFile(store.file((await store.ready(request)).storage, 'a0.ts'), 'utf8'), 'video');
});
