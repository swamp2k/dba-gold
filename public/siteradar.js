let blueprints = [];
let radars = [];
let selectedId = null;
let selectedData = null;
let sortOrder = 'price_asc';
let showAllUnfiltered = false;

const $ = id => document.getElementById(id);
const headers = { 'Content-Type': 'application/json' };

for (let h = 0; h < 24; h++) {
  const opt = document.createElement('option');
  opt.value = String(h);
  opt.textContent = `${String(h).padStart(2, '0')}:00`;
  $('preferredHour').appendChild(opt);
}
$('preferredHour').insertBefore(new Option('Ingen præference', ''), $('preferredHour').firstChild);
$('preferredHour').value = '';

function esc(v) {
  return String(v ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function fmtPrice(p) {
  return p == null ? 'Pris ukendt' : `${new Intl.NumberFormat('da-DK').format(p)} kr.`;
}

function fmtDate(ts) {
  return ts ? new Date(ts).toLocaleString('da-DK') : 'Aldrig';
}

function setStatus(el, msg, isErr = false) {
  el.textContent = msg || '';
  el.classList.toggle('error', isErr);
}

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { ...headers, ...(opts.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

document.querySelectorAll('#modelChips [data-terms]').forEach(btn => {
  btn.addEventListener('click', () => {
    const terms = btn.dataset.terms;
    const current = $('modelFilter').value.split('|').map(s => s.trim()).filter(Boolean);
    const parts = terms.split('|');
    const exists = parts.every(p => current.includes(p));
    const next = exists
      ? current.filter(c => !parts.includes(c))
      : [...new Set([...current, ...parts])];
    $('modelFilter').value = next.join('|');
    btn.classList.toggle('active', !exists);
  });
});

async function loadBlueprints() {
  blueprints = await api('/api/siteradar/blueprints');
  $('blueprintSelect').innerHTML = blueprints.length
    ? blueprints.map(b => `<option value="${esc(b.id)}">${esc(b.name)} (${esc(new URL(b.baseUrl).hostname)})</option>`).join('')
    : '<option value="">Ingen gemte sider endnu — kør Fase 1</option>';

  $('blueprintList').innerHTML = blueprints.length
    ? blueprints.map(b => `
      <article class="profile">
        <div class="profile-head">
          <div class="profile-name">${esc(b.name)}</div>
          <button type="button" class="btn danger small" data-del-bp="${esc(b.id)}">Slet</button>
        </div>
        <div class="profile-meta">${esc(b.baseUrl)} · Detaljer: ${b.detailFetch ? 'Ja' : 'Nej'} · Sider: ${b.maxPages || 1}</div>
      </article>`).join('')
    : '<div class="empty">Ingen blueprints gemt endnu.</div>';

  document.querySelectorAll('[data-del-bp]').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      await api(`/api/siteradar/blueprints/${encodeURIComponent(btn.dataset.delBp)}`, { method: 'DELETE' });
      await loadBlueprints();
    });
  });
}

$('discoverForm').addEventListener('submit', async ev => {
  ev.preventDefault();
  const btn = $('discoverBtn');
  btn.disabled = true;
  setStatus($('discoverStatus'), 'Analyserer side og første opslag med Haiku…');
  try {
    const bp = await api('/api/siteradar/discover', {
      method: 'POST',
      body: JSON.stringify({ url: $('siteUrl').value.trim(), name: $('siteName').value.trim() }),
    });
    setStatus($('discoverStatus'), `Gemte blueprint for “${bp.name}”.`);
    $('siteUrl').value = '';
    $('siteName').value = '';
    await loadBlueprints();
    $('blueprintSelect').value = bp.id;
  } catch (err) {
    setStatus($('discoverStatus'), err.message, true);
  } finally {
    btn.disabled = false;
  }
});

$('watchForm').addEventListener('submit', async ev => {
  ev.preventDefault();
  const bpId = $('blueprintSelect').value;
  if (!bpId) {
    setStatus($('watchStatus'), 'Vælg eller opret en side i Fase 1 først.', true);
    return;
  }
  const bp = blueprints.find(b => b.id === bpId);
  const btn = $('createWatchBtn');
  btn.disabled = true;
  setStatus($('watchStatus'), 'Opretter radar…');
  try {
    const watch = await api('/api/itemwatch', {
      method: 'POST',
      body: JSON.stringify({
        name: $('watchName').value.trim(),
        adapter: 'siteradar',
        url: bp?.baseUrl || 'https://airsoft-salg.dk/',
        blueprintId: bpId,
        modelFilter: $('modelFilter').value.trim() || null,
        query: $('queryText').value.trim() || null,
        maxPrice: $('maxPrice').value || null,
        interval: $('interval').value,
        preferredHour: $('preferredHour').value || null,
        onlySalg: $('onlySalg').checked,
      }),
    });
    setStatus($('watchStatus'), 'Radar oprettet. Klik "Kør nu" for første scanning.');
    $('watchName').value = '';
    await loadRadars();
    await selectRadar(watch.id);
  } catch (err) {
    setStatus($('watchStatus'), err.message, true);
  } finally {
    btn.disabled = false;
  }
});

async function loadRadars() {
  const all = await api('/api/itemwatch');
  radars = all.filter(w => w.adapter === 'siteradar');
  $('radarList').innerHTML = radars.length
    ? radars.map(w => {
      const count = Object.keys(w.lastDeals || {}).length;
      const modeLabel = w.interval === 'manual' ? 'Manuel' : (w.interval === 'weekly' ? 'Ugentlig' : 'Daglig');
      return `
        <article class="profile ${w.id === selectedId ? 'selected' : ''}" data-radar-id="${esc(w.id)}">
          <div class="profile-head">
            <div class="profile-name">${esc(w.name)}</div>
            <button type="button" class="btn small" data-run-radar="${esc(w.id)}">Kør nu</button>
          </div>
          <div class="profile-meta">${esc(modeLabel)} · ${esc(w.modelFilter || 'Alle modeller')} · Maks ${w.maxPrice == null ? 'ingen' : fmtPrice(w.maxPrice)}</div>
          <div class="profile-meta">Senest: ${esc(fmtDate(w.lastRun))}</div>
          ${w.lastError ? `<div class="profile-meta" style="color:var(--red)">${esc(w.lastError)}</div>` : ''}
          <div class="stats"><span class="pill drop">${count} fund ved kørsel</span></div>
        </article>`;
    }).join('')
    : '<div class="empty">Ingen Site Radarer endnu.</div>';

  document.querySelectorAll('[data-run-radar]').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const id = btn.dataset.runRadar;
      btn.disabled = true;
      btn.textContent = 'Scanner…';
      try {
        await api(`/api/itemwatch/${encodeURIComponent(id)}/run`, { method: 'POST', body: '{}' });
        await loadRadars();
        if (selectedId === id) await selectRadar(id);
      } catch (err) {
        setStatus($('watchStatus'), err.message, true);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Kør nu';
      }
    });
  });

  document.querySelectorAll('[data-radar-id]').forEach(el => {
    el.addEventListener('click', () => selectRadar(el.dataset.radarId));
  });
}

function renderSelectedDetail() {
  if (!selectedData) return;
  const { watch, state } = selectedData;
  $('detailName').textContent = watch.name;
  $('detailMeta').textContent = `Modeller: ${watch.modelFilter || 'alle'} · Søgeord: ${watch.query || 'ingen'} · Maks: ${watch.maxPrice == null ? 'ingen' : fmtPrice(watch.maxPrice)} · Lokation: ${watch.locationFilter || 'alle'}`;
  const allProducts = Object.values(state?.products || {});
  const modelTerms = (watch.modelFilter || '').split(/[|,]/).map(s => s.trim().toLowerCase()).filter(Boolean);
  const filtered = showAllUnfiltered ? allProducts : allProducts.filter(p => {
    if (watch.maxPrice != null && p.price > watch.maxPrice) return false;
    if (modelTerms.length && !modelTerms.some(t => (p.name || '').toLowerCase().includes(t))) return false;
    return true;
  });
  const sorted = [...filtered].sort((a, b) => sortOrder === 'price_desc' ? b.price - a.price : a.price - b.price);
  $('detailStats').innerHTML = `<span class="pill">${sorted.length} vist${sorted.length === 1 ? '' : 'e'} af ${allProducts.length} hentede</span>`;
  $('productList').innerHTML = sorted.length
    ? sorted.map(p => `
      <article class="listing deal">
        <div class="listing-top">
          <div class="listing-title">
            <a href="${esc(p.url)}" target="_blank" rel="noopener noreferrer">${esc(p.name)}</a>
            <div class="listing-meta">${esc(new URL(p.url).hostname)} · Historisk lav: ${esc(fmtPrice(Math.min(...p.history.map(x => x.price))))}</div>
          </div>
          <div class="price">${esc(fmtPrice(p.price))}</div>
        </div>
      </article>`).join('')
    : '<div class="empty">Ingen annoncer matcher — prøv "Vis alle" eller tryk "Kør nu".</div>';
}

async function selectRadar(id) {
  selectedId = id;
  await loadRadars();
  $('detailCard').hidden = false;
  selectedData = await api(`/api/itemwatch/${encodeURIComponent(id)}`);
  renderSelectedDetail();
}

$('sortSelect').addEventListener('change', () => {
  sortOrder = $('sortSelect').value;
  renderSelectedDetail();
});

$('showAllToggle').addEventListener('change', () => {
  showAllUnfiltered = $('showAllToggle').checked;
  renderSelectedDetail();
});

$('runBtn').addEventListener('click', async () => {
  if (!selectedId) return;
  $('runBtn').disabled = true;
  setStatus($('detailStatus'), 'Scanner side og opslag…');
  try {
    await api(`/api/itemwatch/${encodeURIComponent(selectedId)}/run`, { method: 'POST', body: '{}' });
    await selectRadar(selectedId);
    setStatus($('detailStatus'), 'Scanning færdig.');
  } catch (err) {
    setStatus($('detailStatus'), err.message, true);
  } finally {
    $('runBtn').disabled = false;
  }
});

$('deleteBtn').addEventListener('click', async () => {
  if (!selectedId) return;
  await api(`/api/itemwatch/${encodeURIComponent(selectedId)}`, { method: 'DELETE' });
  selectedId = null;
  $('detailCard').hidden = true;
  await loadRadars();
});

$('refreshBtn').addEventListener('click', async () => {
  await loadBlueprints();
  await loadRadars();
});

(async () => {
  await loadBlueprints();
  await loadRadars();
})();
