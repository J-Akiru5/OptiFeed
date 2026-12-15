/*
  PakaonAI offline control dashboard (Plan A, issue #1052).
  Compiled into the firmware image and served from flash at / (offline
  hotspot) and /control. All CSS and JS are inline: nothing is loaded from the
  internet, and no LittleFS/SPIFFS asset upload is ever required (so the saved
  queue/log in LittleFS is never erased by a filesystem upload).
*/
#pragma once

static const char OFFLINE_DASHBOARD_HTML[] PROGMEM = R"PKAIHTML(<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0A3D62">
<title>PakaonAI offline control</title>
<style>
:root{--navy:#0A3D62;--orange:#E8722C;--ink:#1B2430;--muted:#5A6775;--line:#D8E0E8;--bg:#F1F5F9;--card:#fff;--ok:#14532D;--err:#8A1C1C}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--ink);line-height:1.45}
header.brand{background:var(--navy);color:#fff;padding:14px 18px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.mark{width:34px;height:34px;flex:none}
.word{font-weight:800;font-size:1.25rem;letter-spacing:-.02em;color:#fff}
.word .ai{color:#FF9A5A}
.mode{margin-left:auto;font-size:.78rem;background:rgba(255,255,255,.15);padding:4px 9px;border-radius:999px}
main{max-width:820px;margin:0 auto;padding:14px 14px 30px;display:grid;gap:14px}
.grid{display:grid;grid-template-columns:1fr;gap:14px}
@media(min-width:720px){.grid.two{grid-template-columns:1fr 1fr}}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px;box-shadow:0 2px 10px rgba(10,61,98,.06)}
h1{font-size:1.15rem;margin:0 0 8px;color:var(--navy)}
h2{font-size:1rem;margin:0 0 10px;color:var(--navy)}
label{display:block;font-weight:600;margin:12px 0 5px;font-size:.9rem}
input[type=text],input[type=number],input[type=password],textarea{width:100%;padding:11px;border:1px solid var(--line);border-radius:10px;font-size:1rem;background:#fff;color:inherit;font-family:inherit}
textarea{min-height:62px;resize:vertical}
input:focus,textarea:focus,button:focus-visible{outline:3px solid rgba(232,114,44,.55);outline-offset:2px}
button{font:inherit}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:11px 16px;border:0;border-radius:10px;background:var(--navy);color:#fff;font-size:.98rem;font-weight:700;cursor:pointer}
.btn.wide{width:100%}
.btn.orange{background:var(--orange)}
.btn.stop{background:#B42318}
.btn.secondary{background:#fff;color:var(--navy);border:1px solid var(--line)}
.btn:disabled{opacity:.55;cursor:wait}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:end}
.row>*{flex:1;min-width:130px}
.row .btn{flex:none;min-width:auto}
.note{font-size:.82rem;color:var(--muted);margin:6px 0 0}
.msg{font-size:.88rem;margin:10px 0 0;padding:9px 11px;border-radius:9px;display:none}
.msg.show{display:block}
.msg.ok{background:#E8F5EC;border:1px solid #B7E0C4;color:var(--ok)}
.msg.err{background:#FDECEC;border:1px solid #F5B5B5;color:var(--err)}
dl.facts{display:grid;grid-template-columns:auto 1fr;gap:6px 12px;margin:0;font-size:.92rem}
dt{color:var(--muted)}
dd{margin:0;font-weight:600;word-break:break-word}
.badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:.75rem;font-weight:700;background:#E6ECF2;color:var(--navy)}
.badge.warn{background:#FFF1E6;color:#9A4A13}
.badge.ok{background:#E8F5EC;color:var(--ok)}
.progress{height:8px;background:#E6ECF2;border-radius:999px;overflow:hidden;margin-top:10px}
.progress i{display:block;height:100%;width:0;background:var(--orange);transition:width .25s linear}
.hist{list-style:none;margin:0;padding:0;display:grid;gap:8px;max-height:340px;overflow:auto}
.hist li{border:1px solid var(--line);border-radius:10px;padding:9px 11px;font-size:.86rem;background:#fff}
.hist .t{font-weight:700}
.hist .m{color:var(--muted);font-size:.78rem;word-break:break-word}
.authbar{display:flex;gap:8px;flex-wrap:wrap;align-items:end}
.authbar label{flex:1;min-width:190px;margin:0}
#keystatus{font-size:.8rem;color:var(--muted);margin-top:8px}
footer{max-width:820px;margin:0 auto;padding:0 14px 28px;color:var(--muted);font-size:.8rem}
@media(prefers-color-scheme:dark){:root{--ink:#E8EEF4;--muted:#A7B4C2;--line:#2A3A4A;--bg:#0D1B26;--card:#132635}
input,textarea,.btn.secondary,.hist li{background:#0F2231}
.progress{background:#1A2C3C}
.badge{background:#1A2C3C;color:#CFE2F3}}
</style></head><body>
<header class="brand">
<svg class="mark" viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="32" fill="#0A3D62"/><path d="M9 22l13 10-13 10z" fill="#fff"/><ellipse cx="37" cy="32" rx="17" ry="11" fill="#fff"/><circle cx="46" cy="28" r="2.2" fill="#0A3D62"/><circle cx="57" cy="20" r="2.4" fill="#E8722C"/><circle cx="60" cy="28" r="2.8" fill="#E8722C"/><circle cx="57" cy="36" r="2.2" fill="#E8722C"/></svg>
<span class="word">Pakaon<span class="ai">AI</span></span>
<span class="mode">Offline control</span>
</header>
<main>
<div class="card">
<div class="authbar">
<div><label for="key">Device key</label><input id="key" type="password" autocomplete="off" placeholder="Key from the serial log or setup page"></div>
<button class="btn secondary" id="savekey" type="button">Save key</button>
</div>
<div id="keystatus">No key saved. Status and history are read-only without it.</div>
<p class="note">The key is printed on the serial log at boot and shown on the device setup page. It never leaves this device's browser storage.</p>
</div>

<div class="grid two">
<div class="card">
<h2>Feeder status</h2>
<div class="row" style="justify-content:space-between;align-items:center"><strong id="st-feeder">-</strong><span class="badge" id="st-badge">connecting…</span></div>
<div class="progress"><i id="st-progress"></i></div>
<dl class="facts" style="margin-top:12px">
<dt>Hopper</dt><dd id="st-hopper">-</dd>
<dt>Clock</dt><dd id="st-clock">-</dd>
<dt>Daily feed</dt><dd id="st-daily">-</dd>
<dt>Schedule</dt><dd id="st-schedule">-</dd>
<dt>Firmware</dt><dd id="st-fw">-</dd>
</dl>
</div>

<div class="card">
<h2>Feed now</h2>
<label for="grams">Grams (1–1000)</label>
<input id="grams" type="number" min="1" max="1000" step="1" value="150" inputmode="decimal">
<button class="btn orange wide" id="feedbtn" type="button" style="margin-top:12px">Feed now</button>
<div class="msg" id="feedmsg"></div>
<h2 style="margin-top:18px">Stop motor</h2>
<button class="btn stop wide" id="stopbtn" type="button">STOP</button>
<div class="msg" id="stopmsg"></div>
<h2 style="margin-top:18px">Clock</h2>
<button class="btn secondary wide" id="timebtn" type="button">Set clock from this device</button>
<div class="msg" id="timemsg"></div>
</div>
</div>

<div class="card">
<h2>Schedule</h2>
<div class="grid two">
<div><label for="sched-times">Feeding times (HH:MM, comma separated)</label><input id="sched-times" type="text" placeholder="06:00, 19:00"></div>
<div><label for="sched-grams">Grams per feeding (1–1000)</label><input id="sched-grams" type="number" min="1" max="1000" step="1" value="150"></div>
</div>
<div class="grid two">
<div><label for="sched-sampling">Sampling days (YYYY-MM-DD, comma separated)</label><textarea id="sched-sampling" placeholder="2026-12-18, 2026-12-19"></textarea><p class="note">No feeding at all on these farm-local dates.</p></div>
<div><label for="sched-capacity">Hopper capacity in grams (optional)</label><input id="sched-capacity" type="number" min="1" max="50000" step="1" placeholder="not set"><p class="note">Daily limit = configured daily cap (0 = unlimited) or hopper capacity if lower.</p></div>
</div>
<label style="display:flex;align-items:center;gap:8px"><input id="sched-paused" type="checkbox" style="width:auto"> Pause scheduled feeding</label>
<div class="row" style="margin-top:12px"><button class="btn" id="schedsave" type="button">Save schedule</button><button class="btn secondary" id="schedload" type="button">Reload</button></div>
<div class="msg" id="schedmsg"></div>
<p class="note">Scheduled feeding pauses automatically when the clock is not set. Times are farm-local (UTC offset shown below).</p>
</div>

<div class="card">
<h2>Feeding history</h2>
<div class="row" style="justify-content:space-between;align-items:center"><span class="note" id="histcount" style="margin:0">-</span><button class="btn secondary" id="histreload" type="button" style="padding:7px 12px;font-size:.86rem">Refresh</button></div>
<ul class="hist" id="history" style="margin-top:10px"></ul>
</div>
</main>
<footer>PakaonAI offline control · <code>http://192.168.4.1</code> · <span id="foot-fw">firmware</span></footer>
<script>
(function(){
var KEY='pakaonai_offline_key';
var $=function(id){return document.getElementById(id);};
var keyInput=$('key'),keyStatus=$('keystatus'),key=localStorage.getItem(KEY)||'';
function setKeyStatus(){keyStatus.textContent=key?('Key saved ('+key.slice(0,4)+'...)'):'No key saved. Status and history are read-only without it.';}
keyInput.value=key;setKeyStatus();
$('savekey').addEventListener('click',function(){key=keyInput.value.trim();if(key){localStorage.setItem(KEY,key);}else{localStorage.removeItem(KEY);}setKeyStatus();show('feedmsg','Key saved.','ok',false);});
function show(id,text,kind,persist){var el=$(id);el.textContent=text;el.className='msg show '+(kind||'ok');if(!persist)setTimeout(function(){if(el.textContent===text)el.className='msg '+(kind||'ok');},6000);}
function esc(v){return String(v==null?'':v).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function rid(){if(window.crypto&&crypto.randomUUID){return crypto.randomUUID();}return Date.now().toString(36)+'-'+Math.random().toString(36).slice(2)+'-'+Math.random().toString(36).slice(2);}
function api(method,path,body,needKey,timeoutMs){
  var headers={};if(body!==undefined)headers['Content-Type']='application/json';
  if(needKey){if(!key){return Promise.reject({message:'Enter the device key first.',reason:'missing_key'});}headers['X-Device-Key']=key;}
  var ctl=window.AbortController?new AbortController():null;var timer=setTimeout(function(){if(ctl)ctl.abort();},timeoutMs||5000);
  return fetch(path,{method:method,headers:headers,body:body!==undefined?JSON.stringify(body):undefined,cache:'no-store',signal:ctl?ctl.signal:undefined})
    .then(function(r){return r.text().then(function(t){var j;try{j=t?JSON.parse(t):{};}catch(e){j={ok:false,error:t||'Invalid response'};}if(!r.ok){j.httpStatus=r.status;return Promise.reject(j);}return j;});})
    .catch(function(e){clearTimeout(timer);if(e&&e.name==='AbortError')throw{message:'Feeder did not answer in time.',reason:'timeout'};throw e;})
    .then(function(j){clearTimeout(timer);return j;});
}
function fmtTime(sec){if(!sec)return '—';var d=new Date(sec*1000);return isNaN(d.getTime())?String(sec):d.toLocaleString();}
function badge(el,text,kind){el.textContent=text;el.className='badge'+(kind?' '+kind:'');}
function renderStatus(j){
  if(!j||!j.ok){throw {message:'Bad request'};}
  var f=j.feeder||{},h=j.hopper||{},c=j.clock||{},l=j.limits||{},s=j.schedule||{};
  $('st-fw').textContent=j.firmware_version||'—';
  $('foot-fw').textContent='firmware '+(j.firmware_version||'');
  if(f.active){
    $('st-feeder').textContent='Feeding '+Number(f.grams||0)+' g ('+(f.source||'')+')';
    badge($('st-badge'),'feeding','warn');
    var pct=f.duration_ms>0?Math.min(100,Math.max(0,(f.elapsed_ms/f.duration_ms)*100)):0;
    $('st-progress').style.width=pct.toFixed(1)+'%';
    $('feedbtn').disabled=true;$('stopbtn').disabled=false;
  }else{
    var st=f.state||'idle';
    $('st-feeder').textContent=st==='safe_mode'?'Safe mode — relay locked off':'Idle';
    badge($('st-badge'),st==='safe_mode'?'safe mode':'connected',st==='safe_mode'?'warn':'ok');
    $('st-progress').style.width='0%';
    $('feedbtn').disabled=false;$('stopbtn').disabled=false;
  }
  if(h.valid){$('st-hopper').textContent=Number(h.level_percent).toFixed(0)+'%'+(h.level_cm!=null?' ('+Number(h.level_cm).toFixed(1)+' cm)':'');}
  else{$('st-hopper').textContent='unknown (sensor reading unavailable)';}
  if(c.valid){$('st-clock').textContent='UTC '+(c.utc||'')+(c.farm_local?' · local '+c.farm_local:'');}
  else{$('st-clock').textContent='not set — scheduled feeding paused';}
  var dailyLimit=Number(l.effective_daily_limit_g||l.daily_limit_g||0);
  $('st-daily').textContent=(l.daily_unlimited||dailyLimit<=0)?Number(l.daily_grams_dispensed||0).toFixed(0)+' g used (unlimited)':Number(l.daily_grams_dispensed||0).toFixed(0)+' / '+dailyLimit.toFixed(0)+' g used ('+Number(l.daily_remaining_g||0).toFixed(0)+' g left)';
  var stxt=(s.paused?'paused':'active');
  if(s.sampling_today)stxt+=' · sampling day (no feeding)';
  if(s.paused_clock_not_set||!c.valid)stxt+=' · clock not set';
  $('st-schedule').textContent=stxt+(s.override?' · local schedule':'');
}
function refreshStatus(){
  return api('GET','/api/status',undefined,false,2500).then(function(j){renderStatus(j);return j;}).catch(function(e){
    badge($('st-badge'),'not connected','warn');$('st-feeder').textContent='Not connected to feeder';
    if(e&&e.message)show('feedmsg',e.message,'err');
    throw e;
  });
}
function loadSchedule(){
  return api('GET','/api/schedule',undefined,false,4000).then(function(j){
    var s=j.schedule||{};
    $('sched-times').value=(s.times||[]).join(', ');
    $('sched-grams').value=s.grams_per_feeding||150;
    $('sched-paused').checked=!!s.paused;
    $('sched-sampling').value=(s.sampling_days||[]).join(', ');
    $('sched-capacity').value=(s.hopper_capacity_g&&s.hopper_capacity_g>0)?s.hopper_capacity_g:'';
    if(s.source){show('schedmsg','Loaded ('+s.source+(s.clock_set?'':' · clock not set — schedule paused')+').','ok');}
    return j;
  }).catch(function(e){show('schedmsg',(e&&(e.reason||e.message))||'Could not load schedule.','err',true);});
}
function parseTimes(text){
  var parts=text.split(',').map(function(x){return x.trim();}).filter(function(x){return x.length>0;});
  return parts;
}
function parseDays(text){
  return text.split(/[\s,]+/).map(function(x){return x.trim();}).filter(function(x){return x.length>0;});
}
function saveSchedule(){
  var times=parseTimes($('sched-times').value);
  var body={times:times,grams_per_feeding:Number($('sched-grams').value),paused:$('sched-paused').checked,sampling_days:parseDays($('sched-sampling').value)};
  if(!times.length&&!body.paused){show('schedmsg','Enter at least one feeding time or pause the schedule.','err',true);return;}
  var cap=$('sched-capacity').value.trim();
  body.hopper_capacity_g=cap===''?null:Number(cap);
  var btn=$('schedsave');btn.disabled=true;
  api('PUT','/api/schedule',body,true,5000).then(function(j){
    var s=j.schedule||{};
    $('sched-times').value=(s.times||[]).join(', ');
    $('sched-grams').value=s.grams_per_feeding||body.grams_per_feeding;
    $('sched-paused').checked=!!s.paused;
    $('sched-sampling').value=(s.sampling_days||[]).join(', ');
    $('sched-capacity').value=(s.hopper_capacity_g&&s.hopper_capacity_g>0)?s.hopper_capacity_g:'';
    show('schedmsg','Schedule saved.','ok',true);refreshStatus().catch(function(){});
  }).catch(function(e){show('schedmsg','Save failed: '+(e.reason||e.error||e.message||'error'),'err',true);})
    .then(function(){btn.disabled=false;});
}
function loadHistory(){
  return api('GET','/api/history',undefined,false,5000).then(function(j){
    var list=$('history');list.innerHTML='';
    var entries=j.entries||[];$('histcount').textContent=entries.length+' entr'+(entries.length===1?'y':'ies');
    if(!entries.length){list.innerHTML='<li class="m">No feeding records yet.</li>';return;}
    entries.forEach(function(e){
      var li=document.createElement('li');
      var when=e.timestamp&&e.timestamp!=='unknown'?e.timestamp:fmtTime(e.epoch);
      var bits=[Number(e.grams||0).toFixed(0)+' g',e.source||'unknown',(e.duration_ms||0)+' ms'];
      if(e.stopped)bits.push('stopped');
      if(e.overrun)bits.push('overrun');
      li.innerHTML='<div class="t">'+esc(when)+'</div><div class="m">'+esc(bits.join(' · '))+(e.request_id?' · id '+esc(e.request_id):'')+'</div>';
      list.appendChild(li);
    });
  }).catch(function(e){$('histcount').textContent='History unavailable';});
}
$('feedbtn').addEventListener('click',function(){
  var g=Number($('grams').value);if(!isFinite(g)||g<=0){show('feedmsg','Enter grams greater than 0.','err');return;}
  var btn=this;btn.disabled=true;
  api('POST','/api/feed',{grams:g,request_id:rid()},true,5000).then(function(j){
    if(j.duplicate){show('feedmsg','Request '+((j.request_id||'').slice(0,8))+'… was already processed — not feeding twice.','ok');}
    else if(j.accepted===false){show('feedmsg','Not started: '+(j.reason||'refused'),'err');}
    else{show('feedmsg','Accepted: '+Number(j.grams||g).toFixed(0)+' g (~'+(j.duration_ms||0)+' ms). Watch the status above for completion.','ok');}
    refreshStatus().catch(function(){});setTimeout(loadHistory,1200);
  }).catch(function(e){show('feedmsg','Feed rejected: '+(e.reason||e.error||e.message||'error'),'err');refreshStatus().catch(function(){});})
    .then(function(){btn.disabled=false;});
});
$('stopbtn').addEventListener('click',function(){
  var btn=this;btn.disabled=true;
  api('POST','/api/stop',{},true,3000).then(function(j){
    show('stopmsg',j.stopped?'Motor stopped.':'Motor was not running.','ok');refreshStatus().catch(function(){});setTimeout(loadHistory,400);
  }).catch(function(e){show('stopmsg','Stop failed: '+(e.reason||e.error||e.message||'error'),'err');})
    .then(function(){btn.disabled=false;});
});
$('timebtn').addEventListener('click',function(){
  var btn=this;btn.disabled=true;
  api('POST','/api/time',{time:new Date().toISOString()},true,4000).then(function(){
    show('timemsg','Feeder clock set from this device.','ok');refreshStatus().catch(function(){});
  }).catch(function(e){show('timemsg','Clock not set: '+(e.reason||e.error||e.message||'error'),'err');})
    .then(function(){btn.disabled=false;});
});
$('schedsave').addEventListener('click',saveSchedule);
$('schedload').addEventListener('click',loadSchedule);
$('histreload').addEventListener('click',loadHistory);
refreshStatus().catch(function(){});
loadSchedule();loadHistory();
setInterval(function(){if(!document.hidden)refreshStatus().catch(function(){});},2000);
setInterval(function(){if(!document.hidden)loadHistory();},15000);
})();
</script></body></html>)PKAIHTML";
