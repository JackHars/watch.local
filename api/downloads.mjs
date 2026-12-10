import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { archiveHls, assetName } from './download-hls.mjs';
import { problem } from './settings.mjs';

const storageId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
function number(value, minimum) {
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) < minimum) throw problem(400, 'Invalid download selection.');
  return Number(value);
}
export function downloadSelection({ type, id, season, episode }) {
  id = number(id, 1);
  if (type === 'movie' && season == null && episode == null) return { type, id };
  if (type !== 'tv') throw problem(400, 'Choose a movie or a TV season.');
  season = number(season, 0);
  return episode == null ? { type, id, season } : { type, id, season, episode: number(episode, 1) };
}
const key = item => item.type === 'movie' ? 'movie-' + item.id : ['tv', item.id, item.season, item.episode].join('-');
const matches = (item, selection) => item.type === selection.type && item.id === selection.id && (selection.season == null || item.season === selection.season) && (selection.episode == null || item.episode === selection.episode);
const canRemove = (item, user) => user.role === 'admin' || item.owner === user.id;

export function createDownloads({ directory, metadata, resolve, subtitles, archive = archiveHls }) {
  const index = join(directory, 'library.json');
  let entries = new Map(), initialization, changes = Promise.resolve(), worker, active;
  async function persist(next) {
    await writeFile(index + '.tmp', JSON.stringify([...next.values()]), { mode: 0o600 });
    await rename(index + '.tmp', index);
    entries = next;
  }
  function change(fn) {
    const task = changes.then(async () => {
      const next = new Map(entries);
      await fn(next);
      await persist(next);
    });
    changes = task.catch(() => {});
    return task;
  }
  async function hasMedia(item) {
    try { await access(join(directory, item.storage, 'index.m3u8')); return true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  }
  async function restore() {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    let saved = [];
    try { saved = JSON.parse(await readFile(index, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const owned = new Set();
    let dirty = false;
    for (const item of saved) {
      if (!storageId.test(item.storage)) throw Error('Invalid download library.');
      const ready = await hasMedia(item);
      if (ready && item.state !== 'ready') { item.state = 'ready'; dirty = true; }
      if (!ready && item.state === 'ready') { item.state = 'failed'; item.error = 'The saved files are missing.'; dirty = true; }
      entries.set(key(item), item);
      owned.add(item.storage);
    }
    for (const name of await readdir(directory)) {
      if ((name.endsWith('.part') && storageId.test(name.slice(0, -5))) || (storageId.test(name) && !owned.has(name))) {
        await rm(join(directory, name), { recursive: true, force: true });
      }
    }
    if (dirty) await persist(entries);
    kick();
  }
  const initialize = () => initialization ||= restore().catch(error => { initialization = undefined; throw error; });

  async function download(item) {
    const stage = join(directory, item.storage + '.part');
    const controller = new AbortController(), { signal } = controller;
    const job = active = { storage: item.storage, controller, percent: 0, bytes: 0 };
    const exclude = [];
    try {
      for (;;) {
        signal.throwIfAborted();
        const source = await resolve(item.id, item.type === 'tv' ? 'series' : 'movie', item.season ?? null, item.episode ?? null, null, !!exclude.length, { signal, exclude });
        if (!source.provider || exclude.includes(source.provider)) throw Error('No further source.');
        await mkdir(stage, { mode: 0o700 });
        let bytes;
        try {
          job.percent = 0; job.bytes = 0;
          bytes = await archive(source, stage, { signal, subtitles, progress: value => {
            job.percent = Math.min(99, Math.floor(100 * value.complete / (value.total || 1)));
            job.bytes = value.bytes;
          } });
        } catch (error) {
          await rm(stage, { recursive: true, force: true });
          if (signal.aborted || ['ENOSPC', 'EACCES', 'EROFS', 'EDQUOT', 'EIO'].includes(error.code)) throw error;
          exclude.push(source.provider);
          continue;
        }
        await change(async next => {
          signal.throwIfAborted();
          if (next.get(key(item))?.storage !== item.storage) return;
          await rename(stage, join(directory, item.storage));
          next.set(key(item), { ...item, state: 'ready', bytes });
        });
        return;
      }
    } catch (error) {
      if (!signal.aborted) await change(next => {
        if (next.get(key(item))?.storage !== item.storage) return;
        const message = ['ENOSPC','EDQUOT'].includes(error.code) ? 'Free up space on the server and retry.'
          : ['EACCES','EROFS','EIO'].includes(error.code) ? 'The server could not write the download.'
          : 'No enabled provider could supply a complete copy. Try again later.';
        next.set(key(item), { ...item, state: 'failed', error: message });
      });
    } finally {
      active = undefined;
      await rm(stage, { recursive: true, force: true });
    }
  }
  function kick() {
    if (worker) return;
    const drain = async () => {
      let next;
      while ((next = [...entries.values()].find(item => item.state === 'queued'))) await download(next);
    };
    worker = drain().then(() => {
      worker = undefined;
      if ([...entries.values()].some(item => item.state === 'queued')) kick();
    }, () => { worker = undefined; console.error('Could not update the server download library.'); });
  }
  function status(selection, user) {
    return [...entries.values()].filter(item => matches(item, selection)).map(item => {
      const downloading = item.state === 'queued' && active?.storage === item.storage;
      return { type: item.type, id: item.id, season: item.season, episode: item.episode, state: downloading ? 'downloading' : item.state,
        percent: downloading ? active.percent : item.state === 'ready' ? 100 : 0, bytes: downloading ? active.bytes : item.bytes || 0,
        error: item.error, canRemove: canRemove(item, user) };
    });
  }
  async function enqueue(selection, user) {
    await initialize();
    const existing = entries.get(key(selection));
    if (existing && ['queued','ready'].includes(existing.state)) return status(selection, user);
    const item = await metadata('/' + selection.type + '/' + selection.id);
    const common = { type: selection.type, id: selection.id, title: String(item.title || item.name || selection.id), poster_path: item.poster_path || null,
      genre_ids: item.genre_ids || item.genres?.map(genre => genre.id) || [], genres: item.genres || [], overview: item.overview || '',
      vote_average: item.vote_average, release_date: item.release_date, first_air_date: item.first_air_date };
    let items = [common];
    if (selection.type === 'tv') {
      const data = await metadata('/tv/' + selection.id + '/season/' + selection.season);
      const today = new Date().toLocaleDateString('en-CA');
      const seasonDate = data.air_date || item.seasons?.find(s => s.season_number === selection.season)?.air_date;
      items = (data.episodes || []).filter(e => (selection.episode == null || e.episode_number === selection.episode)
        && (!/^\d{4}-\d\d-\d\d$/.test(e.air_date || seasonDate) || (e.air_date || seasonDate) <= today))
        .map(e => ({ ...common, season: selection.season, episode: number(e.episode_number, 1), episodeId: number(e.id, 1),
          episodeName: String(e.name || 'Episode ' + e.episode_number), seasonName: data.name || 'Season ' + selection.season,
          air_date: e.air_date || '', still_path: e.still_path || null }));
      if (!items.length) throw problem(409, 'No released episodes are available for this selection.');
    }
    await change(next => {
      for (const item of items) {
        const old = next.get(key(item));
        if (old && old.state !== 'failed') continue;
        next.set(key(item), { ...item, storage: randomUUID(), state: 'queued', owner: user.id });
      }
      if ([...next.values()].filter(e => e.state === 'queued').length > 2000) throw problem(409, 'The download queue is full. Try again after some downloads finish.');
    });
    kick();
    return status(selection, user);
  }
  async function remove(selection, user) {
    await initialize();
    let removed;
    await change(next => {
      removed = next.get(key(selection));
      if (!removed) throw problem(404, 'Download not found.');
      if (!canRemove(removed, user)) throw problem(403, 'Only the person who saved this download or an administrator can remove it.');
      next.delete(key(selection));
    });
    if (active?.storage === removed.storage) active.controller.abort();
    await rm(join(directory, removed.storage), { recursive: true, force: true });
  }
  const readyItems = () => [...entries.values()].filter(item => item.state === 'ready');
  async function ready(selection) {
    const item = entries.get(key(selection));
    if (!item || item.state !== 'ready') return null;
    if (await hasMedia(item)) return item;
    await change(next => {
      if (next.get(key(item))?.storage === item.storage) next.set(key(item), { ...item, state: 'failed', error: 'The saved files are missing.' });
    });
    return null;
  }
  function file(storage, name) {
    if (!storageId.test(storage) || !assetName.test(name)) throw problem(404, 'Saved media not found.');
    return join(directory, storage, name);
  }
  return { initialize, enqueue, status, remove, ready, readyItems, file };
}
