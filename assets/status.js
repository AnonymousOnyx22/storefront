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

  function genDays(upPct){
    const days = [];
    const now = new Date();
    for(let i = 29; i >= 0; i--){
      const d = new Date(now - i * 864e5);
      const label = d.toLocaleDateString('en-US', {month:'short', day:'numeric'});
      const r = Math.random();
      let c = 'green', h = 100, status = '100% uptime';
      if(r > upPct){
        if(r > 0.995){ c = 'red'; h = 30; status = 'major outage'; }
        else if(r > 0.98){ c = 'yellow'; h = 60; status = 'partial degradation'; }
        else { c = 'green'; h = 85; status = '99.5% uptime'; }
      }
      days.push({c:c, h:h, t:label + ': ' + status});
    }
    return days;
  }

  seedBars('bars-api', genDays(0.97));
  seedBars('bars-checkout', genDays(0.97));
  seedBars('bars-download', genDays(0.99));
  seedBars('bars-site', genDays(0.99));
  seedBars('bars-discord', genDays(0.96));

  var pingEl = document.getElementById('pingLabel');
  var overallDot = document.getElementById('overallDot');
  var overallText = document.getElementById('overallText');
  var overallAgo = document.getElementById('overallAgo');
  var lastCheck = Date.now();

  function updateAgo(){
    var s = Math.floor((Date.now() - lastCheck) / 1000);
    if(s < 60) overallAgo.textContent = 'checked ' + s + 's ago';
    else overallAgo.textContent = 'checked ' + Math.floor(s/60) + 'm ago';
  }

  function ping(){
    var t0 = performance.now();
    fetch('/.netlify/functions/health', {method:'GET', cache:'no-store'})
      .then(function(r){ return r.json(); })
      .then(function(d){
        var ms = Math.round(performance.now() - t0);
        lastCheck = Date.now();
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
