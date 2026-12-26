#!/usr/bin/env node
/* Qvadis manager - backend local del videoportero (fase 1).
   - Sirve la UI estatica (www/).
   - /api/brightness?v=<0..100>: brillo REAL del panel via PWM en GPIO7 (pigs/pigpiod).
     El backlight es activo-bajo con PWM invertido: duty 0 = brillo maximo.
   Sin dependencias externas: solo Node estandar + el binario 'pigs' (paquete pigpio).
*/
'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { AsyncLocalStorage } = require('async_hooks');
const { execFile, execFileSync, spawn } = require('child_process');
const crypto = require('crypto');
const createHA = require('./ha-mqtt');
// Node 20 da por perdido cada intento de conexion (IPv6/IPv4) a los 250 ms: desde la WiFi de la placa el apreton de manos con
// servidores como open-meteo tarda mas y TODO fetch fallaba con ETIMEDOUT (buscador de ubicacion del tiempo, push FCM, DDNS...).
try { require('net').setDefaultAutoSelectFamilyAttemptTimeout(3000); } catch (e) {}

// Robustez: un error inesperado (excepción o promesa rechazada) NO debe tirar el videoportero.
// Se registra y el proceso sigue en pie (el panel, la puerta y las llamadas siguen funcionando).
process.on('uncaughtException', (e) => { try { console.error('uncaughtException:', e && e.stack || e); } catch (_) {} });
process.on('unhandledRejection', (e) => { try { console.error('unhandledRejection:', e && e.stack || e); } catch (_) {} });

const ROOT = path.join(__dirname, 'www');
// Tarjetas de audio por PUERTO USB FISICO (estable entre reinicios), no por numero de card:
// la enumeracion puede invertir card0/card1 e intercambiar home<->street. HOME=1-1.2, STREET=1-1.3.
function cardOnPort(port) {
  try {
    for (const d of fs.readdirSync('/sys/class/sound')) {
      if (!/^card\d+$/.test(d)) continue;
      let p = ''; try { p = fs.realpathSync('/sys/class/sound/' + d + '/device'); } catch (e) { continue; }
      if (p.indexOf('/' + port + '/') >= 0) return d.slice(4);
    }
  } catch (e) {}
  return null;
}
const HOME_CARD = cardOnPort('1-1.2') || '0';   // pantalla (micro/altavoz del panel)
const STREET_CARD = cardOnPort('1-1.3') || '1'; // calle
const SNAP_DIR = '/var/lib/qvadis/snaps';
try { fs.mkdirSync(SNAP_DIR, { recursive: true }); } catch (e) {}
// Captura 1 fotograma de la camara configurada (MJPEG/HTTP o RTSP) con ffmpeg.
let snapBusy = false;   // una captura a la vez: cada una lanza un ffmpeg (hasta 12 s) y la pulsacion repetida o un movil insistente saturaria la placa
function snapCamera(cb) {
  if (!CFG.camera || !CFG.camera.enabled || !CFG.camera.url) return cb(null);
  if (snapBusy) return cb(null);
  snapBusy = true;
  const name = Date.now() + '.jpg';
  const out = path.join(SNAP_DIR, name);
  const url = CFG.camera.url;
  const args = ['-y', '-nostdin'];
  if (/^rtsp:/i.test(url)) args.push('-rtsp_transport', 'tcp');
  args.push('-i', url, '-frames:v', '1', '-q:v', '4', '-f', 'image2', out);
  execFile('ffmpeg', args, { timeout: 12000 }, (e) => {
    snapBusy = false;
    if (e || !fs.existsSync(out)) return cb(null);
    pruneRetention();
    cb(name);
  });
}
const PORT = 8080;
const BL_GPIO = 7; // GPIO_LCD (backlight), activo-bajo
const PIR_GPIO = 9; // GPIO_PIR (sensor presencia)

// --- Config persistente ---
const CONFIG_FILE = '/var/lib/qvadis/config.json';
const CALLS_FILE = '/var/lib/qvadis/calls.json';
const CFG = {
  weather: { name: 'Palma', lat: 39.5696, lon: 2.6502 },
  camera: { enabled: false, url: '', type: 'mjpeg' },
  volume: 80,
  micvolume: 85,
  ring: { tone: 'r_Ding_dong', volume: 85 },
  audio: { spkHome: 80, spkStreet: 70, micHome: 90, micStreet: 90 },
  doors: { front: { name: 'Puerta principal' }, aux: { enabled: true, name: 'Puerta auxiliar' } },
  dnd: { enabled: false, sched: false, from: '23:00', to: '08:00' },
  pin: '1234',
  screen: { off_after: 60, proximity: true, brightness: 100, orientation: 'vertical' },   // vertical (480x800 girado) | horizontal (800x480 nativo)
  ota: { enabled: true },
  mobiles: [],
  mqtt: { enabled: false, host: '', port: 1883, user: '', pass: '', door: false, id: '' },   // Home Assistant
  remote: { domain: '', provider: 'none', host: '', token: '', url: '' },
};
try { Object.assign(CFG, JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))); } catch (e) {}
// Escritura ATÓMICA (tmp + fsync + rename): evita que un corte de corriente a mitad de escritura
// deje el fichero corrupto. El rename es atómico en el mismo sistema de ficheros, así que al arrancar
// siempre se lee el fichero completo anterior o el nuevo, nunca uno truncado (si no, se perderían
// todos los ajustes: móviles emparejados, PIN, cámara, audio, DDNS…).
function atomicWrite(file, data, mode) {
  const tmp = file + '.tmp';
  const fd = fs.openSync(tmp, 'w', mode || 0o644);
  try { if (mode) fs.fchmodSync(fd, mode); fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}
const saveCtx = new AsyncLocalStorage();   // por peticion: si falla un guardado, SU respuesta lo dice
let HA = null;   // se crea mas abajo; los guardados le avisan para que publique los cambios
function saveConfig() { try { atomicWrite(CONFIG_FILE, JSON.stringify(CFG, null, 2), 0o600); if (HA) HA.sync(); return true; } catch (e) { console.error('saveConfig', e.message); const st = saveCtx.getStore(); if (st) st.failed = true; return false; } }
// Recarga config.json en caliente (SIGUSR1, ExecReload del unit) y reaplica lo que no se lee ya
// en vivo de CFG en cada peticion: volumen/mic (amixer), brillo (backlight), moviles (pjsip) y AEC.
// No toca puertas/llamadas en curso. Se añadio porque 'systemctl reload qvadis-manager' esta en
// sudoers desde el principio pero el unit no tenia ExecReload: el reload fallaba sin hacer nada.
function reloadConfig() {
  try { Object.assign(CFG, JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))); } catch (e) { console.error('reloadConfig', e.message); return; }
  console.log('config recargada (SIGUSR1)');
  curBrightness = (CFG.screen && CFG.screen.brightness) || 100;
  if (screenOn) setBrightness(curBrightness);
  execFile('amixer', ['-c', HOME_CARD, 'sset', 'PCM', (CFG.volume || 80) + '%', 'unmute'], () => {});
  execFile('amixer', ['-c', HOME_CARD, 'sset', 'Mic', (CFG.micvolume || 85) + '%', 'cap'], () => {});
  applyVolumes();
  writeMobilesConfig();
  HA.apply();
  execFile('sh', ['/opt/qvadis-ui/audio-aec-up.sh'], { env: audioEnv() }, (e) => { if (e) console.error('aec-up (reload)', e.message); });
}

// --- Helpers de sistema ---
function ast(cmd) { return new Promise((res) => { execFile('/usr/sbin/asterisk', ['-rx', cmd], { timeout: 4000 }, (e, out) => res(out || '')); }); }
// --- Moviles SIP dinamicos (emparejamiento desde la UI) ---
const MOBILES_PJSIP = '/var/lib/qvadis/pjsip_mobiles.conf';
const MOBILES_GLOBALS = '/var/lib/qvadis/globals.conf';
function genSecret() { return crypto.randomBytes(12).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 14); }
function nextMobileExt() { let n = 1001; const used = new Set((CFG.mobiles || []).map((x) => +x.ext)); while (used.has(n)) n++; return String(n); }
// Con movil conectado por el dominio, el SIP debe anunciar la direccion publica (no la de la LAN): si no, la app abre
// una conexion TLS nueva para contestar a cada OPTIONS. La IP es dinamica: se sigue la resolucion del dominio.
let sipNat = null;
function sipNatBlock() {
  if (sipNat === null) { // al arrancar se conserva lo ya escrito: sin cambios no hay que reiniciar Asterisk
    const old = String(readFileSafe(MOBILES_PJSIP) || ''), i = old.indexOf('\n[transport-tls](+)');
    sipNat = i < 0 ? '' : old.slice(i);
  }
  return sipNat;
}
function privateIp(ip) { return /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip); }
function setSipNat(block) {
  if (block === sipNatBlock()) return;
  sipNat = block;
  console.log('SIP: direccion publica actualizada -> reinicio de Asterisk');
  writeMobilesConfig();
  ast('core restart when convenient'); // los transportes no se recargan en caliente
}
function updateSipNat() {
  const domain = (CFG.remote && CFG.remote.domain) || '';
  if (!domain || !(CFG.mobiles || []).length) return setSipNat('');
  require('dns').lookup(domain, { family: 4 }, (err, ip) => {
    const lans = [].concat(...Object.values(require('os').networkInterfaces())).filter((a) => a && a.family === 'IPv4' && !a.internal);
    if (err || !lans.length) return;   // sin red o sin DNS: se deja como estaba
    if (privateIp(ip)) return setSipNat('');
    setSipNat('\n[transport-tls](+)\nlocal_net=127.0.0.0/8\n' + lans.map((a) => 'local_net=' + a.address + '/' + a.netmask + '\n').join('') +
      'external_signaling_address=' + ip + '\nexternal_signaling_port=5061\n');
  });
}
function writeMobilesConfig() {
  const m = CFG.mobiles || [];
  let pj = '; Qvadis - moviles dinamicos (generado por el manager; NO editar a mano)\n';
  m.forEach((x) => {
    pj += `\n[${x.ext}]\ntype=endpoint\ncontext=qvadis\ndisallow=all\nallow=ulaw,alaw\nauth=${x.ext}\naors=${x.ext}\nrtp_symmetric=yes\nforce_rport=yes\nrewrite_contact=yes\ndirect_media=no\nmedia_encryption=sdes\nmedia_encryption_optimistic=yes\n`;
    pj += `[${x.ext}]\ntype=auth\nauth_type=userpass\nusername=${x.ext}\npassword=${x.secret}\n`;
    pj += `[${x.ext}]\ntype=aor\nmax_contacts=1\nremove_existing=yes\nremove_unavailable=yes\nqualify_frequency=30\n`;
  });
  pj += sipNatBlock();
  const ring = ['PJSIP/1000'].concat(m.map((x) => 'PJSIP/' + x.ext)).join('&');
  try { atomicWrite(MOBILES_PJSIP, pj); } catch (e) { console.error('mobiles pjsip', e.message); }
  try { atomicWrite(MOBILES_GLOBALS, 'QV_RING=' + ring + '\n'); } catch (e) {}
  ast('pjsip reload'); ast('dialplan reload');
}
// Acceso remoto (listener HTTPS): SOLO estos endpoints, y con token de un móvil emparejado.
const REMOTE_PATHS = ['/api/health', '/api/door/open', '/api/camera/stream.mjpg', '/api/camera/frame.jpg', '/api/snap', '/api/calls', '/api/calls/ack', '/api/device', '/api/cert', '/api/mobiles/fcm', '/api/mobiles/unpair',
  // ajustes del portero manejables desde la app (con token de móvil): volúmenes, timbre, no molestar
  '/api/audio', '/api/audio/set', '/api/ringtone', '/api/ringtone/set', '/api/dnd', '/api/dnd/set',
  // puerta auxiliar, hacer foto y actualizar la pantalla
  '/api/doors', '/api/camera/snapshot', '/api/ota/check', '/api/ota/update'];
let CERT_FP = '';
try { CERT_FP = new crypto.X509Certificate(fs.readFileSync('/var/lib/qvadis/certs/qvadis.crt')).fingerprint256; } catch (e) {}
// Comparacion en tiempo constante (sobre el hash, asi no depende de la longitud ni del contenido)
function tokEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ha = crypto.createHash('sha256').update(a).digest(), hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function validToken(t) { return !!t && (CFG.mobiles || []).some((m) => tokEq(m.token, t)); }
// Token del móvil: en el listener remoto SOLO por cabecera Authorization (no en la URL, que acaba
// en logs/proxies/cachés). En el listener local (127.0.0.1, kiosco) se acepta también ?token=.
function reqToken(u, req, remote) {
  const h = String(req.headers['authorization'] || '');
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (m) return m[1].trim();
  return remote ? '' : (u.searchParams.get('token') || '');
}
// Endpoints remotos que cambian estado: solo POST (un GET se dispara con un simple enlace).
const REMOTE_POST_ONLY = ['/api/door/open', '/api/audio/set', '/api/ringtone/set', '/api/dnd/set', '/api/calls/ack', '/api/mobiles/fcm', '/api/mobiles/unpair', '/api/camera/snapshot', '/api/ota/update'];
function remoteOk(u, req) {
  if (!REMOTE_PATHS.includes(u.pathname)) return false;
  if (REMOTE_POST_ONLY.includes(u.pathname) && req.method !== 'POST') return false;
  if (u.pathname === '/api/health') return true;
  return validToken(reqToken(u, req, true));
}
// --- Push FCM (avisar a la app cuando suena el timbre, con el móvil dormido/fuera) ---
// La cuenta de servicio de Firebase se coloca en este fichero (no se teclea; la aporta el admin).
const FCM_SA_FILE = '/var/lib/qvadis/fcm-service-account.json';
let fcmSA = null; try { fcmSA = JSON.parse(fs.readFileSync(FCM_SA_FILE, 'utf8')); } catch (e) {}
let fcmTok = { token: '', exp: 0 };
function b64url(obj) { return Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj)).toString('base64url'); }
function fcmAccessToken() {
  if (!fcmSA) return Promise.resolve('');
  if (fcmTok.token && Date.now() < fcmTok.exp - 60000) return Promise.resolve(fcmTok.token);
  const now = Math.floor(Date.now() / 1000);
  const jwtUnsigned = b64url({ alg: 'RS256', typ: 'JWT' }) + '.' + b64url({ iss: fcmSA.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
  let sig; try { sig = crypto.createSign('RSA-SHA256').update(jwtUnsigned).sign(fcmSA.private_key, 'base64url'); } catch (e) { return Promise.resolve(''); }
  const jwt = jwtUnsigned + '.' + sig;
  return fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=' + jwt })
    .then((r) => r.json()).then((j) => { if (j.access_token) { fcmTok = { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 }; return j.access_token; } return ''; }).catch(() => '');
}
function sendPush(title, body, data, ttl) {
  if (!fcmSA) return;
  const tokens = (CFG.mobiles || []).map((m) => m.fcm).filter(Boolean);
  if (!tokens.length) return;
  fcmAccessToken().then((at) => {
    if (!at) return;
    tokens.forEach((tk) => {
      // Data-only (sin 'notification'): así onMessageReceived SIEMPRE se ejecuta aunque la app
      // esté en segundo plano o cerrada, y puede despertar el SIP y pintar la llamada. Alta prioridad.
      const msg = { message: { token: tk, data: Object.assign({ title: String(title), body: String(body) }, data || {}), android: { priority: 'high', ttl: ttl || '30s' } } };
      fetch('https://fcm.googleapis.com/v1/projects/' + fcmSA.project_id + '/messages:send', { method: 'POST', headers: { Authorization: 'Bearer ' + at, 'Content-Type': 'application/json' }, body: JSON.stringify(msg) })
        .then((r) => { if (r.status === 401) fcmTok = { token: '', exp: 0 }; }).catch(() => {});   // token de acceso caducado/revocado: renovar en el siguiente envio
    });
  });
}
function readFileSafe(p) { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return ''; } }
function lanIP() { const ifs = os.networkInterfaces(); for (const k in ifs) { for (const a of ifs[k]) { if (a.family === 'IPv4' && !a.internal) return a.address; } } return '127.0.0.1'; }
function wifiInfo() {
  return new Promise((res) => {
    execFile('iw', ['dev', 'wlan0', 'link'], { timeout: 3000 }, (e, out) => {
      let ssid = '', signal = null;
      (out || '').split('\n').forEach((l) => {
        l = l.trim();
        if (l.startsWith('SSID:')) ssid = l.slice(5).trim();
        else if (l.startsWith('signal:')) signal = parseInt(l.slice(7));
      });
      res({ ssid, signal });
    });
  });
}
// Registro de llamadas (persistente, ultimas 40)
let CALLS = [];
let OTA_LAST = null; // cache del ultimo check OTA {ts, local, remote, available}
let REMOTE = { publicIp: '', lastUpdate: 0, status: 'sin configurar' };
function getPublicIp() {
  // Varios servicios con fallback (algunos los bloquea la red local); UA tipo curl para IP en texto plano.
  const svcs = ['https://ifconfig.me/ip', 'https://ident.me', 'https://api.ipify.org', 'https://icanhazip.com', 'https://checkip.amazonaws.com'];
  const tryOne = (i) => {
    if (i >= svcs.length) return Promise.resolve('');
    const ac = new AbortController(); const to = setTimeout(() => ac.abort(), 6000);
    return fetch(svcs[i], { headers: { 'User-Agent': 'curl/qvadis' }, signal: ac.signal })
      .then((r) => r.text()).then((t) => { clearTimeout(to); t = (t || '').trim(); return /^\d{1,3}(\.\d{1,3}){3}$/.test(t) ? t : tryOne(i + 1); })
      .catch(() => { clearTimeout(to); return tryOne(i + 1); });
  };
  return tryOne(0);
}
function updateDdns() {
  const r = CFG.remote || {};
  // Sin DDNS ni dominio configurados no se consulta ningun servicio externo (no revelar la IP a terceros)
  if ((!r.provider || r.provider === 'none') && !r.domain) { REMOTE.status = 'sin configurar'; REMOTE.lastUpdate = Date.now(); return Promise.resolve(); }
  return getPublicIp().then((ip) => {
    if (ip) REMOTE.publicIp = ip;
    if (!r.provider || r.provider === 'none') { REMOTE.status = r.domain ? 'IP fija / sin DDNS' : 'sin configurar'; REMOTE.lastUpdate = Date.now(); return; }
    let url = '';
    if (r.provider === 'duckdns') url = 'https://www.duckdns.org/update?domains=' + encodeURIComponent(r.host) + '&token=' + encodeURIComponent(r.token) + '&ip=' + encodeURIComponent(ip || '');
    else if (r.provider === 'generic') url = (r.url || '').replace(/\{ip\}/g, ip || '');
    if (!url) { REMOTE.status = 'config incompleta'; REMOTE.lastUpdate = Date.now(); return; }
    return fetch(url, { headers: { 'User-Agent': 'qvadis-ddns' } })
      .then((resp) => resp.text().then((t) => ({ ok: resp.ok, t: t || '' })))
      .then((o) => {
        const good = o.ok && !/\b(KO|badauth|nohost|notfqdn|abuse|error|!donator)\b/i.test(o.t);
        REMOTE.status = good ? ('actualizado' + (ip ? ' · ' + ip : '')) : ('error: ' + o.t.trim().slice(0, 40));
        REMOTE.lastUpdate = Date.now();
      }).catch(() => { REMOTE.status = 'error de red'; REMOTE.lastUpdate = Date.now(); });
  });
}
try { CALLS = JSON.parse(fs.readFileSync(CALLS_FILE, 'utf8')) || []; } catch (e) {}
function saveCalls() { try { atomicWrite(CALLS_FILE, JSON.stringify(CALLS.slice(-500))); } catch (e) {} if (HA) HA.sync(); }
function logCall(entry) { CALLS.push(Object.assign({ ts: Date.now() }, entry)); CALLS = CALLS.slice(-500); saveCalls(); }
// Retención: capturas y registro de llamadas, máximo 30 días
const RETAIN_MS = 30 * 24 * 3600 * 1000;
function pruneRetention() {
  const cutoff = Date.now() - RETAIN_MS;
  try { fs.readdirSync(SNAP_DIR).forEach((f) => { if (f.endsWith('.jpg')) { const fp = path.join(SNAP_DIR, f); try { if (fs.statSync(fp).mtimeMs < cutoff) fs.unlinkSync(fp); } catch (e) {} } }); } catch (e) {}
  const before = CALLS.length;
  CALLS = CALLS.filter((c) => (c.ts || 0) >= cutoff).slice(-500);
  if (CALLS.length !== before) saveCalls();
}

// --- No molestar ---
function dndActive() {
  const d = CFG.dnd || {};
  if (d.enabled) return true;
  if (!d.sched) return false;
  const now = new Date();
  const cur = now.getHours() * 60 + now.getMinutes();
  const p = (s) => { const m = /^(\d{1,2}):(\d{2})/.exec(s || ''); return m ? +m[1] * 60 + +m[2] : null; };
  const f = p(d.from), t = p(d.to); if (f == null || t == null) return false;
  return f <= t ? (cur >= f && cur < t) : (cur >= f || cur < t);
}

// --- Tiempo (Open-Meteo, gratis sin clave) para rellenar cuando no hay camara ---
let wxCache = null, wxTs = 0, wxKey = '';
function getWeather() {
  const w = CFG.weather;
  const key = w.lat + ',' + w.lon;
  const now = Date.now();
  if (wxCache && wxKey === key && now - wxTs < 30 * 60 * 1000) return Promise.resolve(wxCache);
  const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + w.lat + '&longitude=' + w.lon +
    '&current=temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,weather_code' +
    '&hourly=temperature_2m,weather_code' +
    '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max' +
    '&timezone=auto&forecast_days=6';
  return fetch(url, { signal: AbortSignal.timeout(15000) }).then((r) => r.json()).then((j) => { if (!j || !j.daily) throw new Error('weather'); j.place = w.name; wxCache = j; wxTs = now; wxKey = key; return j; });
}
function geocode(q) {
  const url = 'https://geocoding-api.open-meteo.com/v1/search?name=' + encodeURIComponent(q) + '&count=6&language=es&format=json';
  return fetch(url, { signal: AbortSignal.timeout(15000) }).then((r) => r.json()).then((j) => (j.results || []).map((x) => ({
    name: x.name + (x.admin1 ? ', ' + x.admin1 : '') + (x.country ? ' (' + x.country + ')' : ''),
    lat: x.latitude, lon: x.longitude,
  })));
}

// Puertas (modelo QVADIS_VIDEO = activo-ALTO: abrir = 1 durante 2s, cerrado = 0)
const DOORS = { front: 24, aux: 26 }; // GPIO_FRONT_DOOR, GPIO_AUX_DOOR
const DOOR_PULSE_MS = 2000;
const doorBusy = {};
// SEGURIDAD (crítico): apertura es activo-ALTO; si el proceso muere a mitad del pulso,
// el GPIO se queda ALTO y el abridor queda ENGANCHADO (riesgo de quemar la cerradura).
// Forzamos los relés a reposo (BAJO) al arrancar y, de forma SÍNCRONA, al parar/reiniciar.
// timeout: si pigpiod se cuelga, no bloquear la parada del proceso. onlyIdle: no tocar puertas con pulso en curso.
function doorsOffSync(onlyIdle) { for (const w in DOORS) { if (onlyIdle && doorBusy[w]) continue; try { execFileSync('pigs', ['w', String(DOORS[w]), '0'], { timeout: 2000 }); } catch (e) {} doorBusy[w] = false; } }
try { doorsOffSync(); } catch (e) {}
// Si pigpiod aun no estaba listo al arrancar, el apagado inicial pudo fallar en silencio: reintentos.
[3000, 10000, 30000].forEach((t) => setTimeout(() => { try { doorsOffSync(true); } catch (e) {} }, t).unref());
['SIGTERM', 'SIGINT', 'SIGHUP'].forEach((s) => process.on(s, () => { try { doorsOffSync(); } catch (e) {} process.exit(0); }));
process.on('SIGUSR1', () => { try { reloadConfig(); } catch (e) { console.error('reloadConfig', e.message); } });
process.on('exit', () => { try { doorsOffSync(); } catch (e) {} });

// Lectura de GPIO por el socket de pigpiod (una sola conexion persistente) en vez de lanzar un
// proceso `pigs` por sondeo (~16/s en el timbre). Protocolo pigpio: peticion y respuesta de 4 x uint32 LE;
// READ = cmd 3, el valor va en el ultimo campo de la respuesta. Si el socket no esta disponible, usa `pigs r`.
let pgSock = null, pgQueue = [], pgBuf = Buffer.alloc(0), pgDownUntil = 0, pgLastResp = 0;
function pgConnect() {
  if (pgSock || Date.now() < pgDownUntil) return;
  const sk = net.connect(8888, '::1'); pgSock = sk; pgLastResp = Date.now(); sk.setNoDelay(true);
  sk.on('data', (d) => {
    pgBuf = Buffer.concat([pgBuf, d]); pgLastResp = Date.now();
    while (pgBuf.length >= 16) { const res = pgBuf.readInt32LE(12); pgBuf = pgBuf.slice(16); const cb = pgQueue.shift(); if (cb) cb(null, res); }
  });
  const fail = () => {
    if (pgSock !== sk) return;
    pgSock = null; pgBuf = Buffer.alloc(0); pgDownUntil = Date.now() + 5000;
    const q = pgQueue; pgQueue = []; q.forEach((cb) => { try { cb(new Error('pigpiod')); } catch (e) {} });
  };
  sk.on('error', () => { try { sk.destroy(); } catch (e) {} fail(); }); sk.on('close', fail);
}
function gpioRead(g, cb) {
  pgConnect();
  if (pgSock && pgQueue.length && Date.now() - pgLastResp > 3000) { try { pgSock.destroy(); } catch (e) {} } // pigpiod no responde
  if (pgSock && !pgSock.destroyed) {
    const b = Buffer.alloc(16); b.writeUInt32LE(3, 0); b.writeUInt32LE(g, 4);
    pgQueue.push(cb); pgSock.write(b); return;
  }
  execFile('pigs', ['r', String(g)], (err, stdout) => cb(err, err ? 0 : parseInt(String(stdout).trim(), 10)));
}

function pigs(args, cb) {
  // timeout: si pigpiod se cuelga, un `pigs` colgado no devolveria nunca el callback y el reintento de
  // apagado del rele (openDoor) no se ejecutaria jamas, dejando la puerta enganchada.
  execFile('pigs', args.map(String), { timeout: 3000 }, (err) => { if (err) console.error('pigs', args.join(' '), err.message); if (cb) cb(err); });
}

// Nombres de las puertas (los elige el usuario en Ajustes → Puertas; ya no hay tipo Puerta/Garaje: no lo usaba nada)
function cleanDoorName(v, def) { const t = String(v || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24); return t || def; }
function doorsInfo() { return { front: { name: cleanDoorName(CFG.doors && CFG.doors.front && CFG.doors.front.name, 'Puerta principal') }, aux: Object.assign({ enabled: true, name: 'Puerta auxiliar' }, CFG.doors && CFG.doors.aux) }; }
function openDoor(which, cb) {
  if (!Object.prototype.hasOwnProperty.call(DOORS, which)) { if (cb) cb(false); return false; }
  const g = DOORS[which];
  if (doorBusy[which]) { if (cb) cb(true); return true; } // ya en curso, evita re-disparo
  doorBusy[which] = true;
  console.log('Abriendo puerta', which, 'GPIO' + g);
  // Fin del pulso: si el apagado falla (p. ej. pigpiod reiniciandose) se reintenta cada segundo y la
  // puerta sigue "ocupada" (no se puede reabrir) hasta confirmar que el GPIO quedo en 0.
  const off = (n) => pigs(['w', g, 0], (err) => {
    if (err) { console.error('PUERTA', which, 'no se pudo poner a 0, reintento', n + 1); return setTimeout(() => off(n + 1), 1000); }
    doorBusy[which] = false; console.log('Puerta', which, 'cerrada (fin pulso)');
  });
  // El pulso se cuenta desde que SE CONFIRMA el encendido (no desde que se despacha la orden): si el
  // proceso `pigs` de encendido se retrasara (sistema cargado) y respondiera DESPUES de lo previsto,
  // el apagado seguiria disparandose a partir de ese momento y no se quedaria el rele enganchado.
  // cb(ok) con el resultado REAL de poner el GPIO a 1 (antes se contestaba "abierta" aunque pigpiod fallara)
  pigs(['w', g, 1], (err) => {
    if (err) console.error('PUERTA', which, 'no se pudo abrir:', err.message);
    if (cb) { const c = cb; cb = null; c(!err); }
    setTimeout(() => off(0), DOOR_PULSE_MS);
  });
  return true;
}

// --- baresip ctrl_tcp (control del panel como endpoint SIP) ---
const BS_HOST = '127.0.0.1', BS_PORT = 4444;
let bsSock = null, bsBuf = '';
const sseClients = [];
function sseSend(obj) {
  const line = 'data: ' + JSON.stringify(obj) + '\n\n';
  for (const r of sseClients) { try { r.write(line); } catch (e) {} }
}
function bsCommand(cmd, params) {
  if (!bsSock) return;
  const obj = { command: cmd };
  if (params) obj.params = params;
  const json = JSON.stringify(obj);
  try { bsSock.write(Buffer.byteLength(json) + ':' + json + ','); } catch (e) {}
}
function bsHandle(data) {
  let m; try { m = JSON.parse(data); } catch (e) { return; }
  if (!m.event) return;
  if (m.type === 'CALL_INCOMING') {
    if (dndActive()) { console.log('Llamada SIP entrante con No molestar -> rechazada'); logCall({ type: 'timbre', outcome: 'dnd' }); bsCommand('hangup'); return; }
    wake(); sseSend({ type: 'incoming', peer: m.peeruri || 'Puerta' });
    // La CALLE (baresip 1000) contesta sola al entrar el timbre: pone su audio en linea y asi
    // el `application Dial` del originate marca a los moviles de inmediato (no espera al panel).
    bsCommand('accept');
  }
  else if (m.type === 'CALL_ESTABLISHED') {
    // Con answermode=auto baresip (la CALLE) establece solo al sonar; NO es "atendida".
    // 'atendida' se marca cuando una PERSONA contesta: panel (/api/call/answer) o movil (/api/calls/ack).
    sseSend({ type: 'established' });
  }
  else if (m.type === 'CALL_CLOSED') sseSend({ type: 'closed' });
}
function bsParse() {
  for (;;) {
    const c = bsBuf.indexOf(':');
    if (c < 0) return;
    const len = parseInt(bsBuf.slice(0, c), 10);
    if (!isFinite(len)) { bsBuf = ''; return; }
    if (bsBuf.length < c + 1 + len + 1) return;
    const data = bsBuf.slice(c + 1, c + 1 + len);
    bsBuf = bsBuf.slice(c + 1 + len + 1);
    bsHandle(data);
  }
}
function bsConnect() {
  bsSock = net.connect(BS_PORT, BS_HOST);
  bsSock.on('data', (d) => { bsBuf += d.toString(); bsParse(); });
  bsSock.on('error', () => {});
  bsSock.on('close', () => { bsSock = null; setTimeout(bsConnect, 2000); });
}

// --- Timbre de calle (ring) -> suena en panel + moviles a la vez ---
const RING_GPIO = 25; // GPIO_RING, activo-bajo (pull-up)
let ringBusy = false;
// Auto-encendido ("escuchar puerta"): NO es una llamada; abre el canal de voz con la placa de
// calle (audio en card 0, habilitado por GPIO 16/22/23/17/27). Habilita la ruta de audio.
let monActive = false;
// Intercom local CALLE<->PANTALLA por PulseAudio (AEC webrtc + doble loopback), como el original.
function audioEnv() {
  const a = CFG.audio || {};
  return Object.assign({}, process.env, {
    XDG_RUNTIME_DIR: '/run/user/' + process.getuid(),
    SPK_HOME: String(a.spkHome == null ? 80 : a.spkHome),
    SPK_STREET: String(a.spkStreet == null ? 70 : a.spkStreet),
    MIC_HOME: String(a.micHome == null ? 90 : a.micHome),
    MIC_STREET: String(a.micStreet == null ? 90 : a.micStreet),
  });
}
function intercomCmd(on) {
  execFile('sh', ['/opt/qvadis-ui/intercom-' + (on ? 'on' : 'off') + '.sh'], { env: audioEnv() },
    (e) => { if (e) console.error('intercom', on, e.message); });
}
// El silencio del micro es del hardware (amixer 'nocap'): hay que devolverlo SIEMPRE al acabar y al empezar
// una llamada, o el micro quedaba mudo en la siguiente aunque el boton del panel se viera normal.
function micUnmute() { execFile('amixer', ['-c', HOME_CARD, 'sset', 'Mic', 'cap'], () => {}); }
function monitorStart() { monActive = true; micUnmute(); intercomCmd(true); }
function monitorStop() { monActive = false; intercomCmd(false); micUnmute(); }
// Aplica los 4 volumenes a los dispositivos del intercom (en vivo, si esta cargado)
function applyVolumes() {
  const a = CFG.audio || {}; const env = audioEnv();
  const set = (kind, dev, pct) => execFile('pactl', [kind === 'sink' ? 'set-sink-volume' : 'set-source-volume', dev, Math.max(0, Math.min(100, pct == null ? 80 : pct)) + '%'], { env }, () => {});
  set('sink', 'home_ec_sink', a.spkHome); set('sink', 'street_ec_sink', a.spkStreet);
  set('source', 'home_ec_source', a.micHome); set('source', 'street_ec_source', a.micStreet);
}

// Timbre: reproduce el tono (WAV) por el altavoz de la PANTALLA (home), como el original.
const SND_DIR = '/opt/qvadis-ui/sounds';
const HOME_SINK = 'alsa_output.usb-C-Media_Electronics_Inc._USB_Audio_Device-00.analog-stereo';
// Si falta un fichero suena ring.wav en vez de quedarse mudo.
function sound(name) { const f = SND_DIR + '/' + name + '.wav'; return fs.existsSync(f) ? f : SND_DIR + '/ring.wav'; }
// El tono elegido o, si ya no existe (configuraciones antiguas), el de por defecto
function ringTone() {
  const t = String((CFG.ring && CFG.ring.tone) || '').replace(/[^0-9A-Za-z_]/g, '');
  return t && fs.existsSync(SND_DIR + '/' + t + '.wav') ? t : 'r_Ding_dong';
}
function playRing() {
  const r = CFG.ring || {};
  const vol = Math.round((Math.max(0, Math.min(100, r.volume == null ? 85 : r.volume)) / 100) * 65536);
  const f = sound(ringTone());
  execFile('paplay', ['--device=' + HOME_SINK, '--volume=' + vol, f],
    { env: Object.assign({}, process.env, { XDG_RUNTIME_DIR: '/run/user/' + process.getuid() }) },
    (e) => { if (e) console.error('ring play', e.message); });
}
function doorbellRing() {
  if (ringBusy) return false;
  if (dndActive()) { console.log('Timbre con No molestar activo -> no suena'); logCall({ type: 'timbre', outcome: 'dnd' }); return false; }
  ringBusy = true;
  micUnmute();
  console.log('Timbre -> grupo puerta (panel + moviles)');
  // Asegura los dispositivos AEC (por si el boot los cargó antes de que Pulse estuviera listo);
  // es idempotente y hay margen (RING_DELAY) antes del originate para que baresip pueda abrir el audio.
  execFile('sh', ['/opt/qvadis-ui/audio-aec-up.sh'], { env: audioEnv() }, () => {});
  logCall({ type: 'timbre', outcome: 'sonando' });
  const entry = CALLS[CALLS.length - 1]; // referencia de ESTA llamada (para foto/atendida/perdida)
  if (HA) HA.ring();
  // Autocaptura: foto del visitante al sonar (si hay camara), adjunta a esta llamada
  snapCamera((name) => {
    if (!name || !entry) return;
    const prev = entry.photo; entry.photo = name;
    if (prev) logCall({ type: 'foto', outcome: 'foto', photo: prev }); else saveCalls();   // prev: hecha a mano mientras tanto (logCall ya guarda)
  });
  // Push a los moviles (despierta la app para que se registre por SIP antes del Dial)
  sendPush('Puerta', 'Alguien llama a la puerta', { type: 'door', ts: String(entry.ts) });
  wake();
  playRing(); // tono del timbre por el altavoz de la pantalla
  // Local/600 = audio placeholder de la placa de calle (eco); extension door = Dial al grupo.
  // Pequeño retardo para dar tiempo a que los moviles despertados por el push se registren
  // (el panel ya esta registrado). Sin esto, el Dial fija los contactos antes de que el movil exista.
  const RING_DELAY = (CFG.mobiles && CFG.mobiles.length) ? 2500 : 0;
  setTimeout(() => {
    // Origina la CALLE (baresip 1000, answermode=auto -> contesta sola y pone su audio de calle)
    // y, ya con la calle en linea, marca a los moviles -> el movil que atienda HABLA CON LA CALLE.
    // El panel se entera por el CALL_INCOMING de baresip 1000 y usa su intercom local al atender.
    const mob = (CFG.mobiles || []).map((x) => 'PJSIP/' + x.ext).join('&');
    const cmd = mob
      ? 'channel originate PJSIP/1000 application Dial ' + mob + ',45'
      : 'channel originate Local/600@qvadis extension door@qvadis'; // sin moviles: flujo antiguo (solo panel)
    execFile('/usr/sbin/asterisk', ['-rx', cmd], (err) => {
      if (err) console.error('originate error:', err.message);
    });
  }, RING_DELAY);
  // Llamada perdida: si en ~50s (Dial dura 45s) nadie la atendio, avisa con la captura
  setTimeout(() => {
    if (entry && entry.outcome === 'sonando') {
      entry.outcome = 'perdida'; saveCalls();
      sendPush('Puerta', 'Llamada perdida en la puerta', { type: 'missed', photo: entry.photo || '', ts: String(entry.ts) });
    }
  }, 50000);
  setTimeout(() => { ringBusy = false; }, 20000); // anti-repeticion
  return true;
}
// Home Assistant (MQTT), desactivado salvo que se configure en Ajustes
HA = createHA({
  getConfig: () => CFG.mqtt,
  getState: () => {
    const withPhoto = CALLS.slice().reverse().find((c) => c.photo);
    return { dnd: !!(CFG.dnd && CFG.dnd.enabled), last: CALLS[CALLS.length - 1], photoFile: withPhoto ? path.join(SNAP_DIR, path.basename(withPhoto.photo)) : null };
  },
  getFront: () => doorsInfo().front.name,
  getAux: () => { const a = CFG.doors && CFG.doors.aux; return a && a.enabled !== false ? String(a.name || 'Puerta auxiliar') : null; },
  openDoor: (which, cb) => openDoor(which, (ok) => { console.log('AUDIT apertura puerta=' + which + ' ok=' + ok + ' origen=homeassistant'); cb(ok); }),
  setDnd: (on) => { CFG.dnd = Object.assign({}, CFG.dnd, { enabled: on }); saveConfig(); },
  version: (readFileSafe('/etc/qvadis-version') || '').toString().trim(),
});

// Vigilancia del pin del timbre (flanco 1->0)
let lastRing = 1, ringPollAt = 0;
setInterval(() => {
  if (ringPollAt && Date.now() - ringPollAt < 2000) return; // lectura anterior aun en curso: no acumular
  ringPollAt = Date.now();
  gpioRead(RING_GPIO, (err, v) => {
    ringPollAt = 0;
    if (err || !isFinite(v) || v < 0) return;
    if (lastRing === 1 && v === 0) doorbellRing();
    lastRing = v;
  });
}, 60);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
};

function setBrightness(pct) {
  pct = Number(pct);
  if (!isFinite(pct)) return;
  pct = Math.max(0, Math.min(100, pct));
  // Invertido: 100% -> duty 0 (siempre bajo = maximo brillo); 0% -> duty 255 (apagado)
  const duty = Math.round(255 * (1 - pct / 100));
  execFile('pigs', ['p', String(BL_GPIO), String(duty)], (err) => {
    if (err) console.error('pigs error:', err.message);
  });
}

// --- Salvapantallas + presencia (PIR) ---
let curBrightness = (CFG.screen && CFG.screen.brightness) || 100;
let screenOn = true;
let lastActivity = Date.now();
function wake() { lastActivity = Date.now(); if (!screenOn) { screenOn = true; setBrightness(curBrightness); sseSend({ type: 'screen', on: true }); } }
setInterval(() => {
  const off = (CFG.screen && CFG.screen.off_after) || 0;
  if (off > 0 && screenOn && Date.now() - lastActivity > off * 1000) { screenOn = false; setBrightness(0); sseSend({ type: 'screen', on: false }); }
}, 2000);
let lastPir = 0, pirPollAt = 0;
setInterval(() => {
  if (!(CFG.screen && CFG.screen.proximity)) return;
  if (pirPollAt && Date.now() - pirPollAt < 2000) return;
  pirPollAt = Date.now();
  gpioRead(PIR_GPIO, (e, v) => {
    pirPollAt = 0;
    if (e || !isFinite(v) || v < 0) return;
    if (v === 1 && lastPir === 0) wake();
    lastPir = v;
  });
}, 500);

// --- Cámara MJPEG: UN solo ffmpeg compartido por TODOS los clientes ---
// Antes cada <img>/cliente lanzaba su propio ffmpeg -> 2ª sesión RTSP al mismo stream
// (muchas cámaras/tokens permiten solo UNA) + doble transcodificación en la CM3+ -> parpadeo.
// Ahora un único ffmpeg lee el origen y difunde su salida mpjpeg a todos los clientes.
let camFF = null, camClients = [], camStopTimer = null;
let camBuf = Buffer.alloc(0), camLastFrame = null, camLastPoll = 0, camFailUntil = 0;
const JPEG_SOI = Buffer.from([0xFF, 0xD8]), JPEG_EOI = Buffer.from([0xFF, 0xD9]);
function camStart() {
  if (camFF) return;
  if (Date.now() < camFailUntil) return;   // backoff: si el origen está caído, no machacar ffmpeg
  const c = CFG.camera || {};
  if (!c.enabled || !c.url) return;
  const args = ['-nostdin', '-loglevel', 'error'];
  if (/^rtsp:/i.test(c.url)) args.push('-rtsp_transport', 'tcp');
  args.push('-i', c.url, '-f', 'mpjpeg', '-q:v', '5', '-r', '12', '-');
  let gotFrame = false;
  let ff; try { ff = camFF = spawn('ffmpeg', args); } catch (e) { camFF = null; camFailUntil = Date.now() + 5000; return; }
  ff.stdout.on('data', (chunk) => {
    for (const r of camClients.slice()) {                                           // clientes MJPEG (si los hay)
      // Cliente lento: si su buffer de salida pasa de ~1,5 MB se corta (reconecta) en vez de crecer sin limite
      try { if (r.writableLength > 1572864) r.destroy(); else r.write(chunk); } catch (e) {}
    }
    camBuf = Buffer.concat([camBuf, chunk]);                                       // último fotograma para frame.jpg
    if (camBuf.length > 3 * 1048576) camBuf = camBuf.slice(camBuf.length - 1048576);
    const end = camBuf.lastIndexOf(JPEG_EOI);
    if (end > 1) { const s = camBuf.lastIndexOf(JPEG_SOI, end); if (s >= 0 && s < end) { camLastFrame = camBuf.slice(s, end + 2); camBuf = camBuf.slice(end + 2); gotFrame = true; } }
  });
  ff.stderr.on('data', () => {});
  // Solo limpiar el estado si sigue siendo ESTE proceso el activo (camRestart/camStopLater pueden haber lanzado otro)
  ff.on('error', () => { if (camFF === ff) camFF = null; });
  ff.on('close', () => {
    if (camFF !== ff) return;
    camFF = null; camBuf = Buffer.alloc(0);
    if (!gotFrame) camFailUntil = Date.now() + 5000;   // origen caído (p. ej. 401): espera 5 s antes de reintentar
    if (camClients.length || Date.now() - camLastPoll < 4000) setTimeout(camStart, gotFrame ? 1000 : 5000);
  });
}
function camStopLater() {  // para el ffmpeg si no hay ni clientes MJPEG ni polling reciente de frame.jpg
  clearTimeout(camStopTimer);
  camStopTimer = setTimeout(() => {
    if (camFF && camClients.length === 0 && Date.now() - camLastPoll > 3500) { try { camFF.kill('SIGKILL'); } catch (e) {} camFF = null; }
  }, 3500);
}
function camRestart() { camLastFrame = null; camBuf = Buffer.alloc(0); if (camFF) { try { camFF.kill('SIGKILL'); } catch (e) {} camFF = null; } if (camClients.length) camStart(); } // al cambiar la URL (el close del viejo ya no relanza)

// PIN: 5 fallos seguidos bloquean las comprobaciones 30 s (el PIN solo protege la UI del panel)
let pinFails = 0, pinLockUntil = 0;
function pinLocked() { return Date.now() < pinLockUntil; }
function pinCheck(p) {
  const ok = String(p) === String(CFG.pin);
  if (ok) { pinFails = 0; return true; }
  if (++pinFails >= 5) { pinFails = 0; pinLockUntil = Date.now() + 30000; }
  return false;
}
function mobileByToken(u, req) {
  const t = reqToken(u, req, !!(req.socket && req.socket.encrypted));
  return (CFG.mobiles || []).find((m) => tokEq(m.token, t));
}
// Compartido por /api/mobiles/remove (por ext) y /api/mobiles/unpair (por token): quita de
// CFG.mobiles los que cumplan el predicado y persiste. Antes cada endpoint repetia las mismas 3
// lineas de filtrar+guardar+escribir; un futuro efecto al quitar un movil (p.ej. limpiar su FCM)
// solo habria que anadirlo aqui.
// Cada desvinculacion queda anotada (hash del token): al volver de un slot de prueba, qvadis-ota solo revoca
// lo que consta aqui, nunca "lo que falta" (una config perdida dejaba la lista vacia y desvinculaba todos).
function removeMobile(predicate) {
  const gone = (CFG.mobiles || []).filter((x) => predicate(x) && x.token)
    .map((x) => crypto.createHash('sha256').update(x.token).digest('hex'));
  CFG.revoked = (CFG.revoked || []).concat(gone).slice(-50);
  CFG.mobiles = (CFG.mobiles || []).filter((x) => !predicate(x));
  saveConfig();
  writeMobilesConfig();
}

// Guarda la configuracion de Home Assistant (JSON). Contraseña vacia = conservar la guardada, salvo que cambien
// el servidor o el usuario (no se envia una clave antigua a otro sitio).
function setHa(body, J) {
  const d = JSON.parse(body); const m = CFG.mqtt || {};
  const host = String(d.host || '').trim(), user = String(d.user || '').trim(), pass = String(d.pass || '');
  const port = Number(d.port || 1883), enabled = !!d.enabled;
  if (!/^[A-Za-z0-9._:-]{0,253}$/.test(host) || (enabled && !host)) return J({ ok: false, err: 'host' });
  if (!Number.isInteger(port) || port < 1 || port > 65535) return J({ ok: false, err: 'port' });
  if (user.length > 64 || pass.length > 128 || /[\x00-\x1f]/.test(user + pass)) return J({ ok: false, err: 'user' });
  const keep = host === m.host && port === (m.port || 1883) && user === m.user;
  CFG.mqtt = { enabled, host, port, user, pass: user ? (pass || (keep ? m.pass || '' : '')) : '', door: !!d.door,
    id: m.id || 'umbral_' + crypto.randomBytes(3).toString('hex') };
  if (saveConfig()) HA.apply();
  return J({ ok: true });
}

// Lee un cuerpo POST pequeño (texto plano, el valor tal cual). Limite generoso para un token FCM.
function readBody(req, max = 4096) {
  return new Promise((resolve, reject) => {
    let len = 0; const chunks = [];
    req.on('data', (c) => { len += c.length; if (len > max) { req.destroy(); reject(new Error('body')); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// Lanza qvadis-ota y contesta con lo que de verdad ha pasado. Antes se lanzaba con un shell que redirigia a
// /var/log (donde 'pi' no puede escribir): el comando no llegaba a ejecutarse y se respondia "iniciado". El
// script ya registra en su propio log. Si en 3 s no ha terminado, esta en marcha; el codigo 3 es "ocupado"
// (p. ej. el confirm de tras una actualizacion aun comprobando la salud).
let OTA_FAILED = false;   // la ultima operacion lanzada desde el panel acabo mal
function otaRun(cmd, J) {
  let done = false;
  const fin = (o) => { if (!done) { done = true; clearTimeout(t); J(o); } };
  const child = spawn('sudo', ['-n', '/usr/local/sbin/qvadis-ota', cmd], { stdio: 'ignore', detached: true });
  const t = setTimeout(() => fin({ ok: true, started: true }), 3000);
  child.on('error', (e) => { OTA_FAILED = true; console.error('ota', cmd, e.message); fin({ ok: false, err: 'start' }); });
  child.on('exit', (code) => {
    if (code) console.error('ota', cmd, 'salio con codigo', code);
    if (code !== 3) OTA_FAILED = code !== 0;
    fin(code === 0 ? { ok: true, started: true } : { ok: false, busy: code === 3, err: code === 3 ? 'busy' : 'failed' });
  });
  child.unref();
}

function handler(req, res, remote) {
  let u;
  try { u = new URL(req.url, 'http://localhost'); } catch (e) { res.writeHead(400); return res.end('bad'); }
  const st = saveCtx.getStore() || {};
  const writeHead = res.writeHead.bind(res);   // cabecera en CUALQUIER respuesta de la peticion (el panel la lee)
  res.writeHead = (code, h) => writeHead(code, st.failed ? Object.assign({}, h, { 'X-QV-Save': 'failed' }) : h);
  const J = (o) => {
    if (st.failed && !Array.isArray(o)) o = Object.assign({}, o, { ok: false, err: 'save' });
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o));
  };
  // En el listener remoto (HTTPS) solo pasan los endpoints permitidos y con token válido
  if (remote && !remoteOk(u, req)) { res.writeHead(403, { 'Content-Type': 'application/json' }); return res.end('{"error":"forbidden"}'); }

  if (u.pathname === '/api/brightness') {
    const vs = u.searchParams.get('v'); const v = Number(vs);
    if (vs !== null && vs.trim() !== '' && isFinite(v)) { curBrightness = Math.max(0, Math.min(100, v)); CFG.screen.brightness = curBrightness; saveConfig(); screenOn = true; lastActivity = Date.now(); setBrightness(curBrightness); }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok');
  }
  if (u.pathname === '/api/activity') { wake(); res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"ok":true}'); }
  if (u.pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, ts: Date.now() }));
  }
  if (u.pathname === '/api/weather') {
    getWeather()
      .then((j) => { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(j)); })
      .catch((e) => { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end('{"error":"weather"}'); });
    return;
  }
  if (u.pathname === '/api/weather/location') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(CFG.weather));
  }
  if (u.pathname === '/api/camera') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(CFG.camera));
  }
  if (u.pathname === '/api/camera/set') {
    const enabled = u.searchParams.get('enabled') === '1';
    const url = (u.searchParams.get('url') || '').slice(0, 300);
    const type = (u.searchParams.get('type') || 'mjpeg');
    // ffmpeg abre lo que le des (file:, concat:, pipe:...): solo se admiten esquemas de red de camara
    if (url && !/^(https?|rtsps?):\/\/[^\s]+$/i.test(url)) {
      res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end('{"ok":false,"err":"url"}');
    }
    CFG.camera = { enabled: enabled && !!url, url, type };
    saveConfig();
    camRestart();   // reinicia el ffmpeg compartido con la nueva URL (o lo para si se desactiva)
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, camera: CFG.camera }));
  }
  if (u.pathname === '/api/camera/snapshot') {
    snapCamera((name) => {
      if (!name) return J({ ok: false });
      // adjunta a la ultima llamada reciente (<2 min) SIN foto, o crea una entrada 'foto': nunca se pisa otra
      // (ni la del visitante al sonar, ni una foto manual anterior, que desaparecia de Actividad)
      const last = CALLS[CALLS.length - 1];
      if (last && !last.photo && (Date.now() - last.ts) < 120000) { last.photo = name; saveCalls(); }
      else logCall({ type: 'foto', outcome: 'foto', photo: name });
      J({ ok: true, photo: name });
    });
    return;
  }
  if (u.pathname === '/api/snap') {
    const f = (u.searchParams.get('f') || '').replace(/[^0-9A-Za-z.]/g, '');
    const fp = path.join(SNAP_DIR, f);
    if (!f || f.indexOf('..') >= 0 || !fp.startsWith(SNAP_DIR + path.sep)) { res.writeHead(400); return res.end('bad'); }
    return fs.readFile(fp, (e, d) => { if (e) { res.writeHead(404); return res.end('404'); } res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=3600' }); res.end(d); });
  }
  if (u.pathname === '/api/camera/stream.mjpg') {
    if (!CFG.camera || !CFG.camera.enabled || !CFG.camera.url) { res.writeHead(503); return res.end('no cam'); }
    res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace;boundary=ffmpeg', 'Cache-Control': 'no-cache', 'Connection': 'close' });
    camClients.push(res);          // todos los clientes comparten UN ffmpeg (ver camStart)
    clearTimeout(camStopTimer);
    camStart();
    const drop = () => { const i = camClients.indexOf(res); if (i >= 0) camClients.splice(i, 1); camStopLater(); };
    req.on('close', drop); res.on('close', drop);
    return;
  }
  // Último fotograma JPEG (para mostrar la cámara SIN parpadeo: el panel hace polling con doble
  // búfer en vez de un <img> multipart, que en WebKit parpadea). Reutiliza el ffmpeg compartido.
  if (u.pathname === '/api/camera/frame.jpg') {
    if (!CFG.camera || !CFG.camera.enabled || !CFG.camera.url) { res.writeHead(503); return res.end('no cam'); }
    camLastPoll = Date.now();
    camStart(); camStopLater();
    if (camLastFrame) { res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' }); return res.end(camLastFrame); }
    res.writeHead(503); return res.end('no frame');
  }
  if (u.pathname === '/api/weather/search') {
    geocode(u.searchParams.get('q') || '')
      .then((list) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(list)); })
      .catch((e) => { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end('[]'); });
    return;
  }
  if (u.pathname === '/api/weather/set') {
    const lat = parseFloat(u.searchParams.get('lat')), lon = parseFloat(u.searchParams.get('lon'));
    const name = (u.searchParams.get('name') || '').slice(0, 60);
    if (isFinite(lat) && isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180 && name) {
      CFG.weather = { name, lat, lon }; saveConfig(); wxCache = null;
      res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true, weather: CFG.weather }));
    }
    res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end('{"ok":false}');
  }
  if (u.pathname === '/api/door/open') {
    const which = u.searchParams.get('which') || 'front';
    if (which === 'aux' && CFG.doors && CFG.doors.aux && CFG.doors.aux.enabled === false) {
      res.writeHead(403, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, door: which, err: 'disabled' }));
    }
    const who = remote ? ((mobileByToken(u, req) || {}).name || '?') : 'panel';
    const known = Object.prototype.hasOwnProperty.call(DOORS, which);
    openDoor(which, (ok) => {
      console.log('AUDIT apertura puerta=' + which + ' ok=' + ok + ' origen=' + (remote ? 'remoto' : 'local') + ' por=' + who);
      res.writeHead(ok ? 200 : (known ? 500 : 400), { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok, door: which }));
    });
    return;
  }
  if (u.pathname === '/api/ring') {
    const ok = doorbellRing();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok }));
  }
  if (u.pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
    res.write(': ok\n\n');
    sseClients.push(res);
    req.on('close', () => { const i = sseClients.indexOf(res); if (i >= 0) sseClients.splice(i, 1); });
    return;
  }
  if (u.pathname === '/api/call/answer') {
    const r = CALLS.slice().reverse().find((c) => c.type === 'timbre' && c.outcome === 'sonando' && (Date.now() - (c.ts || 0) < 90000));
    if (r) { r.outcome = 'atendida'; saveCalls(); }     // el panel contesta -> atendida
    monitorStart();        // audio del panel <-> calle por loopbacks (independiente de baresip)
    bsCommand('hangup');   // corta la llamada SIP (la calle) -> cancela el Dial a los moviles
    res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"ok":true}');
  }
  if (u.pathname === '/api/call/hangup') { bsCommand('hangup'); monitorStop(); res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"ok":true}'); }
  if (u.pathname === '/api/ringtone') {
    fs.readdir(SND_DIR, (e, files) => {
      const tones = (files || []).filter((f) => /^r_.*\.wav$/.test(f)).map((f) => f.replace(/\.wav$/, '')).sort();
      if (!tones.length) tones.push('ring');
      J({ tones, current: ringTone(), volume: (CFG.ring && CFG.ring.volume != null) ? CFG.ring.volume : 85 });
    });
    return;
  }
  if (u.pathname === '/api/ringtone/set') {
    CFG.ring = CFG.ring || {};
    const t = u.searchParams.get('tone'); if (t) CFG.ring.tone = t.replace(/[^0-9A-Za-z_]/g, '');
    const v = u.searchParams.get('volume'); if (v !== null && v !== '') CFG.ring.volume = Math.max(0, Math.min(100, parseInt(v, 10) || 85));
    saveConfig();
    if (u.searchParams.get('test')) playRing();
    return J({ ok: true, ring: CFG.ring });
  }
  if (u.pathname === '/api/audio') { return J(CFG.audio || {}); }
  if (u.pathname === '/api/audio/set') {
    CFG.audio = CFG.audio || {};
    ['spkHome', 'spkStreet', 'micHome', 'micStreet'].forEach((k) => { const v = u.searchParams.get(k); if (v !== null && v !== '') { const n = parseInt(v, 10); if (isFinite(n)) CFG.audio[k] = Math.max(0, Math.min(100, n)); } });
    saveConfig(); applyVolumes();
    return J({ ok: true, audio: CFG.audio });
  }
  if (u.pathname === '/api/monitor/start' || u.pathname === '/api/intercom/start') { monitorStart(); return J({ ok: true }); }
  if (u.pathname === '/api/monitor/stop' || u.pathname === '/api/intercom/stop') { monitorStop(); return J({ ok: true }); }
  // Certificado PÚBLICO de la placa (PEM) para que la app lo ancle como CA raíz en Linphone (SIP-TLS).
  if (u.pathname === '/api/cert') {
    const pem = readFileSafe('/var/lib/qvadis/certs/qvadis.crt');
    res.writeHead(pem ? 200 : 404, { 'Content-Type': 'application/x-pem-file' });
    return res.end(pem || '');
  }
  // Un movil atendio/abrio: marca la llamada en curso como atendida (cancela el push de perdida)
  if (u.pathname === '/api/calls/ack') {
    const r = CALLS.slice().reverse().find((c) => c.type === 'timbre' && c.outcome === 'sonando' && (Date.now() - (c.ts || 0) < 90000));
    if (r) { r.outcome = 'atendida'; saveCalls(); }
    return J({ ok: true, acked: !!r });
  }
  if (u.pathname === '/api/call/mute') {
    const on = u.searchParams.get('on') === '1';
    execFile('amixer', ['-c', HOME_CARD, 'sset', 'Mic', on ? 'nocap' : 'cap'], () => {});
    res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true, muted: on }));
  }
  if (u.pathname === '/api/reboot') {
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}');
    setTimeout(() => execFile('sudo', ['-n', 'systemctl', 'reboot'], () => {}), 300);
    return;
  }
  // ---- OTA A/B ----
  if (u.pathname === '/api/ota/config') { return J({ enabled: CFG.ota.enabled !== false }); }
  if (u.pathname === '/api/ota/config/set') {
    CFG.ota.enabled = u.searchParams.get('enabled') !== '0'; saveConfig();
    return J({ ok: true, enabled: CFG.ota.enabled });
  }
  if (u.pathname === '/api/ota/status') {
    execFile('sudo', ['-n', '/usr/local/sbin/qvadis-ota', 'status'], { timeout: 8000 }, (e, o) => {
      const s = {}; String(o || '').trim().split('\n').forEach((l) => { const i = l.indexOf('='); if (i > 0) s[l.slice(0, i)] = l.slice(i + 1); });
      J({ ok: !e, version: s.version_local || '?', activeSlot: s.slot_activo || '', defaultSlot: s.slot_por_defecto || '', pending: (s.pending && s.pending !== 'no') ? s.pending : null, busy: s.busy === 'si', failed: OTA_FAILED, lastCheck: OTA_LAST });
    });
    return;
  }
  if (u.pathname === '/api/ota/check') {
    if (CFG.ota.enabled === false) return J({ ok: false, disabled: true });
    OTA_FAILED = false;   // al volver a buscar, el aviso del fallo anterior deja de tapar el resultado
    execFile('sudo', ['-n', '/usr/local/sbin/qvadis-ota', 'check'], { timeout: 25000 }, (e, o) => {
      const t = String(o || ''); const m = /local=(\S+)\s+remota=(\S+)/.exec(t);
      OTA_LAST = { ts: Date.now(), local: m ? m[1] : '?', remote: m ? m[2] : '?', available: /update=si/.test(t), configured: !/remota=\?/.test(t) };
      J({ ok: true, ...OTA_LAST });
    });
    return;
  }
  if (u.pathname === '/api/ota/update') {
    if (CFG.ota.enabled === false) return J({ ok: false, disabled: true });
    if (remote) console.log('AUDIT actualizacion pedida desde un movil: ' + ((mobileByToken(u, req) || {}).name || '?'));
    return otaRun('update', J);
  }
  if (u.pathname === '/api/ota/rollback') { return otaRun('rollback', J); }
  if (u.pathname === '/api/ntp') { execFile('timedatectl', ['show', '-p', 'NTP', '--value'], { timeout: 3000 }, (e, o) => { J({ auto: String(o).trim() === 'yes' }); }); return; }
  if (u.pathname === '/api/ntp/set') { const on = u.searchParams.get('on') === '1'; execFile('sudo', ['-n', 'timedatectl', 'set-ntp', on ? 'true' : 'false'], { timeout: 5000 }, (e) => { J({ ok: !e, auto: on }); }); return; }
  if (u.pathname === '/api/datetime/set') {
    const dt = (u.searchParams.get('dt') || '').trim();
    const dm = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/.exec(dt);
    if (!dm) return J({ ok: false, err: 'format' });
    // Valores reales (mes 13, 30 de febrero, 25:99...): se comprueban ANTES de apagar NTP, porque si
    // timedatectl los rechaza ya no hay sincronizacion automatica y la hora se queda a la deriva.
    const [yy, mo, da, hh, mi, ss] = [+dm[1], +dm[2], +dm[3], +dm[4], +dm[5], +(dm[6] || 0)];
    const chk = new Date(Date.UTC(yy, mo - 1, da, hh, mi, ss));
    if (yy < 2000 || yy > 2099 || hh > 23 || mi > 59 || ss > 59 || chk.getUTCMonth() !== mo - 1 || chk.getUTCDate() !== da) return J({ ok: false, err: 'format' });
    const full = dt.length === 16 ? dt + ':00' : dt;
    // Ajustar hora manual exige NTP desactivado: lo apagamos primero y luego fijamos la hora.
    execFile('sudo', ['-n', 'timedatectl', 'set-ntp', 'false'], { timeout: 5000 }, () => {
      execFile('sudo', ['-n', 'timedatectl', 'set-time', full], { timeout: 5000 }, (e) => {
        if (e) { execFile('sudo', ['-n', 'timedatectl', 'set-ntp', 'true'], { timeout: 5000 }, () => J({ ok: false, auto: true })); return; }   // no se pudo: NTP vuelve a estar activo
        J({ ok: true, auto: false });
      });
    });
    return;
  }
  if (u.pathname === '/api/doors') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(doorsInfo())); }
  if (u.pathname === '/api/doors/set') {
    // cada parametro es opcional: se cambia solo lo que llega (nombre de la principal, y/o activar/nombrar/tipo de la auxiliar)
    const fn = u.searchParams.get('front_name');
    if (fn !== null) CFG.doors.front = { name: cleanDoorName(fn, 'Puerta principal') };
    const en = u.searchParams.get('enabled'), nm = u.searchParams.get('name');
    if (en !== null || nm !== null) {
      const a = Object.assign({ enabled: true, name: 'Puerta auxiliar' }, CFG.doors.aux);
      CFG.doors.aux = { enabled: en !== null ? en !== '0' : a.enabled, name: nm !== null ? cleanDoorName(nm, 'Puerta auxiliar') : a.name };
    }
    saveConfig(); HA.apply(); res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true, doors: doorsInfo() }));
  }

  if (u.pathname === '/api/diag') {
    const load = parseFloat(readFileSafe('/proc/loadavg').split(' ')[0]) || 0;
    const ncpu = os.cpus().length || 1;
    const mi = readFileSafe('/proc/meminfo');
    const mt = +(/MemTotal:\s+(\d+)/.exec(mi) || [])[1] || 0, ma = +(/MemAvailable:\s+(\d+)/.exec(mi) || [])[1] || 0;
    const up = parseFloat(readFileSafe('/proc/uptime').split(' ')[0]) || 0;
    let disk = {}; try { const s = fs.statfsSync('/'); disk = { freeMB: Math.round(s.bsize * s.bavail / 1048576), totalMB: Math.round(s.bsize * s.blocks / 1048576) }; } catch (e) {}
    Promise.all([ast('pjsip show contacts'), wifiInfo()]).then(([c, wifi]) => {
      // Cualquier móvil emparejado (su extensión) que aparezca registrado en los contactos
      const sipMobile = (CFG.mobiles || []).some((m) => new RegExp('\\b' + String(m.ext).replace(/[^0-9]/g, '') + '/').test(c));
      J({ cpu: Math.min(100, Math.round(load / ncpu * 100)), load, ncpu, memUsedMB: Math.round((mt - ma) / 1024), memTotalMB: Math.round(mt / 1024), disk, uptime: up, sipPanel: /1000\//.test(c), sipMobile, wifi });
    });
    return;
  }
  if (u.pathname === '/api/remote') {
    const r = CFG.remote || {};
    return J({ domain: r.domain || '', provider: r.provider || 'none', host: r.host || '', hasToken: !!r.token, url: r.url || '', publicIp: REMOTE.publicIp, lastUpdate: REMOTE.lastUpdate, status: REMOTE.status, push: !!fcmSA, httpsPort: 8443, tlsPort: 5061, certFingerprint: CERT_FP });
  }
  if (u.pathname === '/api/remote/set') {
    const old = CFG.remote || {};
    const prov = u.searchParams.get('provider') || 'none';
    const gurl = (u.searchParams.get('url') || '').slice(0, 300).trim();
    if (!['none', 'duckdns', 'generic'].includes(prov) || (gurl && !/^https?:\/\/[^\s]+$/i.test(gurl))) return J({ ok: false, err: 'input' });
    CFG.remote = {
      domain: (u.searchParams.get('domain') || '').slice(0, 120).trim(),
      provider: prov,
      host: (u.searchParams.get('host') || '').slice(0, 120).trim(),
      token: (u.searchParams.get('token') || '') || (old.token || ''), // vacío = conservar
      url: (u.searchParams.get('url') || '').slice(0, 300).trim(),
    };
    saveConfig();
    updateDdns().then(() => J({ ok: true, status: REMOTE.status, publicIp: REMOTE.publicIp }));
    return;
  }
  if (u.pathname === '/api/device') {
    const ci = readFileSafe('/proc/cpuinfo');
    const serial = (/Serial\s*:\s*(\w+)/.exec(ci) || [])[1] || '';
    const model = (readFileSafe('/proc/device-tree/model').replace(/\0/g, '').trim()) || (/Model\s*:\s*(.+)/.exec(ci) || [])[1] || '';
    const tz = readFileSafe('/etc/timezone').trim() || (Intl.DateTimeFormat().resolvedOptions().timeZone || '');
    const camera = !!(CFG.camera && CFG.camera.enabled && CFG.camera.url);
    return J({ hostname: os.hostname(), serial, model, timezone: tz, fw: readFileSafe('/etc/qvadis-version').trim() || '—', kernel: os.release(), host: lanIP(), sipExt: '1001', sipPort: 5060, camera });
  }
  if (u.pathname === '/api/wifi') { wifiInfo().then(J); return; }
  if (u.pathname === '/api/wifi/scan') {
    // Buscar redes: el helper escanea y reinicia el supplicant (interrupcion breve y segura).
    execFile('sudo', ['-n', '/usr/local/sbin/qvadis-wifi', 'scan'], { timeout: 45000 }, (e, o) => {
      const nets = String(o || '').trim().split('\n').filter(Boolean).map((l) => {
        const p = l.split('\t'); return { ssid: p[0], signal: Number(p[1]), secure: p[2] === '1' };
      }).sort((a, b) => b.signal - a.signal);
      J({ ok: !e, networks: nets });
    });
    return;
  }
  if (u.pathname === '/api/wifi/connect') {
    const ssid = (u.searchParams.get('ssid') || '').trim();
    const psk = u.searchParams.get('psk') || '';
    // Rechaza caracteres de control (saltos de línea, etc.): defensa adicional contra inyección
    // en el config de wpa_supplicant (el helper además escribe el SSID en hex).
    if (!ssid || ssid.length > 32 || /[\x00-\x1f]/.test(ssid)) return J({ ok: false, err: 'ssid' });
    if (psk && (psk.length < 8 || psk.length > 63 || /[\x00-\x1f]/.test(psk))) return J({ ok: false, err: 'psk' });
    // El helper revierte solo si no asocia; timeout amplio para cubrir el reinicio del supplicant.
    // La clave va por stdin ('-'), no por argv (visible en la lista de procesos)
    const wc = execFile('sudo', ['-n', '/usr/local/sbin/qvadis-wifi', 'connect', ssid, psk ? '-' : ''], { timeout: 90000 }, (e, o) => {
      const out = String(o || '');
      if (!e && /^OK/.test(out)) { const m = out.match(/ip=(\S+)/); J({ ok: true, ssid, ip: m ? m[1] : '' }); }
      else J({ ok: false, err: 'connect', reverted: /reverted/.test(out) });
    });
    try { wc.stdin.on('error', () => {}); wc.stdin.end(psk + '\n'); } catch (e) {}
    return;
  }
  if (u.pathname === '/api/net') {
    execFile('sudo', ['-n', '/usr/local/sbin/qvadis-net', 'show'], { timeout: 6000 }, (e, o) => {
      const m = {}; String(o || '').trim().split('\n').forEach((l) => { const i = l.indexOf('='); if (i > 0) m[l.slice(0, i)] = l.slice(i + 1); });
      const ipc = m.ip || ''; const ip = ipc.split('/')[0]; const prefix = ipc.includes('/') ? Number(ipc.split('/')[1]) : 24;
      J({ mode: m.mode || 'dhcp', ip, prefix, gateway: m.gateway || '', dns: (m.dns || '').trim().split(/\s+/).filter(Boolean) });
    });
    return;
  }
  if (u.pathname === '/api/net/set') {
    const mode = u.searchParams.get('mode') || 'dhcp';
    const ipre = /^(\d{1,3}\.){3}\d{1,3}$/;
    if (mode === 'dhcp') {
      execFile('sudo', ['-n', '/usr/local/sbin/qvadis-net', 'dhcp'], { timeout: 90000 }, (e, o) => {
        const out = String(o || ''); J({ ok: !e && /^OK/.test(out), mode: 'dhcp', reverted: /reverted/.test(out) });
      });
      return;
    }
    const ip = (u.searchParams.get('ip') || '').trim();
    const prefix = Math.max(1, Math.min(32, parseInt(u.searchParams.get('prefix')) || 24));
    const gw = (u.searchParams.get('gateway') || '').trim();
    const dns1 = (u.searchParams.get('dns1') || '').trim();
    const dns2 = (u.searchParams.get('dns2') || '').trim();
    if (!ipre.test(ip) || !ipre.test(gw) || (dns1 && !ipre.test(dns1)) || (dns2 && !ipre.test(dns2))) return J({ ok: false, err: 'bad-input' });
    const args = ['-n', '/usr/local/sbin/qvadis-net', 'static', ip + '/' + prefix, gw];
    if (dns1) args.push(dns1);
    if (dns2) args.push(dns2);
    execFile('sudo', args, { timeout: 90000 }, (e, o) => {
      const out = String(o || ''); J({ ok: !e && /^OK/.test(out), mode: 'static', reverted: /reverted/.test(out) });
    });
    return;
  }
  if (u.pathname === '/api/volume') { return J({ volume: CFG.volume }); }
  if (u.pathname === '/api/volume/set') {
    const v0 = parseInt(u.searchParams.get('v')); if (!isFinite(v0)) return J({ ok: false, err: 'v' });
    const v = Math.max(0, Math.min(100, v0));
    CFG.volume = v; saveConfig();
    execFile('amixer', ['-c', HOME_CARD, 'sset', 'PCM', v + '%', 'unmute'], () => {});
    return J({ ok: true, volume: v });
  }
  if (u.pathname === '/api/volume/test') {
    // tono breve para calibrar el volumen (habilitar amplificador)
    pigs(['w', 16, 1]); pigs(['w', 22, 1]); pigs(['w', 23, 1]);
    execFile('aplay', ['-D', 'plughw:' + HOME_CARD, sound('voltone')], () => {});
    return J({ ok: true });
  }
  if (u.pathname === '/api/micvolume') { return J({ micvolume: CFG.micvolume }); }
  if (u.pathname === '/api/micvolume/set') {
    const v0 = parseInt(u.searchParams.get('v')); if (!isFinite(v0)) return J({ ok: false, err: 'v' });
    const v = Math.max(0, Math.min(100, v0));
    CFG.micvolume = v; saveConfig();
    execFile('amixer', ['-c', HOME_CARD, 'sset', 'Mic', v + '%', 'cap'], () => {});
    return J({ ok: true, micvolume: v });
  }
  if (u.pathname === '/api/mic/test') {
    // habilitar micro+altavoz, grabar 3s y reproducir (calibrar micro)
    pigs(['w', 16, 1]); pigs(['w', 22, 1]); pigs(['w', 23, 1]); pigs(['w', 17, 1]); pigs(['w', 27, 1]);
    execFile('sh', ['-c', 'arecord -D plughw:' + HOME_CARD + ' -f S16_LE -r 48000 -c 1 -d 3 /tmp/mictest.wav && aplay -D plughw:' + HOME_CARD + ' /tmp/mictest.wav'], () => {});
    return J({ ok: true });
  }
  // Solo local (no esta en REMOTE_PATHS): la contraseña nunca se devuelve
  if (u.pathname === '/api/ha') {
    const m = CFG.mqtt || {};
    return J(Object.assign({ enabled: !!m.enabled, host: m.host || '', port: m.port || 1883, user: m.user || '', hasPass: !!m.pass, door: !!m.door }, HA.status()));
  }
  if (u.pathname === '/api/ha/set') {
    if (req.method !== 'POST') { res.writeHead(405); return res.end('POST'); }
    readBody(req).then((body) => setHa(body, J)).catch(() => J({ ok: false, err: 'bad-input' }));
    return;
  }
  if (u.pathname === '/api/dnd') { return J(Object.assign({ active: dndActive() }, CFG.dnd)); }
  if (u.pathname === '/api/dnd/set') {
    CFG.dnd = {
      enabled: u.searchParams.get('enabled') === '1',
      sched: u.searchParams.get('sched') === '1',
      from: /^([01]?\d|2[0-3]):[0-5]\d$/.test(u.searchParams.get('from') || '') ? u.searchParams.get('from') : CFG.dnd.from,
      to: /^([01]?\d|2[0-3]):[0-5]\d$/.test(u.searchParams.get('to') || '') ? u.searchParams.get('to') : CFG.dnd.to,
    };
    saveConfig(); return J({ ok: true, dnd: CFG.dnd, active: dndActive() });
  }
  if (u.pathname === '/api/pin') { return J({ set: !!CFG.pin }); }
  if (u.pathname === '/api/pin/verify') {
    if (pinLocked()) return J({ ok: false, locked: true });
    return J({ ok: pinCheck(u.searchParams.get('pin') || '') });
  }
  if (u.pathname === '/api/pin/set') {
    const old = u.searchParams.get('old') || '', nw = u.searchParams.get('new') || '';
    if (CFG.pin) { if (pinLocked()) return J({ ok: false, locked: true, err: 'old' }); if (!pinCheck(old)) return J({ ok: false, err: 'old' }); }
    if (!/^\d{4}$/.test(nw)) return J({ ok: false, err: 'format' });   // el teclado del panel solo admite 4 digitos (con mas, Ajustes quedaria bloqueado)
    CFG.pin = nw; saveConfig(); return J({ ok: true });
  }
  if (u.pathname === '/api/screen') { return J(Object.assign({ orientation: 'vertical' }, CFG.screen)); }
  if (u.pathname === '/api/screen/set') {
    const oa = u.searchParams.get('off_after'), px = u.searchParams.get('proximity');
    if (oa != null) CFG.screen.off_after = parseInt(oa) || 0;
    if (px != null) CFG.screen.proximity = px === '1';
    const ori = u.searchParams.get('orientation');
    if (ori === 'vertical' || ori === 'horizontal') CFG.screen.orientation = ori;
    saveConfig(); return J({ ok: true, screen: CFG.screen });
  }
  if (u.pathname === '/api/calls') { return J(CALLS.slice(-30).reverse()); }
  if (u.pathname === '/api/mobiles') {
    ast('pjsip show contacts').then((c) => {
      J((CFG.mobiles || []).map((x) => ({ ext: x.ext, name: x.name, registered: new RegExp('\\b' + x.ext + '/').test(c), push: !!x.fcm })));
    });
    return;
  }
  if (u.pathname === '/api/mobiles/pair') {
    const name = (u.searchParams.get('name') || 'Móvil').slice(0, 24).trim() || 'Móvil';
    const ext = nextMobileExt();
    const secret = genSecret();
    const token = genSecret() + genSecret(); // token para abrir puerta / ver cámara en remoto
    CFG.mobiles = CFG.mobiles || [];
    CFG.mobiles.push({ name, ext, secret, token, created: Date.now() });
    saveConfig();
    writeMobilesConfig();
    const r = CFG.remote || {};
    return J({ ok: true, name, ext, secret, token, host: lanIP(), port: 5060, tlsPort: 5061, httpsPort: 8443, domain: r.domain || '', certFingerprint: CERT_FP });
  }
  if (u.pathname === '/api/mobiles/remove') {
    const ext = u.searchParams.get('ext') || '';
    removeMobile((x) => x.ext === ext);
    return J({ ok: true });
  }
  if (u.pathname === '/api/mobiles/unpair') {
    // Autoservicio: un movil se desempareja A SI MISMO con su propio token (no por 'ext', que
    // dejaria desemparejar a otro). Es el UNICO camino que la app puede llamar para revocar su
    // token al "Desemparejar": antes solo borraba datos locales y el token seguia valido para
    // siempre en el servidor (/api/mobiles/remove no esta en REMOTE_PATHS: inalcanzable remoto).
    const m = mobileByToken(u, req);
    if (!m) return J({ ok: false, err: 'auth' });
    removeMobile((x) => x === m);   // ya encontrado arriba (mobileByToken); no repetir el escaneo con tokEq
    return J({ ok: true });
  }
  if (u.pathname === '/api/mobiles/fcm') {
    // La app registra su token FCM; se autentica con su token de móvil. El token FCM va en el
    // cuerpo del POST, no en la URL (como el Authorization): si fuera ?fcm=... quedaria en
    // cualquier log de acceso (remoto, por DDNS) y permitiria empujar notificaciones a ese movil.
    const tok = reqToken(u, req, !!(req.socket && req.socket.encrypted));
    const m = (CFG.mobiles || []).find((x) => tokEq(x.token, tok));
    if (!m) return J({ ok: false, err: 'auth' });
    readBody(req).then((body) => {
      const nf = body.slice(0, 400);
      if (m.fcm !== nf) { m.fcm = nf; saveConfig(); }   // la app lo envia en cada apertura: sin cambios no se reescribe la eMMC
      J({ ok: true });
    }).catch(() => J({ ok: false, err: 'body' }));
    return;
  }

  // Estaticos
  let rel = u.pathname === '/' ? '/index.html' : u.pathname;
  rel = path.normalize(rel).replace(/^(\.\.(\/|\\|$))+/, '');
  const fp = path.join(ROOT, rel);
  if (fp !== ROOT && !fp.startsWith(ROOT + path.sep)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(fp, (err, data) => {
    if (err) { res.writeHead(404); return res.end('404'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    });
    res.end(data);
  });
}

// Envoltorio: si un endpoint lanza (síncrono), respondemos 500 y seguimos vivos.
function safeHandle(req, res, remote) {
  try { saveCtx.run({ failed: false }, () => handler(req, res, remote)); }
  catch (e) {
    console.error('handler error:', e && e.stack || e);
    try { if (!res.headersSent) { res.writeHead(500, { 'Content-Type': 'application/json' }); } res.end('{"error":"internal"}'); } catch (_) {}
  }
}
const server = http.createServer((req, res) => safeHandle(req, res, false));
let httpsServer = null;
try {
  const tlsOpt = { cert: fs.readFileSync('/var/lib/qvadis/certs/qvadis.crt'), key: fs.readFileSync('/var/lib/qvadis/certs/qvadis.key') };
  httpsServer = https.createServer(tlsOpt, (req, res) => safeHandle(req, res, true));
} catch (e) { console.error('HTTPS deshabilitado (falta cert en /var/lib/qvadis/certs):', e.message); }

// Sin 'error' en el servidor, un puerto ocupado (EADDRINUSE) acababa en 'uncaughtException' (solo se registra): el proceso
// seguia vivo SIN escuchar, el panel se quedaba sin backend y systemd no lo reiniciaba. Se sale y systemd lo relanza.
server.on('error', (e) => { console.error('servidor HTTP:', e.code || e.message, '-> salgo para que systemd me relance'); process.exit(1); });
if (httpsServer) httpsServer.on('error', (e) => {   // el acceso remoto no debe tumbar el panel: se reintenta
  console.error('servidor HTTPS:', e.code || e.message, '-> reintento en 15 s');
  setTimeout(() => { try { httpsServer.listen(8443, '0.0.0.0'); } catch (x) {} }, 15000).unref();
});
server.listen(PORT, '127.0.0.1', () => {
  // HTTP solo en localhost (lo usa el kiosco); el acceso remoto va por HTTPS :8443 con token
  console.log('qvadis manager escuchando en 127.0.0.1:' + PORT);
  if (httpsServer) httpsServer.listen(8443, '0.0.0.0', () => console.log('qvadis manager HTTPS (remoto) en :8443'));
  // Frecuencia PWM alta en el backlight: a baja frecuencia aparecen lineas
  // verticales (bate con el refresco del LCD). 8 kHz las elimina.
  execFile('pigs', ['pfs', String(BL_GPIO), '8000'], () => {
    setBrightness(curBrightness); // backlight al brillo guardado
  });
  // Volumen guardado del altavoz y micro
  execFile('amixer', ['-c', HOME_CARD, 'sset', 'PCM', (CFG.volume || 80) + '%', 'unmute'], () => {});
  execFile('amixer', ['-c', HOME_CARD, 'sset', 'Mic', (CFG.micvolume || 85) + '%', 'cap'], () => {});
  // Estado seguro de las puertas al arrancar: cerradas (0)
  doorsOffSync(true);
  // Conexion al control de baresip (eventos de llamada)
  bsConnect();
  // Retención de capturas/llamadas (30 días): al arrancar y cada 6 h
  pruneRetention();
  setInterval(pruneRetention, 6 * 3600 * 1000);
  // Reconstruir la config de moviles emparejados (por si Asterisk arrancó antes)
  writeMobilesConfig();
  HA.apply();   // Home Assistant, si esta configurado
  // Dispositivos AEC (home/street) persistentes: los usan el intercom local y baresip (audio movil)
  execFile('sh', ['/opt/qvadis-ui/audio-aec-up.sh'], { env: audioEnv() }, (e) => { if (e) console.error('aec-up', e.message); });
  // DDNS / IP pública: al arrancar y cada 5 min
  updateDdns();
  setInterval(updateDdns, 5 * 60 * 1000);
  updateSipNat();
  setInterval(updateSipNat, 60 * 1000);
  // Auto-check OTA en segundo plano (no bloquea el arranque): a los 40s y luego cada 12h
  const otaCheck = () => { if (CFG.ota && CFG.ota.enabled === false) return; execFile('sudo', ['-n', '/usr/local/sbin/qvadis-ota', 'check'], { timeout: 25000 }, (e, o) => {
    const t = String(o || ''); const m = /local=(\S+)\s+remota=(\S+)/.exec(t);
    OTA_LAST = { ts: Date.now(), local: m ? m[1] : '?', remote: m ? m[2] : '?', available: /update=si/.test(t), configured: !/remota=\?/.test(t) };
    // Aviso a los moviles, una sola vez por version
    if (OTA_LAST.available && CFG.ota.notified !== OTA_LAST.remote) {
      CFG.ota.notified = OTA_LAST.remote; saveConfig();
      sendPush('UMBRAL', 'Actualización de la pantalla disponible: ' + OTA_LAST.remote, { type: 'update', version: OTA_LAST.remote }, '86400s');
    }
  }); };
  setTimeout(otaCheck, 40000);
  setInterval(otaCheck, 12 * 3600 * 1000);
});
