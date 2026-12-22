'use strict';
// Integración con Home Assistant por MQTT 3.1.1 (descubrimiento automático). Cliente mínimo, sin dependencias.
// Solo QoS 0 y sesión limpia: nada se encola mientras la pantalla está desconectada.
const net = require('net');
const fs = require('fs');

const PREFIX = 'homeassistant';
const OUTCOME = { sonando: 'Sonando', atendida: 'Atendida', perdida: 'Perdida', dnd: 'No molestar', foto: 'Foto' };

function str(s) { const b = Buffer.from(String(s), 'utf8'); const l = Buffer.alloc(2); l.writeUInt16BE(b.length); return Buffer.concat([l, b]); }
function packet(head, body) {
  const len = []; let n = body.length;
  do { let d = n % 128; n = Math.floor(n / 128); if (n > 0) d |= 128; len.push(d); } while (n > 0);
  return Buffer.concat([Buffer.from([head, ...len]), body]);
}

// opts: getConfig() -> CFG.mqtt, getState() -> {dnd, last, photoFile}, getAux() -> nombre|null,
//       getFront() -> nombre, openDoor('front'|'aux', cb), setDnd(on), version, log
module.exports = function createHA(opts) {
  const log = opts.log || console.log;
  let sock = null, cur = null, buf = Buffer.alloc(0), up = false, lastRx = 0;
  let retry = null, delay = 5000, pinger = null, sent = {}, syncPending = false;
  const relock = {};
  let status = { state: 'off', error: '' };

  const topic = (t) => (cur ? cur.id : '') + '/' + t;   // sin HA activo cur es null (publish ya lo descarta)
  const send = (b) => { if (sock && !sock.destroyed) sock.write(b); };
  const publish = (t, payload, retain) => {
    if (!up) return;
    send(packet(0x30 | (retain ? 1 : 0), Buffer.concat([str(t), Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload))])));
  };

  // objeto de HA -> puerta y subtopico
  const DOOR = { door: 'front', door_aux: 'aux' };
  const doorOn = (obj) => cur.door && (obj === 'door' || !!cur.aux);

  // [componente, objeto, configuración]; las puertas solo existen con el permiso (y la auxiliar, si esta activada)
  function entities() {
    const own = (name, extra) => Object.assign({ name, availability_topic: topic('status') }, extra);
    return [
      ['event', 'doorbell', own('Timbre', { state_topic: topic('ring'), event_types: ['ring'], device_class: 'doorbell' })],
      ['image', 'photo', own('Última foto', { image_topic: topic('photo'), content_type: 'image/jpeg' })],
      ['sensor', 'call', own('Última llamada', { state_topic: topic('call'), json_attributes_topic: topic('call/info'), device_class: 'enum', options: Object.values(OUTCOME) })],
      ['switch', 'dnd', own('No molestar', { state_topic: topic('dnd'), command_topic: topic('dnd/set') })],
      ['binary_sensor', 'online', { name: 'Conexión', state_topic: topic('status'), payload_on: 'online', payload_off: 'offline', device_class: 'connectivity', entity_category: 'diagnostic' }],
      ...Object.keys(DOOR).map((o) => ['lock', o, doorOn(o)
        ? own(o === 'door' ? cur.front : cur.aux, { state_topic: topic(o), command_topic: topic(o + '/set') }) : null]),
    ];
  }
  const configTopic = (comp, obj) => PREFIX + '/' + comp + '/' + cur.id + '/' + obj + '/config';
  function announce() {
    const device = { identifiers: [cur.id], name: 'UMBRAL', manufacturer: 'UMBRAL', model: 'Videoportero', sw_version: opts.version || '' };
    entities().forEach(([comp, obj, c]) => publish(configTopic(comp, obj), c ? JSON.stringify(Object.assign({ unique_id: cur.id + '_' + obj, device }, c)) : '', true));
    publish(topic('status'), 'online', true);
    Object.keys(DOOR).forEach((o) => publish(topic(o), doorOn(o) ? 'LOCKED' : '', true));
    sent = {};
    sync();
  }
  // Al desactivar (o cambiar de servidor) se borra de Home Assistant todo lo publicado
  function remove() {
    entities().forEach(([comp, obj]) => publish(configTopic(comp, obj), '', true));
    ['status', 'photo', 'call', 'call/info', 'dnd', ...Object.keys(DOOR)].forEach((t) => publish(topic(t), '', true));
  }

  function changed(key, value) { if (sent[key] === value) return false; sent[key] = value; return true; }
  function flush() {
    syncPending = false;
    if (!up) return;
    const s = opts.getState();
    const dnd = s.dnd ? 'ON' : 'OFF';
    if (changed('dnd', dnd)) publish(topic('dnd'), dnd, true);
    if (s.last) {
      const info = JSON.stringify({ fecha: new Date(s.last.ts).toISOString() });
      if (changed('info', info)) publish(topic('call/info'), info, true);
      const o = OUTCOME[s.last.outcome];
      if (o && changed('call', o)) publish(topic('call'), o, true);
    }
    if (s.photoFile && changed('photo', s.photoFile)) {
      fs.readFile(s.photoFile, (e, d) => { if (!e) publish(topic('photo'), d, true); });
    }
  }
  function sync() { if (up && !syncPending) { syncPending = true; setImmediate(flush); } }
  function ring() { publish(topic('ring'), JSON.stringify({ event_type: 'ring' }), false); }

  function command(t, payload, retained) {
    if (t === PREFIX + '/status') { if (payload === 'online') announce(); return; }
    // Una orden retenida se repetiria en cada reconexion (abriendo la puerta sola): se ignoran siempre
    if (retained) { log('mqtt: orden retenida ignorada en ' + t); return; }
    if (t === topic('dnd/set') && (payload === 'ON' || payload === 'OFF')) { opts.setDnd(payload === 'ON'); sync(); return; }
    const obj = Object.keys(DOOR).find((o) => t === topic(o + '/set'));
    if (!obj || !doorOn(obj)) return;
    if (payload !== 'UNLOCK') { publish(topic(obj), 'LOCKED', true); return; }
    opts.openDoor(DOOR[obj], (ok) => {
      if (!ok) { publish(topic(obj), 'LOCKED', true); return; }
      publish(topic(obj), 'UNLOCKED', true);
      clearTimeout(relock[obj]);
      relock[obj] = setTimeout(() => publish(topic(obj), 'LOCKED', true), 3000);
    });
  }

  function handle(head, body) {
    const type = head >> 4;
    if (type === 2) { // CONNACK
      if (body[1] !== 0) {
        status = { state: 'error', error: body[1] === 4 || body[1] === 5 ? 'usuario o contraseña no válidos' : 'conexión rechazada (' + body[1] + ')' };
        sock.destroy(); return;
      }
      up = true; delay = 5000; status = { state: 'connected', error: '' };
      const subs = [PREFIX + '/status', topic('dnd/set'), ...Object.keys(DOOR).map((o) => topic(o + '/set'))];
      send(packet(0x82, Buffer.concat([Buffer.from([0, 1]), ...subs.map((s) => Buffer.concat([str(s), Buffer.from([0])]))])));
      announce();
    } else if (type === 3) { // PUBLISH (QoS 0, como la suscripcion)
      if (body.length < 2 || (head & 6)) return;
      const n = body.readUInt16BE(0);
      command(body.slice(2, 2 + n).toString('utf8'), body.slice(2 + n).toString('utf8'), (head & 1) === 1);
    }
  }
  function parse() {
    for (;;) {
      let len = 0, mult = 1, i = 1, more = true;
      while (more) {
        if (i >= buf.length) return;
        len += (buf[i] & 127) * mult; mult *= 128; more = (buf[i] & 128) !== 0; i++;
        if (i > 5) { sock.destroy(); return; }
      }
      if (len > 65536) { sock.destroy(); return; }   // solo esperamos ordenes cortas
      if (buf.length < i + len) return;
      const head = buf[0], body = buf.slice(i, i + len);
      buf = buf.slice(i + len);
      handle(head, body);
      if (!sock || sock.destroyed) return;
    }
  }

  function connect() {
    clearTimeout(retry);
    if (!cur) return;
    const c = cur, sk = net.connect(c.port, c.host);
    sock = sk; buf = Buffer.alloc(0); lastRx = Date.now();
    status = { state: 'connecting', error: status.error };
    sk.setNoDelay(true);
    sk.on('connect', () => {
      let flags = 0x02 | 0x04 | 0x20; // sesion limpia + testamento retenido
      const tail = [str(c.id), str(topic('status')), str('offline')];
      if (c.user) { flags |= 0x80; tail.push(str(c.user)); if (c.pass) { flags |= 0x40; tail.push(str(c.pass)); } }
      send(packet(0x10, Buffer.concat([str('MQTT'), Buffer.from([4, flags, 0, 60]), ...tail])));
    });
    sk.on('data', (d) => { if (sk !== sock) return; lastRx = Date.now(); buf = Buffer.concat([buf, d]); parse(); });
    sk.on('error', (e) => { if (sk === sock) status = { state: 'error', error: e.code || e.message }; });
    sk.on('close', () => {
      if (sk !== sock) return;
      up = false; sock = null;
      if (status.state !== 'error') status = { state: 'error', error: 'conexión cerrada' };
      retry = setTimeout(connect, delay); delay = Math.min(delay * 2, 60000);
    });
  }
  function stop(cleanup) {
    clearTimeout(retry); clearInterval(pinger); Object.values(relock).forEach(clearTimeout);
    const sk = sock;
    if (sk) {
      if (up) { if (cleanup) remove(); else publish(topic('status'), 'offline', true); sk.end(packet(0xE0, Buffer.alloc(0))); setTimeout(() => sk.destroy(), 2000).unref(); }
      else sk.destroy();
    }
    sock = null; up = false; cur = null; status = { state: 'off', error: '' };
  }
  // Aplica la configuracion actual (al arrancar y al guardar en Ajustes)
  function apply() {
    const m = opts.getConfig() || {};
    const next = m.enabled && m.host && m.id ? { id: m.id, host: m.host, port: m.port || 1883, user: m.user || '', pass: m.pass || '', door: !!m.door, front: (opts.getFront && opts.getFront()) || 'Puerta', aux: m.door && opts.getAux() || null } : null;
    if (JSON.stringify(next) === JSON.stringify(cur)) return;
    const moved = cur && next && (cur.host !== next.host || cur.port !== next.port);
    if (cur) stop(!next || moved);
    if (!next) return;
    cur = next; delay = 5000;
    pinger = setInterval(() => {
      if (!sock) return;
      if (Date.now() - lastRx > (up ? 90000 : 15000)) { status = { state: 'error', error: 'sin respuesta' }; sock.destroy(); return; }
      if (up) send(packet(0xC0, Buffer.alloc(0)));
    }, 10000);
    connect();
  }

  return { apply, sync, ring, status: () => status };
};
