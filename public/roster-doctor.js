// Roster Doctor — find & merge availability rows stranded under old emails
function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

let lastData = null;

function fmtT(t) {
  if (!t) return '';
  const [h, m] = String(t).split(':').map(Number);
  const ap = h >= 12 ? 'pm' : 'am';
  const hh = ((h + 11) % 12) + 1;
  return m ? `${hh}:${String(m).padStart(2, '0')}${ap}` : `${hh}${ap}`;
}

function dayChip(r) {
  const d = new Date(r.date + 'T00:00:00Z').toLocaleDateString('en-AU',
    { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  if (!r.available) return `<span class="rd-day out">${escHtml(d)} — out</span>`;
  const times = r.start && r.end ? ` ${fmtT(r.start)}–${fmtT(r.end)}` : '';
  return `<span class="rd-day ${escHtml(r.status)}" title="${escHtml(r.status)}${r.approvedBy ? ' by ' + r.approvedBy : ''}">${escHtml(d)}${escHtml(times)}</span>`;
}

async function diagnose() {
  const q = document.getElementById('rd-q').value.trim();
  const out = document.getElementById('rd-out');
  if (q.length < 2) { out.textContent = 'Type at least 2 characters.'; return; }
  out.innerHTML = '<div class="rd-msg">Searching…</div>';
  let data;
  try {
    const res = await fetch(`/api/roster/diagnose?q=${encodeURIComponent(q)}`);
    data = await res.json();
    if (!res.ok) throw new Error(data.error);
  } catch (err) {
    out.innerHTML = `<div class="rd-msg" style="color:#b91c1c">Error: ${escHtml(err.message)}</div>`;
    return;
  }
  lastData = data;

  const currentEmails = data.employees.filter(e => e.active).map(e => e.email).filter(Boolean);

  const empHtml = `<div class="rd-card"><h2>Staff records matching “${escHtml(data.query)}”</h2>
    ${data.employees.map(e => `
      <div class="rd-emp">#${e.id} <b>${escHtml(e.name || '(no name)')}</b> — ${escHtml(e.email || 'no email')}
        ${e.active ? '<span class="rd-pill rd-ok">active</span>' : '<span class="rd-pill rd-grey">inactive</span>'}
        ${e.casual ? '<span class="rd-pill rd-grey">casual</span>' : ''}
        ${e.warehouse ? '<span class="rd-pill rd-grey">warehouse</span>' : '<span class="rd-pill rd-bad">not warehouse</span>'}
      </div>`).join('') || '<div class="rd-msg">No staff records matched.</div>'}
  </div>`;

  const groupHtml = data.groups.map(g => {
    const strandTag = g.matchesCurrentStaffEmail
      ? '<span class="rd-pill rd-ok">matches current staff email — visible to them</span>'
      : '<span class="rd-pill rd-bad">stranded — INVISIBLE to this person’s calendar</span>';
    const healUi = !g.matchesCurrentStaffEmail && currentEmails.length
      ? `<div class="rd-heal">Move all ${g.rows.length} entries to:
          <select id="rd-to-${btoa(g.email).replace(/=/g, '')}">
            ${currentEmails.map(e => `<option value="${escHtml(e)}">${escHtml(e)}</option>`).join('')}
          </select>
          <button onclick='heal(${JSON.stringify(g.email)}, this)'>Merge entries across</button>
        </div>`
      : '';
    return `<div class="rd-card">
      <h2>${escHtml(g.email)} ${strandTag}
        <span style="font-weight:600;color:#94a3b8;font-size:0.76rem">· ${g.rows.length} entries, ${g.approvedCount} approved</span></h2>
      <div>${g.rows.map(dayChip).join('')}</div>
      ${healUi}
    </div>`;
  }).join('') || '<div class="rd-card"><div class="rd-msg">No availability entries found (last 2 weeks onward).</div></div>';

  out.innerHTML = empHtml + groupHtml;
}

async function heal(fromEmail, btn) {
  const sel = document.getElementById(`rd-to-${btoa(fromEmail).replace(/=/g, '')}`);
  const toEmail = sel && sel.value;
  if (!toEmail) return;
  if (!confirm(`Move ALL availability entries from\n\n  ${fromEmail}\n\nto\n\n  ${toEmail}\n\nIf both emails answered the same day, the approved (else most recent) answer is kept. Continue?`)) return;
  btn.disabled = true;
  btn.textContent = 'Merging…';
  try {
    const res = await fetch('/api/roster/heal-emails', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from_email: fromEmail, to_email: toEmail }),
    });
    const out = await res.json();
    if (!res.ok) throw new Error(out.error);
    alert(`Done — moved ${out.moved} entries` +
      (out.collisionsKeptFrom + out.collisionsKeptTo
        ? ` (${out.collisionsKeptFrom + out.collisionsKeptTo} same-day duplicates resolved)` : '') + '.');
    diagnose();
  } catch (err) {
    alert(`Merge failed: ${err.message}`);
    btn.disabled = false;
    btn.textContent = 'Merge entries across';
  }
}
