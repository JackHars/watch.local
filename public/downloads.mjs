const nouns = { movie: 'movie', season: 'season', episode: 'episode' };
export function downloadControl(kind, icon, episode, hidden = false) {
  return `<button type="button" class="download-control" data-download="${kind}" ${kind === 'episode' ? `data-episode="${Number(episode)}"` : ''} ${hidden ? 'hidden' : ''} title="Save on this server for IPTV">${icon('download')}<span>Download ${nouns[kind]}</span></button>`;
}

export function mountDownloads(root, { type, id, api, icon, toast }) {
  const season = root.querySelector('#season');
  const lifetime = new AbortController();
  let records = new Map(), timer, request, editing = false;
  const selection = () => type === 'tv' ? { type, id, season: Number(season.value) } : { type, id };
  function render() {
    const episodes = [...root.querySelectorAll('[data-download="episode"]:not([hidden])')];
    for (const button of root.querySelectorAll('[data-download]')) {
      const kind = button.dataset.download;
      const item = records.get(Number(button.dataset.episode || 0));
      let label = 'Download ' + nouns[kind], symbol = 'download', disabled = editing, hint = 'Save on this server for IPTV';
      if (kind === 'season') {
        const saved = episodes.filter(b => records.get(Number(b.dataset.episode))?.state === 'ready').length;
        const pending = episodes.filter(b => ['queued','downloading'].includes(records.get(Number(b.dataset.episode))?.state)).length;
        disabled ||= !episodes.length || saved + pending === episodes.length;
        if (episodes.length && saved === episodes.length) { label = 'Season downloaded'; symbol = 'check'; }
        else if (pending && saved + pending === episodes.length) { label = `Saving season · ${saved}/${episodes.length}`; symbol = 'clock'; }
        else if (saved || pending) label = 'Download remaining episodes';
      } else if (item) {
        disabled ||= !item.canRemove && item.state !== 'failed';
        if (item.state === 'ready') { label = 'Downloaded'; symbol = 'check'; }
        if (item.state === 'downloading') { label = `Downloading · ${item.percent}%`; symbol = 'clock'; }
        if (item.state === 'queued') { label = 'Queued'; symbol = 'clock'; }
        if (item.state === 'failed') { label = 'Retry download'; symbol = 'refresh'; }
        hint = item.state === 'failed' ? item.error : item.state === 'ready' ? 'Saved on this server' : 'Saving on this server';
        if (item.canRemove && item.state !== 'failed') hint += item.state === 'ready' ? ' · Remove download' : ' · Cancel download';
      }
      button.disabled = disabled;
      button.title = hint;
      button.setAttribute('aria-label', label + (kind === 'episode' ? ' · Episode ' + button.dataset.episode : '') + '. ' + hint);
      if (button.dataset.label !== label) {
        button.innerHTML = icon(symbol) + '<span></span>';
        button.querySelector('span').textContent = label;
        button.dataset.label = label;
      }
    }
  }
  async function refresh() {
    clearTimeout(timer);
    request?.abort();
    if (lifetime.signal.aborted || (type === 'tv' && !season?.value)) return;
    const controller = request = new AbortController();
    try {
      const data = await api('downloads?' + new URLSearchParams(selection()), { signal: controller.signal, timeoutMs: 10000 });
      if (controller.signal.aborted) return;
      records = new Map(data.items.map(item => [item.episode || 0, item]));
      render();
      if (data.items.some(item => ['queued','downloading'].includes(item.state))) timer = setTimeout(refresh, 2000);
    } catch {
      if (!controller.signal.aborted) timer = setTimeout(refresh, 6000);
    }
  }
  const options = { signal: lifetime.signal };
  root.addEventListener('episodes-rendered', render, options);
  season?.addEventListener('change', () => { records.clear(); render(); refresh(); }, options);
  root.addEventListener('click', async event => {
    const button = event.target.closest('[data-download]');
    if (!button || button.disabled || editing) return;
    const input = selection(), kind = button.dataset.download;
    if (kind === 'episode') input.episode = Number(button.dataset.episode);
    const current = records.get(input.episode || 0);
    const removing = kind !== 'season' && current && current.state !== 'failed';
    if (removing && current.state === 'ready' && !window.confirm('Remove this download from the server?')) return;
    editing = true; render();
    try {
      await api('downloads', { method: removing ? 'DELETE' : 'POST', body: input, signal: lifetime.signal });
      if (!lifetime.signal.aborted) {
        toast(removing ? 'Download removed.' : kind === 'season' ? 'Released episodes queued on the server.' : 'Download queued on the server.');
        await refresh();
      }
    } catch (error) { if (!lifetime.signal.aborted) toast(error.message); }
    finally { editing = false; if (!lifetime.signal.aborted) render(); }
  }, options);
  render(); refresh();
  return () => { lifetime.abort(); request?.abort(); clearTimeout(timer); };
}
