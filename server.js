// Hopshot lobby server: private lobbies joined with a 5-letter code.
// Run with:  npm install  then  npm start   (listens on $PORT, default 8787)
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8787;
const MATCH_MS = +process.env.MATCH_MS || 10 * 60 * 1000; // 10-minute matches
const MAX_PLAYERS = 8;
const KILLS_PER_GUN = 5;
const LAST_TIER = 4; // 5 guns: tiers 0..4
const RESPAWN_MS = 2800;
const TICK_MS = 50; // 20 snapshots per second

const rooms = new Map();
let nextId = 1;

// ---------- PG name filter ----------
const BAD = ['fuck','shit','bitch','cunt','dick','cock','pussy','asshole','bastard','slut','whore','fag','nigg','retard','penis','vagina','porn','sex','nazi','hitler','rape','kys'];
function pgName(n) {
  n = String(n || '').replace(/[^\w \-]/g, '').trim().slice(0, 14);
  const t = n.toLowerCase().replace(/0/g, 'o').replace(/[1!]/g, 'i').replace(/3/g, 'e').replace(/[4@]/g, 'a').replace(/[5$]/g, 's').replace(/7/g, 't').replace(/[^a-z]/g, '');
  return !n || BAD.some(w => t.includes(w)) ? 'Player' : n;
}

const server = http.createServer((req, res) => {
  // health check page: open the server's address in a browser to see it's running
  res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' });
  res.end(`Hopshot server is running. Lobbies open: ${rooms.size}`);
});
const wss = new WebSocketServer({ server, maxPayload: 16 * 1024 });

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() {
  let c;
  do { c = ''; for (let i = 0; i < 5; i++) c += CODE_CHARS[(Math.random() * CODE_CHARS.length) | 0]; } while (rooms.has(c));
  return c;
}
const cleanName = pgName;
const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
const r2 = v => Math.round(v * 100) / 100;

function send(ws, msg) { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); }
function broadcast(room, msg, exceptWs) {
  const s = JSON.stringify(msg);
  for (const p of room.players.values()) if (p.ws !== exceptWs && p.ws.readyState === 1) p.ws.send(s);
}
function lobbyState(room) {
  return { t: 'lobby', code: room.code, host: room.host, playing: !!room.match,
    players: [...room.players.values()].map(p => ({ id: p.id, name: p.name })) };
}
function roster(room) {
  return [...room.players.values()].map(p => ({ id: p.id, name: p.name, kills: p.kills, deaths: p.deaths, tier: p.tier, alive: p.alive }));
}

function startMatch(room) {
  for (const p of room.players.values()) { p.kills = p.deaths = p.tier = 0; p.hp = 100; p.alive = true; p.lastHit = 0; }
  room.match = { endsAt: Date.now() + MATCH_MS, last: Date.now(), iv: null };
  broadcast(room, { t: 'start', left: MATCH_MS, players: roster(room) });
  broadcast(room, lobbyState(room));
  room.match.iv = setInterval(() => tick(room), TICK_MS);
}
function endMatch(room) {
  if (!room.match) return;
  clearInterval(room.match.iv);
  room.match = null;
  broadcast(room, { t: 'end', players: roster(room) });
  broadcast(room, lobbyState(room));
}
function tick(room) {
  const now = Date.now(), dt = (now - room.match.last) / 1000;
  room.match.last = now;
  const s = [];
  for (const p of room.players.values()) {
    if (p.alive && p.hp < 100 && now - p.lastHit > 4000) p.hp = Math.min(100, p.hp + 22 * dt);
    s.push([p.id, r2(p.x), r2(p.y), r2(p.z), r2(p.yaw), p.alive ? 1 : 0, r2(p.vx), r2(p.vz), Math.round(p.hp), p.kills, p.deaths, p.tier, r2(p.h)]);
  }
  broadcast(room, { t: 'snap', s });
  if (now >= room.match.endsAt) endMatch(room);
}
function hit(room, attacker, m) {
  if (!room.match || !attacker.alive) return;
  const v = room.players.get(+m.id);
  if (!v || v === attacker || !v.alive) return;
  const dmg = Math.max(0, Math.min(200, num(m.dmg)));
  if (Math.hypot(v.x - attacker.x, v.y - attacker.y, v.z - attacker.z) > 260) return;
  v.hp -= dmg; v.lastHit = Date.now();
  broadcast(room, { t: 'dmg', v: v.id, by: attacker.id, hp: Math.max(0, Math.round(v.hp)), hs: !!m.hs });
  if (v.hp <= 0) {
    v.alive = false; v.hp = 0; v.deaths++; v.respAt = Date.now() + RESPAWN_MS;
    attacker.kills++;
    attacker.tier = Math.min(LAST_TIER, Math.floor(attacker.kills / KILLS_PER_GUN));
    broadcast(room, { t: 'kill', v: v.id, k: attacker.id, hs: !!m.hs, w: String(m.w || '').slice(0, 20), kk: attacker.kills, kt: attacker.tier, vd: v.deaths });
  }
}

wss.on('connection', ws => {
  let me = null, room = null;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  function leave() {
    if (!room || !me) return;
    room.players.delete(me.id);
    broadcast(room, { t: 'left', id: me.id });
    if (room.players.size === 0) {
      if (room.match) clearInterval(room.match.iv);
      rooms.delete(room.code);
    } else {
      if (room.host === me.id) room.host = room.players.keys().next().value;
      broadcast(room, lobbyState(room));
    }
    room = null; me = null;
  }

  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;

    if (m.t === 'create' || m.t === 'join') {
      if (room) return;
      if (m.t === 'create') {
        room = { code: newCode(), players: new Map(), host: null, match: null };
        rooms.set(room.code, room);
      } else {
        const r = rooms.get(String(m.code || '').toUpperCase().trim());
        if (!r) return send(ws, { t: 'err', msg: 'No lobby with that code.' });
        if (r.players.size >= MAX_PLAYERS) return send(ws, { t: 'err', msg: 'That lobby is full.' });
        room = r;
      }
      me = { id: nextId++, name: cleanName(m.name), ws, x: 0, y: 0, z: 0, yaw: 0, vx: 0, vz: 0, h: 1.75,
        hp: 100, alive: false, kills: 0, deaths: 0, tier: 0, lastHit: 0, respAt: 0 };
      room.players.set(me.id, me);
      if (!room.host) room.host = me.id;
      send(ws, { t: 'joined', you: me.id, code: room.code });
      broadcast(room, lobbyState(room));
      if (room.match) { // joining a match already in progress
        me.alive = true;
        send(ws, { t: 'start', left: room.match.endsAt - Date.now(), players: roster(room) });
        broadcast(room, { t: 'pj', id: me.id, name: me.name }, ws);
      }
      return;
    }
    if (!room || !me) return;
    switch (m.t) {
      case 'start':
        if (me.id === room.host && !room.match) startMatch(room);
        break;
      case 'st':
        if (!Array.isArray(m.p)) return;
        me.x = num(m.p[0]); me.y = num(m.p[1]); me.z = num(m.p[2]);
        me.yaw = num(m.y); me.h = num(m.h, 1.75);
        if (Array.isArray(m.v)) { me.vx = num(m.v[0]); me.vz = num(m.v[1]); }
        break;
      case 'shot':
        if (room.match) broadcast(room, { t: 'shot', id: me.id, a: m.a, b: m.b, s: String(m.s || '').slice(0, 10) }, ws);
        break;
      case 'hit':
        hit(room, me, m);
        break;
      case 'respawn':
        if (room.match && !me.alive && Date.now() >= me.respAt) { me.alive = true; me.hp = 100; me.lastHit = 0; }
        break;
      case 'chat': { // quick chat: only preset phrase numbers are relayed, so chat stays PG
        const i = m.i | 0, now = Date.now();
        if (i < 0 || i > 7 || now - (me.lastChat || 0) < 1200) return;
        me.lastChat = now;
        broadcast(room, { t: 'chat', id: me.id, i });
        break;
      }
      case 'leave':
        leave();
        break;
    }
  });
  ws.on('close', leave);
});

// drop dead connections
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false; ws.ping();
  }
}, 15000);

server.listen(PORT, () => console.log(`Hopshot server listening on port ${PORT}`));
