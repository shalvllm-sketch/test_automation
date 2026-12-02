/* Netomi Transcript Fetcher (QA Studio: Paramount Masking Demo; Staging Studio: Paramount International / Domestic / Pluto TV)
 * Run inside a logged-in Studio tab (bookmarklet from the runner page, or console paste).
 * Upload the runner's output file: a column whose header contains a VA name (e.g. "Pluto TV - Conversation ID") is looked up in that VA.
 * Input : paste rows or upload .csv/.tsv/.xlsx. Any cell holding a conversation ID (UUID) is fetched.
 * Output: one row per input row; per ID column -> status, logged user msg, bot reply, guardrails, full transcript.
 * Uses the page's own session cookie. Read-only: only calls getConversationLogs / getConversationMetadata.
 */
(() => {
  // Environments: botId = "AI Agent" ID, botRef = the env's bot reference ID (the "Staging" ID in Studio).
  const ENVS = {
    'aistudio-qa.netomi.com': { label: 'QA', org: '1', vas: [
      { name: 'Paramount Masking Demo', botId: 'f9f43cb2-90f0-421d-a071-0afa257973d4', botRef: 'b5de30a3-2ad4-43e7-a032-45d9be3ab362' }] },
    'studio.netomi.com': { label: 'Staging', org: '122', vas: [
      { name: 'Paramount International', botId: 'cd097302-fb88-4b36-b0c3-e07f3e376293', botRef: 'a6712159-6a5d-4053-bb8f-a2ac9159a4de' },
      { name: 'Paramount Domestic', botId: 'ad30f5f3-d20c-4767-a03d-2a60465289b8', botRef: '40ba7af2-c857-40ba-aeba-2b8dce6f4b09' },
      { name: 'Pluto TV', botId: '4c9f093e-2c1c-4e7e-ae42-239d7aced791', botRef: 'f402cd7d-a4fd-4ad5-a645-78e185379c62' }] },
  };
  const ENV = ENVS[location.hostname];
  if (!ENV) { alert('Open your Studio (aistudio-qa.netomi.com or studio.netomi.com), logged in, then run this again.'); return; }
  if (window.__ttPanel) window.__ttPanel.remove();

  const CFG = { channel: 'NETOMI_WEB_WIDGET', conc: 4 };
  const hits = {}; // VA botId -> times an ID was found there (tried first next time)
  const UUID_G = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/ig;
  const isId = s => /^\s*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\s*$/i.test(s || '');
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const XLSX_LIB = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';

  // ---------- parsing ----------
  function parseDelimited(text) {
    const first = text.split(/\r?\n/, 1)[0] || '';
    const d = first.includes('\t') ? '\t' : ',';
    const rows = []; let row = [], cell = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
      else if (c === '"' && cell === '') q = true;
      else if (c === d) { row.push(cell); cell = ''; }
      else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
      else cell += c;
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    return rows.filter(r => r.some(x => String(x).trim() !== ''));
  }

  function buildJobs(grid) {
    if (!grid.length) return null;
    const hasHeader = !grid[0].some(isId);
    const header = hasHeader ? grid[0].map((h, i) => String(h).trim() || 'Col ' + (i + 1)) : grid[0].map((_, i) => 'Col ' + (i + 1));
    const body = hasHeader ? grid.slice(1) : grid;
    const width = Math.max(header.length, ...body.map(r => r.length));
    while (header.length < width) header.push('Col ' + (header.length + 1));
    const idCols = [];
    for (let c = 0; c < width; c++) if (body.some(r => isId(r[c]))) idCols.push(c);
    // fallback: IDs embedded in free text
    return { header, body, idCols, width };
  }

  // ---------- API ----------
  function post(ep, id, env, days, va) {
    return new Promise(res => {
      const now = Date.now();
      const body = JSON.stringify({ filters: {
        conversationId: id,
        startTime: new Date(now - days * 864e5).toISOString(),
        endTime: new Date(now + 864e5).toISOString(),
        env, timeZone: 'UTC', botRefId: va.botRef, channelType: 'CHAT' } });
      const x = new XMLHttpRequest();
      x.open('POST', '/api/conversation-viewer/' + ep);
      x.setRequestHeader('Content-Type', 'application/json');
      x.setRequestHeader('Accept', 'application/json');
      x.setRequestHeader('x-channel', CFG.channel);
      x.setRequestHeader('x-bot-id', va.botId);
      x.setRequestHeader('x-org-id', ENV.org);
      x.onload = () => { let j = null; try { j = JSON.parse(x.responseText); } catch (e) {} res({ s: x.status, j }); };
      x.onerror = () => res({ s: 0, j: null });
      x.send(body);
    });
  }
  async function postRetry(ep, id, env, days, va) {
    let r;
    for (let i = 0; i < 3; i++) {
      r = await post(ep, id, env, days, va);
      if (r.s === 200 && r.j) return r;
      if (r.s === 401 || r.s === 403) return r;
      await sleep(600 * (i + 1));
    }
    return r;
  }
  const cache = {};
  async function fetchConv(id, env, days, fixed) {
    const k = env + '|' + days + '|' + id.toLowerCase() + '|' + (fixed ? fixed.botId : '');
    if (cache[k]) return cache[k];
    // try each VA (most-hit first) until the conversation is found
    const order = fixed ? [fixed] : [...ENV.vas].sort((a, b) => (hits[b.botId] || 0) - (hits[a.botId] || 0));
    let lg, va;
    for (const cand of order) {
      lg = await postRetry('getConversationLogs', id, env, days, cand); va = cand;
      if (lg.s === 200 && lg.j && Array.isArray(lg.j.payload) && lg.j.payload.length) break;
      if (lg.s === 401 || lg.s === 403) break;
    }
    const out = { id, status: '', va: '', users: [], bots: [], lines: [], guard: '', start: '' };
    if (lg.s === 401 || lg.s === 403) out.status = 'NOT LOGGED IN (HTTP ' + lg.s + ')';
    else if (!lg.j || lg.s !== 200) out.status = 'ERROR (HTTP ' + lg.s + ')';
    else if (!Array.isArray(lg.j.payload) || !lg.j.payload.length) out.status = 'NOT FOUND in any VA (check env / days)';
    else {
      hits[va.botId] = (hits[va.botId] || 0) + 1; out.va = fixed ? va.name : va.name + ' (guess)';
      out.status = 'OK';
      for (const m of lg.j.payload) {
        const msg = (m.message == null ? '' : String(m.message)).trim();
        if (!out.start && m.time) out.start = m.time;
        if (m.type === 'UserMessage') { out.users.push(msg); out.lines.push('USER: ' + msg); }
        else if (m.type === 'Answers') { out.bots.push(msg); out.lines.push('BOT: ' + msg); }
        else if (msg) out.lines.push('[' + m.type + '] ' + msg);
      }
    }
    try {
      const md = out.status === 'OK' ? await postRetry('getConversationMetadata', id, env, days, va) : { j: null };
      const p = md.j && md.j.payload; const g = [];
      if (p) {
        (p.guardRails || []).forEach(x => { if (x.value && x.value.length) g.push(x.name + ': ' + JSON.stringify(x.value)); });
        if (p.outputGuardRails && p.outputGuardRails.length) g.push('Output: ' + JSON.stringify(p.outputGuardRails));
      }
      out.guard = g.length ? g.join(' | ') : (p ? 'none' : '');
    } catch (e) {}
    cache[k] = out;
    return out;
  }

  // ---------- run ----------
  async function run(grid, opts, onProgress) {
    const J = buildJobs(grid);
    if (!J || !J.idCols.length) throw new Error('No conversation IDs (UUIDs) found in the input.');
    const { header, body, idCols } = J;
    const jobs = [];
    const colVa = {}; idCols.forEach(c => { colVa[c] = ENV.vas.find(v => header[c].toLowerCase().includes(v.name.toLowerCase())) || null; });
    body.forEach((r, ri) => idCols.forEach(c => { if (isId(r[c])) jobs.push({ ri, c, id: r[c].trim(), va: colVa[c] }); }));
    const seen = new Set(), uniq = jobs.filter(j => { const k = j.id.toLowerCase() + '|' + (j.va ? j.va.botId : ''); if (seen.has(k)) return false; seen.add(k); return true; });
    let done = 0; const results = {};
    let idx = 0;
    await Promise.all(Array.from({ length: Math.min(CFG.conc, uniq.length) }, async () => {
      while (idx < uniq.length) {
        const j = uniq[idx++];
        results[j.id.toLowerCase() + '|' + (j.va ? j.va.botId : '')] = await fetchConv(j.id, opts.env, opts.days, j.va);
        onProgress && onProgress(++done, uniq.length);
      }
    }));
    const otherCols = header.map((h, i) => i).filter(i => !idCols.includes(i));
    const qCol = otherCols.find(i => /^\s*user query\s*$/i.test(header[i])) ?? otherCols.find(i => /quer|utter|message/i.test(header[i]));
    const outHeader = otherCols.map(i => header[i]);
    idCols.forEach(c => ['Status', 'VA', 'Logged user msg', 'Bot reply', 'Guardrails', 'Raw query visible in transcript?', 'Full transcript', 'Start (UTC)']
      .forEach(s => outHeader.push(header[c] + ' | ' + s)));
    if (idCols.length > 1) outHeader.push('Logged user msg same across runs?');
    const rows = body.map(r => {
      const o = otherCols.map(i => r[i] == null ? '' : r[i]);
      const logged = [];
      idCols.forEach(c => {
        const id = r[c] && isId(r[c]) ? r[c].trim().toLowerCase() + '|' + (colVa[c] ? colVa[c].botId : '') : null;
        const v = id ? results[id] : null;
        if (!v) { o.push('', '', '', '', '', '', '', ''); logged.push(null); return; }
        const um = v.users.filter((u, i) => !(i === v.users.length - 1 && /^end chat/i.test(u))).join(' | ');
        const q = qCol != null ? String(r[qCol] || '').trim() : '';
        const nz = t => String(t).replace(/\s+/g, ' ').trim().toLowerCase();
        const verb = v.status !== 'OK' || !q ? '' : (nz(um).includes(nz(q)) ? 'YES - not masked' : 'NO - masked or changed');
        o.push(v.status, v.va, um, v.bots.join(' | '), v.guard, verb, v.lines.join('\n'), v.start);
        logged.push(v.status === 'OK' ? um : null);
      });
      if (idCols.length > 1) { const L = logged.filter(x => x !== null); o.push(L.length < 2 ? '' : (L.every(x => x === L[0]) ? 'SAME' : 'DIFFERENT')); }
      return o;
    });
    return { header: outHeader, rows, count: uniq.length };
  }

  // ---------- output ----------
  const csv = (h, rows) => '﻿' + [h, ...rows].map(r => r.map(v => { v = v == null ? '' : String(v); return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }).join(',')).join('\r\n');
  function save(name, blob) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500); }
  const stamp = () => new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
  function loadXlsx() {
    if (window.XLSX) return Promise.resolve(true);
    return new Promise(res => { const s = document.createElement('script'); s.src = XLSX_LIB; s.onload = () => res(!!window.XLSX); s.onerror = () => res(false); document.head.appendChild(s); });
  }

  // expose for scripted use
  window.__tt = { run, parseDelimited, buildJobs };

  // ---------- UI ----------
  const P = document.createElement('div'); window.__ttPanel = P;
  P.style.cssText = 'position:fixed;top:12px;right:12px;width:440px;max-height:92vh;overflow:auto;z-index:2147483647;background:#fff;color:#1a1a1a;border:1px solid #bbb;border-radius:10px;box-shadow:0 8px 30px rgba(0,0,0,.25);font:13px/1.45 system-ui,sans-serif;padding:14px';
  P.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px"><b style="font-size:15px">Transcript Fetcher &middot; ${ENV.label} (${ENV.vas.length} VA${ENV.vas.length > 1 ? 's' : ''})</b><button id="tt_x" style="border:0;background:none;font-size:18px;cursor:pointer">&times;</button></div>
    <div style="color:#555;margin-bottom:8px">Paste your table (with conversation IDs) or upload a file. Every cell that holds a conversation ID gets its transcript fetched.</div>
    <input id="tt_file" type="file" accept=".csv,.tsv,.txt,.xlsx,.xls" style="margin-bottom:6px;width:100%">
    <textarea id="tt_txt" placeholder="…or paste rows here (copied from Excel/Sheets)" style="width:100%;height:110px;box-sizing:border-box;font:12px monospace;border:1px solid #bbb;border-radius:6px;padding:6px"></textarea>
    <div style="display:flex;gap:10px;margin:8px 0;align-items:center">
      <label>Env <select id="tt_env"><option>SANDBOX</option><option>LIVE</option></select></label>
      <label>Look back (days) <input id="tt_days" type="number" value="60" min="1" max="365" style="width:60px"></label>
    </div>
    <button id="tt_run" style="background:#1f6feb;color:#fff;border:0;border-radius:6px;padding:8px 14px;cursor:pointer;font-weight:600">Fetch transcripts</button>
    <div id="tt_msg" style="margin:8px 0;color:#333"></div>
    <div id="tt_out" style="display:none;gap:8px"><button id="tt_csv" style="padding:7px 12px;cursor:pointer">Download CSV</button> <button id="tt_xlsx" style="padding:7px 12px;cursor:pointer">Download XLSX</button></div>`;
  document.body.appendChild(P);
  const $ = id => P.querySelector('#' + id);
  $('tt_x').onclick = () => P.remove();
  let gridFromFile = null, last = null, fname = 'transcripts';

  $('tt_file').onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    fname = f.name.replace(/\.[^.]+$/, '');
    $('tt_msg').textContent = 'Reading ' + f.name + '…';
    try {
      if (/\.xlsx?$/i.test(f.name)) {
        if (!(await loadXlsx())) throw new Error('Could not load the Excel reader. Save the file as CSV and upload that instead.');
        const wb = XLSX.read(await f.arrayBuffer(), { type: 'array' });
        gridFromFile = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: false, defval: '' });
      } else gridFromFile = parseDelimited(await f.text());
      $('tt_msg').textContent = 'Loaded ' + gridFromFile.length + ' rows from ' + f.name + '. Click Fetch.';
    } catch (err) { gridFromFile = null; $('tt_msg').textContent = 'Error: ' + err.message; }
  };

  $('tt_run').onclick = async () => {
    const txt = $('tt_txt').value.trim();
    const grid = txt ? parseDelimited(txt) : gridFromFile;
    if (!grid) { $('tt_msg').textContent = 'Paste rows or upload a file first.'; return; }
    $('tt_run').disabled = true; $('tt_out').style.display = 'none';
    try {
      last = await run(grid, { env: $('tt_env').value, days: Math.max(1, +$('tt_days').value || 60) }, (d, n) => { $('tt_msg').textContent = 'Fetching ' + d + ' / ' + n + '…'; });
      const si = last.header.findIndex(h => /\| Status$/.test(h)); let ok = 0, bad = 0;
      last.header.forEach((h, i) => { if (/\| Status$/.test(h)) last.rows.forEach(r => { if (r[i] === 'OK') ok++; else if (r[i]) bad++; }); });
      $('tt_msg').innerHTML = 'Done. <b>' + ok + '</b> transcripts fetched' + (bad ? ', <b style="color:#b00">' + bad + ' failed</b> (see Status column)' : '') + '.';
      $('tt_out').style.display = 'flex';
    } catch (err) { $('tt_msg').textContent = 'Error: ' + err.message; }
    $('tt_run').disabled = false;
  };
  $('tt_csv').onclick = () => save(fname + '_TRANSCRIPTS_' + stamp() + '.csv', new Blob([csv(last.header, last.rows)], { type: 'text/csv;charset=utf-8' }));
  $('tt_xlsx').onclick = async () => {
    if (!(await loadXlsx())) { $('tt_msg').textContent = 'Excel writer unavailable; use CSV.'; return; }
    const ws = XLSX.utils.aoa_to_sheet([last.header, ...last.rows]); const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Transcripts');
    XLSX.writeFile(wb, fname + '_TRANSCRIPTS_' + stamp() + '.xlsx');
  };
})();
