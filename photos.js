/* =====================================================================
   IronPulse Local Progress Photos (IndexedDB)
   100% local on-device storage: no cloud upload, handles hundreds of
   progress pictures with fast thumbnails, pose tags, auto-linked body
   weight, side-by-side & interactive before/after slider comparison,
   fullscreen lightbox, and local JSON backup/restore.
   ===================================================================== */
(() => {
  'use strict';

  const DB_NAME = 'ironpulse_photos_v1';
  const STORE = 'photos';
  const POSES = ['Front', 'Side', 'Back', 'Flexed', 'Legs', 'Other'];
  const NOTE_PRESETS = ['Morning fasted', 'Post-workout pump', 'Relaxed', 'Flexed', 'Good lighting'];

  const state = {
    items: [],          // metadata + thumb dataURL loaded in memory for instant rendering
    loaded: false,
    poseFilter: 'All',
    mode: 'timeline',   // 'timeline' | 'grid' | 'compare'
    compareStyle: 'side', // 'side' | 'slider'
    cmpA: null,
    cmpB: null,
    sliderPct: 50,
    lightboxId: null
  };

  let dbPromise = null;
  let host = null; // bridge to main app helpers (getDate, getBodyWeightOn, openSheet, closeSheet, toast, esc, fmtDate, fmtKg)

  /* ---------- IndexedDB layer ---------- */
  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          const st = db.createObjectStore(STORE, { keyPath: 'id' });
          st.createIndex('date', 'date', { unique: false });
          st.createIndex('pose', 'pose', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  async function dbGetAll() {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async function dbPut(record) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function dbDelete(id) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function dbClear() {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  /* ---------- Image compression & thumbnail generation ---------- */
  function fileToImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = err => { URL.revokeObjectURL(url); reject(err); };
      img.src = url;
    });
  }

  function resizeToDataUrl(img, maxDim, quality) {
    let w = img.naturalWidth || img.width;
    let h = img.naturalHeight || img.height;
    if (w > maxDim || h > maxDim) {
      if (w >= h) { h = Math.round(h * maxDim / w); w = maxDim; }
      else { w = Math.round(w * maxDim / h); h = maxDim; }
    }
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, w);
    canvas.height = Math.max(1, h);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', quality);
  }

  async function processFile(file) {
    const img = await fileToImage(file);
    const full = resizeToDataUrl(img, 1440, 0.86);
    const thumb = resizeToDataUrl(img, 420, 0.76);
    const bytes = Math.round((full.length + thumb.length) * 0.75);
    return { full, thumb, bytes };
  }

  /* ---------- Helpers ---------- */
  const $ = id => document.getElementById(id);
  const uid = () => 'ph_' + Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-4);

  function sortItems(arr) {
    return [...arr].sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.createdAt || 0) - (a.createdAt || 0));
  }

  function filteredItems() {
    const sorted = sortItems(state.items);
    if (state.poseFilter === 'All') return sorted;
    return sorted.filter(p => p.pose === state.poseFilter);
  }

  function totalBytes() {
    return state.items.reduce((sum, p) => sum + (p.bytes || Math.round(((p.full || '').length + (p.thumb || '').length) * 0.75)), 0);
  }

  function fmtBytes(b) {
    if (b < 1024 * 1024) return `${Math.max(1, Math.round(b / 1024))} KB`;
    return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  }

  function daysBetween(d1, d2) {
    const a = new Date(d1 + 'T00:00:00'), b = new Date(d2 + 'T00:00:00');
    return Math.round(Math.abs(b - a) / 86400000);
  }

  function fmtSpan(days) {
    if (days === 0) return 'Same day';
    if (days < 14) return `${days} day${days === 1 ? '' : 's'} apart`;
    const wks = Math.round(days / 7);
    if (wks < 12) return `${wks} week${wks === 1 ? '' : 's'} apart`;
    const mos = (days / 30.4).toFixed(1);
    return `${mos} months apart`;
  }

  async function loadAll() {
    try {
      const rows = await dbGetAll();
      state.items = sortItems(rows);
      state.loaded = true;
    } catch (e) {
      state.items = [];
      state.loaded = true;
    }
  }

  /* ---------- Add Photo Sheet ---------- */
  function openAddSheet(files) {
    if (!files || !files.length) return;
    const list = Array.from(files).filter(f => f.type.startsWith('image/'));
    if (!list.length) { host.toast('Please pick an image file'); return; }

    const defaultDate = host.getDate();
    const bw = host.getBodyWeightOn(defaultDate);
    const previewUrl = URL.createObjectURL(list[0]);

    host.openSheet(`
      <h2>Add progress photo${list.length > 1 ? `s (${list.length})` : ''}</h2>
      <div class="small muted">Saved locally on this device only (IndexedDB).</div>
      <img class="upload-preview" src="${previewUrl}" alt="Preview">
      <div class="tgrid two">
        <label class="field"><span class="label">Date</span><input type="date" id="phDate" value="${host.esc(defaultDate)}"></label>
        <label class="field"><span class="label">Body weight (kg)</span><input type="number" id="phWeight" step="0.1" inputmode="decimal" value="${bw != null ? host.esc(bw) : ''}" placeholder="Optional"></label>
      </div>
      <div class="stack" style="gap:6px">
        <span class="label">Pose / Angle</span>
        <div class="chips" id="phPoseChips">
          ${POSES.map((p, i) => `<button type="button" class="chip ${i === 0 ? 'on' : ''}" data-pose="${p}">${p}</button>`).join('')}
        </div>
      </div>
      <label class="field"><span class="label">Note (optional)</span>
        <input type="text" id="phNote" placeholder="e.g. Morning fasted, good lighting">
      </label>
      <div class="chips" id="phNoteChips">
        ${NOTE_PRESETS.map(n => `<button type="button" class="chip" data-n="${host.esc(n)}">${host.esc(n)}</button>`).join('')}
      </div>
      <div class="seg">
        <button class="btn" id="phCancel" type="button">Cancel</button>
        <button class="btn primary" id="phSave" type="button">Save locally</button>
      </div>
    `, root => {
      let pose = POSES[0];
      root.querySelectorAll('#phPoseChips [data-pose]').forEach(b => b.onclick = () => {
        pose = b.dataset.pose;
        root.querySelectorAll('#phPoseChips [data-pose]').forEach(x => x.classList.toggle('on', x === b));
      });
      root.querySelectorAll('#phNoteChips [data-n]').forEach(b => b.onclick = () => {
        const cur = $('phNote').value.trim();
        $('phNote').value = cur ? `${cur}, ${b.dataset.n}` : b.dataset.n;
      });
      $('phDate').onchange = () => {
        const w = host.getBodyWeightOn($('phDate').value);
        if (w != null && !$('phWeight').value) $('phWeight').value = w;
      };
      $('phCancel').onclick = () => { URL.revokeObjectURL(previewUrl); host.closeSheet(); };
      $('phSave').onclick = async () => {
        const btn = $('phSave');
        btn.disabled = true;
        btn.textContent = 'Saving…';
        try {
          const date = $('phDate').value || defaultDate;
          const wtRaw = parseFloat($('phWeight').value);
          const weight = !isNaN(wtRaw) && wtRaw > 0 ? Math.round(wtRaw * 10) / 10 : null;
          const note = $('phNote').value.trim();
          for (const file of list) {
            const { full, thumb, bytes } = await processFile(file);
            const rec = { id: uid(), date, pose, weight, note, full, thumb, bytes, createdAt: Date.now() };
            await dbPut(rec);
            state.items.unshift(rec);
          }
          state.items = sortItems(state.items);
          URL.revokeObjectURL(previewUrl);
          host.closeSheet();
          render();
          host.toast(list.length > 1 ? `Saved ${list.length} progress photos locally` : 'Progress photo saved locally');
          if (host.onChange) host.onChange();
        } catch (err) {
          btn.disabled = false;
          btn.textContent = 'Save locally';
          host.toast('Could not save photo — check image format or storage');
        }
      };
    });
  }

  /* ---------- Edit Photo Metadata Sheet ---------- */
  function openEditSheet(item) {
    host.openSheet(`
      <h2>Edit photo details</h2>
      <div class="tgrid two">
        <label class="field"><span class="label">Date</span><input type="date" id="epDate" value="${host.esc(item.date)}"></label>
        <label class="field"><span class="label">Body weight (kg)</span><input type="number" id="epWeight" step="0.1" inputmode="decimal" value="${item.weight != null ? host.esc(item.weight) : ''}"></label>
      </div>
      <div class="stack" style="gap:6px">
        <span class="label">Pose / Angle</span>
        <div class="chips" id="epPoseChips">
          ${POSES.map(p => `<button type="button" class="chip ${p === item.pose ? 'on' : ''}" data-pose="${p}">${p}</button>`).join('')}
        </div>
      </div>
      <label class="field"><span class="label">Note</span><input type="text" id="epNote" value="${host.esc(item.note || '')}"></label>
      <div class="seg">
        <button class="btn" id="epCancel" type="button">Cancel</button>
        <button class="btn primary" id="epSave" type="button">Save</button>
      </div>
    `, root => {
      let pose = item.pose || POSES[0];
      root.querySelectorAll('#epPoseChips [data-pose]').forEach(b => b.onclick = () => {
        pose = b.dataset.pose;
        root.querySelectorAll('#epPoseChips [data-pose]').forEach(x => x.classList.toggle('on', x === b));
      });
      $('epCancel').onclick = () => host.closeSheet();
      $('epSave').onclick = async () => {
        const wtRaw = parseFloat($('epWeight').value);
        const updated = {
          ...item,
          date: $('epDate').value || item.date,
          weight: !isNaN(wtRaw) && wtRaw > 0 ? Math.round(wtRaw * 10) / 10 : null,
          pose,
          note: $('epNote').value.trim()
        };
        await dbPut(updated);
        const idx = state.items.findIndex(x => x.id === item.id);
        if (idx >= 0) state.items[idx] = updated;
        state.items = sortItems(state.items);
        host.closeSheet();
        render();
        if (state.lightboxId === item.id) renderLightbox();
        host.toast('Photo details updated');
      };
    });
  }

  /* ---------- Fullscreen Lightbox ---------- */
  function openLightbox(id) {
    state.lightboxId = id;
    renderLightbox();
  }

  function closeLightbox() {
    state.lightboxId = null;
    const lb = $('photoLightbox');
    if (lb) { lb.hidden = true; lb.innerHTML = ''; }
  }

  function renderLightbox() {
    const lb = $('photoLightbox');
    if (!lb || !state.lightboxId) return;
    const list = filteredItems();
    const idx = list.findIndex(p => p.id === state.lightboxId);
    if (idx < 0) { closeLightbox(); return; }
    const p = list[idx];
    lb.hidden = false;
    lb.innerHTML = `
      <div class="lb-top">
        <div class="row">
          <span class="pill buy">${host.esc(p.pose)}</span>
          <span class="small">${idx + 1} / ${list.length}</span>
        </div>
        <div class="row">
          <button class="icon" id="lbEdit" aria-label="Edit details" title="Edit">✎</button>
          <button class="icon" id="lbDownload" aria-label="Download photo" title="Download">↓</button>
          <button class="icon danger" id="lbDelete" aria-label="Delete photo" title="Delete">🗑</button>
          <button class="icon" id="lbClose" aria-label="Close">✕</button>
        </div>
      </div>
      <div class="lb-stage">
        ${idx > 0 ? '<button class="lb-nav prev" id="lbPrev" aria-label="Previous">‹</button>' : ''}
        <img src="${p.full || p.thumb}" alt="${host.esc(p.pose)} on ${host.esc(p.date)}">
        ${idx < list.length - 1 ? '<button class="lb-nav next" id="lbNext" aria-label="Next">›</button>' : ''}
      </div>
      <div class="lb-meta">
        <div class="between">
          <strong>${host.esc(host.fmtDate(p.date, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }))}</strong>
          ${p.weight != null ? `<span class="num" style="color:var(--accent);font-size:1.2rem;font-weight:800">${host.fmtKg(p.weight)} kg</span>` : '<span class="small muted">No weight linked</span>'}
        </div>
        ${p.note ? `<div class="small muted">${host.esc(p.note)}</div>` : ''}
      </div>
    `;
    $('lbClose').onclick = closeLightbox;
    if ($('lbPrev')) $('lbPrev').onclick = () => { state.lightboxId = list[idx - 1].id; renderLightbox(); };
    if ($('lbNext')) $('lbNext').onclick = () => { state.lightboxId = list[idx + 1].id; renderLightbox(); };
    $('lbEdit').onclick = () => openEditSheet(p);
    $('lbDownload').onclick = () => {
      const a = document.createElement('a');
      a.href = p.full || p.thumb;
      a.download = `ironpulse-${p.date}-${p.pose.toLowerCase()}.jpg`;
      document.body.appendChild(a); a.click(); a.remove();
      host.toast('Photo downloaded');
    };
    $('lbDelete').onclick = async () => {
      const btn = $('lbDelete');
      if (btn.dataset.armed !== '1') {
        btn.dataset.armed = '1';
        btn.style.background = 'var(--bad)';
        btn.style.color = '#fff';
        host.toast('Tap trash again to delete this photo');
        setTimeout(() => { if (btn) { btn.dataset.armed = ''; btn.style.background = ''; btn.style.color = ''; } }, 3000);
        return;
      }
      await dbDelete(p.id);
      state.items = state.items.filter(x => x.id !== p.id);
      if (state.cmpA === p.id) state.cmpA = null;
      if (state.cmpB === p.id) state.cmpB = null;
      const next = filteredItems();
      if (next.length) {
        state.lightboxId = next[Math.min(idx, next.length - 1)].id;
        renderLightbox();
      } else {
        closeLightbox();
      }
      render();
      host.toast('Photo deleted');
      if (host.onChange) host.onChange();
    };
  }

  /* ---------- Backup & Restore for Local Photos ---------- */
  function openPhotosBackupSheet() {
    host.openSheet(`
      <h2>Local photos backup</h2>
      <div class="small muted">Progress photos are stored locally in IndexedDB so your main IronPulse backup stays small. Export your photo archive here whenever you switch devices.</div>
      <div class="stats">
        <div class="stat"><div class="label">Total photos</div><div class="v">${state.items.length}</div></div>
        <div class="stat"><div class="label">Local storage</div><div class="v">${fmtBytes(totalBytes())}</div></div>
      </div>
      <div class="stack">
        <button class="btn primary" id="phExportAll" type="button" ${state.items.length ? '' : 'disabled'}>Export photo archive (.json)</button>
        <label class="btn" for="phImportArchive">Import photo archive (.json)</label>
        <input type="file" id="phImportArchive" accept=".json,application/json" hidden>
        <button class="btn danger" id="phWipeAll" type="button" ${state.items.length ? '' : 'disabled'}>Delete all local photos</button>
      </div>
    `, () => {
      $('phExportAll').onclick = () => {
        const payload = JSON.stringify({ app: 'ironpulse-photos', v: 1, exportedAt: new Date().toISOString(), items: state.items });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([payload], { type: 'application/json' }));
        a.download = `ironpulse-photos-${host.getDate()}.json`;
        document.body.appendChild(a); a.click();
        setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
        host.toast(`Exported ${state.items.length} photos`);
      };
      $('phImportArchive').onchange = e => {
        const f = e.target.files[0]; if (!f) return;
        const r = new FileReader();
        r.onload = async () => {
          try {
            const data = JSON.parse(r.result);
            if (!data || !Array.isArray(data.items)) throw 0;
            let added = 0;
            const existing = new Set(state.items.map(x => x.id));
            for (const item of data.items) {
              if (!item.id || (!item.full && !item.thumb)) continue;
              if (!existing.has(item.id)) {
                await dbPut(item);
                state.items.push(item);
                added++;
              }
            }
            state.items = sortItems(state.items);
            host.closeSheet();
            render();
            host.toast(`Imported ${added} photo${added === 1 ? '' : 's'}`);
            if (host.onChange) host.onChange();
          } catch (err) {
            host.toast('That file is not a valid IronPulse photo archive');
          }
        };
        r.readAsText(f);
      };
      $('phWipeAll').onclick = async () => {
        const b = $('phWipeAll');
        if (b.dataset.armed !== '1') {
          b.dataset.armed = '1';
          b.textContent = 'Tap again to delete all photos';
          setTimeout(() => { if (b) { b.dataset.armed = ''; b.textContent = 'Delete all local photos'; } }, 3000);
          return;
        }
        await dbClear();
        state.items = [];
        state.cmpA = null; state.cmpB = null;
        host.closeSheet();
        render();
        host.toast('All local photos deleted');
        if (host.onChange) host.onChange();
      };
    });
  }

  /* ---------- Render Compare View ---------- */
  function renderCompare(list) {
    if (list.length < 2) {
      return `<div class="photo-empty">
        <div class="photo-empty-icon"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="4" width="8" height="16" rx="2"/><rect x="13" y="4" width="8" height="16" rx="2"/></svg></div>
        <strong>Add at least 2 photos to compare</strong>
        <div class="small muted">${state.poseFilter === 'All' ? 'Capture a baseline photo today, then another in a few weeks to see your lean bulk progress.' : `You need at least 2 "${state.poseFilter}" photos to compare, or switch filter to All.`}</div>
      </div>`;
    }

    // Default: earliest (before) vs latest (after)
    const oldest = list[list.length - 1];
    const newest = list[0];
    if (!state.cmpA || !list.some(x => x.id === state.cmpA)) state.cmpA = oldest.id;
    if (!state.cmpB || !list.some(x => x.id === state.cmpB)) state.cmpB = newest.id;
    if (state.cmpA === state.cmpB && list.length >= 2) state.cmpA = oldest.id;

    const a = list.find(x => x.id === state.cmpA) || oldest;
    const b = list.find(x => x.id === state.cmpB) || newest;

    const span = fmtSpan(daysBetween(a.date, b.date));
    let wtDelta = '';
    if (a.weight != null && b.weight != null) {
      const diff = Math.round((b.weight - a.weight) * 10) / 10;
      const cls = diff >= 0 ? 'up' : 'down';
      wtDelta = `<span class="num ${cls}" style="font-size:1.1rem;font-weight:800">${host.fmtKg(a.weight)} → ${host.fmtKg(b.weight)} kg (${diff >= 0 ? '+' : ''}${host.fmtKg(diff)} kg)</span>`;
    }

    const optLabel = p => `${p.date} · ${p.pose}${p.weight != null ? ` (${host.fmtKg(p.weight)} kg)` : ''}`;
    const opts = sel => list.map(p => `<option value="${p.id}" ${p.id === sel ? 'selected' : ''}>${host.esc(optLabel(p))}</option>`).join('');

    const visual = state.compareStyle === 'slider'
      ? `<div class="ba-slider" id="baSlider">
          <img src="${a.full || a.thumb}" alt="Before">
          <div class="ba-after-wrap" id="baAfterWrap" style="clip-path:inset(0 0 0 ${state.sliderPct}%)">
            <img src="${b.full || b.thumb}" alt="After">
          </div>
          <div class="ba-divider" id="baDivider" style="left:${state.sliderPct}%"></div>
          <div class="ba-handle" id="baHandle" style="left:${state.sliderPct}%">⇄</div>
          <span class="ba-tag left">Before · ${host.esc(host.fmtDate(a.date, { day: 'numeric', month: 'short' }))}</span>
          <span class="ba-tag right">After · ${host.esc(host.fmtDate(b.date, { day: 'numeric', month: 'short' }))}</span>
          <input type="range" class="ba-range" id="baRange" min="0" max="100" value="${state.sliderPct}" aria-label="Before and after slider">
        </div>`
      : `<div class="compare-side">
          <div class="compare-card">
            <img src="${a.full || a.thumb}" alt="Before" data-open-lb="${a.id}" style="cursor:pointer">
            <div class="cc-cap"><span><strong>Before</strong> · ${host.esc(host.fmtDate(a.date, { day: 'numeric', month: 'short', year: 'numeric' }))}</span>${a.weight != null ? `<span class="num" style="color:var(--accent);font-weight:700">${host.fmtKg(a.weight)} kg</span>` : ''}</div>
          </div>
          <div class="compare-card">
            <img src="${b.full || b.thumb}" alt="After" data-open-lb="${b.id}" style="cursor:pointer">
            <div class="cc-cap"><span><strong>After</strong> · ${host.esc(host.fmtDate(b.date, { day: 'numeric', month: 'short', year: 'numeric' }))}</span>${b.weight != null ? `<span class="num" style="color:var(--accent);font-weight:700">${host.fmtKg(b.weight)} kg</span>` : ''}</div>
          </div>
        </div>`;

    return `
      <div class="card">
        <div class="between">
          <h2>Before &amp; After</h2>
          <div class="photo-mode-seg">
            <button type="button" class="${state.compareStyle === 'side' ? 'on' : ''}" data-cstyle="side">Side-by-side</button>
            <button type="button" class="${state.compareStyle === 'slider' ? 'on' : ''}" data-cstyle="slider">Swipe slider</button>
          </div>
        </div>
        <div class="compare-pickers">
          <label class="field"><span class="label">Before</span><select id="cmpSelA">${opts(a.id)}</select></label>
          <label class="field"><span class="label">After</span><select id="cmpSelB">${opts(b.id)}</select></label>
        </div>
        <div class="compare-delta">
          <span class="small muted"><strong>${span}</strong></span>
          ${wtDelta || '<span class="small muted">Log body weight to see kg change</span>'}
        </div>
        ${visual}
      </div>
    `;
  }

  /* ---------- Tile Template ---------- */
  function tileHtml(p) {
    const dateLabel = host.fmtDate(p.date, { day: 'numeric', month: 'short', year: 'numeric' });
    return `<button type="button" class="photo-tile" data-open-lb="${p.id}">
      <div class="pt-img-wrap">
        <img src="${p.thumb || p.full}" loading="lazy" alt="${host.esc(p.pose)} ${host.esc(p.date)}">
        <span class="pt-pose">${host.esc(p.pose)}</span>
      </div>
      <div class="pt-foot">
        <span class="pt-date">${host.esc(dateLabel)}</span>
        ${p.weight != null ? `<span class="pt-wt">${host.fmtKg(p.weight)} kg</span>` : ''}
      </div>
    </button>`;
  }

  /* ---------- Main Render ---------- */
  function render() {
    const root = $('photosRoot');
    if (!root || !host) return;
    const list = filteredItems();
    const total = state.items.length;

    let bodyHtml = '';
    if (!total) {
      bodyHtml = `
        <div class="photo-empty">
          <div class="photo-empty-icon">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
          </div>
          <strong>Your private physique log</strong>
          <div class="small muted" style="max-width:340px">Track your lean bulk visually with front, side, and back check-ins. Every photo stays 100% local on your device and auto-links to your body weight.</div>
          <div class="row" style="margin-top:6px">
            <button class="btn primary" type="button" id="phEmptyAdd">+ Add first photo</button>
          </div>
        </div>
      `;
    } else if (state.mode === 'compare') {
      bodyHtml = renderCompare(list);
    } else if (!list.length) {
      bodyHtml = `<div class="photo-empty"><strong>No "${host.esc(state.poseFilter)}" photos yet</strong><div class="small muted">Add a ${host.esc(state.poseFilter.toLowerCase())} check-in or switch filter back to All.</div></div>`;
    } else if (state.mode === 'grid') {
      bodyHtml = `<div class="photo-grid">${list.map(tileHtml).join('')}</div>`;
    } else {
      // Timeline grouped by Month Year
      const groups = new Map();
      list.forEach(p => {
        const key = p.date.slice(0, 7);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(p);
      });
      bodyHtml = [...groups.entries()].map(([ym, arr]) => {
        const d = new Date(ym + '-01T00:00:00');
        const label = d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
        const weights = arr.map(x => x.weight).filter(w => w != null);
        const wtRange = weights.length
          ? (weights.length > 1 && Math.min(...weights) !== Math.max(...weights)
            ? `${host.fmtKg(Math.min(...weights))}–${host.fmtKg(Math.max(...weights))} kg`
            : `${host.fmtKg(weights[0])} kg`)
          : '';
        return `<div class="photo-group">
          <div class="photo-group-head">
            <h3>${host.esc(label)}</h3>
            <span class="small muted">${arr.length} photo${arr.length === 1 ? '' : 's'}${wtRange ? ` · ${wtRange}` : ''}</span>
          </div>
          <div class="photo-grid">${arr.map(tileHtml).join('')}</div>
        </div>`;
      }).join('');
    }

    root.innerHTML = `
      <div class="card photo-hero">
        <div class="between">
          <div>
            <div class="eyebrow">100% local · on-device storage</div>
            <div class="small muted" style="margin-top:2px">${total} photo${total === 1 ? '' : 's'} · ${fmtBytes(totalBytes())} used</div>
          </div>
          <button class="btn small" type="button" id="phBackupBtn">Archive</button>
        </div>
        <div class="photo-actions">
          <label class="btn primary" for="phCamInput">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
            Take photo
          </label>
          <label class="btn" for="phFileInput">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>
            From gallery
          </label>
          <input type="file" id="phCamInput" accept="image/*" capture="environment" hidden>
          <input type="file" id="phFileInput" accept="image/*" multiple hidden>
        </div>
      </div>

      ${total ? `
      <div class="photo-meta-bar">
        <div class="chips scroll" style="flex:1">
          ${['All', ...POSES].map(p => `<button type="button" class="chip ${state.poseFilter === p ? 'on' : ''}" data-pfilter="${p}">${p}</button>`).join('')}
        </div>
        <div class="photo-mode-seg">
          <button type="button" class="${state.mode === 'timeline' ? 'on' : ''}" data-pmode="timeline">Timeline</button>
          <button type="button" class="${state.mode === 'grid' ? 'on' : ''}" data-pmode="grid">Grid</button>
          <button type="button" class="${state.mode === 'compare' ? 'on' : ''}" data-pmode="compare">Compare</button>
        </div>
      </div>` : ''}

      ${bodyHtml}
    `;

    // Wire events
    $('phCamInput').onchange = e => { openAddSheet(e.target.files); e.target.value = ''; };
    $('phFileInput').onchange = e => { openAddSheet(e.target.files); e.target.value = ''; };
    $('phBackupBtn').onclick = openPhotosBackupSheet;
    if ($('phEmptyAdd')) $('phEmptyAdd').onclick = () => $('phFileInput').click();

    root.querySelectorAll('[data-pfilter]').forEach(b => b.onclick = () => {
      state.poseFilter = b.dataset.pfilter;
      render();
    });
    root.querySelectorAll('[data-pmode]').forEach(b => b.onclick = () => {
      state.mode = b.dataset.pmode;
      render();
    });
    root.querySelectorAll('[data-open-lb]').forEach(b => b.onclick = () => openLightbox(b.dataset.openLb));

    // Compare controls
    root.querySelectorAll('[data-cstyle]').forEach(b => b.onclick = () => {
      state.compareStyle = b.dataset.cstyle;
      render();
    });
    if ($('cmpSelA')) $('cmpSelA').onchange = e => { state.cmpA = e.target.value; render(); };
    if ($('cmpSelB')) $('cmpSelB').onchange = e => { state.cmpB = e.target.value; render(); };
    if ($('baRange')) {
      $('baRange').oninput = e => {
        const v = Number(e.target.value);
        state.sliderPct = v;
        if ($('baAfterWrap')) $('baAfterWrap').style.clipPath = `inset(0 0 0 ${v}%)`;
        if ($('baDivider')) $('baDivider').style.left = `${v}%`;
        if ($('baHandle')) $('baHandle').style.left = `${v}%`;
      };
    }
  }

  /* ---------- Public API ---------- */
  window.IronPulsePhotos = {
    async init(bridge) {
      host = bridge;
      await loadAll();
      if (host.onChange) host.onChange();
    },
    render,
    count() { return state.items.length; },
    latest() { return state.items[0] || null; },
    isLightboxOpen() { return !!state.lightboxId; },
    closeLightbox
  };
})();
