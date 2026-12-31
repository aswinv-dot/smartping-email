// Shared app shell: injects the sidebar (Marketing CRM > expandable product
// groups > their pages) and a mobile topbar around whatever a page already
// has in <body>.
// Include with: <link rel="stylesheet" href="/shell.css"> + <script src="/shell.js" defer></script>
// Each page keeps its own markup/JS untouched — this just wraps it in a shell.
(function () {
  const GROUPS = [
    {
      id: 'email',
      name: 'Email x SmartPing',
      links: [
        { label: 'Dashboard', href: '/home.html', tab: 'email.dashboard', icon: '🏠' },
        { label: 'Automation', href: '/email-automation.html', tab: 'email.automation', icon: '🔁' },
        { label: 'Campaigns', href: '/compose.html', tab: 'email.campaigns', icon: '📋' },
        { label: 'Analytics', href: '/analytics.html', tab: 'email.analytics', icon: '📈' },
        { label: 'Conversions Journey', href: '/conversions-journey.html', tab: 'email.journey', icon: '🧭' },
        { label: 'Contacts', href: '/contacts.html', tab: 'email.contacts', icon: '👥' },
      ],
    },
    {
      id: 'whatsapp',
      name: 'WhatsApp x SmartPing',
      links: [
        { label: 'Dashboard', href: '/wa-overview.html', tab: 'wa.dashboard', icon: '📊' },
        { label: 'Automation', href: '/wa-drip.html', tab: 'wa.automation', icon: '💬' },
        { label: 'Campaigns', href: '/wa-campaigns.html', tab: 'wa.campaigns', icon: '📋' },
        { label: 'Conversions Journey', href: '/wa-journey.html', tab: 'wa.journey', icon: '🧭' },
        { label: 'Contacts', href: '/wa-contacts.html', tab: 'wa.contacts', icon: '👥' },
        { label: 'Manual Send', href: '/wa-manual.html', tab: 'wa.manual', icon: '▶' },
      ],
    },
    {
      id: 'aicalls',
      name: 'AI Calls',
      links: [
        { label: 'AI Call Tracker', href: '/ai-calls.html', tab: 'aicalls.tracker', icon: '📞' },
      ],
    },
    {
      id: 'capi',
      name: 'Meta Ads x CAPI',
      links: [
        { label: 'Dashboard', href: '/capi-dashboard.html', tab: 'capi.dashboard', icon: '📊' },
      ],
    },
    {
      id: 'linktree',
      name: 'Social Media x Linktree',
      links: [
        { label: 'CMS', href: '/linktree-admin.html', tab: 'linktree.cms', icon: '🔗' },
      ],
    },
    {
      id: 'alumni-webinar',
      name: 'Ops x Alumni Webinar',
      links: [
        { label: 'CMS', href: '/alumni-webinar-admin.html', tab: 'alumni.cms', icon: '🎓' },
      ],
    },
    {
      id: 'admin',
      name: 'Admin',
      links: [
        { label: 'Users & Access', href: '/users.html', tab: 'admin', icon: '🔐' },
      ],
    },
  ];
  // Pages that belong to a tab but are not in the menu.
  const EXTRA_TABS = { '/email.html': 'email.campaigns', '/email-inbox.html': 'email.campaigns' };

  function getPref(key, fallback) {
    try { const v = localStorage.getItem(key); return v === null ? fallback : v; } catch (e) { return fallback; }
  }
  function setPref(key, val) {
    try { localStorage.setItem(key, val); } catch (e) {}
  }

  function groupHTML(group) {
    const path = window.location.pathname;
    const links = group.links.map(n => {
      const active = path === n.href ? ' active' : '';
      return `<a href="${n.href}" data-tab="${n.tab || ''}" class="shell-link${active}"><span class="shell-icon">${n.icon}</span><span>${n.label}</span></a>`;
    }).join('');
    const hasActive = group.links.some(n => n.href === path);
    const openPref = getPref(`shell-tree-open-${group.id}`, hasActive ? '1' : '1');
    const treeOpen = openPref !== '0';
    return `
      <div class="shell-tree">
        <button class="shell-tree-toggle" data-group="${group.id}" type="button" aria-expanded="${treeOpen}">
          <span class="shell-tree-dot"></span>
          <span class="shell-tree-name">${group.name}</span>
          <span class="shell-chevron${treeOpen ? ' rot' : ''}">▶</span>
        </button>
        <nav class="shell-nav${treeOpen ? '' : ' collapsed'}" data-group-nav="${group.id}">${links}</nav>
      </div>`;
  }

  function sidebarHTML() {
    return `
      <div class="shell-brand">
        <img src="https://terratern.com/images/favicon_192.png" alt="TerraTern"/>
        <div class="shell-brand-text">
          <div class="shell-brand-name">Marketing CRM</div>
        </div>
      </div>
      <div class="shell-groups shell-pending">${GROUPS.map(groupHTML).join('')}</div>
      <div class="shell-footer">
        <div class="shell-status" id="shell-engine-status"><span class="dot"></span><span>Checking status…</span></div>
        <button class="shell-collapse-btn" id="shell-collapse-btn" type="button" aria-label="Collapse sidebar">«</button>
      </div>`;
  }

  function pageTitle() {
    const t = document.title || 'TerraTern';
    return t.split('—')[0].trim();
  }

  function applyTheme(t) {
    document.documentElement.setAttribute('data-theme', t);
    try { localStorage.setItem('theme', t); } catch (e) {}
  }


  // ---------- Access levels (who may open / change what) ----------
  // /api/me says what the signed-in person may do. The menu is trimmed to their tabs, and on a View-only tab
  // the buttons that change things are hidden. The server enforces the same rules (middleware.js), so this
  // is for clarity, not for security.
  const WRITE_RE = /\b(start|stop|pause|resume|run now|run|check today|check now|send|save|delete|remove|register|un-register|update|create|add|upload|import|publish|reset|launch|schedule|activate|deactivate|approve|submit|post|mark|unsubscribe|discard|retry|sync|push|enable|disable|queue|duplicate|clone|edit|rename|move|archive|restore|confirm|test|new)\b/i;
  const READ_OK_RE = /refresh|filter|export|download|search|preview|copy|close|cancel|view|show|hide|expand|collapse|theme|toggle|log ?out|sign ?out/i;
  function isWriteControl(el) {
    if (el.closest('.shell-sidebar, .shell-actions, .shell-actionbar, #tt-viewonly-bar')) return false;
    if (el.hasAttribute('data-view-ok')) return false;
    if (el.hasAttribute('data-edit')) return true;
    const label = ((el.textContent || '') + ' ' + (el.value || '') + ' ' + (el.getAttribute('title') || '')).replace(/\s+/g, ' ').trim();
    if (!label || label.length > 40) return false;
    if (READ_OK_RE.test(label) && !/\b(send|save|delete|remove|start|stop|run|check)\b/i.test(label)) return false;
    return WRITE_RE.test(label);
  }
  let cmsView = false; // the two CMS tabs: everything but Copy / Preview / Refresh is an editing control
  function hideWriteControls() {
    if (cmsView) {
      document.querySelectorAll('button, [role=button]').forEach(el => {
        if (el.closest('.shell-sidebar, .shell-actions, .shell-actionbar, #tt-viewonly-bar')) return;
        if (/copy|preview|refresh|view/i.test(el.textContent || '') && !/delete|remove|save/i.test(el.textContent || '')) return;
        el.classList.add('tt-view-hide');
      });
      document.querySelectorAll('.app-main input, .app-main textarea, .app-main select').forEach(el => { if (!el.closest('.shell-product, .shell-actionbar')) { el.disabled = true; } });
      return;
    }
    document.querySelectorAll('button, input[type=submit], input[type=button], a.btn, [role=button]').forEach(el => {
      if (el.classList.contains('tt-view-hide')) return;
      if (isWriteControl(el)) el.classList.add('tt-view-hide');
    });
  }
  let viewObserver = null;
  function enterViewOnly() {
    document.body.classList.add('tt-view-only');
    const main = document.querySelector('.app-main');
    if (main && !document.getElementById('tt-viewonly-bar')) {
      const bar = document.createElement('div');
      bar.id = 'tt-viewonly-bar';
      bar.textContent = '👁 View only: you can look at everything on this page, but not change anything.';
      main.insertBefore(bar, main.querySelector('.shell-product, .shell-actionbar') ? main.querySelector('.shell-product, .shell-actionbar').nextSibling : main.firstChild);
    }
    hideWriteControls();
    if (!viewObserver) {
      let t = null;
      viewObserver = new MutationObserver(() => { clearTimeout(t); t = setTimeout(hideWriteControls, 60); });
      viewObserver.observe(document.body, { childList: true, subtree: true });
    }
  }
  function toast(msg) {
    let el = document.getElementById('tt-toast');
    if (!el) { el = document.createElement('div'); el.id = 'tt-toast'; document.body.appendChild(el); }
    el.textContent = msg; el.classList.add('show');
    clearTimeout(toast._t); toast._t = setTimeout(() => el.classList.remove('show'), 4500);
  }
  // A blocked call (403) or an ended session (401) is explained instead of failing silently.
  const _fetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    return _fetch(input, init).then(r => {
      try {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        if (url.indexOf('/api/') !== -1 && url.indexOf('/api/login') === -1 && url.indexOf('/api/logout') === -1 && url.indexOf('/api/me') === -1) {
          if (r.status === 403) r.clone().json().then(j => toast((j && j.error) || 'You do not have access to this.')).catch(() => {});
          if (r.status === 401 && window.location.pathname !== '/') window.location.href = '/';
        }
      } catch (e) {}
      return r;
    });
  };
  function applyAccess(me) {
    const sidebar = document.getElementById('shell-sidebar');
    if (!sidebar || !me) return;
    const acc = me.access || {}; const admin = me.role === 'admin';
    sidebar.querySelectorAll('.shell-link').forEach(a => {
      const t = a.getAttribute('data-tab');
      if (t === 'admin' ? !admin : !acc[t]) a.remove();
    });
    sidebar.querySelectorAll('.shell-tree').forEach(t => { if (!t.querySelector('.shell-link')) t.remove(); });
    const g = sidebar.querySelector('.shell-groups'); if (g) g.classList.remove('shell-pending');
    const path = window.location.pathname;
    let tab = null;
    for (const grp of GROUPS) for (const n of grp.links) if (n.href === path) tab = n.tab;
    tab = tab || EXTRA_TABS[path] || null;
    if (!tab) return;
    if (tab === 'admin') { if (!admin) window.location.replace('/noaccess.html'); return; }
    const lvl = acc[tab] || 'none';
    if (lvl === 'none') { window.location.replace('/noaccess.html'); return; }
    if (lvl === 'view') { cmsView = (tab === 'linktree.cms' || tab === 'alumni.cms'); enterViewOnly(); }
    window.TT_ACCESS = { level: lvl, tab: tab, role: me.role };
  }
  function loadAccess() {
    let cached = null;
    try { cached = JSON.parse(sessionStorage.getItem('tt-me') || 'null'); } catch (e) {}
    if (cached && cached.user) applyAccess(cached);
    _fetch('/api/me', { credentials: 'same-origin' }).then(r => (r.ok ? r.json() : null)).then(me => {
      if (!me) { const g = document.querySelector('.shell-groups'); if (g) g.classList.remove('shell-pending'); return; }
      try { sessionStorage.setItem('tt-me', JSON.stringify(me)); } catch (e) {}
      // Re-apply with fresh data; links removed from the cached pass stay removed, so rebuild when access grew.
      if (!cached || JSON.stringify(cached.access) !== JSON.stringify(me.access) || cached.role !== me.role) {
        const sb = document.getElementById('shell-sidebar');
        if (sb) { sb.querySelector('.shell-groups').innerHTML = GROUPS.map(groupHTML).join(''); sb.querySelector('.shell-groups').classList.add('shell-pending'); bindTrees(sb); }
      }
      applyAccess(me);
    }).catch(() => { const g = document.querySelector('.shell-groups'); if (g) g.classList.remove('shell-pending'); });
  }

  // Each product group's tree expand/collapse — shows/hides its page links.
  function bindTrees(sidebar) {
    sidebar.querySelectorAll('.shell-tree-toggle').forEach(btn => {
      const gid = btn.getAttribute('data-group');
      const nav = sidebar.querySelector(`[data-group-nav="${gid}"]`);
      btn.addEventListener('click', () => {
        const nowOpen = nav.classList.toggle('collapsed') === false;
        btn.querySelector('.shell-chevron').classList.toggle('rot', nowOpen);
        btn.setAttribute('aria-expanded', String(nowOpen));
        setPref(`shell-tree-open-${gid}`, nowOpen ? '1' : '0');
      });
    });
  }

  function init() {
    // Move all existing body content into a wrapper so the sidebar can sit
    // beside it without touching the page's own markup/IDs/scripts.
    const existing = Array.from(document.body.childNodes);
    const wrapper = document.createElement('div');
    wrapper.className = 'app-main';
    existing.forEach(node => wrapper.appendChild(node));

    const sidebar = document.createElement('aside');
    sidebar.className = 'shell-sidebar';
    sidebar.id = 'shell-sidebar';
    if (getPref('shell-collapsed', '0') === '1') sidebar.classList.add('collapsed');
    sidebar.innerHTML = sidebarHTML();

    const overlay = document.createElement('div');
    overlay.className = 'shell-overlay';
    overlay.id = 'shell-overlay';

    const topbar = document.createElement('div');
    topbar.className = 'shell-topbar';
    topbar.innerHTML = `
      <button class="shell-hamburger" id="shell-hamburger" aria-label="Menu">☰</button>
      <div class="shell-topbar-title">${pageTitle()}</div>`;

    // Top-right corner controls: dark/light toggle + Log out.
    const actions = document.createElement('div');
    actions.className = 'shell-actions';
    actions.innerHTML = `
      <button class="shell-act" id="shell-theme-btn" type="button" title="Switch dark / light mode" aria-label="Switch dark / light mode">🌙</button>
      <button class="shell-act" id="shell-logout-btn" type="button" title="Log out" aria-label="Log out"><span aria-hidden="true">⏻</span><span class="shell-act-label">Log out</span></button>`;


    // Global product selector for the Email x SmartPing pages. The choice is
    // remembered (localStorage 'tt-product'); pages read it when they fetch data
    // and define window.TTProductChanged() to reload when it changes.
    const EMAIL_PATHS = ['/home.html', '/email-automation.html', '/compose.html', '/analytics.html', '/conversions-journey.html', '/contacts.html'];
    const WA_PATHS = ['/wa-overview.html', '/wa-journey.html', '/wa-contacts.html'];
    const ON_WA = WA_PATHS.includes(window.location.pathname);
    const FOLLOWS = EMAIL_PATHS.concat(WA_PATHS); // these pages follow the product
    if (EMAIL_PATHS.includes(window.location.pathname) || ON_WA) {
      const PRODUCTS = ['Opportunity Card', 'Nurses & Physiotherapists', 'Canada PR', 'Australia PR'];
      let cur = getPref('tt-product', '');
      if (cur && !PRODUCTS.includes(cur)) cur = '';
      let connected = null, notLive = false;
      const checkLive = () => {
        notLive = false;
        renderNote(); // clear the old "not live" note at once, do not wait for the answer
        if (!cur || ON_WA) return;
        const asked = cur;
        fetch('/api/email/automation/product-emails?product=' + encodeURIComponent(cur), { credentials: 'same-origin' })
          .then(r => r.json()).then(d => { if (asked !== cur) return; notLive = d.live === false; renderNote(); }).catch(() => {});
      };
      const bar = document.createElement('div');
      bar.className = 'shell-product';
      bar.innerHTML = '<label for="shell-product-sel">Product</label><select id="shell-product-sel"><option value="">All products</option>' +
        PRODUCTS.map(x => `<option value="${x.replace(/&/g, '&amp;')}">${x.replace(/&/g, '&amp;')}</option>`).join('') +
        '</select><span class="shell-product-note" id="shell-product-note"></span>';
      wrapper.insertBefore(bar, wrapper.firstChild);
      const sel = bar.querySelector('#shell-product-sel'), note = bar.querySelector('#shell-product-note');
      sel.value = cur;
      const renderNote = () => {
        if (!cur) { note.textContent = ''; note.className = 'shell-product-note'; return; }
        if (!FOLLOWS.includes(window.location.pathname)) { note.textContent = "This page isn't split by product."; note.className = 'shell-product-note warn'; return; }
        if (notLive) { note.textContent = 'Campaign not live for ' + cur + '.'; note.className = 'shell-product-note warn'; return; }
        if (connected === false) { note.textContent = "Product data isn't connected yet, so these numbers are not filtered."; note.className = 'shell-product-note warn'; return; }
        note.textContent = connected ? `Showing ${cur} only.` : ''; note.className = 'shell-product-note';
      };
      if (!ON_WA) fetch('/api/email/automation/product-status', { credentials: 'same-origin' })
        .then(r => r.json()).then(d => { connected = !!d.enabled; renderNote(); }).catch(() => {});
      sel.addEventListener('change', () => {
        cur = sel.value; setPref('tt-product', cur); renderNote(); checkLive();
        if (typeof window.TTProductChanged === 'function') window.TTProductChanged(cur);
      });
      renderNote(); checkLive();
    }

    // Email pages carry the controls at the right end of the product bar; every other page gets a slim top strip.
    const productBar = wrapper.querySelector('.shell-product');
    if (productBar) productBar.appendChild(actions);
    else {
      const strip = document.createElement('div');
      strip.className = 'shell-actionbar';
      strip.appendChild(actions);
      wrapper.insertBefore(strip, wrapper.firstChild);
    }

    document.body.appendChild(sidebar);
    document.body.appendChild(overlay);
    document.body.appendChild(topbar);
    document.body.appendChild(wrapper);

    function toggleMobileSidebar(open) {
      sidebar.classList.toggle('open', open);
      overlay.classList.toggle('open', open);
    }
    document.getElementById('shell-hamburger').addEventListener('click', () => toggleMobileSidebar(!sidebar.classList.contains('open')));
    overlay.addEventListener('click', () => toggleMobileSidebar(false));

    // Desktop collapse/expand — shrinks the sidebar to an icon rail.
    document.getElementById('shell-collapse-btn').addEventListener('click', () => {
      const collapsed = sidebar.classList.toggle('collapsed');
      setPref('shell-collapsed', collapsed ? '1' : '0');
    });

    // Log out: clears the login cookie on the server, then returns to the login page.
    const logoutBtn = document.getElementById('shell-logout-btn');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', async () => {
        logoutBtn.disabled = true;
        try { await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' }); } catch (e) {}
        window.location.href = '/';
      });
    }

    bindTrees(sidebar);
    loadAccess();

    const theme = getPref('theme', 'light');
    applyTheme(theme);
    document.getElementById('shell-theme-btn').textContent = theme === 'dark' ? '☀️' : '🌙';
    document.getElementById('shell-theme-btn').addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme');
      const next = cur === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      document.getElementById('shell-theme-btn').textContent = next === 'dark' ? '☀️' : '🌙';
    });

    // Best-effort engine status pill in the sidebar footer, using the same
    // health/automation-status endpoint the email pages themselves poll.
    let engProd = ''; try { engProd = localStorage.getItem('tt-product') || ''; } catch (e) {}
    fetch('/api/email/automation/status' + (engProd ? '?product=' + encodeURIComponent(engProd) : '')).then(r => r.json()).then(d => {
      const el = document.getElementById('shell-engine-status');
      const status = (d.state && d.state.status) || 'stopped';
      el.className = 'shell-status' + (status === 'running' ? '' : ' down');
      el.querySelector('span:last-child').textContent = (engProd ? engProd + ': ' : 'Engine: ') + status;
    }).catch(() => {});
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
