/* Number Checker tab. Uses the helpers from app.js, which is loaded first. */
const CHECK_LABEL = { pending: 'not checked', yes: 'on WhatsApp', no: 'not on WhatsApp', invalid: 'invalid', duplicate: 'duplicate' };
const CHECK_ROWS = 500; // the server sends at most this many rows
let checkId = Number(localStorage.getItem('wapzap.check')) || null;
let check = null; // selected sheet, with the rows for the current filter
let checkFilter = '';
let checkRenderKey = '';

const fmtDuration = (secs) => (secs < 90 ? `${Math.max(1, secs)} seconds` : `${Math.round(secs / 60)} minutes`);

async function loadChecks() {
  let list;
  try {
    list = await api('/api/checks');
  } catch {
    return;
  }
  $('#kPanel').classList.toggle('hidden', !list.length);
  if (!list.length) {
    check = null;
    return;
  }
  if (!list.some((x) => x.id === checkId)) checkId = list[0].id;
  localStorage.setItem('wapzap.check', checkId);

  const sel = $('#kSelect');
  const options = list.map((x) => `<option value="${x.id}">${esc(x.name)} (${x.counts.yes} on WhatsApp)</option>`).join('');
  if (document.activeElement !== sel && sel.dataset.html !== options) {
    sel.innerHTML = options;
    sel.dataset.html = options;
  }
  sel.value = checkId;

  const wanted = `${checkId}|${checkFilter}`;
  try {
    const data = await api(`/api/checks/${checkId}${checkFilter ? `?status=${checkFilter}` : ''}`);
    if (wanted !== `${checkId}|${checkFilter}`) return; // selection changed while loading
    check = data;
  } catch {
    return;
  }
  renderCheck();
}

function renderCheck() {
  const c = check;
  const n = c.counts;
  const running = c.status === 'running';
  const checked = n.yes + n.no;
  const toCheck = checked + n.pending;

  $('#kStatus').textContent = running ? 'checking' : c.status;
  $('#kStatus').className = 'badge ' + c.status;
  $('#kColumns').textContent =
    `Numbers from “${c.number_column}”, ` + (c.name_column ? `names from “${c.name_column}”.` : 'no name column found.');
  $('#kStop').classList.toggle('hidden', !running);
  $('#kDelete').classList.toggle('hidden', running);
  $('#kPush').classList.toggle('hidden', n.yes === 0);
  $('#kPush').textContent = `Use ${n.yes} WhatsApp number${n.yes === 1 ? '' : 's'} in a new campaign →`;
  $('#kDownload').classList.toggle('hidden', n.yes === 0);
  $('#kDownload').href = `/api/checks/${c.id}/csv?download=1`;

  $('#kStartBox').classList.toggle('hidden', running || n.pending === 0);
  $('#kStart').textContent = checked ? `Continue (${n.pending} left)` : `Check ${n.pending} number${n.pending === 1 ? '' : 's'}`;
  $('#kEstimate').textContent = `Takes about ${fmtDuration(c.secondsLeft)}. Done slowly to protect your account.`;

  $('#kProgressBox').classList.toggle('hidden', !running);
  $('#kBar').style.width = (toCheck ? (checked / toCheck) * 100 : 0) + '%';
  $('#kStage').textContent = `${c.stage || ''} ${checked} of ${toCheck} checked, about ${fmtDuration(c.secondsLeft)} left.`;
  $('#kError').classList.toggle('hidden', !c.error);
  $('#kError').textContent = c.error || '';

  $('#kFallbackBox').classList.toggle('hidden', c.unnamed === 0);
  $('#kFallbackText').textContent = `${c.unnamed} WhatsApp number${c.unnamed === 1 ? ' has' : 's have'} no name. Use this for {name} in the campaign:`;

  // Redraw only what changed, so scrolling and clicking are not interrupted.
  const key = JSON.stringify([c.id, checkFilter, n]);
  if (key === checkRenderKey) return;
  checkRenderKey = key;

  const total = toCheck + n.invalid + n.duplicate;
  $('#kChips').innerHTML = [['', 'all', total], ...Object.entries(CHECK_LABEL).map(([k, label]) => [k, label, n[k]])]
    .filter(([k, , count]) => !k || count || k === checkFilter)
    .map(([k, label, count]) => `<button class="chip${k === checkFilter ? ' active' : ''}" data-filter="${k}">${count} ${label}</button>`)
    .join('');
  $('#kRows').innerHTML =
    c.numbers
      .map(
        (r) => `<tr>
          <td>${r.row}</td>
          <td>${esc(r.name || '—')}</td>
          <td>${esc(r.raw)}</td>
          <td>${esc(r.display || '—')}</td>
          <td><span class="badge ${r.status}">${CHECK_LABEL[r.status]}</span> <span class="muted small">${esc(r.reason || '')}</span></td>
        </tr>`
      )
      .join('') || '<tr><td colspan="5" class="muted center">Nothing here.</td></tr>';
  const shown = checkFilter ? n[checkFilter] : total;
  $('#kNote').classList.toggle('hidden', shown <= CHECK_ROWS);
  $('#kNote').textContent = `Showing the first ${CHECK_ROWS} of ${shown} rows. The campaign and the download include every WhatsApp number.`;
}

$('#kFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  $('#kUploadError').classList.add('hidden');
  e.target.disabled = true;
  try {
    const res = await fetch('/api/checks?' + new URLSearchParams({ name: file.name }), {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);
    checkId = data.id;
    checkFilter = '';
    await loadChecks();
  } catch (err) {
    $('#kUploadError').textContent = err.message;
    $('#kUploadError').classList.remove('hidden');
  }
  e.target.disabled = false;
  e.target.value = ''; // lets you pick the same file again after fixing it
});

$('#kSelect').addEventListener('change', (e) => {
  checkId = Number(e.target.value);
  checkFilter = '';
  e.target.blur();
  loadChecks();
});
$('#kChips').addEventListener('click', (e) => {
  const chip = e.target.closest('button[data-filter]');
  if (!chip) return;
  checkFilter = chip.dataset.filter;
  loadChecks();
});
$('#kStart').addEventListener('click', (e) =>
  run(e.target, async () => {
    await api(`/api/checks/${check.id}/start`, 'POST', { accountId: $('#kAccount').value });
    await loadChecks();
  })
);
$('#kStop').addEventListener('click', (e) =>
  run(e.target, async () => {
    await api(`/api/checks/${check.id}/stop`, 'POST');
    toast('Stopping… the results so far are kept.');
    await loadChecks();
  })
);
$('#kDelete').addEventListener('click', (e) => {
  if (!confirm(`Delete "${check.name}" and its results? Campaigns already created from it are not affected.`)) return;
  run(e.target, async () => {
    await api(`/api/checks/${check.id}`, 'DELETE');
    await loadChecks();
  });
});
$('#kPush').addEventListener('click', (e) =>
  run(e.target, async () => {
    const q = new URLSearchParams({ fallbackName: $('#kFallback').value.trim() || 'Customer' });
    const res = await fetch(`/api/checks/${check.id}/csv?${q}`);
    if (!res.ok) throw new Error('Could not load the numbers.');
    await useContacts(await res.text(), `From Number Checker: “${check.name}”`, check.name.replace(/\.[^.]*$/, ''));
  })
);

setInterval(() => {
  if (!document.hidden && currentTab === 'checker' && check?.status === 'running') loadChecks();
}, 2000);
