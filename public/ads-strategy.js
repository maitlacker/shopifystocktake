// ads-strategy.js — frontend for AI Google Ads strategy reviews
'use strict';

const btnGenerate  = document.getElementById('btnGenerate');
const reviewSelect = document.getElementById('reviewSelect');
const asStatus     = document.getElementById('asStatus');
const asLoading    = document.getElementById('asLoading');
const asEmpty      = document.getElementById('asEmpty');
const asPanel      = document.getElementById('asPanel');
const asMeta       = document.getElementById('asMeta');
const asContent    = document.getElementById('asContent');
const asCoverage   = document.getElementById('asCoverage');

let allReviews = [];
let pollTimer  = null;

// ── Data coverage chips ───────────────────────────────────────────
async function loadCoverage() {
  try {
    const r = await fetch('/api/ads-strategy/coverage');
    if (!r.ok) return;
    const rows = await r.json();
    const today = new Date();
    asCoverage.innerHTML = rows.map((c) => {
      let cls = 'empty';
      let note = 'no data';
      if (c.rows > 0 && c.latest) {
        const ageDays = Math.floor((today - new Date(c.latest)) / 86400000);
        cls  = ageDays <= 3 ? 'ok' : 'stale';
        note = `${c.rows.toLocaleString()} rows · to ${c.latest.slice(0, 10)}`;
      } else if (c.error) {
        note = 'error';
      }
      return `<span class="as-chip ${cls}" title="${escHtml(c.table)}${c.error ? ' — ' + escHtml(c.error) : ''}">${escHtml(c.label)}: ${escHtml(note)}</span>`;
    }).join('');
  } catch { /* chips are informational only */ }
}

// ── Reviews list ──────────────────────────────────────────────────
async function loadReviews(showLatest = true) {
  try {
    const r = await fetch('/api/ads-strategy/reviews');
    if (!r.ok) throw new Error((await r.json()).error || 'Failed to load');
    allReviews = await r.json();

    if (allReviews.length === 0) {
      asEmpty.style.display = 'block';
      asPanel.style.display = 'none';
      reviewSelect.style.display = 'none';
      return;
    }

    reviewSelect.innerHTML = '<option value="">— Past reviews —</option>' +
      allReviews.map((rev) => `<option value="${rev.id}">${fmtLabel(rev)}</option>`).join('');
    reviewSelect.style.display = '';
    asEmpty.style.display = 'none';

    if (showLatest) showReview(allReviews[0].id);
  } catch (err) {
    setStatus('Could not load reviews: ' + err.message, true);
  }
}

async function showReview(id) {
  try {
    const r = await fetch('/api/ads-strategy/reviews/' + id);
    if (!r.ok) throw new Error((await r.json()).error || 'Failed to load review');
    const rev = await r.json();

    asEmpty.style.display = 'none';
    asPanel.style.display = 'block';

    const gen = new Date(rev.generated_at).toLocaleString('en-AU', {
      day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit',
    });
    const searches = rev.data_snapshot?.webSearches;
    asMeta.innerHTML =
      `Period: <strong>${fmtDate(rev.period_start)} → ${fmtDate(rev.period_end)}</strong>` +
      ` &nbsp;·&nbsp; Generated: ${gen}` +
      ` &nbsp;·&nbsp; ${escHtml(rev.model_used || 'Claude')}` +
      (searches != null ? ` &nbsp;·&nbsp; ${searches} web searches` : '') +
      (rev.created_by && rev.created_by !== 'cron' ? '' : ' &nbsp;·&nbsp; scheduled run');

    asContent.innerHTML = renderMarkdown(rev.content || '');
  } catch (err) {
    setStatus('Error: ' + err.message, true);
  }
}

// ── Generate (background job + polling) ───────────────────────────
btnGenerate.addEventListener('click', async () => {
  setStatus('');
  try {
    const r = await fetch('/api/ads-strategy/generate', { method: 'POST' });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || 'Unknown error');
    if (!data.started) {
      setStatus('A review is already running — hang tight.');
    }
    startPolling();
  } catch (err) {
    setStatus('Error: ' + err.message, true);
  }
});

function startPolling() {
  btnGenerate.disabled    = true;
  asLoading.style.display = 'block';
  asPanel.style.display   = 'none';
  asEmpty.style.display   = 'none';
  if (pollTimer) clearInterval(pollTimer);

  pollTimer = setInterval(async () => {
    try {
      const r = await fetch('/api/ads-strategy/status');
      if (!r.ok) return;
      const s = await r.json();
      if (s.isRunning) return;

      clearInterval(pollTimer);
      pollTimer = null;
      asLoading.style.display = 'none';
      btnGenerate.disabled    = false;

      if (s.lastError) {
        setStatus('Review failed: ' + s.lastError, true);
        if (allReviews.length > 0) showReview(allReviews[0].id);
        else asEmpty.style.display = 'block';
      } else {
        setStatus('');
        await loadReviews(true);
      }
    } catch { /* keep polling */ }
  }, 5000);
}

reviewSelect.addEventListener('change', () => {
  const id = parseInt(reviewSelect.value, 10);
  if (id) showReview(id);
});

// ── Minimal markdown renderer (headings, bullets, numbers, tables, links, bold) ──
function renderMarkdown(text) {
  const lines = text.split('\n');
  let html = '';
  let inActions = false;
  let tableBuf = [];

  const flushTable = () => {
    if (tableBuf.length === 0) return;
    const rows = tableBuf.filter((l) => !/^\|[\s\-:|]+\|$/.test(l.trim()));
    html += '<table>' + rows.map((line, i) => {
      const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const tag = i === 0 ? 'th' : 'td';
      return '<tr>' + cells.map((c) => `<${tag}>${inline(escHtml(c))}</${tag}>`).join('') + '</tr>';
    }).join('') + '</table>';
    tableBuf = [];
  };

  for (const raw of lines) {
    const t = raw.trim();

    if (t.startsWith('|') && t.endsWith('|')) { tableBuf.push(t); continue; }
    flushTable();

    if (!t) continue;

    const h2 = t.match(/^##\s+(.+)/);
    if (h2 && !t.startsWith('###')) {
      inActions = /action/i.test(h2[1]);
      html += `<h2>${inline(escHtml(h2[1]))}</h2>`;
      continue;
    }
    const h3 = t.match(/^###\s+(.+)/);
    if (h3) { html += `<h3>${inline(escHtml(h3[1]))}</h3>`; continue; }

    const num = t.match(/^(\d+)\.\s+(.+)/);
    if (num && inActions) {
      html += `<div class="as-action"><span class="as-action-num">${num[1]}.</span>` +
              `<span class="as-action-text">${inline(escHtml(num[2]))}</span></div>`;
      continue;
    }

    if (/^[•\-\*]\s+/.test(t)) {
      html += `<ul><li>${inline(escHtml(t.replace(/^[•\-\*]\s+/, '')))}</li></ul>`;
      continue;
    }

    html += `<p>${inline(escHtml(t))}</p>`;
  }
  flushTable();

  return html.replace(/<\/ul>\s*<ul>/g, '');
}

// Inline: links first (on escaped text), then bold
function inline(text) {
  return text
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
}

// ── Helpers ───────────────────────────────────────────────────────
function escHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtDate(iso) {
  if (!iso) return '?';
  const d = new Date(String(iso).slice(0, 10) + 'T00:00:00');
  return d.toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' });
}

function fmtLabel(rev) {
  const gen = new Date(rev.generated_at).toLocaleDateString('en-AU', {
    day: 'numeric', month: 'short', year: 'numeric',
  });
  return `${gen} · ${fmtDate(rev.period_start)} – ${fmtDate(rev.period_end)}`;
}

function setStatus(msg, isError) {
  asStatus.textContent = msg;
  asStatus.className   = isError ? 'is-error' : '';
}

// ── Boot ──────────────────────────────────────────────────────────
loadCoverage();
loadReviews();
// If a review is mid-flight (e.g. page reopened), resume the spinner
fetch('/api/ads-strategy/status').then((r) => r.ok ? r.json() : null).then((s) => {
  if (s && s.isRunning) startPolling();
}).catch(() => {});
