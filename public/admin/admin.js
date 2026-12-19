/* seller console. talks to /.netlify/functions/admin only.
   the token is sent once, at unlock. only the 12 hour session it buys sits in
   sessionStorage: it survives a refresh, dies with the tab, and can be revoked. */
(function () {
  'use strict';

  var FN = '/.netlify/functions/admin';
  var KEY = 'slate:adm';
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.from((r || document).querySelectorAll(s)); };
  var esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  var fmtDate = function (ms) {
    if (!ms) return '-';
    return new Date(ms).toISOString().slice(0, 10);
  };
  var fmtStamp = function (ms) {
    if (!ms) return '-';
    return new Date(ms).toISOString().slice(5, 16).replace('T', ' ');
  };
  var money = function (n) { return '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); };

  /* elements */
  var gate = $('#gate'), consoleBox = $('#console');
  var toastEl = $('#admToast'), envEl = $('#admEnv'), outBtn = $('#admOut');
  var modalBg = $('#modalBg'), modalEl = $('#modal');

  /* keys tab */
  var rowsBox = $('#admRows'), detail = $('#admDetail');
  var searchQ = $('#admQ'), perEl = $('#admPer'), countEl = $('#admCount');
  var statsEl = $('#admStats');
  var pagePrev = $('#pagePrev'), pageNext = $('#pageNext'), pageInfo = $('#pageInfo');

  /* tickets tab */
  var tktRows = $('#tktRows'), tktDetail = $('#tktDetail');
  var tktQ = $('#tktQ'), tktCount = $('#tktCount');

  /* activity tab */
  var actRows = $('#actRows'), actQ = $('#actQ'), actCount = $('#actCount');

  /* dashboard */
  var dashTiers = $('#dashTiers'), dashRecent = $('#dashRecent'), dashPending = $('#dashPending');
  var ticketBadge = $('#ticketBadge');

  var state = {
    token: '',
    page: 1, q: '', selected: null, rows: [], total: 0, per: 40,
    tickets: [], tsel: null, ticketsOpen: 0,
    allRows: [], statsData: null,
    tab: 'dashboard'
  };
  var toastTimer;

  /* ==================== util ==================== */
  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.remove('show'); }, 2200);
  }

  /* the server reads orders from an index that a fresh store or a big
     change takes a few runs to finish: say so instead of showing short
     figures as if they were whole */
  var indexWarned = false;
  function indexNotice(complete) {
    if (complete !== false) { indexWarned = false; return; }
    if (indexWarned) return;
    indexWarned = true;
    toast('order index still building: figures and lists are partial');
  }

  function call(action, extra) {
    var body = Object.assign({ action: action }, extra || {});
    return fetch(FN, {
      method: 'POST',
      headers: Object.assign({ 'content-type': 'application/json' },
         state.token ? { 'x-admin-token': state.token } : {},
         state.session ? { 'x-admin-session': state.session } : {},
         state.totp ? { 'x-admin-totp': state.totp } : {}),
      body: JSON.stringify(body)
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (r.status === 401 || r.status === 403) {
          if (j.error === 'no_admin_token') throw new Error('ADMIN_TOKEN is not set on the server');
          var why = j.error === 'session_expired' ? 'session ended. unlock again.' : 'token or code rejected';
          // back to the gate at once, so the other calls in flight are the last ones
          if (!consoleBox.hidden) lockConsole(why);
          throw new Error(why);
        }
        if (r.status === 429) throw new Error('too many tries. wait 15 minutes.');
        if (!r.ok) throw new Error(j.error || ('request failed: ' + r.status));
        return j;
      });
    });
  }

  var TIER_LABELS = {
    day: '1 day', week: '7 days', month: '30 days', quarter: '90 days', life: 'permanent', once: 'one-time',
    'flint-day': '1 day', 'flint-week': '7 days', 'flint-month': '30 days', 'flint-life': 'permanent',
    'basalt-day': '1 day', 'basalt-week': '7 days', 'basalt-month': '30 days', 'basalt-quarter': '90 days', 'basalt-life': 'permanent'
  };
  var TIER_PRODUCTS = {
    day: 'onyx', week: 'onyx', month: 'onyx', life: 'onyx', quarter: 'onyx', once: 'onyx',
    'flint-day': 'flint', 'flint-week': 'flint', 'flint-month': 'flint', 'flint-life': 'flint',
    'basalt-day': 'basalt', 'basalt-week': 'basalt', 'basalt-month': 'basalt', 'basalt-quarter': 'basalt', 'basalt-life': 'basalt'
  };
  function tierLabel(t) {
    return TIER_LABELS[t] || t || '-';
  }
  function tierProduct(t) {
    return TIER_PRODUCTS[t] || 'onyx';
  }

  function rowState(r) {
    if (r.revoked) return ['revoked', 'dead'];
    if (r.expires && Date.now() > r.expires) return ['expired', 'dead'];
    return ['live', 'live'];
  }

  function daysLeft(r) {
    if (!r.expires) return null;
    var d = Math.ceil((r.expires - Date.now()) / 864e5);
    return d < 0 ? 0 : d;
  }

  /* ==================== tabs ==================== */
  $$('.adm-tab').forEach(function (btn) {
    btn.addEventListener('click', function () { switchTab(btn.dataset.tab); });
  });

  function switchTab(name) {
    state.tab = name;
    $$('.adm-tab').forEach(function (b) {
      var active = b.dataset.tab === name;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', active);
    });
    $$('.adm-panel').forEach(function (p) { p.hidden = true; });
    var panel = {
      dashboard: 'panelDashboard',
      keys: 'panelKeys',
      tickets: 'panelTickets',
      activity: 'panelActivity',
      resellers: 'panelResellers',
      analytics: 'panelAnalytics',
      settings: 'panelSettings'
    }[name];
    if (panel) $('#' + panel).hidden = false;

    if (name === 'tickets' && !state.tickets.length) loadTickets();
    if (name === 'activity') loadActivity();
    if (name === 'keys' && !state.rows.length) loadKeys();
    if (name === 'resellers') loadResellers();
    if (name === 'analytics') loadAnalytics();
  }

  /* ==================== gate ==================== */
  function unlock(token, code, session) {
    state.token = token;
    state.totp = code || '';
    state.session = session || '';
    return call('login').then(function (j) {
      state.totp = '';
      if (j.session) {
        // from here on only the session is sent; the token is not kept anywhere
        state.session = j.session;
        state.token = '';
        sessionStorage.setItem(KEY, JSON.stringify({ session: state.session }));
      }
      $('#admToken').value = '';
      $('#admCode').value = '';
      gate.hidden = true;
      consoleBox.hidden = false;
      envEl.textContent = 'live';
      outBtn.hidden = false;
      paintStats(j.stats);
      indexNotice(j.indexComplete);
      switchTab('dashboard');
      loadKeys();
      loadTickets();
      loadPending();
      loadReminders();
      loadChangelog();
      loadRevenue();
    });
  }

  $('#gateForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var token = $('#admToken').value.trim();
    var code = ($('#admCode') || {}).value || '';
    var status = $('#gateStatus');
    if (!token) { status.textContent = 'token required'; return; }
    status.textContent = 'checking...';
    unlock(token, code.trim()).then(function () {
      status.textContent = '';
    }).catch(function (err) {
      status.textContent = err.message;
      state.token = '';
      state.totp = '';
    });
  });

  function lockConsole(msg) {
    sessionStorage.removeItem(KEY);
    state.token = '';
    state.session = '';
    state.selected = null;
    state.tsel = null;
    state.rows = [];
    state.tickets = [];
    state.allRows = [];
    gate.hidden = false;
    consoleBox.hidden = true;
    outBtn.hidden = true;
    envEl.textContent = 'locked';
    $('#admToken').value = '';
    $('#gateStatus').textContent = msg || '';
  }

  outBtn.addEventListener('click', function () {
    // end this session on the server too, then lock
    if (state.session) call('session-revoke').catch(function () {});
    lockConsole('');
  });

  /* ==================== stats ==================== */
  function paintStats(s) {
    if (!s) return;
    state.statsData = s;
    state.ticketsOpen = s.ticketsOpen || 0;
    updateTicketBadge();

    var cells = [
      ['orders', s.orders, ''],
      ['live keys', s.live, 'green'],
      ['revenue', money(s.revenue), ''],
      ['last 24h', s.last24, ''],
      ['last 7d', s.last7, ''],
      ['bound pcs', s.bound, ''],
      ['revoked', s.revoked, s.revoked ? 'red' : ''],
      ['permanent', s.byTier && s.byTier.life || 0, '']
    ];
    statsEl.innerHTML = cells.map(function (c) {
      return '<div class="adm-stat"><span class="k">' + c[0] + '</span><span class="v' + (c[2] ? ' ' + c[2] : '') + '">' + esc(c[1]) + '</span></div>';
    }).join('');

    paintDashTiers(s);
  }

  function updateTicketBadge() {
    if (state.ticketsOpen > 0) {
      ticketBadge.textContent = state.ticketsOpen;
      ticketBadge.hidden = false;
    } else {
      ticketBadge.hidden = true;
    }
  }

  /* ==================== dashboard ==================== */
  function paintDashTiers(s) {
    if (!s || !s.byTier) { dashTiers.innerHTML = '<span class="note">no data</span>'; return; }
    var sections = [
      { label: 'onyx', tiers: ['day', 'week', 'month', 'life'] },
      { label: 'flint', tiers: ['flint-day', 'flint-week', 'flint-month', 'flint-life'] }
    ];
    var allCounts = [];
    sections.forEach(function (sec) {
      sec.tiers.forEach(function (t) { allCounts.push(s.byTier[t] || 0); });
    });
    var max = Math.max.apply(null, allCounts) || 1;
    dashTiers.innerHTML = sections.map(function (sec) {
      var bars = sec.tiers.map(function (t) {
        var n = s.byTier[t] || 0;
        var pct = Math.round((n / max) * 100);
        var short = t.replace(sec.label + '-', '');
        return '<div class="adm-tier-bar">' +
          '<span class="label">' + short + '</span>' +
          '<div class="bar"><div class="fill" style="width:' + pct + '%"></div></div>' +
          '<span class="num">' + n + '</span>' +
          '</div>';
      }).join('');
      return '<p class="note" style="margin:8px 0 4px;text-transform:uppercase;letter-spacing:.08em;font-size:11px">' + sec.label + '</p>' + bars;
    }).join('');
  }

  function paintDashRecent(rows) {
    var now = Date.now();
    var week = rows.filter(function (r) { return (r.created || 0) > now - 7 * 864e5; });
    if (!week.length) {
      dashRecent.innerHTML = '<span class="note">no orders in the last 7 days</span>';
      return;
    }
    dashRecent.innerHTML = week.slice(0, 8).map(function (r) {
      var st = rowState(r);
      return '<div style="display:flex;justify-content:space-between;padding:4px 0;font-size:12px;border-bottom:1px solid var(--faint)">' +
        '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1">' + esc(r.email) + '</span>' +
        '<span style="color:var(--dim);margin:0 8px">' + esc(tierLabel(r.tier)) + '</span>' +
        '<span class="st ' + st[1] + '" style="font-size:11px">' + st[0] + '</span>' +
        '</div>';
    }).join('');
  }

  function loadPending() {
    call('pending').then(function (j) {
      var rows = j.rows || [];
      if (!rows.length) {
        dashPending.innerHTML = '<span class="note">no pending payments</span>';
        return;
      }
      dashPending.innerHTML = rows.map(function (r) {
        return '<div class="adm-pending-row">' +
          '<span class="e" title="' + esc(r.email) + '">' + esc(r.email) + '</span>' +
          '<span>' + esc(r.tier) + '</span>' +
          '<span>' + esc(r.ref) + '</span>' +
          '<button data-ref="' + esc(r.ref) + '">confirm</button>' +
          '</div>';
      }).join('');
      dashPending.querySelectorAll('button[data-ref]').forEach(function (b) {
        b.addEventListener('click', function () {
          if (!confirm('confirm payment ' + b.dataset.ref + ' and issue the key? only after the money has arrived.')) return;
          confirmOrder(b.dataset.ref, 'paypal');
        });
      });
    }).catch(function () {
      dashPending.innerHTML = '<span class="note">could not load pending</span>';
    });
  }

  /* confirm a pending checkout by hand. same path from the pending list and
     from settings, so a paypal api order can be forced from either. */
  var CONFIRM_ERR = {
    webhook_in_progress: 'the payment webhook already started this order. let its retry finish it.',
    already_fulfilled: 'this order was already issued.',
    no_pending_order: 'no pending checkout with that ref for that provider.',
    busy: 'this order or buyer is being processed right now. try again in a minute.',
    ref_required: 'payment ref required',
    upgrade_key_missing: 'the key this upgrade was bought for is missing, revoked or another product.',
    bad_pending_data: 'the pending order is incomplete. issue a key by hand instead.'
  };
  function confirmOrder(ref, provider, force) {
    var body = { ref: ref, provider: provider };
    if (force) body.force = true;
    return call('confirm', body).then(function (j) {
      toast('payment confirmed, key issued' + (j.emailed ? ' and emailed' : ''));
      if ($('#confRef') && $('#confRef').value.trim() === ref) $('#confRef').value = '';
      loadPending();
      loadKeys();
    }).catch(function (err) {
      // a paypal checkout order: the webhook issues it once paypal has captured the money
      if (err.message === 'paypal_api_order' && !force) {
        if (!confirm('this was a paypal checkout order, normally issued by the webhook after capture. check paypal shows it captured. issue anyway?')) return;
        return confirmOrder(ref, provider, true);
      }
      toast(CONFIRM_ERR[err.message] || err.message);
    });
  }

  /* ==================== keys tab ==================== */
  function loadKeys() {
    rowsBox.classList.add('adm-loading');
    return call('list', { q: state.q, page: state.page, per: state.per }).then(function (j) {
      rowsBox.classList.remove('adm-loading');
      state.rows = j.rows;
      state.total = j.total;
      state.allRows = j.rows;
      paintStats(j.stats);
      paintRows(j.rows);
      paintDashRecent(j.rows);
      var from = j.total ? (j.page - 1) * j.per + 1 : 0;
      var to = Math.min(j.page * j.per, j.total);
      countEl.textContent = j.total + ' orders  ' + from + '-' + to +
        (j.indexComplete === false ? '  (order index still building: partial)' : '');
      indexNotice(j.indexComplete);
      var totalPages = Math.ceil(j.total / j.per);
      pagePrev.disabled = j.page <= 1;
      pageNext.disabled = j.page >= totalPages;
      pageInfo.textContent = 'page ' + j.page + ' / ' + (totalPages || 1);
      if (state.selected) {
        // list rows are a summary: the open key is read again in full
        var still = j.rows.filter(function (r) { return r.key === state.selected; })[0];
        if (still) openKey(still.key, still.email);
      }
    }).catch(function (err) {
      rowsBox.classList.remove('adm-loading');
      rowsBox.innerHTML = '<div class="adm-empty">' + esc(err.message) + '</div>';
    });
  }

  function paintRows(rows) {
    if (!rows.length) {
      rowsBox.innerHTML = '<div class="adm-empty">no orders match that search</div>';
      return;
    }
    rowsBox.innerHTML = rows.map(function (r) {
      var st = rowState(r);
      var prod = tierProduct(r.tier);
      return '<div class="adm-row' + (state.selected === r.key ? ' sel' : '') + '" data-email="' + esc(r.email) + '" data-key="' + esc(r.key) + '">' +
        '<span class="e" title="' + esc(r.email) + '">' + esc(r.email) + '</span>' +
        '<span class="p">' + esc(prod) + '</span>' +
        '<span class="t">' + esc(tierLabel(r.tier)) + '</span>' +
        '<span class="x">' + (r.expires ? fmtDate(r.expires) : 'never') + '</span>' +
        '<span class="r">' + (r.resets == null ? '&infin;' : esc(r.resets)) + '</span>' +
        '<span class="k" title="' + esc(r.machine ? r.machine.name : '') + '">' + esc(r.machine ? r.machine.name : '-') + '</span>' +
        '<span class="st ' + st[1] + '">' + st[0] + '</span>' +
        '</div>';
    }).join('');
  }

  rowsBox.addEventListener('click', function (e) {
    var row = e.target.closest('.adm-row');
    if (!row) return;
    rowsBox.querySelectorAll('.adm-row').forEach(function (x) { x.classList.remove('sel'); });
    row.classList.add('sel');
    openKey(row.dataset.key, row.dataset.email);
  });

  /* load one key with the other keys its email holds */
  function openKey(key, email) {
    return call('get', key ? { key: key } : { email: email }).then(function (j) {
      state.siblings = j.keys || [];
      state.sibEmail = j.row.email;
      paintDetail(j.row);
    }).catch(function (err) { toast(err.message); });
  }

  /* pagination */
  pagePrev.addEventListener('click', function () {
    if (state.page > 1) { state.page--; loadKeys(); }
  });
  pageNext.addEventListener('click', function () {
    state.page++;
    loadKeys();
  });

  /* search */
  var debounce;
  searchQ.addEventListener('input', function () {
    clearTimeout(debounce);
    debounce = setTimeout(function () {
      state.q = searchQ.value.trim();
      state.page = 1;
      loadKeys();
    }, 220);
  });
  perEl.addEventListener('change', function () {
    state.per = Number(perEl.value);
    state.page = 1;
    loadKeys();
  });
  $('#admRefresh').addEventListener('click', function () {
    loadKeys().then(function () { toast('refreshed'); });
  });
  $('#admExport').addEventListener('click', function () {
    call('export', { q: state.q }).then(function (j) {
      var blob = new Blob([j.csv], { type: 'text/csv' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'slate-orders-' + new Date().toISOString().slice(0, 10) + '.csv';
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
      toast(j.count + ' rows exported');
    }).catch(function (err) { toast(err.message); });
  });

  /* ==================== key detail ==================== */
  function paintDetail(r) {
    state.selected = r.key;
    var others = state.sibEmail === r.email ? (state.siblings || []).filter(function (k) { return k.key !== r.key; }) : [];
    detail.hidden = false;
    var st = rowState(r);
    var dl = daysLeft(r);
    var hist = (r.history || []).map(function (h) {
      return '<li><span>' + esc(fmtStamp(h.at)) + '</span><span class="w">' + esc(h.what) + '</span><span>' + esc(h.note || '') + '</span></li>';
    }).join('');

    detail.innerHTML =
      '<div class="hd"><b>' + esc(r.email) + '</b><span class="badge ' + (st[1] === 'live' ? 'on' : '') + '">' + st[0] + '</span></div>' +
      '<div class="bd">' +
        '<div class="kv">' +
          '<span class="k">key</span><span class="v">' + esc(r.key) + '</span>' +
          '<span class="k">product</span><span class="v">' + esc(tierProduct(r.tier)) + '</span>' +
          '<span class="k">tier</span><span class="v">' + esc(tierLabel(r.tier)) + '</span>' +
          '<span class="k">bought</span><span class="v">' + fmtDate(r.created) + '</span>' +
          '<span class="k">started</span><span class="v">' + fmtDate(r.started) + '</span>' +
          '<span class="k">expires</span><span class="v">' + (r.expires ? fmtDate(r.expires) + (dl !== null ? ' (' + dl + 'd left)' : '') : 'never') + '</span>' +
          '<span class="k">resets left</span><span class="v">' + (r.resets == null ? 'unlimited' : esc(r.resets)) + '</span>' +
          '<span class="k">machine</span><span class="v">' + esc(r.machine ? (r.machine.name + '  ' + (r.machine.hwid || '')) : 'not bound') + '</span>' +
          '<span class="k">discord</span><span class="v">' + esc(r.discordId || 'not linked') + '</span>' +
          '<span class="k">paid</span><span class="v">' + money(r.spent) + ' over ' + (r.orders || 1) + ' order' + ((r.orders || 1) === 1 ? '' : 's') + '</span>' +
          (others.length ? '<span class="k">other keys</span><span class="v">' + others.map(function (k) {
            return '<a href="#" data-k="' + esc(k.key) + '">' + esc(k.key) + '</a> ' + esc(tierLabel(k.tier)) + (k.revoked ? ' (revoked)' : '');
          }).join('<br>') + '</span>' : '') +
        '</div>' +

        /* primary actions */
        '<div class="adm-acts">' +
          '<button data-a="copy">copy key</button>' +
          '<button data-a="resend">resend email</button>' +
          '<button data-a="reset">free reset</button>' +
          '<button data-a="unbind">unbind pc</button>' +
          // shown for every key: a claim can exist with no id on the record,
          // and the server answers was:null when nothing is linked
          '<button data-a="discord-unbind">unlink discord</button>' +
          (r.revoked
            ? '<button data-a="unrevoke">restore</button>'
            : '<button data-a="revoke" class="danger">revoke</button>') +
          (others.length ? '<button data-a="revoke-all" class="danger">revoke all keys</button>' : '') +
          '<button data-a="undo-payment" class="danger">take back payment</button>' +
          '<button data-a="evidence">evidence</button>' +
        '</div>' +

        /* extend / subtract days */
        '<div class="adm-inline">' +
          '<label>days</label>' +
          '<button data-a="sub-days">-</button>' +
          '<input id="detailDays" type="number" value="7" min="1" max="3650">' +
          '<button data-a="add-days">+</button>' +
        '</div>' +

        /* change tier */
        '<div class="adm-inline">' +
          '<label>tier</label>' +
          '<select id="detailTier">' +
            /* a retired tier has no option below: show it, so the select does
               not silently fall back to day */
            (['day', 'week', 'month', 'life', 'flint-day', 'flint-week', 'flint-month', 'flint-life'].indexOf(r.tier) < 0
              ? '<option value="' + esc(r.tier) + '" selected disabled>' + esc(r.tier) + ' (retired)</option>' : '') +
            '<optgroup label="onyx">' +
            '<option value="day"' + (r.tier === 'day' ? ' selected' : '') + '>day</option>' +
            '<option value="week"' + (r.tier === 'week' ? ' selected' : '') + '>week</option>' +
            '<option value="month"' + (r.tier === 'month' ? ' selected' : '') + '>month</option>' +
            '<option value="life"' + (r.tier === 'life' ? ' selected' : '') + '>lifetime</option>' +
            '</optgroup>' +
            '<optgroup label="flint">' +
            '<option value="flint-day"' + (r.tier === 'flint-day' ? ' selected' : '') + '>day</option>' +
            '<option value="flint-week"' + (r.tier === 'flint-week' ? ' selected' : '') + '>week</option>' +
            '<option value="flint-month"' + (r.tier === 'flint-month' ? ' selected' : '') + '>month</option>' +
            '<option value="flint-life"' + (r.tier === 'flint-life' ? ' selected' : '') + '>lifetime</option>' +
            '</optgroup>' +
          '</select>' +
          '<button data-a="retier">change tier</button>' +
        '</div>' +

        /* set resets */
        '<div class="adm-inline">' +
          '<label>resets</label>' +
          '<input id="detailResets" type="number" value="' + (r.resets == null ? '' : esc(r.resets)) + '" min="0" placeholder="blank = unlimited">' +
          '<button data-a="setresets">set resets</button>' +
        '</div>' +

        /* support note */
        '<div class="adm-note">' +
          '<input id="admNote" placeholder="support note" value="' + esc(r.note || '') + '">' +
          '<button type="button" data-a="note">save</button>' +
        '</div>' +

        '<p class="note" style="margin:0 0 4px">history</p>' +
        '<ul class="adm-hist">' + (hist || '<li><span>-</span><span>-</span><span>nothing yet</span></li>') + '</ul>' +
      '</div>';

    detail.querySelectorAll('[data-a]').forEach(function (b) {
      b.addEventListener('click', function () { act(b.dataset.a, r); });
    });
    detail.querySelectorAll('[data-k]').forEach(function (a) {
      a.addEventListener('click', function (e) { e.preventDefault(); openKey(a.dataset.k); });
    });
  }

  function act(what, r) {
    var email = r.email;
    var who = { key: r.key, email: r.email };

    if (what === 'copy') {
      navigator.clipboard.writeText(r.key).then(function () { toast('key copied'); },
        function () { toast('copy blocked by the browser'); });
      return;
    }
    if (what === 'revoke' && !confirm('revoke ' + r.key + ' (' + email + ')? this key stops working immediately.')) return;
    if (what === 'revoke-all' && !confirm('revoke every key ' + email + ' holds? this is a ban, not a refund: use take back payment for a refund. they all stop working immediately.')) return;

    if (what === 'undo-payment') {
      var pref = prompt('payment ref to take back (from the evidence file, payments[].ref):');
      if (!pref) return;
      var pprov = prompt('provider (paypal, nowpayments, cryptomus, payop):', 'paypal');
      if (!pprov) return;
      call('undo-payment', { ref: pref.trim(), provider: pprov.trim() }).then(function (j) {
        toast('payment taken back' + (j.keys ? ' (' + j.keys + ' key' + (j.keys > 1 ? 's' : '') + ')' : ': no key found'));
        openKey(r.key); loadKeys();
      }).catch(function (err) { toast(err.message); });
      return;
    }

    if (what === 'evidence') {
      call('evidence', { key: r.key }).then(function (j) {
        var blob = new Blob([JSON.stringify(j.evidence, null, 2)], { type: 'application/json' });
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'slate-evidence-' + r.key + '.json';
        a.click();
        setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
        toast('evidence downloaded');
      }).catch(function (err) { toast(err.message); });
      return;
    }

    var note = $('#admNote') ? $('#admNote').value.trim() : '';

    /* extend / subtract */
    if (what === 'add-days' || what === 'sub-days') {
      var daysInput = $('#detailDays');
      var days = Number(daysInput ? daysInput.value : 7) || 7;
      var signed = what === 'sub-days' ? -days : days;
      call('extend', Object.assign({ days: signed }, who)).then(function (j) {
        toast((signed > 0 ? '+' : '') + signed + ' days');
        if (j.row) paintDetail(j.row);
        loadKeys();
      }).catch(function (err) { toast(err.message); });
      return;
    }

    /* retier */
    if (what === 'retier') {
      var sel = $('#detailTier');
      var tier = sel ? sel.value : r.tier;
      if (tier === r.tier && !confirm('tier is already ' + tier + '. reset started date anyway?')) return;
      call('retier', Object.assign({ tier: tier }, who)).then(function (j) {
        toast('tier changed to ' + tier);
        if (j.row) paintDetail(j.row);
        loadKeys();
      }).catch(function (err) { toast(err.message); });
      return;
    }

    /* set resets */
    if (what === 'setresets') {
      var inp = $('#detailResets');
      var n = inp && inp.value !== '' ? Number(inp.value) : null;
      call('setresets', Object.assign({ n: n }, who)).then(function (j) {
        toast('resets set to ' + (n === null ? 'unlimited' : n));
        if (j.row) paintDetail(j.row);
        loadKeys();
      }).catch(function (err) { toast(err.message); });
      return;
    }

    var map = {
      resend: ['resend', {}],
      reset: ['reset', { note: note || 'support reset' }],
      unbind: ['unbind', {}],
      'discord-unbind': ['discord-unbind', {}],
      revoke: ['revoke', { note: note }],
      'revoke-all': ['revoke', { note: note || 'revoke all', all: true }],
      unrevoke: ['unrevoke', { note: note }],
      note: ['note', { note: note }]
    };
    var m = map[what];
    if (!m) return;

    call(m[0], Object.assign({}, who, m[1])).then(function (j) {
      if (what === 'discord-unbind') toast(j.was ? 'discord unlinked' + (j.role ? ', role ' + j.role : '') : 'no discord account was linked');
      else toast(what + ' ok' + (j.count > 1 ? ' (' + j.count + ' keys)' : ''));
      if (what === 'revoke-all') { openKey(r.key); loadKeys(); return; }
      if (j.row) paintDetail(j.row);
      loadKeys();
    }).catch(function (err) { toast(err.message); });
  }

  /* ==================== tickets tab ==================== */
  function loadTickets() {
    return call('tickets').then(function (j) {
      state.tickets = j.rows || [];
      state.ticketsOpen = j.open || 0;
      updateTicketBadge();
      paintTickets();
      tktCount.textContent = j.total + ' tickets  ' + j.open + ' open';
    }).catch(function (err) {
      tktRows.innerHTML = '<div class="adm-empty">' + esc(err.message) + '</div>';
    });
  }

  function paintTickets() {
    var qq = (tktQ.value || '').trim().toLowerCase();
    var list = qq
      ? state.tickets.filter(function (t) {
          return [t.id, t.email, t.subject, t.key || ''].join(' ').toLowerCase().indexOf(qq) >= 0;
        })
      : state.tickets;
    if (!list.length) {
      tktRows.innerHTML = '<div class="adm-empty">' +
        (state.tickets.length ? 'no tickets match that search' : 'no tickets yet') + '</div>';
      return;
    }
    tktRows.innerHTML = list.map(function (t) {
      var closed = t.status === 'closed';
      return '<div class="adm-trow' + (state.tsel === t.id ? ' sel' : '') + '" data-tid="' + esc(t.id) + '">' +
        '<span class="id">' + esc(t.id) + '</span>' +
        '<span class="sj">' + esc(t.subject) +
          '<small>' + esc(t.email) + ' &middot; ' + fmtStamp(t.at) + '</small></span>' +
        '<span class="st' + (closed ? ' closed' : '') + '">' + (closed ? 'closed' : 'open') + '</span>' +
        '</div>';
    }).join('');
  }

  tktRows.addEventListener('click', function (e) {
    var trow = e.target.closest('.adm-trow');
    if (!trow) return;
    var tid = trow.dataset.tid;
    tktRows.querySelectorAll('.adm-trow').forEach(function (x) { x.classList.remove('sel'); });
    trow.classList.add('sel');
    var hit = state.tickets.filter(function (t) { return t.id === tid; })[0];
    if (hit) paintTicket(hit);
  });

  function paintTicket(t) {
    state.tsel = t.id;
    tktDetail.hidden = false;
    var closed = t.status === 'closed';
    tktDetail.innerHTML =
      '<div class="hd"><b>' + esc(t.id) + '</b><span class="badge ' + (closed ? '' : 'on') + '">' +
        (closed ? 'closed' : 'open') + '</span></div>' +
      '<div class="bd">' +
        '<div class="kv">' +
          '<span class="k">subject</span><span class="v">' + esc(t.subject) + '</span>' +
          '<span class="k">email</span><span class="v">' + esc(t.email) + '</span>' +
          '<span class="k">key</span><span class="v">' + esc(t.key || 'not given') + '</span>' +
          '<span class="k">opened</span><span class="v">' + fmtStamp(t.at) + '</span>' +
          (t.closedAt ? '<span class="k">closed</span><span class="v">' + fmtStamp(t.closedAt) + '</span>' : '') +
        '</div>' +
        '<div class="adm-ticket">' + esc(t.body) + '</div>' +
        '<div class="adm-acts">' +
          (closed
            ? '<button data-t="open">reopen</button>'
            : '<button data-t="close" class="danger">close</button>') +
          '<button data-t="order">find order</button>' +
        '</div>' +
      '</div>';

    tktDetail.querySelectorAll('[data-t]').forEach(function (b) {
      b.addEventListener('click', function () { ticketAct(b.dataset.t, t); });
    });
  }

  function ticketAct(what, t) {
    if (what === 'order') {
      switchTab('keys');
      searchQ.value = t.email;
      state.q = t.email;
      state.page = 1;
      loadKeys();
      return;
    }
    call('ticket-' + what, { id: t.id }).then(function (j) {
      toast('ticket ' + (what === 'close' ? 'closed' : 'reopened'));
      if (j.ticket) paintTicket(j.ticket);
      loadTickets();
    }).catch(function (err) { toast(err.message); });
  }

  var tktDebounce;
  tktQ.addEventListener('input', function () {
    clearTimeout(tktDebounce);
    tktDebounce = setTimeout(paintTickets, 220);
  });
  $('#tktRefresh').addEventListener('click', function () {
    loadTickets().then(function () { toast('refreshed'); });
  });

  /* ==================== activity tab ==================== */
  function loadActivity() {
    call('list', { q: '', page: 1, per: 200 }).then(function (j) {
      var allHistory = [];
      (j.rows || []).forEach(function (r) {
        (r.history || []).forEach(function (h) {
          allHistory.push({ email: r.email, at: h.at, what: h.what, note: h.note || '' });
        });
      });
      allHistory.sort(function (a, b) { return (b.at || 0) - (a.at || 0); });

      var qq = (actQ.value || '').trim().toLowerCase();
      var filtered = qq
        ? allHistory.filter(function (h) {
            return [h.email, h.what, h.note].join(' ').toLowerCase().indexOf(qq) >= 0;
          })
        : allHistory;

      actCount.textContent = filtered.length + ' events';
      if (!filtered.length) {
        actRows.innerHTML = '<div class="adm-empty">no activity</div>';
        return;
      }
      actRows.innerHTML = filtered.slice(0, 200).map(function (h) {
        return '<div class="adm-act-row">' +
          '<span class="ts">' + fmtStamp(h.at) + '</span>' +
          '<span class="em">' + esc(h.email) + '</span>' +
          '<span class="what">' + esc(h.what) + '</span>' +
          '<span class="note">' + esc(h.note) + '</span>' +
          '</div>';
      }).join('');
    }).catch(function (err) {
      actRows.innerHTML = '<div class="adm-empty">' + esc(err.message) + '</div>';
    });
  }

  var actDebounce;
  actQ.addEventListener('input', function () {
    clearTimeout(actDebounce);
    actDebounce = setTimeout(loadActivity, 300);
  });
  $('#actRefresh').addEventListener('click', function () {
    loadActivity();
    toast('refreshed');
  });

  /* ==================== settings actions ==================== */
  /* issue form: filter tier dropdown by product */
  var issueProduct = $('#issueProduct');
  var issueTier = $('#issueTier');
  if (issueProduct && issueTier) {
    issueProduct.addEventListener('change', function () {
      var p = issueProduct.value;
      var groups = issueTier.querySelectorAll('optgroup');
      groups.forEach(function (g) {
        var opts = g.querySelectorAll('option');
        var show = g.label === p;
        opts.forEach(function (o) { o.hidden = !show; o.disabled = !show; });
        if (show && !Array.from(opts).some(function (o) { return o.selected && !o.hidden; })) {
          opts[0].selected = true;
        }
      });
    });
    issueProduct.dispatchEvent(new Event('change'));
  }

  $('#issueBtn').addEventListener('click', function () {
    var email = $('#issueEmail').value.trim();
    var tier = $('#issueTier').value;
    var product = issueProduct ? issueProduct.value : 'onyx';
    if (!email || !email.includes('@')) { toast('enter a valid email'); return; }
    if (!confirm('issue free ' + product + ' ' + tier.replace(product + '-', '') + ' key to ' + email + '?')) return;
    call('issue', { email: email, tier: tier }).then(function (j) {
      toast('key issued' + (j.emailed ? ' and emailed' : ''));
      $('#issueEmail').value = '';
      loadKeys();
    }).catch(function (err) { toast(err.message); });
  });

  $('#releaseBtn').addEventListener('click', function () {
    var ver = $('#relVer').value.trim();
    var changes = $('#relChanges').value.trim().split('\n').filter(Boolean);
    if (!ver) { toast('version required'); return; }
    call('release', { version: ver, changes: changes }).then(function () {
      toast('release notification sent');
      $('#relVer').value = '';
      $('#relChanges').value = '';
    }).catch(function (err) { toast(err.message); });
  });

  $('#confirmBtn').addEventListener('click', function () {
    var ref = $('#confRef').value.trim();
    var provider = $('#confProvider').value;
    if (!ref) { toast('payment ref required'); return; }
    if (!confirm('confirm payment ' + ref + ' (' + provider + ') and issue key? only after the money has arrived.')) return;
    confirmOrder(ref, provider);
  });

  $('#banwaveBtn').addEventListener('click', function () {
    var product = $('#bwProduct').value;
    var days = parseInt($('#bwDays').value, 10) || 3;
    var msg = $('#bwMsg').value.trim();
    // a run id kept until the run is done: a call cut off by the time limit,
    // or a second click, carries on the same run instead of paying out twice
    var run = state.bwRun && state.bwRun.product === product ? state.bwRun.id : null;
    if (!run) {
      if (!confirm('trigger ban wave response for ' + product + '? this will extend all active keys by ' + days + ' day(s) and post to Discord.')) return;
      var b = new Uint8Array(8);
      crypto.getRandomValues(b);
      run = Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
      state.bwRun = { product: product, id: run };
    }
    var tries = 0;
    (function go() {
      call('banwave', { product: product, extend: days, message: msg || undefined, run: run }).then(function (j) {
        if (j.done) {
          state.bwRun = null;
          toast(j.extended + ' keys extended by ' + j.extendDays + ' day(s)');
          return loadKeys();
        }
        // cut by the time limit, or some addresses were busy: try again
        if (++tries < 30 && !(j.skipped && j.skipped.length && tries > 3)) {
          toast(j.extended + ' keys extended so far, carrying on');
          return go();
        }
        toast('ban wave stopped with ' + j.extended + ' extended; click again to carry on' + (j.skipped && j.skipped.length ? ' (busy: ' + j.skipped.length + ')' : ''));
      }).catch(function (err) {
        // refused before it started: the next click asks again
        if (err.message === 'banwave_ran_recently') state.bwRun = null;
        toast(err.message === 'banwave_ran_recently' ? 'a ban wave ran in the last 10 minutes, so nothing was extended'
          : err.message + ' (click again to carry on the same run)');
      });
    })();
  });

  /* dashboard quick actions */
  $('#qRefresh').addEventListener('click', function () {
    loadKeys();
    loadTickets();
    loadPending();
    loadRevenue();
    toast('refreshed');
  });
  $('#qExport').addEventListener('click', function () {
    call('export', { q: '' }).then(function (j) {
      var blob = new Blob([j.csv], { type: 'text/csv' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'slate-orders-' + new Date().toISOString().slice(0, 10) + '.csv';
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
      toast(j.count + ' rows exported');
    }).catch(function (err) { toast(err.message); });
  });
  $('#qRelease').addEventListener('click', function () { switchTab('settings'); });
  $('#qIssue').addEventListener('click', function () { switchTab('settings'); });

  /* ==================== modal ==================== */
  modalBg.addEventListener('click', function (e) {
    if (e.target === modalBg) closeModal();
  });

  function closeModal() {
    modalBg.hidden = true;
    modalEl.innerHTML = '';
  }

  /* ==================== resellers tab ==================== */
  var resRows = $('#resRows'), resCount = $('#resCount'), resDetail = $('#resDetail');

  function loadResellers() {
    return call('reseller-list').then(function (d) {
      var list = d.resellers || [];
      resCount.textContent = list.length + ' reseller' + (list.length !== 1 ? 's' : '');
      if (!list.length) {
        resRows.innerHTML = '<div class="adm-empty">no resellers yet</div>';
        return;
      }
      state.resellers = list;
      resRows.innerHTML = list.map(function (r) {
        var status = r.banned ? '<span style="color:#c0464f">banned</span>' : '<span style="color:#4a4">active</span>';
        var keys = (r.keys || []).length;
        var spent = money(r.totalSpent || 0) + ' · bal ' + money(r.balance || 0);
        var btn = function (act, label) {
          return ' <button class="btn ghost" data-res-id="' + esc(r.id) + '" data-res-act="' + act + '">' + label + '</button>';
        };
        var open = (r.purchases || []).some(function (p) { return p.status === 'paid'; });
        var actions = (r.banned ? btn('unban', 'unban') : btn('ban', 'ban')) + btn('credit', 'credit') + btn('history', 'history') +
          btn('rotate', 'new token') + (open ? btn('reconcile', 'finish orders') : '');
        return '<div class="adm-row resellers" data-id="' + esc(r.id) + '">' +
          '<span>' + esc(r.name) + '</span>' +
          '<span>' + keys + '</span>' +
          '<span>' + spent + '</span>' +
          '<span>' + status + '</span>' +
          '<span>' + actions + '</span>' +
          '</div>';
      }).join('');
    }).catch(function (err) {
      resRows.innerHTML = '<div class="adm-empty">' + esc(err.message) + '</div>';
    });
  }

  resRows.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-res-act]');
    if (!btn) return;
    var id = btn.dataset.resId;
    var action = btn.dataset.resAct;
    if (action === 'credit') {
      var amt = prompt('add balance in USD (negative to take back). only after you have been paid:');
      if (!amt || !isFinite(Number(amt))) return;
      var note = prompt('note (payment reference):') || '';
      // the same credit (reseller, amount, note) keeps its id until it is
      // confirmed, so pressing credit again after an error never pays twice
      var last = state.pendingCredit;
      var creditId = last && last.id === id && last.amount === Number(amt) && last.note === note ? last.creditId
        : Array.prototype.map.call(crypto.getRandomValues(new Uint8Array(9)), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
      state.pendingCredit = { id: id, amount: Number(amt), note: note, creditId: creditId };
      call('reseller-credit', { id: id, amount: Number(amt), note: note, creditId: creditId }).then(function (d) {
        state.pendingCredit = null;
        toast((d.duplicate ? 'already credited. ' : '') + 'balance now ' + money(d.reseller.balance || 0));
        loadResellers();
      }).catch(function (err) { toast(err.message + ' (press credit again with the same amount and note to retry safely)'); });
      return;
    }
    if (action === 'rotate') {
      if (!confirm('issue a new token? the old one stops working at once.')) return;
      call('reseller-rotate', { id: id }).then(function (d) {
        alert('new token (save this, shown once):\n\n' + d.token);
        loadResellers();
      }).catch(function (err) { toast(err.message); });
      return;
    }
    if (action === 'reconcile') {
      call('reseller-reconcile', { id: id }).then(function (d) {
        toast(d.ran + ' order(s) checked');
        loadResellers();
      }).catch(function (err) { toast(err.message); });
      return;
    }
    if (action === 'history') {
      var rec = (state.resellers || []).filter(function (x) { return x.id === id; })[0] || {};
      var lines = (rec.credits || []).slice(-15).map(function (c) {
        return fmtStamp(c.at) + '  ' + (c.amount > 0 ? '+' : '') + money(c.amount).replace('$-', '-$') + '  -> ' + money(c.after) + '  ' + (c.note || '');
      }).concat((rec.purchases || []).slice(-15).map(function (p) {
        return fmtStamp(p.date) + '  order ' + (p.id || '-') + '  ' + p.qty + 'x ' + p.tier + '  ' + money(p.total) + '  ' + (p.status || '') + (p.refunded ? ' refunded ' + money(p.refunded) : '');
      }));
      alert((rec.name || 'reseller') + '  balance ' + money(rec.balance) + '\n\n' + (lines.join('\n') || 'no history yet'));
      return;
    }
    call('reseller-' + action, { id: id }).then(function () {
      toast(action === 'ban' ? 'reseller banned' : 'reseller unbanned');
      loadResellers();
    }).catch(function (err) { toast(err.message); });
  });

  if ($('#resRefresh')) $('#resRefresh').addEventListener('click', function () { loadResellers().then(function () { toast('refreshed'); }); });
  if ($('#resCreate')) $('#resCreate').addEventListener('click', function () {
    var name = prompt('reseller name:');
    if (!name) return;
    call('reseller-create', { name: name }).then(function (d) {
      toast('reseller created');
      alert('token (save this, shown once):\n\n' + d.token);
      loadResellers();
    }).catch(function (err) { toast(err.message); });
  });

  /* ==================== keyboard ==================== */
  document.addEventListener('keydown', function (e) {
    if (consoleBox.hidden) return;
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;
    if (e.key === 'Escape') {
      if (!modalBg.hidden) { closeModal(); return; }
      if (state.selected) { state.selected = null; detail.hidden = true; paintRows(state.rows); return; }
      if (state.tsel) { state.tsel = null; tktDetail.hidden = true; return; }
    }
    if (e.key === 'r' && !e.ctrlKey && !e.metaKey) {
      if (state.tab === 'keys') { loadKeys().then(function () { toast('refreshed'); }); }
      if (state.tab === 'tickets') { loadTickets().then(function () { toast('refreshed'); }); }
      if (state.tab === 'activity') { loadActivity(); toast('refreshed'); }
      if (state.tab === 'resellers') { loadResellers().then(function () { toast('refreshed'); }); }
      if (state.tab === 'dashboard') { loadKeys(); loadTickets(); loadPending(); loadReminders(); loadChangelog(); loadRevenue(); toast('refreshed'); }
    }
  });

  /* ==================== reminders ==================== */
  function loadReminders() {
    var el = $('#dashReminders');
    call('send-reminders').then(function (j) {
      if (!j || !j.ok) { el.innerHTML = '<span class="note">could not load</span>'; return; }
      var total = (j.pending3day || 0) + (j.pending1day || 0);
      if (total === 0) {
        el.innerHTML = '<div style="color:#666;font-size:12px;">no pending reminders</div>';
        return;
      }
      el.innerHTML = '<div style="font-size:12px;line-height:1.8;">' +
        '<div><span style="color:#fb3">' + j.pending3day + '</span> expiring in 3 days</div>' +
        '<div><span style="color:#f44">' + j.pending1day + '</span> expiring tomorrow</div>' +
        '<div style="margin-top:8px;color:#666;">auto-sent at 10:00 and 18:00 UTC</div>' +
        '</div>';
    }).catch(function () {
      el.innerHTML = '<span class="note">could not load</span>';
    });
  }

  /* ==================== changelog ==================== */
  function loadChangelog() {
    var el = $('#dashChangelog');
    call('changelog', { product: 'onyx' }).then(function (j) {
      if (!j || !j.entries || !j.entries.length) {
        el.innerHTML = '<div style="color:#666;font-size:12px;">no changelog entries yet</div>';
        return;
      }
      el.innerHTML = j.entries.slice(0, 5).map(function (e) {
        return '<div style="font-size:12px;line-height:1.6;padding:4px 0;border-bottom:1px solid #1a1a1a;">' +
          '<span style="color:#666;">' + esc(e.date) + '</span> ' +
          '<span style="color:#35D06A;font-weight:700;">' + esc(e.version) + '</span>' +
          (e.mandatory ? ' <span style="color:#f44;font-size:10px;">mandatory</span>' : '') +
          (e.notes ? '<div style="color:#999;margin-top:2px;">' + esc(e.notes) + '</div>' : '') +
          '</div>';
      }).join('');
    }).catch(function () {
      el.innerHTML = '<span class="note">could not load</span>';
    });
  }

  /* ==================== analytics ==================== */
  function loadAnalytics() {
    var days = parseInt($('#analyticsDays').value || '30', 10);
    call('analytics', { days: days }).then(function (j) {
      if (!j || !j.days) return;
      var body = $('#analyticsBody');
      var totals = {};
      var dailyTotals = [];
      var labels = [];
      j.days.forEach(function (d) {
        labels.push(d.date.slice(5));
        var dayTotal = 0;
        Object.keys(d.counts || {}).forEach(function (p) {
          if (p === '_total') return;
          totals[p] = (totals[p] || 0) + d.counts[p];
          dayTotal += d.counts[p];
        });
        dailyTotals.push(dayTotal);
      });

      // table
      var sorted = Object.entries(totals).sort(function (a, b) { return b[1] - a[1]; });
      var total = sorted.reduce(function (s, e) { return s + e[1]; }, 0);
      body.innerHTML = sorted.map(function (e) {
        return '<tr><td>' + esc(e[0]) + '</td><td style="text-align:right">' + esc(Number(e[1]).toLocaleString()) + '</td></tr>';
      }).join('') + '<tr style="border-top:1px solid #333;font-weight:700"><td>total</td><td style="text-align:right">' + total.toLocaleString() + '</td></tr>';

      // bar chart
      var chart = $('#analyticsChart');
      var max = Math.max.apply(null, dailyTotals) || 1;
      var barW = Math.max(2, Math.floor((chart.clientWidth - 10) / dailyTotals.length) - 2);
      chart.innerHTML = dailyTotals.map(function (v, i) {
        var h = Math.max(1, Math.round((v / max) * 180));
        var title = labels[i] + ': ' + v + ' views';
        return '<div title="' + title + '" style="display:inline-block;width:' + barW + 'px;height:' + h + 'px;background:#35D06A;margin:0 1px;vertical-align:bottom;"></div>';
      }).join('');
      chart.style.display = 'flex';
      chart.style.alignItems = 'flex-end';
      chart.style.padding = '5px';
    }).catch(function () {
      $('#analyticsBody').innerHTML = '<tr><td colspan="2" style="color:#f44">failed to load analytics</td></tr>';
    });
  }

  $('#analyticsRefresh').addEventListener('click', loadAnalytics);
  $('#analyticsDays').addEventListener('change', loadAnalytics);

  /* ==================== revenue analytics ==================== */
  function loadRevenue() {
    call('revenue-analytics', { days: 30 }).then(function (j) {
      if (!j || !j.daily) return;
      paintRevChart(j.daily, j.totals);
      paintOrderChart(j.daily);
      paintRevProduct(j.totals);
    }).catch(function () {
      $('#dashRevChart').innerHTML = '<span class="note">could not load</span>';
    });
  }

  function paintRevChart(daily, totals) {
    var el = $('#dashRevChart');
    var vals = daily.map(function (d) { return d.revenue; });
    var max = Math.max.apply(null, vals) || 1;
    var barW = Math.max(2, Math.floor((el.clientWidth - 10) / vals.length) - 2);
    el.innerHTML =
      '<div style="font-size:11px;color:#999;margin-bottom:6px;">' + money(totals.revenue) + ' total</div>' +
      '<div style="display:flex;align-items:flex-end;height:110px;gap:1px;">' +
      daily.map(function (d, i) {
        var h = Math.max(1, Math.round((d.revenue / max) * 100));
        var label = d.date.slice(5) + ': ' + money(d.revenue);
        return '<div title="' + label + '" style="flex:1;height:' + h + 'px;background:#35D06A;border-radius:1px;min-width:2px;"></div>';
      }).join('') +
      '</div>';
  }

  function paintOrderChart(daily) {
    var el = $('#dashOrderChart');
    var vals = daily.map(function (d) { return d.orders; });
    var total = vals.reduce(function (a, b) { return a + b; }, 0);
    var max = Math.max.apply(null, vals) || 1;
    el.innerHTML =
      '<div style="font-size:11px;color:#999;margin-bottom:6px;">' + total + ' orders total</div>' +
      '<div style="display:flex;align-items:flex-end;height:110px;gap:1px;">' +
      daily.map(function (d) {
        var h = Math.max(1, Math.round((d.orders / max) * 100));
        var label = d.date.slice(5) + ': ' + d.orders + ' order' + (d.orders !== 1 ? 's' : '');
        return '<div title="' + label + '" style="flex:1;height:' + h + 'px;background:#5b8def;border-radius:1px;min-width:2px;"></div>';
      }).join('') +
      '</div>';
  }

  function paintRevProduct(totals) {
    var el = $('#dashRevProduct');
    var prods = Object.entries(totals.byProduct || {});
    if (!prods.length) {
      el.innerHTML = '<span class="note">no revenue data</span>';
      return;
    }
    el.innerHTML = prods.map(function (e) {
      var name = e[0];
      var data = e[1];
      return '<div style="display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid #1a1a1a;font-size:12px;">' +
        '<span style="text-transform:uppercase;letter-spacing:.05em;color:#999;">' + esc(name) + '</span>' +
        '<span><b style="color:#35D06A">' + money(data.rev) + '</b> <span style="color:#666;margin-left:6px;">' + data.count + ' order' + (data.count !== 1 ? 's' : '') + '</span></span>' +
        '</div>';
    }).join('');
  }

  /* ==================== system and manifest ==================== */
  function ago(t) {
    if (!t) return 'never';
    var ms = Date.now() - (typeof t === 'number' ? t : Date.parse(t));
    if (!(ms >= 0)) return String(t);
    var h = Math.floor(ms / 3600000);
    return h < 1 ? Math.floor(ms / 60000) + ' min ago' : h < 48 ? h + ' h ago' : Math.floor(h / 24) + ' days ago';
  }
  var sysCheck = $('#sysCheck'), sysBackup = $('#sysBackup'), sysOut = $('#sysOut');
  if (sysCheck) sysCheck.addEventListener('click', function () {
    sysOut.textContent = 'checking...';
    call('health').then(function (j) {
      var b = j.backup || {}, r = j.reminders || {}, bot = j.bot || {};
      sysOut.textContent = 'backup     ' + ago(b.ran || b.at) + '\n' +
        'reminders  ' + ago(r.at || r.ran) + '\n' +
        'bot        ' + ago(bot.pinged);
    }).catch(function (e) { sysOut.textContent = e.message; });
  });
  if (sysBackup) sysBackup.addEventListener('click', function () {
    sysBackup.disabled = true;
    call('backup').then(function (j) {
      toast('backup saved: ' + (j.count || 0) + ' records' + (j.offsite === 'uploaded' ? ', copied off-site' : ''));
    })
      .catch(function (e) { toast(e.message); })
      .then(function () { sysBackup.disabled = false; });
  });
  var sysRestore = $('#sysRestore');
  if (sysRestore) sysRestore.addEventListener('click', function () {
    call('backup-list').then(function (j) {
      var list = j.backups || [];
      if (!list.length) { toast('no backups yet'); return; }
      var name = prompt('restore from which backup? newest first:\n\n' + list.slice(0, 12).join('\n'), list[0]);
      if (!name) return;
      var prefix = prompt('only records starting with (blank = everything), e.g. order-k: or reseller:', '') || '';
      // the dry run also comes back in parts: add them up
      var d = null;
      var look = function (after) {
        return call('backup-restore', { name: name.trim(), prefix: prefix.trim(), after: after || undefined }).then(function (p) {
          if (!d) d = { from: p.from, total: p.total, create: 0, overwrite: 0, keptNewer: 0, consumed: 0, same: 0 };
          d.create += p.create.n; d.overwrite += p.overwrite.n; d.keptNewer += p.keptNewer.n;
          d.consumed += p.consumed ? p.consumed.n : 0; d.same += p.same;
          sysOut.textContent = 'checking ' + p.total + ' records' + (p.next ? '...' : '');
          return p.next ? look(p.next) : d;
        });
      };
      return look('').then(function (d) {
        var summary = 'from ' + d.from + '\n' + d.total + ' records in backup\n' +
          d.create + ' missing now, would be restored\n' +
          d.overwrite + ' older now, would be overwritten\n' +
          d.keptNewer + ' changed since, kept\n' +
          d.consumed + ' used up since (pending payments, sent mail), not restored\n' + d.same + ' unchanged';
        sysOut.textContent = summary;
        if (!d.create && !d.overwrite) { toast('nothing to restore'); return; }
        if (!confirm(summary + '\n\nwrite these now?')) return;
        // a big restore comes back in parts: carry on after the last key until done
        var written = 0;
        var part = function (after) {
          return call('backup-restore', { name: name.trim(), prefix: prefix.trim(), apply: true, after: after || undefined }).then(function (w) {
            written += w.written;
            sysOut.textContent = summary + '\n\nwritten: ' + written + (w.next ? ' (carrying on)' : '');
            if (w.next) return part(w.next);
            toast(written + ' records restored');
          });
        };
        return part('');
      });
    }).catch(function (e) { toast(e.message); });
  });
  var manBtn = $('#manBtn');
  if (manBtn) manBtn.addEventListener('click', function () {
    var body = {
      product: $('#manProduct').value,
      version: $('#manVer').value.trim(),
      url: $('#manUrl').value.trim(),
      hash: $('#manHash').value.trim(),
      notes: $('#manNotes').value.trim()
    };
    if (!body.version) { toast('version required'); return; }
    if (!/^https:\/\//.test(body.url)) { toast('https url required'); return; }
    if (!/^[0-9a-fA-F]{64}$/.test(body.hash)) { toast('sha256 required (64 hex characters)'); return; }
    manBtn.disabled = true;
    call('set-manifest', body).then(function () { toast('manifest saved'); })
      .catch(function (e) { toast(e.message); })
      .then(function () { manBtn.disabled = false; });
  });

  /* ==================== sessions ==================== */
  var sessOut = $('#sessOut'), sessList = $('#sessList'), sessAll = $('#sessAll');
  function loadSessions() {
    return call('sessions').then(function (j) {
      sessOut.innerHTML = (j.rows || []).map(function (r) {
        return '<div class="adm-form-row"><span>' + esc(fmtStamp(r.created)) + ' ' + esc(r.ip) + (r.current ? ' (this tab)' : '') +
          '<br><span class="note">' + esc(r.ua) + '</span></span>' +
          '<button type="button" class="btn ghost" data-sid="' + esc(r.sid) + '">revoke</button></div>';
      }).join('') || '<span class="note">no live sessions</span>';
    }).catch(function (e) { sessOut.textContent = e.message; });
  }
  if (sessList && sessOut) sessList.addEventListener('click', loadSessions);
  if (sessOut) sessOut.addEventListener('click', function (e) {
    var b = e.target.closest('button[data-sid]');
    if (!b) return;
    call('session-revoke', { sid: b.dataset.sid }).then(loadSessions).catch(function (err) { toast(err.message); });
  });
  if (sessAll) sessAll.addEventListener('click', function () {
    if (!confirm('end every session, this tab too?')) return;
    call('session-revoke', { all: true }).then(function (j) {
      lockConsole(j.revoked + ' sessions ended. unlock again.');
    }).catch(function (err) { toast(err.message); });
  });

  /* ==================== resume ==================== */
  try {
    var saved = JSON.parse(sessionStorage.getItem(KEY) || 'null');
    if (saved && saved.session) {
      unlock('', '', saved.session).catch(function () {
        sessionStorage.removeItem(KEY);
      });
    } else if (saved) sessionStorage.removeItem(KEY); // an older copy that held the token
  } catch (e) { /* nothing saved */ }
})();
