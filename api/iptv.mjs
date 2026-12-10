import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import { settingsStore, dataDirectory as settingsDirectory, activeUser } from './settings.mjs';
import { requireSession, authenticateRequest } from './sessions.mjs';
import { getCatalogData, resolveStream, fetchUpstream } from './platform.mjs';
import { collectCatalog, catalogPageLimit, MAX_CATALOG_PAGES } from './catalog.mjs';
import { metadataService } from './metadata.mjs';
import { createSubtitleService, attachSubtitles, subtitlePlaylist, subtitleSegment } from './subtitles.mjs';
import { highestQualityPlaylist } from './hls-quality.mjs';
import { validatedPlaylist } from './providers.mjs';
import { createLiveProvider } from './live.mjs';
import { createZliveRelay } from './zlive-media.mjs';
import { sportsMediaURL } from './sports-playback.mjs';
import { createDownloads, downloadSelection } from './downloads.mjs';
import { serveDownloadFile } from './download-hls.mjs';

const dataDirectory = pathToFileURL(settingsDirectory + '/');
const userContext = new AsyncLocalStorage();
const currentUser = () => userContext.getStore()?.user || settingsStore.user(settingsStore.get()?.ownerId);
const subtitles = createSubtitleService({ fetchResource: fetchUpstream });
export const downloads = createDownloads({ directory: join(settingsDirectory, 'downloads'), metadata: getCatalogData, resolve: resolveStream, subtitles });
const zliveRelay = createZliveRelay({ fetchResource: (url, options) => fetchUpstream(url, 15000, options) });
const DAY = 86400000;
const image = (path, size = 'w500') => path ? `https://image.tmdb.org/t/p/${size}${path}` : '';
const text = value => String(value ?? '').replace(/[\r\n\x00-\x1f]/g, ' ').trim();
const attr = value => text(value).replace(/"/g, "'");
const duration = seconds => new Date(Math.max(0, seconds) * 1000).toISOString().slice(11, 19);
const idNumber = value => { if (!/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) throw new HttpError(400, 'A positive numeric ID is required.'); return Number(value); };
const equal = (a, b) => { const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || '')); return x.length === y.length && timingSafeEqual(x, y); };
class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

let settings;
let catalog = { movies: [], series: [], updatedAt: null, errors: [] };
let episodeIndex = {};
let options = { catalogPages: MAX_CATALOG_PAGES, refreshHours: 12 };
let initialization;
let liveTV;
let liveTimer;
let refreshPromise;
let refreshProgress;
let writeQueue = Promise.resolve();
const seriesCache = new Map();
const liveExpiries = new Map();
const hasPublishedSources = live => live?.provider === 'aurasports' || live?.provider === 'timstreams';
const mediaContentType = type => {
  const mime = type.split(';', 1)[0].trim().toLowerCase();
  return /^(?:audio|video)\/[a-z0-9.+-]+$/.test(mime) || ['text/vtt', 'application/mp4'].includes(mime) ? mime : 'application/octet-stream';
};

async function readJSON(name, fallback) {
  try { return JSON.parse(await readFile(new URL(name, dataDirectory), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}
function saveJSON(name, value) {
  const serialized = JSON.stringify(value, null, 2);
  const operation = writeQueue.then(async () => {
    const target = new URL(name, dataDirectory), temp = new URL(`${name}.tmp`, dataDirectory);
    await writeFile(temp, serialized, { mode: 0o600 });
    await rename(temp, target);
  });
  writeQueue = operation.catch(() => {});
  return operation;
}

export function initializeIPTV(config = {}) {
  if (initialization) return initialization;
  initialization = (async () => {
    options = { catalogPages: catalogPageLimit(config.catalogPages), refreshHours: Math.max(1, Number(config.refreshHours) || 12) };
    await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
    await settingsStore.initialize();
    const sync = () => { settings = settingsStore.get(); options = { catalogPages: settings.config.catalog.pages, refreshHours: settings.config.catalog.refreshHours }; };
    sync(); settingsStore.events.on('change', sync);
    catalog = await readJSON('catalog.json', catalog);
    metadataService.setSearchCatalog(catalog);
    episodeIndex = await readJSON('episodes.json', {});
    await downloads.initialize();
    liveTV = createLiveProvider({ directory: config.sportsDirectory || fileURLToPath(dataDirectory), sportsSource: config.sportsSource, zliveSource: config.zliveSource, timstreamsSource: config.timstreamsSource, strmfreeSource: config.strmfreeSource, scorezoneSource: config.scorezoneSource, aurasportsSource: config.aurasportsSource, getConfig: () => settingsStore.config().live });
    await liveTV.initialize();
  })();
  return initialization;
}

export async function setIPTVCredentials(username, password) {
  await initializeIPTV();
  const owner = settingsStore.user(settingsStore.get().ownerId);
  if (owner.username !== username || owner.password !== password) await settingsStore.upsertUser({ username, password }, owner, owner.id);
}

async function pool(items, operation, concurrency = 4) {
  const result = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) { const index = next++; result[index] = await operation(items[index], index); }
  }));
  return result;
}

export async function refreshCatalog({ initial = false } = {}) {
  await initializeIPTV();
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    const next = await collectCatalog({
      fetchPage: getCatalogData, pages: initial ? 1 : options.catalogPages, previous: catalog, pins: [...settings.pinned],
      onProgress: progress => { refreshProgress = progress; },
    });
    // A title may have been pinned while the background import was running.
    for (const pin of settings.pinned) {
      const key = pin.type === 'movie' ? 'movies' : 'series';
      if (!next[key].some(item => item.id === pin.id)) {
        const item = catalog[key].find(item => item.id === pin.id);
        if (item) next[key].push(item);
      }
    }
    catalog = next;
    metadataService.setSearchCatalog(catalog);
    await saveJSON('catalog.json', catalog);
    console.info(`IPTV catalog updated: ${catalog.movies.length} movies, ${catalog.series.length} series, ${catalog.errors.length} errors.`);
    return catalog;
  })().finally(() => { refreshPromise = null; refreshProgress = null; });
  return refreshPromise;
}
async function ensureCatalog() {
  // Publish a usable starter catalog before expanding a new installation's library.
  if (!catalog.updatedAt) await refreshCatalog({ initial: true });
  if (catalog.catalogPages !== options.catalogPages || Date.now() - Date.parse(catalog.updatedAt) > options.refreshHours * 3600000) refreshCatalog().catch(error => console.warn('IPTV catalog refresh:', error.message));
  return catalog;
}
export function warmIPTV() {
  ensureCatalog().catch(error => console.warn('IPTV catalog:', error.message));
  const warmLive = () => liveTV.ensure().catch(error => console.warn('Live TV:', error.message));
  warmLive();
  liveTimer ||= setInterval(() => liveTV.refresh().catch(error => console.warn('Live TV:', error.message)), 60000).unref();
}

function origin(req) {
  const host = req.headers.host;
  if (!host || /[\s/\\@?#]/.test(host)) throw new HttpError(400, 'Invalid Host header.');
  return new URL(`http://${host}`).origin;
}
function streamURL(base, kind, id) {
  return `${base}/${kind}/${encodeURIComponent(currentUser().username)}/${encodeURIComponent(currentUser().password)}/${id}.m3u8`;
}
function authorized(req, username, password) { const user = authenticateRequest(req, username, password); if (userContext.getStore()) userContext.getStore().user = user; return user; }
function requireAuth(req, params) { authorized(req, params.get('username'), params.get('password')); }
function reply(req, res, status, value, type = 'application/json; charset=utf-8') {
  if (res.destroyed) return;
  const body = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': body.length, 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
  res.end(req.method === 'HEAD' ? undefined : body);
}
async function requestBody(req) {
  let body = '';
  for await (const chunk of req) { body += chunk; if (Buffer.byteLength(body) > 16384) throw new HttpError(413, 'Request body is too large.'); }
  if ((req.headers['content-type'] || '').includes('application/json')) {
    try { return JSON.parse(body || '{}'); } catch { throw new HttpError(400, 'Invalid JSON.'); }
  }
  return Object.fromEntries(new URLSearchParams(body));
}
function manageOrigin(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site' || (req.headers.origin && req.headers.origin !== origin(req))) throw new HttpError(403, 'Open the IPTV settings from this server.');
}

function genreId(item) { return String(item.genre_ids?.[0] || item.genres?.[0]?.id || 0); }
function savedTitle(item) {
  const { id, title, poster_path, genres, genre_ids, overview, vote_average, release_date, first_air_date } = item;
  return { id, title, name: title, poster_path, genres, genre_ids, overview, vote_average, release_date, first_air_date };
}
function iptvTitles(type) {
  const items = type === 'movie' ? catalog.movies : catalog.series;
  const titles = new Map(items.map(item => [item.id, item]));
  for (const item of downloads.readyItems()) if (item.type === type && !titles.has(item.id)) titles.set(item.id, savedTitle(item));
  return [...titles.values()];
}
async function categories(type) {
  await ensureCatalog();
  const list = iptvTitles(type);
  const present = new Set(list.map(genreId));
  const data = await getCatalogData(`/genre/${type}/list`).catch(error => {
    const saved = downloads.readyItems().filter(item => item.type === type);
    if (!saved.length) throw error;
    return { genres: [...new Map(saved.flatMap(item => item.genres || []).map(genre => [genre.id,genre])).values()] };
  });
  const result = (data.genres || []).filter(genre => present.has(String(genre.id))).map(genre => ({ category_id: String(genre.id), category_name: genre.name, parent_id: 0 }));
  if (present.has('0')) result.push({ category_id: '0', category_name: 'Other', parent_id: 0 });
  return result;
}
function movieRow(item, index, base) {
  // Xtream's VOD contract uses a numeric rating and ceil(rating / 2).
  // Copying the series rating string here breaks strict movie JSON decoders.
  const rating = Number(Number(item.vote_average || 0).toFixed(1));
  return {
    num: index + 1, name: item.title || item.name, stream_type: 'movie', stream_id: item.id,
    stream_icon: image(item.poster_path), rating, rating_5based: Math.ceil(rating / 2),
    added: settings.createdAt, category_id: genreId(item), container_extension: 'm3u8',
    custom_sid: '', direct_source: streamURL(base, 'movie', item.id),
    tmdb: String(item.id), year: (item.release_date || '').slice(0, 4),
  };
}
function seriesRow(item, index) {
  return { num: index + 1, name: item.name, series_id: item.id, cover: image(item.poster_path), plot: item.overview || '', cast: '', director: '', genre: (item.genres || []).map(g => g.name).join(', '), releaseDate: item.first_air_date || '', release_date: item.first_air_date || '', last_modified: settings.createdAt, rating: String(Number(item.vote_average || 0).toFixed(1)), rating_5based: Number(item.vote_average || 0) / 2, backdrop_path: item.backdrop_path ? [image(item.backdrop_path, 'w1280')] : [], youtube_trailer: '', episode_run_time: String(item.episode_run_time?.[0] || 0), category_id: genreId(item) };
}
function detailFields(item) {
  return { movie_image: image(item.poster_path), cover_big: image(item.poster_path, 'original'), backdrop_path: item.backdrop_path ? [image(item.backdrop_path, 'w1280')] : [], tmdb_id: item.id, name: item.title || item.name, plot: item.overview || '', cast: (item.credits?.cast || []).slice(0, 12).map(c => c.name).join(', '), director: (item.credits?.crew || []).filter(c => c.job === 'Director').map(c => c.name).join(', '), genre: (item.genres || []).map(g => g.name).join(', '), rating: Number(item.vote_average || 0), releasedate: item.release_date || item.first_air_date || '', duration_secs: (item.runtime || 0) * 60, duration: duration((item.runtime || 0) * 60), youtube_trailer: '' };
}

async function seriesDetails(seriesId, base) {
  const id = idNumber(seriesId);
  const saved = downloads.readyItems().filter(item => item.type === 'tv' && item.id === id);
  let cached = seriesCache.get(id);
  if (!cached || Date.now() - cached.at > 3600000) {
    try {
      const item = await getCatalogData(`/tv/${id}`, { append_to_response: 'credits' });
      const seasons = await pool(item.seasons || [], async season => {
        const data = await getCatalogData(`/tv/${id}/season/${season.season_number}`);
        return { meta: season, episodes: data.episodes || [] };
      });
      for (const season of seasons) for (const episode of season.episodes) {
        episodeIndex[String(episode.id)] = { tmdb: id, season: episode.season_number, episode: episode.episode_number };
      }
      await saveJSON('episodes.json', episodeIndex);
      cached = { at: Date.now(), item, seasons };
      seriesCache.set(id, cached);
      if (seriesCache.size > 100) seriesCache.delete(seriesCache.keys().next().value);
    } catch (error) {
      if (!saved.length) throw error;
      cached ||= { item: savedTitle(saved[0]), seasons: [] };
    }
  }
  const { item } = cached;
  const seasons = cached.seasons.map(s => ({ meta: s.meta, episodes: [...s.episodes] }));
  for (const ep of saved) {
    let season = seasons.find(s => s.meta.season_number === ep.season);
    if (!season) { season = { meta: { season_number: ep.season, name: ep.seasonName }, episodes: [] }; seasons.push(season); }
    if (!season.episodes.some(e => e.episode_number === ep.episode)) {
      season.episodes.push({ id: ep.episodeId, season_number: ep.season, episode_number: ep.episode, name: ep.episodeName, still_path: ep.still_path, air_date: ep.air_date });
      season.episodes.sort((a,b) => a.episode_number - b.episode_number);
    }
  }
  const episodes = {};
  for (const season of seasons) episodes[String(season.meta.season_number)] = season.episodes.map(e => ({
    id: String(e.id), episode_num: e.episode_number, title: e.name || `Episode ${e.episode_number}`, container_extension: 'm3u8', season: e.season_number, added: settings.createdAt, custom_sid: '', direct_source: streamURL(base, 'series', e.id),
    info: { tmdb_id: e.id, movie_image: image(e.still_path || item.poster_path), plot: e.overview || '', releasedate: e.air_date || '', rating: Number(e.vote_average || 0), duration_secs: (e.runtime || item.episode_run_time?.[0] || 0) * 60, duration: duration((e.runtime || item.episode_run_time?.[0] || 0) * 60) },
  }));
  const info = { ...seriesRow(item, 0), ...detailFields(item), cover: image(item.poster_path) };
  return { info, seasons: seasons.map(({ meta }) => ({ ...meta, cover: image(meta.poster_path || item.poster_path), cover_big: image(meta.poster_path || item.poster_path, 'original') })), episodes };
}

function mediaToken(upstream, extra = {}) {
  const url = new URL(upstream);
  if (!['http:', 'https:'].includes(url.protocol)) throw new HttpError(502, 'Unsupported media URL.');
  return signMedia({ ...extra, u: url.href });
}
function signMedia(payload) {
  const user = currentUser();
  const data = Buffer.from(JSON.stringify({ ...payload, uid: user.id, version: user.version, exp: userContext.getStore()?.mediaExpiry || Date.now() + DAY })).toString('base64url');
  const signature = createHmac('sha256', settings.secret).update(data).digest('base64url');
  return `${data}.${signature}`;
}
function assetURL(base, upstream, hint = 'segment', headers, context = {}) {
  const url = new URL(upstream);
  const extension = url.pathname.match(/\.(ts|m4s|mp4|aac|mp3|vtt)$/i)?.[1]?.toLowerCase();
  // The HLS entry identifies the resource. Some TS segments have upstream
  // names ending in .jpg or even .m3u8, which would misroute the local relay.
  const suffix = hint === 'playlist' ? 'playlist.m3u8'
    : hint === 'key' ? 'key.bin' : hint === 'map' ? 'init.mp4' : `segment.${extension || 'ts'}`;
  return `${base}/iptv/media/${mediaToken(upstream, { ...context, ...(headers ? { headers } : {}) })}/${suffix}`;
}
function assetTarget(token, download = false) {
  const [data, signature, extra] = token.split('.');
  if (!data || !signature || extra || !equal(signature, createHmac('sha256', settings.secret).update(data).digest('base64url'))) throw new HttpError(403, 'Invalid media link.');
  let decoded;
  try { decoded = JSON.parse(Buffer.from(data, 'base64url')); } catch { throw new HttpError(403, 'Invalid media link.'); }
  if (!Number.isFinite(decoded.exp) || decoded.exp < Date.now()) throw new HttpError(403, 'Media link expired. Reopen the title in your player.');
  if (download ? !decoded.download : !/^https?:\/\//.test(decoded.u)) throw new HttpError(403, 'Invalid media link type.');
  const user = settingsStore.user(decoded.uid);
  if (!activeUser(user) || decoded.version !== user.version) throw new HttpError(403, 'This media link is no longer valid. Reopen the title.');
  if (userContext.getStore()) Object.assign(userContext.getStore(), { user, mediaExpiry: decoded.exp });
  return decoded;
}
function liveExpiry(id) {
  const user = currentUser(), key = `${user.id}:${user.version}:${id}`;
  if (!(liveExpiries.get(key) > Date.now())) liveExpiries.set(key, Date.now() + DAY);
  while (liveExpiries.size > 1000) liveExpiries.delete(liveExpiries.keys().next().value);
  userContext.getStore().mediaExpiry = liveExpiries.get(key);
}
function rewriteHLS(playlist, upstream, base, headers, live, currentLive = live) {
  const master = /#EXT-X-STREAM-INF:/.test(playlist);
  const rewrite = (uri, hint, variant = false) => {
    if (/^(data:|skd:)/i.test(uri)) return uri;
    const absolute = new URL(uri, upstream).href;
    const context = live ? { live, ...(variant && hasPublishedSources(live) ? { variant: true } : {}) } : {};
    return assetURL(base, live ? sportsMediaURL(absolute, live, currentLive) : absolute, hint, headers, context);
  };
  return playlist.split(/\r?\n/).map(line => {
    if (!line.trim()) return line;
    if (line.startsWith('#')) {
      const hint = /^#EXT-X-(?:SESSION-)?KEY:/.test(line) ? 'key' : line.startsWith('#EXT-X-MAP:') ? 'map' : 'playlist';
      return line.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${rewrite(uri, hint)}"`);
    }
    return rewrite(line.trim(), master ? 'playlist' : 'segment', master);
  }).join('\n');
}

async function serveMedia(req, res, upstream, base, decorate, upstreamHeaders, live, variant = false) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120000);
  res.once('close', () => controller.abort());
  let reader, resolvedLive = live;
  try {
    // Resolve temporary live URLs and key authorization on the server for
    // every request, including native players that cannot set custom headers.
    const resource = live ? await liveTV.media(upstream, live, variant) : null;
    if (resource) { upstream = resource.url; resolvedLive = resource.playback || live; }
    const movedFeed = hasPublishedSources(resolvedLive) && resolvedLive.root !== live?.root;
    const changedSource = movedFeed || resolvedLive?.provider !== live?.provider || resolvedLive?.memberId !== live?.memberId || resolvedLive?.sportsSource !== live?.sportsSource;
    const headers = changedSource ? { ...resource?.headers } : { ...upstreamHeaders, ...resource?.headers };
    const manifestHeaders = { ...headers };
    const sendPlaylist = async (raw, sourceURL) => {
      const original = settings.config.playback.quality === 'adaptive' ? raw : highestQualityPlaylist(raw);
      const relayLive = changedSource ? resolvedLive : live;
      let playlist = rewriteHLS(original, sourceURL, base, manifestHeaders, relayLive, resource?.playback);
      if (decorate) playlist = await decorate(playlist, original, sourceURL);
      return reply(req, res, 200, playlist, 'application/vnd.apple.mpegurl');
    };
    if ((live?.provider === 'zlive' || live?.provider === 'aurasports') && /\/segment\.[a-z0-9]+$/i.test(req.url.split('?')[0])) return await zliveRelay(req, res, upstream, headers);
    for (const name of ['range', 'if-range']) if (req.headers[name]) headers[name] = req.headers[name];
    if (!live && req.method === 'GET' && !req.headers.range) {
      const checked = validatedPlaylist(upstream, manifestHeaders);
      if (checked) return sendPlaylist(checked, upstream);
    }
    const response = await fetchUpstream(upstream, 120000, { method: req.method === 'HEAD' && !decorate ? 'HEAD' : 'GET', headers, signal: controller.signal });
    if (response.status === 416) {
      await response.body?.cancel();
      res.writeHead(416, { 'Content-Range': response.headers.get('content-range') || 'bytes */0' }); return res.end();
    }
    if (!response.ok) { await response.body?.cancel(); throw new HttpError(502, `Video host returned HTTP ${response.status}.`); }
    const type = response.headers.get('content-type') || 'application/octet-stream';
    if (req.method === 'HEAD' && !decorate) {
      const result = { 'Content-Type': /mpegurl/i.test(type) || /\.m3u8(?:\?|$)/i.test(upstream) ? 'application/vnd.apple.mpegurl' : /\/segment\.ts(?:\?|$)/i.test(req.url) ? 'video/mp2t' : mediaContentType(type), 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' };
      res.writeHead(response.status, result); return res.end();
    }
    reader = response.body.getReader();
    const first = await reader.read();
    const prefix = first.value ? new TextDecoder().decode(first.value.subarray(0, 128)).trimStart() : '';
    const isPlaylist = prefix.startsWith('#EXTM3U');
    const publishedPlaylist = hasPublishedSources(resolvedLive) && (upstream === resolvedLive.root || variant);
    if ((publishedPlaylist || /mpegurl/i.test(type)) && !isPlaylist) throw new HttpError(502, 'The video host returned an invalid playlist.');
    const looksLikeMedia = first.value?.[0] === 0x47 || first.value && /^(ftyp|styp|moof|moov)$/.test(Buffer.from(first.value.subarray(4, 8)).toString());
    if (/text\/html/i.test(type) && !isPlaylist && !looksLikeMedia) throw new HttpError(502, 'The video host returned an error page.');
    if (isPlaylist) {
      const chunks = first.done ? [] : [first.value]; let length = first.value?.length || 0;
      while (!first.done) {
        const next = await reader.read(); if (next.done) break;
        length += next.value.length; if (length > 4 * 1024 * 1024) throw new HttpError(502, 'Upstream playlist is too large.');
        chunks.push(next.value);
      }
      // Apply to root and nested IPTV masters so automatic bitrate switching
      // cannot silently select a lower rendition. Media playlists are unchanged.
      const rawPlaylist = Buffer.concat(chunks).toString('utf8');
      const sourceURL = response.url || upstream;
      return sendPlaylist(rawPlaylist, sourceURL);
    }
    const mediaType = first.value?.[0] === 0x47 ? 'video/mp2t'
      : first.value && /^(ftyp|styp|moof|moov)$/.test(Buffer.from(first.value.subarray(4, 8)).toString()) ? 'video/mp4' : mediaContentType(type);
    const responseHeaders = { 'Content-Type': mediaType, 'Cache-Control': 'private, max-age=60', 'Access-Control-Allow-Origin': '*' };
    for (const key of ['content-range', 'accept-ranges', 'etag', 'last-modified']) if (response.headers.has(key)) responseHeaders[key] = response.headers.get(key);
    if (!response.headers.has('content-encoding') && response.headers.has('content-length')) responseHeaders['Content-Length'] = response.headers.get('content-length');
    res.writeHead(response.status, responseHeaders);
    await pipeline(Readable.from((async function* () {
      if (!first.done) yield first.value;
      while (true) { const next = await reader.read(); if (next.done) break; yield next.value; }
    })()), res);
  } catch (error) {
    if (!res.headersSent && !res.destroyed && !controller.signal.aborted && (resolvedLive?.sportsSource || resolvedLive?.group)) {
      clearTimeout(timer); await reader?.cancel().catch(() => {});
      const replacement = await liveTV.recover(resolvedLive).catch(() => null);
      // Never return a manifest or another game's segment for a video/key URL.
      // A failed segment also primes the next root refresh to use the fallback.
      if (replacement && (/\/playlist\.m3u8(?:\?|$)/.test(req.url) || /^\/live\//.test(req.url))) {
        const url = variant && replacement.mediaPlaylist || replacement.url;
        return serveMedia(req, res, url, base, decorate, replacement.headers, replacement.playback, variant);
      }
    }
    throw error;
  } finally { clearTimeout(timer); await reader?.cancel().catch(() => {}); }
}

// Share the same subtitle renditions with IPTV, desktop HLS.js and the mobile
// native player. Only the root playlist is decorated; its child URLs carry no
// VOD context, so direct media playlists cannot repeatedly wrap themselves.
function withSubtitles(base, { kind, tmdb, season, episode }, headers) {
  return async (playlist, original, sourceURL) => {
    if (/#EXT-X-MEDIA:.*TYPE=SUBTITLES/.test(original)) return playlist;
    try {
      const tracks = await subtitles.tracks({ kind, tmdb, season, episode });
      if (!tracks.length) return playlist;
      const timing = await subtitles.timeline(original, sourceURL, headers);
      // Alternate renditions must be declared in a master, not a media playlist.
      if (!/#EXT-X-STREAM-INF:/.test(original)) playlist = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-STREAM-INF:BANDWIDTH=8000000\n${assetURL(base, sourceURL, 'playlist', headers)}\n`;
      const result = attachSubtitles(playlist, tracks, track => `${base}/iptv/subtitles/${mediaToken(track.url, { sub: timing })}/playlist.m3u8`);
      console.info('Playback subtitles', JSON.stringify({ kind, tmdb, season, episode, tracks: tracks.length }));
      return result;
    } catch (error) {
      // An unavailable subtitle provider must not prevent video playback.
      console.warn('Playback subtitles unavailable', JSON.stringify({ kind, tmdb, season, episode, error: error.message }));
      return playlist;
    }
  };
}

async function serveTitle(req, res, kind, id, params, base) {
  let tmdb, season = null, episode = null;
  if (kind === 'movie') tmdb = idNumber(id);
  else {
    const episodeId = idNumber(id);
    const saved = downloads.readyItems().find(item => item.episodeId === episodeId);
    const entry = saved ? { tmdb: saved.id, season: saved.season, episode: saved.episode } : episodeIndex[String(episodeId)];
    if (!entry) throw new HttpError(404, 'Episode not indexed. Refresh this series in your IPTV app.');
    ({ tmdb, season, episode } = entry);
  }
  const saved = await downloads.ready({ type: kind === 'movie' ? 'movie' : 'tv', id: tmdb, season, episode });
  if (saved) {
    res.writeHead(302, { Location: downloadURL(base, saved), 'Cache-Control': 'no-store' });
    res.end(); return;
  }
  let lastError;
  const failedProviders = [];
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  for (let attempt = 0; attempt < 2; attempt++) {
    if (res.destroyed) return;
    try {
      const stream = await resolveStream(tmdb, kind === 'movie' ? 'movie' : 'series', season, episode, null, attempt > 0 || params.get('fresh') === '1', { exclude: failedProviders, signal: controller.signal });
      if (!stream.master) throw new HttpError(502, 'No playable stream returned.');
      failedProviders.push(stream.provider);
      console.info(`IPTV playback: ${stream.provider} / ${stream.server} (${kind} ${tmdb})`);
      await serveMedia(req, res, stream.master, base, withSubtitles(base, { kind, tmdb, season, episode }, stream.headers), stream.headers);
      return;
    } catch (error) {
      lastError = error;
      if (res.headersSent || controller.signal.aborted || !failedProviders.length || error.status === 404 || error.status === 400) throw error;
    }
  }
  throw lastError;
}

async function buildPlaylist(params, base) {
  if (params.get('output') && params.get('output') !== 'm3u8') throw new HttpError(400, 'Use output=m3u8 (HLS).');
  const rows = ['#EXTM3U'];
  const seriesId = params.get('series_id');
  if (!seriesId) {
    const liveRows = await liveTV.rows(id => streamURL(base, 'live', id));
    const liveCategories = new Map((await liveTV.categories()).map(c => [c.category_id, c.category_name]));
    for (const item of liveRows) {
      rows.push(`#EXTINF:-1 tvg-id="${attr(item.epg_channel_id)}" tvg-name="${attr(item.name)}" tvg-logo="${attr(item.stream_icon)}" group-title="${attr(liveCategories.get(item.category_id))}",${text(item.name)}`);
      rows.push(item.direct_source);
    }
  }
  if (params.get('content') === 'live') return rows.join('\n') + '\n';
  await ensureCatalog();
  if (!seriesId) for (const item of iptvTitles('movie')) {
    rows.push(`#EXTINF:-1 tvg-id="movie-${item.id}" tvg-name="${attr(item.title)}" tvg-logo="${attr(image(item.poster_path))}" group-title="Movies" vod="true",${text(item.title)}`);
    rows.push(streamURL(base, 'movie', item.id));
  }
  const series = seriesId ? [{ id: idNumber(seriesId), type: 'tv' }] : settings.pinned.filter(pin => pin.type === 'tv');
  const listed = new Set();
  for (const pin of series) {
    const details = await seriesDetails(pin.id, base);
    for (const season of Object.values(details.episodes)) for (const episode of season) {
      const title = `${details.info.name} S${String(episode.season).padStart(2, '0')}E${String(episode.episode_num).padStart(2, '0')} · ${episode.title}`;
      rows.push(`#EXTINF:-1 tvg-id="episode-${episode.id}" tvg-name="${attr(title)}" tvg-logo="${attr(details.info.cover)}" group-title="${attr(details.info.name)}" vod="true",${text(title)}`);
      rows.push(episode.direct_source);
      listed.add(episode.id);
    }
  }
  if (!seriesId) for (const ep of downloads.readyItems()) {
    if (ep.type !== 'tv' || listed.has(String(ep.episodeId))) continue;
    const title = `${ep.title} S${String(ep.season).padStart(2,'0')}E${String(ep.episode).padStart(2,'0')} · ${ep.episodeName}`;
    rows.push(`#EXTINF:-1 tvg-id="episode-${ep.episodeId}" tvg-name="${attr(title)}" tvg-logo="${attr(image(ep.poster_path))}" group-title="${attr(ep.title)}" vod="true",${text(title)}`, streamURL(base,'series',ep.episodeId));
  }
  return rows.join('\n') + '\n';
}

async function playerAPI(params, base) {
  const action = params.get('action') || '';
  if (!action) {
    const server = new URL(base);
    return { user_info: { username: currentUser().username, password: currentUser().password, message: settings.config.server.name, auth: 1, status: 'Active', exp_date: currentUser().expiresAt ? String(Math.floor(Date.parse(currentUser().expiresAt)/1000)) : null, is_trial: '0', active_cons: '0', created_at: settings.createdAt, max_connections: '0', allowed_output_formats: ['m3u8'] }, server_info: { url: server.hostname, port: server.port || (server.protocol === 'https:' ? '443' : '80'), https_port: '443', server_protocol: server.protocol.slice(0, -1), rtmp_port: '0', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, timestamp_now: Math.floor(Date.now() / 1000), time_now: new Date().toISOString().replace('T', ' ').slice(0, 19), process: true } };
  }
  if (action === 'get_live_categories') return liveTV.categories();
  if (action === 'get_live_streams') return liveTV.rows(id => streamURL(base, 'live', id), params.get('category_id'));
  if (['get_short_epg', 'get_simple_data_table', 'get_simple_date_table'].includes(action)) return liveTV.epg(params.get('stream_id'));
  if (action === 'get_vod_categories') return categories('movie');
  if (action === 'get_series_categories') return categories('tv');
  if (['get_vod_streams', 'get_series', 'get_series_latest'].includes(action)) {
    await ensureCatalog();
    let items = iptvTitles(action === 'get_vod_streams' ? 'movie' : 'tv');
    const category = params.get('category_id');
    if (category && category !== 'all') items = items.filter(item => genreId(item) === category);
    if (action === 'get_series_latest') items = items.slice(0, 100);
    return items.map((item, i) => action === 'get_vod_streams' ? movieRow(item, i, base) : seriesRow(item, i));
  }
  if (action === 'get_vod_info') {
    const id = idNumber(params.get('vod_id'));
    const item = await getCatalogData(`/movie/${id}`, { append_to_response: 'credits' }).catch(error => {
      const saved = downloads.readyItems().find(item => item.type === 'movie' && item.id === id);
      if (!saved) throw error;
      return savedTitle(saved);
    });
    return { info: detailFields(item), movie_data: movieRow(item, 0, base) };
  }
  if (action === 'get_series_info') return seriesDetails(params.get('series_id'), base);
  throw new HttpError(400, `Unsupported Xtream action: ${action}`);
}

export function handleIPTV(req, res) { return userContext.run({}, () => handleIPTVRequest(req, res)); }
async function handleIPTVRequest(req, res) {
  const url = new URL(req.url, 'http://local');
  const path = url.pathname;
  const relevant = ['/player_api.php', '/get.php', '/xmltv.php', '/iptv/titles', '/iptv/refresh', '/iptv/library', '/iptv/sports/refresh'].includes(path) || /^\/iptv\/(?:media|subtitles|downloads)\//.test(path) || /^\/(movie|series|live)\//.test(path);
  if (!relevant) return false;
  try {
    await initializeIPTV();
    if (req.method === 'OPTIONS') {
      if (path.startsWith('/iptv/') && !/^\/iptv\/(media|subtitles|downloads)\//.test(path)) manageOrigin(req);
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Range' }); res.end(); return true;
    }
    const base = settings.config.server.publicUrl || origin(req);
    const params = url.searchParams;
    if (req.method === 'POST' && path === '/player_api.php') for (const [key, value] of Object.entries(await requestBody(req))) params.set(key, value);
    if (path === '/iptv/titles' && req.method === 'GET') {
      manageOrigin(req); requireSession(req);
      const query = (params.get('q') || '').trim();
      if (query.length < 2 || query.length > 200) throw new HttpError(400, 'Enter a title between 2 and 200 characters.');
      const type = ['movie','tv'].includes(params.get('type')) ? params.get('type') : 'multi';
      const data = await getCatalogData(`/search/${type}`, { query });
      reply(req, res, 200, { items: data.results.filter(i => !i.adult && ['movie','tv'].includes(i.media_type)).map(i => ({ title: i.title || i.name, type: i.media_type, tmdb: i.id, popularity: i.popularity || 0 })), source: 'catalog' });
      return true;
    }
    if (['/iptv/refresh', '/iptv/library', '/iptv/sports/refresh'].includes(path)) {
      manageOrigin(req); requireSession(req, true);
      if (req.method !== 'POST') throw new HttpError(405, 'Use POST.');
      if (!(req.headers['content-type'] || '').includes('application/json')) throw new HttpError(415, 'Use application/json.');
      if (path === '/iptv/sports/refresh') { liveTV.refresh().catch(error => console.warn('Live TV:', error.message)); reply(req, res, 202, { refreshing: true }); return true; }
      if (path === '/iptv/refresh') { refreshCatalog().catch(error => console.warn('IPTV refresh:', error.message)); reply(req, res, 202, { refreshing: true }); return true; }
      const input = await requestBody(req);
      const type = input.type === 'tv' ? 'tv' : input.type === 'movie' ? 'movie' : null;
      if (!type) throw new HttpError(400, 'Type must be movie or tv.');
      const id = idNumber(input.tmdb);
      const item = await getCatalogData(`/${type}/${id}`);
      await settingsStore.mutate(next => { if (!next.pinned.some(pin => pin.id === id && pin.type === type)) next.pinned.push({ id, type, title: item.title || item.name }); });
      const key = type === 'movie' ? 'movies' : 'series';
      if (!catalog[key].some(existing => existing.id === id)) { catalog[key].push(item); metadataService.setSearchCatalog(catalog); }
      await saveJSON('catalog.json', catalog);
      reply(req, res, 200, { added: true, title: item.title || item.name }); return true;
    }
    if (!['GET', 'HEAD'].includes(req.method) && !(req.method === 'POST' && path === '/player_api.php')) throw new HttpError(405, 'Method not allowed.');
    const local = path.match(/^\/iptv\/downloads\/([^/]+)\/([^/]+)$/);
    if (local) {
      const target = assetTarget(local[1], true);
      await serveDownloadFile(req, res, downloads.file(target.download, local[2])); return true;
    }
    const media = path.match(/^\/iptv\/media\/([^/]+)\/(?:asset|playlist\.m3u8|key\.bin|init\.mp4|segment\.(?:ts|m4s|mp4|aac|mp3|vtt))$/);
    if (media) {
      const target = assetTarget(media[1]);
      if (target.sub) throw new HttpError(403, 'Invalid media link type.');
      const relayBase = origin(req);
      await serveMedia(req, res, target.u, relayBase, target.vod ? withSubtitles(relayBase, target.vod, target.headers) : undefined, target.headers, target.live, target.variant); return true;
    }
    const subtitle = path.match(/^\/iptv\/subtitles\/([^/]+)\/(playlist\.m3u8|segment-(\d+)\.vtt)$/);
    if (subtitle) {
      const target = assetTarget(subtitle[1]), timing = target.sub;
      if (!timing || !(timing.duration > 0 && timing.duration < 172800) || !Number.isSafeInteger(timing.pts) || timing.pts < 0 || timing.pts >= 8589934592) throw new HttpError(403, 'Invalid subtitle link.');
      const cues = await subtitles.cues(target.u);
      if (subtitle[2] === 'playlist.m3u8') reply(req, res, 200, subtitlePlaylist(timing.duration), 'application/vnd.apple.mpegurl');
      else reply(req, res, 200, subtitleSegment(cues, Number(subtitle[3]), timing.duration, timing.pts), 'text/vtt; charset=utf-8');
      return true;
    }
    const stream = path.match(/^\/(movie|series|live)\/([^/]+)\/([^/]+)\/(\d+)\.([a-z0-9]+)$/i);
    if (stream) {
      authorized(req, decodeURIComponent(stream[2]), decodeURIComponent(stream[3]));
      if (stream[5] !== 'm3u8') throw new HttpError(415, 'Select HLS / m3u8 as the stream format in your player.');
      if (stream[1] === 'live') {
        const live = await liveTV.resolve(idNumber(stream[4]));
        liveExpiry(stream[4]);
        await serveMedia(req, res, live.url, base, undefined, live.headers, live.playback); return true;
      }
      await serveTitle(req, res, stream[1], stream[4], params, base); return true;
    }
    requireAuth(req, params);
    if (path === '/player_api.php') {
      const result = await playerAPI(params, base);
      reply(req, res, 200, result);
    }
    else if (path === '/get.php') reply(req, res, 200, await buildPlaylist(params, base), 'audio/x-mpegurl; charset=utf-8');
    else if (path === '/xmltv.php') reply(req, res, 200, await liveTV.xmltv(base), 'application/xml; charset=utf-8');
    else throw new HttpError(404, 'IPTV route not found.');
  } catch (error) {
    if (res.headersSent) res.destroy();
    else { if ([429, 503].includes(error.status)) res.setHeader('Retry-After', error.status === 429 ? '60' : '30'); reply(req, res, error.status || 502, { error: error.message, ...(error.status === 401 ? { user_info: { auth: 0, status: 'Disabled' } } : {}) }); }
  }
  return true;
}

// Authenticated browser playback uses the same signed relay as IPTV players.
function downloadURL(base, item) {
  return base + '/iptv/downloads/' + signMedia({ download: item.storage }) + '/index.m3u8';
}
export async function browserPlay(req, res, user, input, signal) {
  await initializeIPTV();
  return userContext.run({ user }, async () => {
    const base = origin(req);
    if (input.type === 'live') {
      const live = await liveTV.resolve(idNumber(input.id), { fresh: Boolean(input.fresh) });
      liveExpiry(input.id);
      return { url: assetURL(base, live.url, 'playlist', live.headers, live.playback ? { live: live.playback } : {}), provider: ['zlive', 'timstreams'].includes(live.playback?.provider) ? live.playback.provider : live.playback?.sportsSource && live.playback.sportsSource !== 'primary' ? live.playback.sportsSource : 'sports' };
    }
    const type = input.type === 'tv' ? 'series' : input.type === 'movie' ? 'movie' : null;
    if (!type) throw new HttpError(400, 'Choose a movie, episode, or live event.');
    if (!input.provider && (!input.exclude || (Array.isArray(input.exclude) && !input.exclude.length))) {
      const saved = await downloads.ready(downloadSelection(input));
      if (saved) return { url: downloadURL(base, saved), provider: 'downloaded', attemptedProviders: ['downloaded'] };
    }
    if (!signal) {
      const controller = new AbortController();
      if (res.destroyed) controller.abort();
      else res.once('close', () => controller.abort());
      signal = controller.signal;
    }
    const exclude = Array.isArray(input.exclude) ? input.exclude.filter(p => p !== 'downloaded') : input.exclude;
    const resolved = await resolveStream(input.id, type, input.season, input.episode, null, Boolean(input.fresh), { signal, exclude, provider: input.provider });
    console.info(`Web playback: ${resolved.provider} / ${resolved.server} (${type} ${input.id})`);
    // Use the resolver's validated identity and sign it with the source URL.
    // AVKit follows this link without needing browser cookies or JS <track>s.
    const { kind, tmdb, season, episode } = resolved;
    // A lookup cancelled when another provider won can still serve a later retry.
    const completed = resolved.provider_order.filter(p => p === resolved.provider || Object.hasOwn(resolved.provider_errors, p));
    return { url: assetURL(base, resolved.master, 'playlist', resolved.headers, { vod: { kind, tmdb, season, episode } }), provider: resolved.provider, source: resolved.server, attemptedProviders: [...new Set([...(input.exclude || []), ...completed])] };
  });
}
export async function browserLive() { await initializeIPTV(); return liveTV.browserRows(); }
export async function refreshLive() { await initializeIPTV(); return liveTV.refresh({ force: true }); }
export function liveStatus() { return liveTV?.status() || {}; }
export function catalogStatus() { return { movies: catalog.movies.length, series: catalog.series.length, updatedAt: catalog.updatedAt, refreshing: Boolean(refreshPromise), progress: refreshProgress || null, errors: catalog.errors?.length || 0 }; }
export async function browserCatalog(type) { await initializeIPTV(); return type === 'tv' ? catalog.series : catalog.movies; }
