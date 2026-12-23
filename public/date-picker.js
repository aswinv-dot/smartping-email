// Shared date picker for the whole dashboard (no library needed).
//   TTDatePicker.range(fromInput, toInput, { emptyLabel: 'All dates' })
//   TTDatePicker.single(input,            { emptyLabel: 'Pick a date', clearable: false })
// It hides the page's own <input type="date"> boxes and keeps their .value
// up to date (YYYY-MM-DD), so a page's existing code keeps working unchanged:
//  - reading input.value gives the chosen day(s);
//  - setting input.value from code updates the picker's label;
//  - picking a date fires a normal 'change' event on the input(s)
//    (range: on the From box first, then the To box — listen on the To box).
// Days are IST calendar days. Weeks start on Sunday.
(function () {
  if (window.TTDatePicker) return;
  const DAY = 86400000;
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = n => String(n).padStart(2, '0');
  const key = (y, m, d) => `${y}-${pad(m + 1)}-${pad(d)}`;
  const parts = k => { const [y, m, d] = k.split('-').map(Number); return { y, m: m - 1, d }; };
  const todayKey = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
  const add = (k, n) => new Date(Date.parse(k + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
  const daysIn = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const validKey = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
  const short = k => { const p = parts(k); return `${p.d} ${MON[p.m]}` + (p.y !== parts(todayKey()).y ? ` ${p.y}` : ''); };
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  function presets() {
    const t = todayKey(), { y, m } = parts(t);
    const lm = m === 0 ? [y - 1, 11] : [y, m - 1];
    return [
      ['Today', t, t], ['Yesterday', add(t, -1), add(t, -1)], ['Last 7 Days', add(t, -6), t], ['Last 30 Days', add(t, -29), t],
      ['This Month', key(y, m, 1), t], ['Last Month', key(lm[0], lm[1], 1), key(lm[0], lm[1], daysIn(lm[0], lm[1]))],
    ];
  }

  const CSS = `
.ttdp{display:inline-block;position:relative;vertical-align:middle;font-family:var(--font,'Inter',system-ui,sans-serif);font-size:13px}
.ttdp-btn{display:inline-flex;align-items:center;gap:10px;background:var(--surface,#fff);border:1.5px solid var(--border,#dde6f5);border-radius:6px;padding:8px 12px;cursor:pointer;color:var(--text,#00215C);font:inherit;min-width:190px}
.ttdp-btn:hover,.ttdp-btn.open{border-color:var(--blue,#255CC1)}
.ttdp-lbl{flex:1;text-align:left;white-space:nowrap}
.ttdp-x{color:var(--muted,#5a7ab5);font-size:15px;line-height:1;padding:0 2px}.ttdp-x:hover{color:#e03e3e}
.ttdp-caret{font-size:10px;color:var(--muted,#5a7ab5)}
.ttdp-pop{position:fixed;z-index:99999;background:var(--surface,#fff);color:var(--text,#00215C);border:1px solid var(--border,#dde6f5);border-radius:8px;box-shadow:0 8px 28px rgba(0,33,92,.18);display:none}
.ttdp-pop.open{display:block}
.ttdp-body{display:flex}
.ttdp-presets{padding:8px;min-width:190px;display:flex;flex-direction:column;gap:2px}
.ttdp-pop.big .ttdp-presets{border-right:1px solid var(--border,#dde6f5);min-width:170px}
.ttdp-p{padding:10px 12px;border-radius:5px;cursor:pointer;white-space:nowrap}
.ttdp-p:hover{background:#eef3fc}
.ttdp-p.on{background:var(--blue,#255CC1);color:#fff}
.ttdp-cal{display:none;padding:12px 16px 6px}
.ttdp-pop.big .ttdp-cal{display:block}
.ttdp-months{display:flex;gap:28px}
.ttdp-m{width:224px}
.ttdp-mh{display:flex;align-items:center;justify-content:space-between;font-weight:700;margin-bottom:8px;height:24px}
.ttdp-nav{cursor:pointer;font-size:18px;padding:0 6px;user-select:none;min-width:24px;text-align:center}
.ttdp-g{display:grid;grid-template-columns:repeat(7,1fr);text-align:center}
.ttdp-wd{font-size:11px;font-weight:700;padding:6px 0}
.ttdp-d{height:30px;line-height:30px;cursor:pointer;border-radius:5px;font-size:12px}
.ttdp-d.o{color:#b3bfd4;cursor:default}
.ttdp-d:not(.o):not(.s):hover{background:#eef3fc}
.ttdp-d.t{font-weight:800;box-shadow:inset 0 0 0 1.5px var(--blue,#255CC1)}
.ttdp-d.r{background:#dbe7fb;border-radius:0}
.ttdp-d.s{background:var(--blue,#255CC1);color:#fff}
.ttdp-d.s.t{box-shadow:none}
.ttdp-foot{display:none;align-items:center;justify-content:space-between;gap:16px;border-top:1px solid var(--border,#dde6f5);padding:10px 16px}
.ttdp-pop.big .ttdp-foot{display:flex}
.ttdp-rng{color:var(--blue,#255CC1);font-size:12px}
.ttdp-b{border:none;border-radius:5px;padding:8px 16px;font:inherit;font-weight:600;cursor:pointer}
.ttdp-cancel{background:#6c757d;color:#fff;margin-right:8px}
.ttdp-apply{background:var(--blue,#255CC1);color:#fff}
.ttdp-apply:disabled{opacity:.5;cursor:not-allowed}
@media(max-width:700px){.ttdp-months{flex-direction:column;gap:8px}.ttdp-body{flex-direction:column}.ttdp-pop.big .ttdp-presets{border-right:none;flex-direction:row;flex-wrap:wrap}}`;
  function injectCss() {
    if (document.getElementById('ttdp-css')) return;
    const s = document.createElement('style'); s.id = 'ttdp-css'; s.textContent = CSS; document.head.appendChild(s);
  }

  let openPicker = null;
  document.addEventListener('mousedown', e => { if (openPicker && !openPicker.root.contains(e.target) && !openPicker.pop.contains(e.target)) openPicker.close(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && openPicker) openPicker.close(); });
  window.addEventListener('resize', () => { if (openPicker) openPicker.close(); });

  const nativeSet = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');

  function make(fromEl, toEl, opts) {
    injectCss();
    const single = !toEl;
    const inputs = single ? [fromEl] : [fromEl, toEl];
    const o = Object.assign({ emptyLabel: single ? 'Pick a date' : 'All dates', clearable: !single }, opts || {});
    const root = document.createElement('span'); root.className = 'ttdp';
    root.innerHTML = `<button type="button" class="ttdp-btn"><svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 2v2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-2V2h-2v2H9V2zM5 9h14v11H5z"/></svg><span class="ttdp-lbl"></span><span class="ttdp-x" title="Clear" style="display:none">✕</span><span class="ttdp-caret">▼</span></button>`;
    const pop = document.createElement('div'); pop.className = 'ttdp-pop';
    document.body.appendChild(pop);
    fromEl.parentNode.insertBefore(root, fromEl);
    inputs.forEach(i => { i.style.display = 'none'; });
    const btn = root.querySelector('.ttdp-btn'), lbl = root.querySelector('.ttdp-lbl'), xEl = root.querySelector('.ttdp-x');

    const get = () => ({ a: validKey(fromEl.value) ? fromEl.value : '', b: single ? (validKey(fromEl.value) ? fromEl.value : '') : (validKey(toEl.value) ? toEl.value : '') });
    const plist = () => (single ? presets().slice(0, 2) : presets());
    function refresh() {
      const { a, b } = get();
      let text = o.emptyLabel;
      if (a || b) {
        const hit = plist().find(p => p[1] === a && p[2] === b);
        text = hit ? hit[0] : (a === b || !b || !a ? short(a || b) : `${short(a)} – ${short(b)}`);
      }
      lbl.textContent = text;
      xEl.style.display = o.clearable && (a || b) ? '' : 'none';
    }
    // Pages set input.value from code; keep the label in step with it.
    inputs.forEach(i => Object.defineProperty(i, 'value', { configurable: true, get() { return nativeSet.get.call(i); }, set(v) { nativeSet.set.call(i, v); refresh(); } }));

    function commit(a, b) {
      nativeSet.set.call(fromEl, a);
      if (!single) nativeSet.set.call(toEl, b);
      refresh();
      inputs.forEach(i => i.dispatchEvent(new Event('change', { bubbles: true })));
    }

    // ---- popup ----
    let big = false, draft = { a: '', b: '' }, view = { y: 0, m: 0 };
    function monthHTML(y, m, first, last) {
      const startDow = new Date(Date.UTC(y, m, 1)).getUTCDay();
      const pm = m === 0 ? [y - 1, 11] : [y, m - 1], nm = m === 11 ? [y + 1, 0] : [y, m + 1];
      const cells = [];
      for (let i = 0; i < 42; i++) {
        const off = i - startDow + 1;
        let k, other = false;
        if (off < 1) { k = key(pm[0], pm[1], daysIn(pm[0], pm[1]) + off); other = true; }
        else if (off > daysIn(y, m)) { k = key(nm[0], nm[1], off - daysIn(y, m)); other = true; }
        else k = key(y, m, off);
        if (other) { cells.push(`<div class="ttdp-d o">${parts(k).d}</div>`); continue; }
        const cls = ['ttdp-d'];
        const lo = draft.a, hi = draft.b || draft.a;
        if (k === todayKey()) cls.push('t');
        if (lo && (k === lo || k === hi)) cls.push('s');
        else if (lo && hi && k > lo && k < hi) cls.push('r');
        cells.push(`<div class="${cls.join(' ')}" data-k="${k}">${parts(k).d}</div>`);
      }
      return `<div class="ttdp-m"><div class="ttdp-mh"><span class="ttdp-nav" data-nav="-1" style="visibility:${first ? 'visible' : 'hidden'}">‹</span><span>${MON[m]} ${y}</span><span class="ttdp-nav" data-nav="1" style="visibility:${last ? 'visible' : 'hidden'}">›</span></div><div class="ttdp-g">${['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].map(w => `<div class="ttdp-wd">${w}</div>`).join('')}${cells.join('')}</div></div>`;
    }
    function render() {
      const cur = get();
      const ps = plist().map(p => `<div class="ttdp-p${!big && cur.a === p[1] && cur.b === p[2] ? ' on' : ''}" data-p="${esc(p[0])}">${esc(p[0])}</div>`).join('') +
        `<div class="ttdp-p${big ? ' on' : ''}" data-p="__custom">${single ? 'Pick a date' : 'Custom Range'}</div>`;
      const nm = view.m === 11 ? [view.y + 1, 0] : [view.y, view.m + 1];
      const months = single ? monthHTML(view.y, view.m, true, true) : monthHTML(view.y, view.m, true, false) + monthHTML(nm[0], nm[1], false, true);
      const rng = single ? (draft.a || '') : (draft.a ? `${draft.a}-to-${draft.b || draft.a}` : 'Click a start date, then an end date');
      pop.className = 'ttdp-pop open' + (big ? ' big' : '');
      pop.innerHTML = `<div class="ttdp-body"><div class="ttdp-presets">${ps}</div><div class="ttdp-cal"><div class="ttdp-months">${months}</div></div></div>` +
        `<div class="ttdp-foot"><span class="ttdp-rng">${esc(rng)}</span><span><button type="button" class="ttdp-b ttdp-cancel">Cancel</button><button type="button" class="ttdp-b ttdp-apply"${draft.a ? '' : ' disabled'}>Apply</button></span></div>`;
      place();
    }
    function place() {
      const r = btn.getBoundingClientRect();
      pop.style.top = (r.bottom + 6) + 'px';
      pop.style.left = '0px';
      const w = pop.offsetWidth;
      let left = r.left;
      if (left + w > window.innerWidth - 8) left = Math.max(8, window.innerWidth - w - 8);
      pop.style.left = left + 'px';
      const h = pop.offsetHeight;
      if (r.bottom + 6 + h > window.innerHeight - 8 && r.top - 6 - h > 8) pop.style.top = (r.top - 6 - h) + 'px';
    }
    pop.addEventListener('mousedown', e => e.stopPropagation());
    pop.addEventListener('click', e => {
      const t = e.target;
      const p = t.closest('.ttdp-p');
      if (p) {
        if (p.dataset.p === '__custom') {
          big = true; const cur = get(); draft = { a: cur.a, b: cur.b };
          const bp = parts(cur.a || todayKey());
          view = { y: bp.y, m: bp.m };
          render();
        } else {
          const hit = plist().find(x => x[0] === p.dataset.p);
          if (hit) { close(); commit(hit[1], hit[2]); }
        }
        return;
      }
      const nav = t.closest('.ttdp-nav');
      if (nav) { const n = Number(nav.dataset.nav); let m = view.m + n, y = view.y; if (m < 0) { m = 11; y--; } if (m > 11) { m = 0; y++; } view = { y, m }; render(); return; }
      const d = t.closest('.ttdp-d');
      if (d && d.dataset.k) {
        const k = d.dataset.k;
        if (single) { close(); commit(k, k); return; }
        if (!draft.a || (draft.a && draft.b)) draft = { a: k, b: '' };
        else if (k < draft.a) draft = { a: k, b: draft.a };
        else draft = { a: draft.a, b: k };
        render(); return;
      }
      if (t.closest('.ttdp-cancel')) { close(); return; }
      if (t.closest('.ttdp-apply') && draft.a) { const a = draft.a, b = draft.b || draft.a; close(); commit(a, b); }
    });
    function open() {
      if (openPicker && openPicker !== api) openPicker.close();
      big = false; render(); btn.classList.add('open'); openPicker = api;
    }
    function close() { pop.className = 'ttdp-pop'; btn.classList.remove('open'); if (openPicker === api) openPicker = null; }
    btn.addEventListener('click', e => {
      if (e.target.closest('.ttdp-x')) { commit('', ''); return; }
      pop.classList.contains('open') ? close() : open();
    });
    const api = { root, pop, close, refresh };
    refresh();
    return api;
  }

  window.TTDatePicker = {
    range: (from, to, opts) => make(from, to, opts),
    single: (el, opts) => make(el, null, opts),
  };
})();
