// feed-studio.js — Feed Studio page
(() => {
  const statusEl = document.getElementById('fsStatus');
  const rowsEl   = document.getElementById('fsRows');
  let pollTimer  = null;

  function escHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function setStatus(msg, isError) {
    statusEl.textContent = msg || '';
    statusEl.classList.toggle('is-error', !!isError);
  }

  async function api(path, opts) {
    const res = await fetch(path, opts);
    if (res.status === 401) { window.location.href = '/login'; throw new Error('Unauthorised'); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  // ── Status / stats ────────────────────────────────────────────
  async function loadStatus() {
    const s = await api('/api/google-feed/status');
    const c = s.counts || {};
    document.getElementById('fsStats').innerHTML = `
      <div class="fs-stat"><div class="num">${c.products || 0}</div><div class="lbl">Products</div></div>
      <div class="fs-stat"><div class="num">${c.approved || 0}</div><div class="lbl">Titles approved</div></div>
      <div class="fs-stat"><div class="num">${(c.with_ai_title || 0) - (c.approved || 0)}</div><div class="lbl">Pending approval</div></div>
      <div class="fs-stat tier-HERO"><div class="num">${c.hero || 0}</div><div class="lbl">Hero</div></div>
      <div class="fs-stat"><div class="num">${c.strong || 0}</div><div class="lbl">Strong</div></div>
      <div class="fs-stat"><div class="num">${c.standard || 0}</div><div class="lbl">Standard</div></div>
      <div class="fs-stat tier-SLOW"><div class="num">${c.slow || 0}</div><div class="lbl">Slow</div></div>
      <div class="fs-stat"><div class="num">${c.final_sale || 0}</div><div class="lbl">Final Sale</div></div>
      <div class="fs-stat"><div class="num">${c.new_arrival || 0}</div><div class="lbl">New arrivals</div></div>`;

    if (s.feedUrl) {
      document.getElementById('fsFeedUrl').style.display = '';
      const code = document.getElementById('feedUrlCode');
      code.textContent = s.feedUrl;
      code.onclick = () => {
        navigator.clipboard?.writeText(s.feedUrl).then(() => setStatus('Feed URL copied to clipboard'));
      };
    }

    if (s.isRunning) setStatus('Feed sync running…');
    else if (s.titlesRunning) {
      const p = s.titlesProgress || {};
      setStatus(`Generating AI titles… ${p.done || 0}/${p.total || '?'}${p.failed ? ` (${p.failed} failed, will skip)` : ''}`);
    } else if (s.lastError) setStatus(`Last sync error: ${s.lastError}`, true);
    else if (s.titlesLastError) {
      const p = s.titlesProgress || {};
      setStatus(`Last title run: ${p.done || 0} generated, ${p.failed || 0} failed — last error: ${s.titlesLastError}. Click Generate AI Titles to retry the rest.`, true);
    }

    return s;
  }

  function pollWhileBusy() {
    clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
      try {
        const s = await loadStatus();
        if (!s.isRunning && !s.titlesRunning) {
          clearInterval(pollTimer);
          if (!s.titlesLastError && !s.lastError) setStatus('Done.');
          loadProducts();
        }
      } catch { clearInterval(pollTimer); }
    }, 4000);
  }

  // ── Products table ────────────────────────────────────────────
  async function loadProducts() {
    const params = new URLSearchParams();
    const tier = document.getElementById('filterTier').value;
    const flag = document.getElementById('filterFlag').value;
    const q    = document.getElementById('filterQ').value.trim();
    if (tier) params.set('tier', tier);
    if (flag) params.set(flag, 'true');
    if (q) params.set('q', q);

    const rows = await api('/api/google-feed/products?' + params.toString());
    if (!rows.length) {
      rowsEl.innerHTML = '<tr><td colspan="12" style="text-align:center;color:#94a3b8;padding:24px">No products — click Run Feed Sync to pull from Shopify</td></tr>';
      refreshUpdateAll();
      return;
    }
    rowsEl.innerHTML = rows.map((r) => {
      const feedTitle = r.title_edited || r.title_ai || '';
      const titleStatus = !r.title_ai && !r.title_edited
        ? '<span class="fs-chip pending">no AI title</span>'
        : r.title_approved
          ? '<span class="fs-chip approved">approved</span>'
          : '<span class="fs-chip pending">pending</span>';
      return `<tr data-pid="${r.product_id}">
        <td><button class="fs-exp" title="Show feed data">▸</button></td>
        <td>${r.image_url ? `<img src="${escHtml(r.image_url)}" loading="lazy" alt="" />` : ''}</td>
        <td><div>${escHtml(r.title_original)}</div><div class="fs-orig">${escHtml(r.product_type || '')}</div></td>
        <td>
          <input class="fs-title-input" value="${escHtml(feedTitle)}" placeholder="No AI title yet" maxlength="150" />
          <div class="fs-orig">${feedTitle ? feedTitle.length + ' chars' : ''}</div>
        </td>
        <td><span class="fs-chip ${escHtml(r.popularity_tier || 'STANDARD')}">${escHtml(r.popularity_tier || '—')}</span></td>
        <td class="fs-num">${r.units_30d || 0}</td>
        <td class="fs-num">${r.carts_14d || 0}</td>
        <td class="fs-num">${Number(r.ads_conv_30d || 0).toFixed(1)}</td>
        <td class="fs-num">${r.stock || 0}</td>
        <td>${r.final_sale ? '<span class="fs-chip sale">FINAL SALE</span> ' : ''}${r.new_arrival ? '<span class="fs-chip new">NEW</span>' : ''}</td>
        <td>${titleStatus}</td>
        <td><button class="fs-approve-btn" ${!feedTitle ? 'disabled' : ''}>${r.title_approved ? 'Update' : 'Approve'}</button></td>
      </tr>`;
    }).join('');

    rowsEl.querySelectorAll('tr').forEach((tr) => {
      const exp = tr.querySelector('.fs-exp');
      if (exp) exp.addEventListener('click', () => toggleFeedDetail(tr, exp));
      const btn = tr.querySelector('.fs-approve-btn');
      const input = tr.querySelector('.fs-title-input');
      if (!btn) return;
      input.dataset.init = input.value;
      input.addEventListener('input', () => {
        btn.disabled = !input.value.trim();
        tr.dataset.dirty = input.value.trim() && input.value !== input.dataset.init ? '1' : '';
        refreshUpdateAll();
      });
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await api(`/api/google-feed/products/${tr.dataset.pid}/title`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title_edited: input.value.trim(), approved: true }),
          });
          tr.querySelector('.fs-chip.pending, .fs-chip.approved')?.replaceWith(
            Object.assign(document.createElement('span'), { className: 'fs-chip approved', textContent: 'approved' }));
          btn.textContent = 'Update';
          input.dataset.init = input.value;
          tr.dataset.dirty = '';
          refreshUpdateAll();
          setStatus('Title approved');
        } catch (err) {
          setStatus(err.message, true);
        } finally {
          btn.disabled = false;
        }
      });
    });
    refreshUpdateAll();
  }

  // ── Per-product feed data expander ────────────────────────────
  async function toggleFeedDetail(tr, exp) {
    const next = tr.nextElementSibling;
    if (next && next.classList.contains('fs-detail')) {
      next.remove();
      exp.textContent = '▸';
      return;
    }
    exp.textContent = '…';
    try {
      const rows = await api(`/api/google-feed/products/${tr.dataset.pid}/feed-rows`);
      const detail = document.createElement('tr');
      detail.className = 'fs-detail';
      const body = rows.length
        ? rows.map((r) => `<tr>
            <td>${escHtml(r.id)}</td>
            <td${r.title ? '' : ' class="blank"'}>${r.title ? escHtml(r.title) : '(blank — title not approved)'}</td>
            <td>${escHtml(r.custom_label_0)}</td>
            <td>${escHtml(r.custom_label_1)}</td>
            <td>${escHtml(r.custom_label_2)}</td>
            <td${r.custom_label_3 ? '' : ' class="blank"'}>${r.custom_label_3 ? escHtml(r.custom_label_3) : '(blank — falls back to margin feed)'}</td>
          </tr>`).join('')
        : '<tr><td colspan="6" class="blank">No variants in feed</td></tr>';
      detail.innerHTML = `<td colspan="12">
        <table class="fs-sub">
          <thead><tr><th>id</th><th>title</th><th>custom_label_0</th><th>custom_label_1</th><th>custom_label_2</th><th>custom_label_3</th></tr></thead>
          <tbody>${body}</tbody>
        </table>
      </td>`;
      tr.after(detail);
      exp.textContent = '▾';
    } catch (err) {
      exp.textContent = '▸';
      setStatus(err.message, true);
    }
  }

  // ── Update All (bulk save of edited rows) ─────────────────────
  const btnUpdateAll = document.getElementById('btnUpdateAll');

  function dirtyRows() {
    return [...rowsEl.querySelectorAll('tr[data-dirty="1"]')];
  }

  function refreshUpdateAll() {
    const n = dirtyRows().length;
    btnUpdateAll.disabled = n === 0;
    btnUpdateAll.textContent = `Update All (${n})`;
  }

  btnUpdateAll.addEventListener('click', async () => {
    const rows = dirtyRows();
    if (!rows.length) return;
    if (!confirm(`Save and approve ${rows.length} edited title${rows.length > 1 ? 's' : ''}?`)) return;
    btnUpdateAll.disabled = true;
    setStatus(`Saving ${rows.length} titles…`);
    try {
      const items = rows.map((tr) => ({
        product_id: tr.dataset.pid,
        title_edited: tr.querySelector('.fs-title-input').value.trim(),
      }));
      const out = await api('/api/google-feed/bulk-titles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items }),
      });
      setStatus(`Updated and approved ${out.updated} titles`);
      await loadStatus();
      await loadProducts();
    } catch (err) {
      setStatus(err.message, true);
      refreshUpdateAll();
    }
  });

  // ── Actions ───────────────────────────────────────────────────
  document.getElementById('btnSync').addEventListener('click', async () => {
    setStatus('Starting feed sync…');
    try {
      await api('/api/google-feed/sync', { method: 'POST' });
      pollWhileBusy();
    } catch (err) { setStatus(err.message, true); }
  });

  document.getElementById('btnTitles').addEventListener('click', async () => {
    setStatus('Starting AI title generation…');
    try {
      await api('/api/google-feed/generate-titles', { method: 'POST' });
      pollWhileBusy();
    } catch (err) { setStatus(err.message, true); }
  });

  document.getElementById('btnApproveAll').addEventListener('click', async () => {
    if (!confirm('Approve ALL pending AI titles? They will enter the live feed on the next Merchant Center fetch.')) return;
    try {
      const out = await api('/api/google-feed/approve-all', { method: 'POST' });
      setStatus(`Approved ${out.approved} titles`);
      loadStatus();
      loadProducts();
    } catch (err) { setStatus(err.message, true); }
  });

  let qTimer = null;
  document.getElementById('filterTier').addEventListener('change', loadProducts);
  document.getElementById('filterFlag').addEventListener('change', loadProducts);
  document.getElementById('filterQ').addEventListener('input', () => {
    clearTimeout(qTimer);
    qTimer = setTimeout(loadProducts, 350);
  });

  // ── Init ──────────────────────────────────────────────────────
  (async () => {
    try {
      const s = await loadStatus();
      await loadProducts();
      if (s.isRunning || s.titlesRunning) pollWhileBusy();
    } catch (err) {
      setStatus(err.message, true);
    }
  })();
})();
