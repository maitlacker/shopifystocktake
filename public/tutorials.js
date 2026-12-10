// tutorials.js — Tutorials list + step player (+ inline admin editing)
(() => {
  const statusEl = document.getElementById('tutStatus');
  let isAdmin = false;
  let tut = null;       // current tutorial {id, title, steps: [...]}
  let idx = 0;          // current step index

  const $ = (id) => document.getElementById(id);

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

  function postJson(path, body) {
    return api(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
  }

  // ── List view ──────────────────────────────────────────────────
  async function loadList() {
    const data = await api('/api/tutorials');
    isAdmin = !!data.isAdmin;
    document.querySelectorAll('#admCreate').forEach((el) => {
      el.style.display = isAdmin ? 'block' : 'none';
    });
    const grid = $('tutGrid');
    if (!data.tutorials.length) {
      grid.innerHTML = '<p style="color:#94a3b8">No tutorials yet.</p>';
      return;
    }
    grid.innerHTML = data.tutorials.map((t) => `
      <div class="tut-card" data-id="${t.id}">
        <h3>${escHtml(t.title)}${t.published ? '' : '<span class="tut-draft">DRAFT</span>'}</h3>
        <p>${escHtml(t.description || '')}</p>
        <div class="tut-meta">${t.step_count} step${t.step_count === 1 ? '' : 's'}</div>
      </div>`).join('');
    grid.querySelectorAll('.tut-card').forEach((card) => {
      card.addEventListener('click', () => openTutorial(card.dataset.id));
    });
  }

  $('btnCreate').addEventListener('click', async () => {
    const title = $('newTitle').value.trim();
    if (!title) return setStatus('Give the tutorial a title first', true);
    try {
      const t = await postJson('/api/tutorials', { title, description: $('newDesc').value.trim() });
      $('newTitle').value = ''; $('newDesc').value = '';
      setStatus(`Created draft "${t.title}" — open it and add steps`);
      loadList();
    } catch (err) { setStatus(err.message, true); }
  });

  // ── Player ─────────────────────────────────────────────────────
  async function openTutorial(id) {
    try {
      tut = await api(`/api/tutorials/${id}`);
      idx = 0;
      $('listView').style.display = 'none';
      $('player').style.display = 'block';
      $('plTitle').textContent = tut.title;
      $('admStep').style.display = tut.isAdmin ? 'block' : 'none';
      $('btnPublish').textContent = tut.published ? 'Unpublish' : 'Publish';
      renderStep();
      window.scrollTo(0, 0);
    } catch (err) { setStatus(err.message, true); }
  }

  function closePlayer() {
    speechSynthesis?.cancel?.();
    $('player').style.display = 'none';
    $('listView').style.display = 'block';
    tut = null;
    loadList().catch(() => {});
  }

  function renderStep() {
    const n = tut.steps.length;
    if (!n) {
      $('plImg').removeAttribute('src');
      $('plImgWrap').style.display = 'none';
      $('plStepTitle').textContent = 'No steps yet';
      $('plStepBody').textContent = tut.isAdmin ? 'Use "Add step from image" below to add the first step.' : '';
      $('plCount').textContent = '0 / 0';
      $('plBar').style.width = '0%';
      $('btnPrev').disabled = $('btnNext').disabled = true;
      return;
    }
    idx = Math.max(0, Math.min(idx, n - 1));
    const s = tut.steps[idx];
    if (s.image_base64) {
      $('plImgWrap').style.display = '';
      $('plImg').src = s.image_base64;
    } else {
      $('plImgWrap').style.display = 'none';
    }
    $('plStepTitle').textContent = s.title || `Step ${idx + 1}`;
    $('plStepBody').textContent = s.body || '';
    $('plCount').textContent = `${idx + 1} / ${n}`;
    $('plBar').style.width = `${((idx + 1) / n) * 100}%`;
    $('btnPrev').disabled = idx === 0;
    $('btnNext').textContent = idx === n - 1 ? 'Done ✓' : 'Next →';
    if (tut.isAdmin) {
      $('edStepTitle').value = s.title || '';
      $('edStepBody').value = s.body || '';
    }
    speechSynthesis?.cancel?.();
  }

  $('btnBack').addEventListener('click', closePlayer);
  $('btnPrev').addEventListener('click', () => { idx--; renderStep(); });
  $('btnNext').addEventListener('click', () => {
    if (idx >= tut.steps.length - 1) return closePlayer();
    idx++; renderStep();
  });
  document.addEventListener('keydown', (e) => {
    if (!tut || $('player').style.display === 'none') return;
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
    if (e.key === 'ArrowLeft' && idx > 0) { idx--; renderStep(); }
    if (e.key === 'ArrowRight' && idx < tut.steps.length - 1) { idx++; renderStep(); }
  });

  $('btnSpeak').addEventListener('click', () => {
    if (!tut || !tut.steps.length) return;
    const s = tut.steps[idx];
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(`${s.title || `Step ${idx + 1}`}. ${s.body || ''}`);
    u.lang = 'en-AU';
    u.rate = 0.95;
    speechSynthesis.speak(u);
  });

  // ── Admin: step editing ────────────────────────────────────────
  async function reloadCurrent() {
    const keep = idx;
    const id = tut.id;
    tut = await api(`/api/tutorials/${id}`);
    idx = keep;
    $('btnPublish').textContent = tut.published ? 'Unpublish' : 'Publish';
    renderStep();
  }

  $('btnSaveStep').addEventListener('click', async () => {
    const s = tut.steps[idx];
    if (!s) return;
    try {
      await postJson(`/api/tutorials/steps/${s.id}/update`, {
        title: $('edStepTitle').value,
        body: $('edStepBody').value,
      });
      setStatus('Step saved');
      await reloadCurrent();
    } catch (err) { setStatus(err.message, true); }
  });

  async function moveStep(dir) {
    const s = tut.steps[idx];
    const other = tut.steps[idx + dir];
    if (!s || !other) return;
    try {
      await postJson(`/api/tutorials/steps/${s.id}/update`, { position: other.position });
      await postJson(`/api/tutorials/steps/${other.id}/update`, { position: s.position });
      idx += dir;
      await reloadCurrent();
    } catch (err) { setStatus(err.message, true); }
  }
  $('btnStepLeft').addEventListener('click', () => moveStep(-1));
  $('btnStepRight').addEventListener('click', () => moveStep(1));

  $('btnDelStep').addEventListener('click', async () => {
    const s = tut.steps[idx];
    if (!s || !confirm('Delete this step?')) return;
    try {
      await postJson(`/api/tutorials/steps/${s.id}/delete`);
      idx = Math.max(0, idx - 1);
      await reloadCurrent();
      setStatus('Step deleted');
    } catch (err) { setStatus(err.message, true); }
  });

  function fileToDataUrl(file, cb) {
    const r = new FileReader();
    r.onload = () => cb(r.result);
    r.readAsDataURL(file);
  }

  $('fileReplace').addEventListener('change', (e) => {
    const f = e.target.files[0];
    const s = tut.steps[idx];
    if (!f || !s) return;
    fileToDataUrl(f, async (dataUrl) => {
      try {
        await postJson(`/api/tutorials/steps/${s.id}/update`, { image_base64: dataUrl });
        await reloadCurrent();
        setStatus('Image replaced');
      } catch (err) { setStatus(err.message, true); }
    });
    e.target.value = '';
  });

  $('fileAdd').addEventListener('change', (e) => {
    const f = e.target.files[0];
    if (!f) return;
    fileToDataUrl(f, async (dataUrl) => {
      try {
        await postJson(`/api/tutorials/${tut.id}/steps`, { image_base64: dataUrl });
        await reloadCurrent();
        idx = tut.steps.length - 1;
        renderStep();
        setStatus('Step added — give it a title and instructions');
      } catch (err) { setStatus(err.message, true); }
    });
    e.target.value = '';
  });

  $('btnPublish').addEventListener('click', async () => {
    try {
      await postJson(`/api/tutorials/${tut.id}/update`, { published: !tut.published });
      await reloadCurrent();
      setStatus(tut.published ? 'Published — visible to all staff' : 'Unpublished (draft)');
    } catch (err) { setStatus(err.message, true); }
  });

  $('btnDelTutorial').addEventListener('click', async () => {
    if (!confirm(`Delete the whole tutorial "${tut.title}" and all its steps? This cannot be undone.`)) return;
    try {
      await postJson(`/api/tutorials/${tut.id}/delete`);
      closePlayer();
      setStatus('Tutorial deleted');
    } catch (err) { setStatus(err.message, true); }
  });

  // ── Init ───────────────────────────────────────────────────────
  loadList().then(() => {
    const m = window.location.search.match(/[?&]id=(\d+)/);
    if (m) openTutorial(m[1]);
  }).catch((err) => setStatus(err.message, true));
})();
