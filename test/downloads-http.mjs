import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

test('web downloads feed authenticated Xtream and M3U clients even when the upstream is unavailable', async t => {
  const dir = await mkdtemp(join(tmpdir(),'watchlocal-download-http-'));
  process.env.WATCHLOCAL_DATA_DIR = dir;
  const { createServer, requestLabel } = await import('../server.mjs');
  const { initializeIPTV, downloads } = await import('../api/iptv.mjs');
  const { settingsStore } = await import('../api/settings.mjs');
  const { watchProgressStore } = await import('../api/watch-progress.mjs');
  const transport = globalThis.fetch;
  let server, mediaCalls = 0, online = true;
  t.after(async () => {
    globalThis.fetch = transport;
    server?.closeAllConnections();
    if (server) await new Promise(resolve => server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  });
  const video = Buffer.alloc(188*4, 0x47);
  globalThis.fetch = async (url,opts) => {
    const u=new URL(url);
    if (u.hostname==='127.0.0.1') return transport(url,opts);
    if (u.hostname === 'subs.wing.st' || u.hostname === 'captions.example') {
      mediaCalls++;
      if (!online) return new Response('', { status: 503 });
      if (u.hostname === 'captions.example') return new Response('1\n00:00:01,000 --> 00:00:03,000\nEarly cue\n\n2\n00:01:02,000 --> 00:01:05,000\nLater cue');
      return Response.json({ subtitles: u.searchParams.get('type') === 'movie'
        ? [{ language: 'en', type: 'srt', url: 'https://captions.example/test.srt' }] : [] });
    }
    if (u.hostname==='7movies.ac') {
      const path = u.searchParams.get('path');
      if (u.pathname==='/api/tv/95/season/1') return Response.json({episodes:[
        {id:851,episode_number:1,air_date:'2000-01-01',name:'Pilot'},
        {id:852,episode_number:2,air_date:'2000-01-02',name:'Finale'},
        {id:853,episode_number:3,air_date:'2999-01-01',name:'Upcoming'},
      ]});
      if(path==='/tv/95') return Response.json({id:95,name:'Local series',seasons:[{season_number:1,episode_count:3,name:'Season 1'}]});
      if(path==='/movie/4') return Response.json({id:4,title:'Local movie'});
      return Response.json({results:[],total_pages:1});
    }
    if(u.hostname==='api.zstream.mov' || u.hostname==='offline-media.example') {
      mediaCalls++;
      if(!online) return new Response('Unavailable',{status:404});
      if(u.hostname==='api.zstream.mov') return Response.json({streams:[{type:'hls',playlist:'https://offline-media.example/video.m3u8'}]});
      if(u.pathname.endsWith('.m3u8')) return new Response('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:66\n#EXTINF:66,\nclip.ts\n#EXT-X-ENDLIST\n');
      return new Response(video,{headers:{'content-type':'video/mp2t'}});
    }
    return new Response('Unavailable',{status:404});
  };
  await settingsStore.initialize();
  await settingsStore.configure({playback:{enabled:['zstream']},catalog:{pages:1}});
  const owner=settingsStore.user(settingsStore.get().ownerId);
  await settingsStore.upsertUser({username:'localviewer',password:'fixture-password'},owner,owner.id);
  await writeFile(join(dir,'catalog.json'), JSON.stringify({movies:[],series:[],updatedAt:new Date().toISOString(),catalogPages:1}));
  await initializeIPTV({ sportsSource:{list:async()=>[]}, zliveSource:{list:async()=>[]}, timstreamsSource:{list:async()=>[]} });
  const profile=await watchProgressStore.createProfile(owner.id,{name:'Movie night',color:'#527de0'});
  server=createServer();server.listen(0,'127.0.0.1');await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port;
  const write=(path,body,method='POST',origin=base)=>transport(base+path,{method,headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const season={type:'tv',id:95,season:1}, movie={type:'movie',id:4};
  assert.equal((await write('/ui/downloads', movie,'POST','https://unrelated.example')).status,403);
  assert.equal((await write('/ui/downloads',{type:'live',id:1})).status,400);
  assert.equal((await write('/ui/downloads', movie)).status,202);
  assert.equal((await write('/ui/downloads', {...season,episode:1})).status,202);
  assert.equal((await write('/ui/downloads', season)).status,202);
  for(let i=0; i<200 && downloads.readyItems().length!==3; i++) await wait(15);
  assert.equal(downloads.readyItems().length,3);
  const status=await transport(base+'/ui/downloads?type=tv&id=95&season=1').then(r=>r.json());
  assert.deepEqual(status.items.map(i=>[i.episode,i.state]),[[1,'ready'],[2,'ready']]);
  online=false;
  const calls=mediaCalls;
  assert.equal((await transport(base+'/movie/localviewer/wrong/4.m3u8')).status,401);
  const login='username=localviewer&password=fixture-password';
  const listing=await transport(base+'/player_api.php?'+login+'&action=get_vod_streams').then(r=>r.json());
  assert.equal(listing[0].name,'Local movie');
  const xtream=await transport(base+'/player_api.php?'+login+'&action=get_series_info&series_id=95').then(r=>r.json());
  const m3u=await transport(base+'/get.php?'+login+'&output=m3u8').then(r=>r.text());
  assert.ok(m3u.includes(xtream.episodes['1'][0].direct_source));assert.ok(m3u.includes(listing[0].direct_source));
  assert.ok(!m3u.includes('/853.m3u8'));
  let lastAsset;
  for(const path of [listing[0].direct_source, ...xtream.episodes['1'].slice(0,2).map(e=>e.direct_source)]) {
    const root=await transport(path);
    assert.equal(root.status,200);assert.ok(root.url.includes('/iptv/downloads/'));
    let manifest = await root.text();
    if (path === listing[0].direct_source) {
      const rendition = manifest.match(/TYPE=SUBTITLES[^\n]+URI="([^"]+)"/)[1];
      const subtitleList = await transport(new URL(rendition, root.url)).then(r => r.text());
      assert.doesNotMatch(subtitleList, /BYTERANGE/);
      const segments = subtitleList.split('\n').filter(line => line && !line.startsWith('#'));
      assert.equal(new Set(segments).size, 2);
      const second = new URL(segments[1], root.url);
      const document = await transport(second).then(r => r.text());
      assert.equal(document.match(/WEBVTT/g).length, 1);
      assert.match(document, /Later cue/);
      assert.doesNotMatch(document, /Early cue/);
      const probe = await transport(second, { method: 'HEAD' });
      assert.equal(Number(probe.headers.get('content-length')), Buffer.byteLength(document));
      const range = await transport(second, { headers: { range: 'bytes=0-5' } });
      assert.equal(range.status, 206);
      assert.equal(await range.text(), 'WEBVTT');
      assert.equal((await transport(new URL('c0-99999999-24.vtt', root.url))).status, 404);
      manifest = await transport(new URL('video.m3u8', root.url)).then(r => r.text());
    }
    const name=manifest.split('\n').find(l=>l&&!l.startsWith('#'));assert.equal(name,'a0.ts');
    lastAsset=new URL(name,root.url);
    const bytes=await transport(lastAsset,{headers:{range:'bytes=188-375'}});assert.equal(bytes.status,206);
    assert.equal(bytes.headers.get('content-range'),'bytes 188-375/752');
    assert.deepEqual(Buffer.from(await bytes.arrayBuffer()),video.subarray(188,376));
    assert.equal((await transport(lastAsset,{method:'HEAD'})).headers.get('content-length'),'752');
    assert.equal((await transport(lastAsset,{headers:{range:'bytes=800-'}})).status,416);
  }
  assert.equal(mediaCalls,calls,'Completed movies and episodes must play without contacting a provider');
  assert.match(requestLabel(lastAsset.pathname),/\[signed\]/);
  assert.equal((await transport(new URL('library.json',lastAsset))).status,404);
  const browser=await write('/ui/play',{...movie,profileId:profile.id}).then(r=>r.json());assert.equal(browser.provider,'downloaded');
  assert.equal((await write('/ui/downloads',movie,'DELETE')).status,200);
  assert.equal((await transport(browser.url)).status,404);
  online=true;
  assert.equal((await write('/ui/play',{...movie,profileId:profile.id}).then(r=>r.json())).provider,'zstream');
  await settingsStore.upsertUser({username:'localviewer',password:'changed-fixture-password'},settingsStore.user(owner.id),owner.id);
  assert.equal((await transport(lastAsset)).status,403);
});
