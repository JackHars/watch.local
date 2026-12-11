import { createWriteStream } from 'node:fs';
import { open, readFile, rename, rm, statfs, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pipeline } from 'node:stream/promises';
import { highestQualityPlaylist, hlsAttributes } from './hls-quality.mjs';
import { publicFetch, publicURL, readPublicBody } from './public-fetch.mjs';
import { mediaHeaders, validatedPlaylistSource } from './providers.mjs';
import { attachSubtitles, subtitlePlaylist, subtitleSegment } from './subtitles.mjs';

const MiB = 1024 * 1024;
const reserve = 256 * MiB;
export const assetName = /^(?:(?:index|video|p\d+)\.m3u8|c\d+\.(?:m3u8|vtt)|c\d+-\d{1,9}-\d{1,9}\.vtt|a\d+\.(?:ts|m4s|mp4|aac|mp3|ac3|ec3|vtt|key))$/;
const formats = new Set(['ts', 'm4s', 'mp4', 'aac', 'mp3', 'ac3', 'ec3', 'vtt']);

async function saveCaptions(service, source, original, base, directory, signal) {
  const index = join(directory, 'index.m3u8');
  let master = await readFile(index, 'utf8');
  if (/^#EXT-X-MEDIA:.*TYPE=SUBTITLES/m.test(master)) return 0;
  const deadline = Date.now() + 45000;
  const tracks = await service.tracks(source).catch(() => []);
  if (!tracks.length) return 0;
  const timing = await service.timeline(highestQualityPlaylist(original), base, source.headers).catch(() => null);
  if (!timing) return 0;
  const saved = [];
  let bytes = 0;
  for (const track of tracks) {
    signal.throwIfAborted();
    if (Date.now() > deadline || bytes >= 64 * MiB) break;
    const cues = await service.cues(track.url).catch(() => null);
    if (!cues) continue;
    // Store seekable subtitle segments in one file per language on the Pi.
    const file = 'c' + saved.length, data = [], rows = [];
    let offset = 0;
    for (const line of subtitlePlaylist(timing.duration).split('\n')) {
      const segment = /^segment-(\d+)\.vtt$/.exec(line);
      if (!segment) { rows.push(line); continue; }
      const chunk = Buffer.from(subtitleSegment(cues, Number(segment[1]), timing.duration, timing.pts));
      rows.push(`#EXT-X-BYTERANGE:${chunk.length}@${offset}`, file + '.vtt');
      data.push(chunk); offset += chunk.length;
      if (offset > 8 * MiB) break;
    }
    if (offset > 8 * MiB) continue;
    await writeFile(join(directory, file + '.vtt'), Buffer.concat(data), { mode: 0o600 });
    await writeFile(join(directory, file + '.m3u8'), rows.join('\n').replace('#EXT-X-VERSION:3', '#EXT-X-VERSION:4'), { mode: 0o600 });
    saved.push({ ...track, file }); bytes += offset;
  }
  if (saved.length) {
    if (!master.includes('#EXT-X-STREAM-INF:')) {
      await rename(index, join(directory, 'video.m3u8'));
      master = '#EXTM3U\n#EXT-X-VERSION:4\n#EXT-X-STREAM-INF:BANDWIDTH=8000000\nvideo.m3u8\n';
    }
    await writeFile(index, attachSubtitles(master, saved, t => t.file + '.m3u8'), { mode: 0o600 });
  }
  return bytes;
}

export async function archiveHls(source, directory, { signal, progress, fetchResource = publicFetch, subtitles }) {
  const headers = mediaHeaders(source.headers);
  const controller = new AbortController();
  const running = AbortSignal.any([signal, controller.signal]);
  const playlists = new Map(), assets = new Map();
  let bytes = 0, complete = 0, checkAt = 0, originalRoot, rootBase;

  async function checkSpace(expected = 0) {
    const { bavail, bsize } = await statfs(directory);
    if (bavail * bsize < reserve + expected) throw Object.assign(Error('Insufficient disk space.'), { code: 'ENOSPC' });
  }
  function remote(uri, base) {
    if (!uri || uri.includes('{$')) throw Error('Unsupported playlist reference.');
    return publicURL(new URL(uri, base)).href;
  }
  function asset(uri, base, fallback) {
    const url = remote(uri, base);
    if (!assets.has(url)) {
      if (assets.size >= 50000) throw Error('Too many resources in this title.');
      const ext = new URL(url).pathname.split('.').pop().toLowerCase();
      const suffix = fallback === 'key' ? 'key' : formats.has(ext) ? ext : fallback;
      assets.set(url, 'a' + assets.size + '.' + suffix);
    }
    return assets.get(url);
  }
  async function playlist(url, fallback = 'ts', ancestors = []) {
    running.throwIfAborted();
    if (ancestors.includes(url) || ancestors.length > 4) throw Error('Invalid nested playlist.');
    if (playlists.has(url)) return playlists.get(url);
    if (playlists.size >= 128) throw Error('Too many tracks in this title.');
    const name = playlists.size ? 'p' + playlists.size + '.m3u8' : 'index.m3u8';
    playlists.set(url, name);
    const checked = validatedPlaylistSource(url, headers);
    let text = checked?.text, base = checked?.url || url;
    if (!text) {
      const response = await fetchResource(url, { headers, signal: AbortSignal.any([running, AbortSignal.timeout(30000)]) });
      if (!response.ok) { await response.body?.cancel(); throw Error('Playlist unavailable.'); }
      text = (await readPublicBody(response, 4 * MiB)).toString('utf8');
      base = response.url || url;
    }
    if (!text.trimStart().startsWith('#EXTM3U')) throw Error('Invalid playlist.');
    if (!ancestors.length) { originalRoot = text; rootBase = base; }
    const master = /^#EXT-X-STREAM-INF:/m.test(text);
    if (!master && (!/^#EXTINF:/m.test(text) || !/^#EXT-X-ENDLIST\s*$/m.test(text))) throw Error('A finished video playlist is required.');
    if (master) text = highestQualityPlaylist(text);
    const lines = text.trim().split(/\r?\n/).map(line => line.trim());
    const variant = master ? hlsAttributes(lines.find(line => line.startsWith('#EXT-X-STREAM-INF:'))) : {};
    const nested = (uri, type) => playlist(remote(uri, base), type, [...ancestors, url]);
    const output = [];
    let segments = 0;
    for (let line of lines) {
      if (!line || (line.startsWith('#') && !line.startsWith('#EXT'))) continue;
      if (!line.startsWith('#')) {
        line = master ? await nested(line, fallback) : asset(line, base, fallback);
        segments++;
      } else if (line.startsWith('#EXT-X-MEDIA:')) {
        const attrs = hlsAttributes(line);
        if (!attrs['GROUP-ID'] || variant[attrs.TYPE] !== attrs['GROUP-ID']) continue;
        if (attrs.URI) line = line.replace(/\bURI="[^"]*"/, 'URI="' + await nested(attrs.URI, attrs.TYPE === 'SUBTITLES' ? 'vtt' : attrs.TYPE === 'AUDIO' ? 'aac' : 'ts') + '"');
      } else if (/^#EXT-X-(?:SESSION-)?KEY:/.test(line)) {
        const attrs = hlsAttributes(line);
        if (attrs.METHOD !== 'NONE') {
          if (attrs.METHOD !== 'AES-128' || (attrs.KEYFORMAT && attrs.KEYFORMAT !== 'identity')) throw Error('Unsupported protected track.');
          line = line.replace(/\bURI="[^"]*"/, 'URI="' + asset(attrs.URI, base, 'key') + '"');
        }
      } else if (line.startsWith('#EXT-X-MAP:')) {
        const attrs = hlsAttributes(line);
        line = line.replace(/\bURI="[^"]*"/, 'URI="' + asset(attrs.URI, base, 'mp4') + '"');
        if (fallback === 'ts' || fallback === 'aac') fallback = 'm4s';
      } else if (/URI\s*=|^#EXT-X-(?:DEFINE|SESSION-DATA|DATERANGE|CONTENT-STEERING|I-FRAME-STREAM-INF|IMAGE-STREAM-INF|PART|PRELOAD-HINT|RENDITION-REPORT|SERVER-CONTROL|SKIP)/i.test(line)) {
        continue;
      }
      // Every URI attribute we serve must refer to one of our own files.
      if (line.startsWith('#EXT-X-')) {
        for (const match of line.matchAll(/[,:]\s*(?:[A-Z0-9-]*URI)\s*=\s*("[^"]*"|[^,]*)/gi)) {
          if (!match[1].startsWith('"') || !assetName.test(match[1].slice(1, -1))) throw Error('Unsupported playlist reference.');
        }
      }
      output.push(line);
    }
    if (!segments) throw Error('Playlist has no playable entries.');
    await writeFile(join(directory, name), output.join('\n') + '\n', { mode: 0o600 });
    return name;
  }
  async function saveAsset(url, name) {
    for (let attempt = 0; ; attempt++) {
      const idle = new AbortController();
      const signal = AbortSignal.any([running, idle.signal]);
      const timer = setTimeout(() => idle.abort(), 60000).unref();
      let size = 0;
      try {
        const response = await fetchResource(url, { headers, signal });
        const length = Number(response.headers.get('content-length')) || 0;
        const range = /^bytes 0-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '');
        const whole = response.status === 200 || (response.status === 206 && range && Number(range[1]) + 1 === Number(range[2]));
        if (!whole || !response.body || /text\/html|application\/json/i.test(response.headers.get('content-type') || '')) {
          await response.body?.cancel();
          throw Object.assign(Error('A media file is unavailable.'), { retryable: [408,429].includes(response.status) || response.status >= 500 });
        }
        try { await checkSpace(length); } catch (error) { await response.body.cancel(); throw error; }
        async function* chunks() {
          for await (const chunk of response.body) {
            timer.refresh();
            if (!size && /^\s*<(?:!doctype|html|head|body)\b/i.test(Buffer.from(chunk.subarray(0, 128)).toString())) throw Error('Invalid media file.');
            size += chunk.length;
            bytes += chunk.length;
            if (bytes >= checkAt) { checkAt = bytes + 16 * MiB; await checkSpace(); }
            yield chunk;
          }
        }
        await pipeline(chunks(), createWriteStream(join(directory, name), { flags: 'wx', mode: 0o600 }), { signal });
        if (!size || (length && !response.headers.has('content-encoding') && size !== length) || (name.endsWith('.key') && size !== 16)) {
          throw Object.assign(Error('Incomplete media file.'), { retryable: true });
        }
        progress({ complete: ++complete, total: assets.size, bytes });
        return;
      } catch (error) {
        bytes -= size;
        if (running.aborted || attempt || !(idle.signal.aborted || error.retryable || error instanceof TypeError)) throw error;
        await rm(join(directory, name), { force: true });
        await delay(500, undefined, { signal: running });
      } finally { clearTimeout(timer); }
    }
  }
  await checkSpace();
  await playlist(publicURL(source.master).href);
  const files = assets.entries();
  progress({ complete, total: assets.size, bytes });
  async function worker() {
    try {
      for (const [url, name] of files) { running.throwIfAborted(); await saveAsset(url, name); }
    } catch (error) { if (!controller.signal.aborted) controller.abort(error); throw error; }
  }
  const tasks = Array.from({ length: Math.min(4, assets.size) }, worker);
  if (subtitles) tasks.push(saveCaptions(subtitles, source, originalRoot, rootBase, directory, running).then(size => { bytes += size; }, error => { controller.abort(error); throw error; }));
  const results = await Promise.allSettled(tasks);
  if (results.some(result => result.status === 'rejected')) throw controller.signal.reason;
  running.throwIfAborted();
  return bytes;
}

const mime = { m3u8: 'application/vnd.apple.mpegurl', ts: 'video/mp2t', mp4: 'video/mp4', m4s: 'video/iso.segment', aac: 'audio/aac', mp3: 'audio/mpeg', ac3: 'audio/ac3', ec3: 'audio/eac3', vtt: 'text/vtt', key: 'application/octet-stream' };

export async function serveDownloadFile(req, res, path) {
  const name = basename(path);
  const caption = /^(c\d+)-(\d{1,9})-(\d{1,9})\.vtt$/.exec(name);
  const stored = caption ? join(dirname(path), caption[1] + '.vtt') : path;
  const handle = await open(stored, 'r').catch(error => {
    if (error.code === 'ENOENT') throw Object.assign(Error('Saved media not found.'), { status: 404 });
    throw error;
  });
  try {
    const { size: storedSize } = await handle.stat();
    const extension = path.split('.').pop();
    const headers = { 'Content-Type': mime[extension], 'Cache-Control': 'private, no-store', 'Access-Control-Allow-Origin': '*', 'Accept-Ranges': 'bytes' };
    // Older downloads pack many WebVTT documents in a single file. Give each
    // its own URL so native players can load it without a Range request.
    if (/^c\d+\.m3u8$/.test(name)) {
      const manifest = await handle.readFile('utf8');
      const standalone = manifest.replace(/^#EXT-X-BYTERANGE:(\d{1,9})@(\d{1,9})\r?\n(c\d+)\.vtt$/gm,
        (_, length, offset, track) => track + '-' + offset + '-' + length + '.vtt');
      res.writeHead(200, { ...headers, 'Content-Length': Buffer.byteLength(standalone) });
      res.end(req.method === 'HEAD' ? undefined : standalone);
      return;
    }
    const offset = caption ? Number(caption[2]) : 0;
    const size = caption ? Number(caption[3]) : storedSize;
    if (caption && (!size || offset + size > storedSize)) throw Object.assign(Error('Subtitle segment not found.'), { status: 404 });
    let start = 0, end = size - 1, status = 200;
    if (req.headers.range && extension !== 'm3u8') {
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
      if (range) {
        start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
        end = range[1] && range[2] ? Math.min(end, Number(range[2])) : end;
      }
      if (!range || (!range[1] && !range[2]) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
        res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + size }); res.end(); return;
      }
      headers['Content-Range'] = `bytes ${start}-${end}/${size}`; status = 206;
    }
    res.writeHead(status, { ...headers, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD' || !size) res.end();
    else await pipeline(handle.createReadStream({ start: offset + start, end: offset + end }), res);
  } finally { await handle.close(); }
}
