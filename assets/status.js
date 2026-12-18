(function(){
  function seedBars(id, data){
    const el = document.getElementById(id);
    if(!el) return;
    el.innerHTML = '';
    data.forEach(function(d, i){
      const b = document.createElement('div');
      b.className = 'bar ' + d.c;
      b.style.height = (d.h || 100) + '%';
      b.title = d.t;
      el.appendChild(b);
    });
  }

  // real history: counts from the 15 minute checks (scheduled-uptime.mjs).
  // a day with no checks yet is grey, never a made-up green bar.
  var SERVICES = ['api', 'checkout', 'download', 'site', 'discord'];
  function dayBar(d, k){
    var label = new Date(d.day + 'T12:00:00Z').toLocaleDateString('en-US', {month:'short', day:'numeric'});
    if(!d.n) return {c:'grey', h:100, t:label + ': no data'};
    var pct = (d[k] || 0) / d.n * 100;
    var c = pct >= 99.5 ? 'green' : pct >= 95 ? 'yellow' : 'red';
    var h = pct >= 99.5 ? 100 : pct >= 95 ? 60 : 30;
    return {c:c, h:h, t:label + ': ' + pct.toFixed(1) + '% uptime'};
  }
  function paintHistory(days){
    SERVICES.forEach(function(k){
      seedBars('bars-' + k, days.map(function(d){ return dayBar(d, k); }));
      var n = 0, ok = 0;
      days.forEach(function(d){ if(d.n){ n += d.n; ok += Math.min(d[k] || 0, d.n); } });
      var el = document.getElementById('up-' + k);
      if(el) el.textContent = n ? (ok / n * 100).toFixed(2).replace(/\.?0+$/, '') + '%' : 'no data yet';
      // today's checks decide the label: all passed, some failed, or none passed
      var last = days[days.length - 1];
      var lab = document.getElementById('svc-' + k + '-label');
      var ind = document.getElementById('svc-' + k + '-ind');
      var state = !last || !last.n ? 'none' : (last[k] || 0) === last.n ? 'up' : (last[k] || 0) === 0 ? 'down' : 'degraded';
      var TEXT = {none: 'no data yet', up: 'operational', degraded: 'degraded today', down: 'down today'};
      var CLS = {none: 'offline', up: 'up', degraded: 'degraded', down: 'down'};
      var DOT = {none: 'grey', up: 'green', degraded: 'yellow', down: 'red'};
      if(lab){ lab.textContent = TEXT[state]; lab.className = 'svc-label ' + CLS[state]; }
      if(ind) ind.className = 'ind ' + DOT[state];
    });
  }
  var empty = [];
  for(var i = 29; i >= 0; i--) empty.push({day: new Date(Date.now() - i * 864e5).toISOString().slice(0, 10), n: 0});
  paintHistory(empty);
  fetch('/.netlify/functions/health?history=1', {cache:'no-store'})
    .then(function(r){ if(!r.ok) throw new Error('http ' + r.status); return r.json(); })
    .then(function(j){ if(j && j.days) paintHistory(j.days); })
    .catch(function(){});

  var pingEl = document.getElementById('pingLabel');
  var overallDot = document.getElementById('overallDot');
  var overallText = document.getElementById('overallText');
  var overallAgo = document.getElementById('overallAgo');
  var lastCheck = 0;

  function updateAgo(){
    if(!overallAgo || !lastCheck) return;
    var s = Math.floor((Date.now() - lastCheck) / 1000);
    if(s < 60) overallAgo.textContent = 'checked ' + s + 's ago';
    else overallAgo.textContent = 'checked ' + Math.floor(s/60) + 'm ago';
  }

  function ping(){
    if(!pingEl || !overallDot || !overallText) return;
    var t0 = performance.now();
    fetch('/.netlify/functions/health', {method:'GET', cache:'no-store'})
      .then(function(r){ return r.json(); })
      .then(function(d){
        if(!d || typeof d !== 'object') throw new Error('bad answer');
        if(d.error === 'rate_limited') return;
        var ms = Math.round(performance.now() - t0);
        lastCheck = Date.now();
        updateAgo();
        if(d.status === 'ok'){
          pingEl.textContent = 'live -- ' + ms + 'ms response';
          overallDot.className = 'dot green';
          overallText.textContent = 'all systems operational';
        } else {
          pingEl.textContent = 'degraded -- ' + ms + 'ms';
          overallDot.className = 'dot yellow';
          overallText.textContent = 'partial degradation';
        }
      })
      .catch(function(){
        pingEl.textContent = 'unreachable';
        overallDot.className = 'dot red';
        overallText.textContent = 'service disruption';
      });
  }

  ping();
  setInterval(ping, 300000);
  setInterval(updateAgo, 10000);
})();
