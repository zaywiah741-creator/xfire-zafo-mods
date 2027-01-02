'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 8080);
const ROOT = __dirname;
const BUILD = 'xfire/1.4.4';
const PVP_R = 24;
const MAX_HP = 200;
const PREP_MS = 5000;
const USERS_FILE = path.join(ROOT, 'users.json');

// Exact weapon stats matching index.html WEAPONS table
const WEAPONS = {
  ak:      { mag: 56, base: 43.8, headBase: 109.5, proxMax: 1.6, proxMin: 0.3,  falloff: 0.08, cap: 175, near: 0, drain: 0  },
  deagle:  { mag: 15, base: 90,   headBase: 480,   proxMax: 1.3, proxMin: 0.5,  falloff: 0.05, cap: 480, near: 0, drain: 0  },
  shotgun: { mag: 8,  base: 20,   headBase: 128,   proxMax: 1.4, proxMin: 0.35, falloff: 0.07, cap: 128, near: 0, drain: 0  },
  digo:    { mag: 6,  base: 101,  headBase: 202,   proxMax: 1.0, proxMin: 1.0,  falloff: 0,    cap: 202, near: 0, drain: 0  },
  xto:     { mag: 30, base: 50,   headBase: 110,   proxMax: 1.0, proxMin: 0.3,  falloff: 0.10, cap: 110, near: 5, drain: 30 },
};

// Persistent simple account store (user -> { passHash, salt })
let users = {};
try {
  if (fs.existsSync(USERS_FILE)) users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
} catch (_) { users = {}; }

function saveUsers() {
  try { fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2)); } catch (_) {}
}
function hashPass(pass, salt) {
  return crypto.createHash('sha256').update(salt + ':' + pass).digest('hex');
}
function makeToken() {
  return crypto.randomBytes(18).toString('hex');
}

// ==================== ZERO-DEP RFC6455 WEBSOCKET ====================
function wsAcceptKey(key) {
  return crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}
function encodeWsFrame(str) {
  const payload = Buffer.from(str, 'utf8');
  const len = payload.length;
  let hdr;
  if (len < 126) {
    hdr = Buffer.alloc(2); hdr[0] = 0x81; hdr[1] = len;
  } else if (len < 65536) {
    hdr = Buffer.alloc(4); hdr[0] = 0x81; hdr[1] = 126; hdr.writeUInt16BE(len, 2);
  } else {
    hdr = Buffer.alloc(10); hdr[0] = 0x81; hdr[1] = 127; hdr.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([hdr, payload]);
}
function decodeWsFrames(buf, onMsg) {
  let off = 0;
  while (off + 2 <= buf.length) {
    const b0 = buf[off], b1 = buf[off + 1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f, hdrLen = 2;
    if (len === 126) {
      if (off + 4 > buf.length) break;
      len = buf.readUInt16BE(off + 2); hdrLen = 4;
    } else if (len === 127) {
      if (off + 10 > buf.length) break;
      len = Number(buf.readBigUInt64BE(off + 2)); hdrLen = 10;
    }
    const total = hdrLen + (masked ? 4 : 0) + len;
    if (off + total > buf.length) break;
    const out = Buffer.alloc(len);
    if (masked) {
      const mStart = off + hdrLen, dStart = mStart + 4;
      for (let i = 0; i < len; i++) out[i] = buf[dStart + i] ^ buf[mStart + (i & 3)];
    } else {
      buf.copy(out, 0, off + hdrLen, off + hdrLen + len);
    }
    off += total;
    if (opcode === 0x8) return { close: true, rest: Buffer.alloc(0) };
    if (opcode === 0x1) onMsg(out.toString('utf8'));
    if (opcode === 0x9) { /* ping ignored or handled */ }
  }
  return { close: false, rest: buf.slice(off) };
}

// ==================== CLIENTS, TOKENS, QUEUES, MATCHES ====================
let nextClientId = 1;
let nextMatchId = 1;
const clients = new Map();       // clientId -> client
const userToClient = new Map();  // userName -> clientId
const tokens = new Map();        // token -> userName
const queue1v1 = [];             // [clientId, ...]
const queueBR = [];              // [clientId, ...]
const matches = new Map();       // matchId -> match
const mmQueues = new Map();      // modeKey ('1v1' | '1v1-ranked' | 'br') -> [clientId, ...]
let nextMmRoom = 1;

function getMmQueue(modeKey) {
  let q = mmQueues.get(modeKey);
  if (!q) { q = []; mmQueues.set(modeKey, q); }
  // prune disconnected clients
  for (let i = q.length - 1; i >= 0; i--) {
    const c = clients.get(q[i]);
    if (!c || c.closed) q.splice(i, 1);
  }
  return q;
}
function broadcastMmUpdate(modeKey) {
  const q = getMmQueue(modeKey);
  const need = modeKey.startsWith('1v1') ? 2 : 2;
  const payload = { t: 'mm_update', mode: modeKey, found: q.length, need, eta: q.length >= need ? 1 : 10 };
  for (const cid of q) {
    const c = clients.get(cid);
    if (c && !c.closed) sendTo(c, payload);
  }
}
function tryMmMatch(modeKey) {
  const q = getMmQueue(modeKey);
  const need = 2;
  if (q.length >= need) {
    const pickedIds = q.splice(0, need);
    const room = 'mm_' + modeKey + '_' + (nextMmRoom++);
    const plist = pickedIds.map(cid => {
      const c = clients.get(cid);
      return { id: cid, name: (c && c.name) || 'Player', outfit: (c && c.profile && (c.profile.outfit || c.profile.o)) || null };
    });
    for (const cid of pickedIds) {
      const c = clients.get(cid);
      if (c && !c.closed) {
        c.mmMode = null;
        c.room = room;
        sendTo(c, { t: 'mm_match', mode: modeKey, room, players: plist });
      }
    }
    broadcastMmUpdate(modeKey);
    console.log(`[MM] Matched ${room}: ${plist.map(p => p.name).join(' vs ')}`);
  } else {
    broadcastMmUpdate(modeKey);
  }
}

function sendTo(c, obj) {
  if (!c || c.closed) return;
  try { c.socket.write(encodeWsFrame(JSON.stringify(obj))); } catch (_) {}
}
function broadcastMatch(m, obj) {
  const raw = encodeWsFrame(JSON.stringify(obj));
  for (const p of m.players.values()) {
    const c = clients.get(p.id);
    if (c && !c.closed) { try { c.socket.write(raw); } catch (_) {} }
  }
}

function defaultAmmoMap() {
  const map = {};
  for (const [k, w] of Object.entries(WEAPONS)) map[k] = w.mag;
  return map;
}

// Two exact opposite spawn sides for 1v1 mode matching index.html pen clamping!
function getSpawnForSide(mode, side, idx) {
  if (mode === '1v1') {
    if (side === 'B') {
      // North red pen: z in [-PVP_R + 0.4, -PVP_R + 7.6], facing South (+Z -> yaw Math.PI)
      return { side: 'B', x: 0, y: 0, z: -PVP_R + 4.0, yaw: Math.PI, pitch: 0 };
    }
    // South red pen: z in [PVP_R - 7.6, PVP_R - 0.4], facing North (-Z -> yaw 0)
    return { side: 'A', x: 0, y: 0, z: PVP_R - 4.0, yaw: 0, pitch: 0 };
  }
  const angle = (idx * 2 * Math.PI) / 4;
  const r = 24;
  return {
    side: side || 'A',
    x: +(Math.cos(angle) * r).toFixed(2),
    y: 0,
    z: +(Math.sin(angle) * r).toFixed(2),
    yaw: Math.atan2(Math.cos(angle), Math.sin(angle)),
    pitch: 0,
  };
}

function serializePlayer(p, serverTime) {
  return {
    id: p.id,
    name: p.name,
    developer: false,
    profile: p.profile || {},
    spawnSide: p.spawnSide,
    alive: p.alive,
    disconnected: !!p.disconnected,
    hp: Math.round(p.hp),
    armor: p.armor ? 1 : 0,
    helmet: p.helmet ? 1 : 0,
    xarmor: !!p.xarmor,
    medkits: p.medkits,
    weapon: p.weapon,
    ammo: p.ammoByWeapon[p.weapon] ?? 0,
    ammoByWeapon: p.ammoByWeapon,
    x: p.x, y: p.y, z: p.z,
    yaw: p.yaw, pitch: p.pitch,
    crouch: !!p.crouch,
    jump: !!p.jump,
    animation: p.animation || 'idle',
    emote: p.emote || null,
    seq: p.seq || 0,
    serverTime: serverTime || Date.now(),
  };
}

function createMatch(mode, clientList) {
  const matchId = 'm_' + (nextMatchId++);
  const now = Date.now();
  const m = {
    id: matchId,
    mode,
    round: 1,
    phase: 'prep', // 'prep' | 'live' | 'ended'
    prepEndsAt: now + PREP_MS,
    players: new Map(), // clientId -> playerState
    readyNext: new Set(),
    createdAt: now,
  };

  clientList.forEach((c, idx) => {
    const side = idx === 0 ? 'A' : (idx === 1 ? 'B' : (idx % 2 === 0 ? 'A' : 'B'));
    const sp = getSpawnForSide(mode, side, idx);
    const ammoByWeapon = defaultAmmoMap();
    m.players.set(c.id, {
      id: c.id,
      name: c.user || c.name || 'Player',
      profile: c.profile || {},
      spawnSide: side,
      spawn: sp,
      alive: true,
      disconnected: false,
      hp: MAX_HP,
      armor: false,
      helmet: false,
      xarmor: false,
      medkits: 2,
      weapon: 'ak',
      ammoByWeapon,
      x: sp.x, y: sp.y, z: sp.z,
      yaw: sp.yaw, pitch: 0,
      crouch: false, jump: false,
      animation: 'idle', emote: null,
      seq: 0,
      kills: 0,
      deaths: 0,
    });
    c.matchId = matchId;
  });

  matches.set(matchId, m);
  emitMatchStart(m, 'match_start');
  schedulePrepEnd(m);
  console.log(`[Match ${matchId}] Started ${mode} with ${clientList.map(c => `${c.name}(${m.players.get(c.id).spawnSide})`).join(' vs ')}`);
  return m;
}

function emitMatchStart(m, msgType) {
  const now = Date.now();
  const roster = [...m.players.values()].map(p => serializePlayer(p, now));
  for (const p of m.players.values()) {
    const c = clients.get(p.id);
    if (!c || c.closed) continue;
    sendTo(c, {
      t: msgType,
      protocol: BUILD,
      matchId: m.id,
      roomId: m.id,
      mode: m.mode,
      round: m.round,
      selfId: p.id,
      prepEndsAt: m.prepEndsAt,
      spawn: p.spawn,
      state: serializePlayer(p, now),
      players: roster,
    });
  }
}

function schedulePrepEnd(m) {
  const roundNum = m.round;
  setTimeout(() => {
    const cur = matches.get(m.id);
    if (!cur || cur.round !== roundNum || cur.phase !== 'prep') return;
    cur.phase = 'live';
    broadcastMatch(cur, { t: 'match_phase', matchId: cur.id, phase: 'live' });
  }, PREP_MS);
}

function startNextRound(m) {
  m.round++;
  m.phase = 'prep';
  m.prepEndsAt = Date.now() + PREP_MS;
  m.readyNext.clear();
  const arr = [...m.players.values()];
  arr.forEach((p, idx) => {
    // Swap sides A <-> B on each new round for fairness!
    const newSide = p.spawnSide === 'A' ? 'B' : 'A';
    const sp = getSpawnForSide(m.mode, newSide, idx);
    p.spawnSide = newSide;
    p.spawn = sp;
    p.alive = true;
    p.hp = MAX_HP;
    p.ammoByWeapon = defaultAmmoMap();
    p.x = sp.x; p.y = sp.y; p.z = sp.z;
    p.yaw = sp.yaw; p.pitch = 0;
    p.crouch = false; p.jump = false;
    p.animation = 'idle'; p.emote = null;
  });
  emitMatchStart(m, 'match_round');
  schedulePrepEnd(m);
}

function tryMatchmake(mode) {
  const q = mode === '1v1' ? queue1v1 : queueBR;
  // Prune closed/already-matched clients
  for (let i = q.length - 1; i >= 0; i--) {
    const c = clients.get(q[i]);
    if (!c || c.closed || c.matchId) q.splice(i, 1);
  }
  const need = mode === '1v1' ? 2 : 2;
  if (q.length >= need) {
    const picked = q.splice(0, need).map(id => clients.get(id)).filter(Boolean);
    createMatch(mode, picked);
  }
}

// ==================== SERVER-SIDE HIT DETECTION ====================
function rayHitPlayer(origin, dir, target) {
  const dx = dir.x, dy = dir.y, dz = dir.z;
  const len = Math.hypot(dx, dy, dz);
  if (!len || !Number.isFinite(len)) return null;
  const ux = dx / len, uy = dy / len, uz = dz / len;

  // Target capsule/cylinder: feet at target.y, head top at target.y + 1.85 (or 1.35 crouching)
  const height = target.crouch ? 1.35 : 1.85;
  const headY = target.y + (target.crouch ? 1.12 : 1.56);
  const cx = target.x, cz = target.z;
  const bodyRadius = 0.58;

  // Project target XZ onto ray XZ
  const vx = cx - origin.x, vz = cz - origin.z;
  const horizLen2 = ux * ux + uz * uz;
  let t = horizLen2 > 1e-6 ? (vx * ux + vz * uz) / horizLen2 : 0;
  if (t < 0 || t > 180) return null;

  const px = origin.x + ux * t;
  const py = origin.y + uy * t;
  const pz = origin.z + uz * t;

  const radialDist = Math.hypot(px - cx, pz - cz);
  if (radialDist > bodyRadius) return null;
  if (py < target.y - 0.1 || py > target.y + height + 0.18) return null;

  const head = Math.abs(py - headY) < 0.34 && radialDist < 0.38;
  return { dist: t, head, point: { x: +px.toFixed(2), y: +py.toFixed(2), z: +pz.toFixed(2) } };
}

function calcDamage(w, dist, head, target) {
  let base = head ? w.headBase : w.base;
  if (w.falloff > 0) {
    const eff = Math.max(0, dist - (w.near || 0));
    const mult = Math.max(w.proxMin, Math.min(w.proxMax, w.proxMax - eff * w.falloff));
    base *= mult;
  }
  base = Math.min(w.cap, base);
  if (head && target.helmet) base *= 0.5;
  if (!head && (target.armor || target.xarmor)) base *= 0.5;
  return Math.max(1, Math.round(base));
}

// Exact oriented cover wall boxes from index.html (pvpObstacles)
const PVP_WALLS = [
  { x:0,   z:0,   w:2.6, h:1.6, d:0.5, rotY:0.4  },
  { x:8,   z:5,   w:3.0, h:1.8, d:0.5, rotY:0.3  },
  { x:-8,  z:-5,  w:3.0, h:1.8, d:0.5, rotY:-0.3 },
  { x:-9,  z:7,   w:2.4, h:1.6, d:0.5, rotY:0.9  },
  { x:9,   z:-7,  w:2.4, h:1.6, d:0.5, rotY:0.9  },
  { x:0,   z:12,  w:4.0, h:1.8, d:0.5, rotY:0    },
  { x:0,   z:-12, w:4.0, h:1.8, d:0.5, rotY:0    },
  { x:13,  z:0,   w:0.5, h:1.8, d:4.0, rotY:0    },
  { x:-13, z:0,   w:0.5, h:1.8, d:4.0, rotY:0    },
  { x:5,   z:-3,  w:2.0, h:1.6, d:0.5, rotY:1.1  },
  { x:-5,  z:3,   w:2.0, h:1.6, d:0.5, rotY:1.1  },
  { x:4,   z:9,   w:2.2, h:1.6, d:0.5, rotY:-0.6 },
  { x:-4,  z:-9,  w:2.2, h:1.6, d:0.5, rotY:-0.6 },
];

function rayHitOBB(origin, dir, box) {
  const c = Math.cos(box.rotY), s = Math.sin(box.rotY);
  // Translate origin into box-local space and rotate by -rotY
  const ox0 = origin.x - box.x, oz0 = origin.z - box.z;
  const ox =  ox0 * c - oz0 * s;
  const oy =  origin.y - box.h * 0.5;
  const oz =  ox0 * s + oz0 * c;
  const dx =  dir.x * c - dir.z * s;
  const dy =  dir.y;
  const dz =  dir.x * s + dir.z * c;

  const hx = box.w * 0.5, hy = box.h * 0.5, hz = box.d * 0.5;
  let tmin = -Infinity, tmax = Infinity;

  const slab = (o, d, h) => {
    if (Math.abs(d) < 1e-8) return (o >= -h && o <= h);
    let t1 = (-h - o) / d, t2 = (h - o) / d;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    return tmin <= tmax;
  };
  if (!slab(ox, dx, hx) || !slab(oy, dy, hy) || !slab(oz, dz, hz)) return null;
  if (tmax < 0) return null;
  return tmin >= 0 ? tmin : tmax;
}

function getArenaWallHitDist(origin, dir, mode) {
  const len = Math.hypot(dir.x, dir.y, dir.z);
  if (!len || !Number.isFinite(len)) return 180;
  const u = { x: dir.x / len, y: dir.y / len, z: dir.z / len };
  let minDist = 180;
  // Floor hit
  if (u.y < -1e-6 && origin.y > 0) {
    const tf = -origin.y / u.y;
    if (tf > 0 && tf < minDist) minDist = tf;
  }
  if (mode === '1v1') {
    // 4 outer room walls
    if (u.x > 1e-6) { const t = (PVP_R - origin.x) / u.x; if (t > 0 && t < minDist) minDist = t; }
    if (u.x < -1e-6) { const t = (-PVP_R - origin.x) / u.x; if (t > 0 && t < minDist) minDist = t; }
    if (u.z > 1e-6) { const t = (PVP_R - origin.z) / u.z; if (t > 0 && t < minDist) minDist = t; }
    if (u.z < -1e-6) { const t = (-PVP_R - origin.z) / u.z; if (t > 0 && t < minDist) minDist = t; }
    // All 13 cover walls
    for (let i = 0; i < PVP_WALLS.length; i++) {
      const t = rayHitOBB(origin, u, PVP_WALLS[i]);
      if (t !== null && t > 0.01 && t < minDist) minDist = t;
    }
  }
  return minDist;
}

function handleShot(c, m, msg) {
  const shooter = m.players.get(c.id);
  if (!shooter || !shooter.alive) return;
  if (m.phase === 'prep') {
    sendTo(c, { t: 'shot_reject', reason: 'prep', ammo: shooter.ammoByWeapon[shooter.weapon], hp: shooter.hp });
    return;
  }
  if (m.phase !== 'live') return;

  const wKey = WEAPONS[msg.weapon] ? msg.weapon : shooter.weapon;
  const w = WEAPONS[wKey];
  shooter.weapon = wKey;
  if (typeof shooter.ammoByWeapon[wKey] !== 'number') shooter.ammoByWeapon[wKey] = w.mag;
  shooter.ammoByWeapon[wKey] = Math.max(0, shooter.ammoByWeapon[wKey] - 1);

  const origin = msg.origin || { x: shooter.x, y: shooter.y + 1.5, z: shooter.z };
  const dirs = Array.isArray(msg.dirs) ? msg.dirs.slice(0, 12) : [];

  const hits = [];
  const maxDists = [];
  for (const dir of dirs) {
    const wallDist = getArenaWallHitDist(origin, dir, m.mode);
    let best = null, bestTarget = null;
    for (const target of m.players.values()) {
      if (target.id === shooter.id || !target.alive) continue;
      const h = rayHitPlayer(origin, dir, target);
      // Bullet must hit the player STRICTLY BEFORE any wall!
      if (h && h.dist < wallDist && (!best || h.dist < best.dist)) { best = h; bestTarget = target; }
    }
    maxDists.push(+(best ? best.dist : wallDist).toFixed(2));
    if (best && bestTarget) {
      let dmg = calcDamage(w, best.dist, best.head, bestTarget);
      bestTarget.hp = Math.max(0, bestTarget.hp - dmg);
      // XTO Blood Drain (blocked by rare xarmor)
      if (w.drain > 0 && !bestTarget.xarmor) {
        bestTarget.hp = Math.max(0, bestTarget.hp - w.drain);
        shooter.hp = Math.min(MAX_HP, shooter.hp + w.drain);
        dmg += w.drain;
      }
      hits.push({ damage: dmg, head: best.head, point: best.point });
      broadcastMatch(m, { t: 'player_state', matchId: m.id, player: serializePlayer(bestTarget, Date.now()), serverTime: Date.now() });

      if (bestTarget.hp <= 0 && bestTarget.alive) {
        bestTarget.alive = false;
        bestTarget.deaths++;
        shooter.kills++;
        broadcastMatch(m, { t: 'player_dead', matchId: m.id, playerId: bestTarget.id, killerId: shooter.id });
        checkMatchEnd(m);
      }
    }
  }

  // Broadcast bullet tracer FX with wall-clipped maxDists so enemy bullets visibly stop at walls!
  broadcastMatch(m, { t: 'shot_fx', matchId: m.id, shooterId: shooter.id, weapon: wKey, origin, dirs, maxDists });
  sendTo(c, { t: 'hit_confirm', matchId: m.id, ammo: shooter.ammoByWeapon[wKey], hp: shooter.hp, hits });
}

function checkMatchEnd(m) {
  if (m.phase === 'ended') return;
  const alive = [...m.players.values()].filter(p => p.alive);
  if (alive.length <= 1) {
    m.phase = 'ended';
    const winnerId = alive[0] ? alive[0].id : null;
    const results = [...m.players.values()].map(p => ({
      id: p.id,
      name: p.name,
      won: p.id === winnerId,
      kills: p.kills,
      deaths: p.deaths,
      rewardTokens: p.id === winnerId ? 150 : 50,
    }));
    broadcastMatch(m, { t: 'match_end', matchId: m.id, results });
  }
}

function removeFromMatch(c) {
  const m = c.matchId ? matches.get(c.matchId) : null;
  if (!m) return;
  const p = m.players.get(c.id);
  if (p) {
    p.disconnected = true;
    broadcastMatch(m, { t: 'player_disconnected', matchId: m.id, playerId: p.id });
  }
  c.matchId = null;
  // Clean up if nobody left connected
  const anyLeft = [...m.players.values()].some(pl => {
    const cl = clients.get(pl.id);
    return cl && !cl.closed && cl.matchId === m.id;
  });
  if (!anyLeft) matches.delete(m.id);
}

// Broadcast 20 Hz snapshots for active matches
setInterval(() => {
  const now = Date.now();
  for (const m of matches.values()) {
    if (m.phase === 'ended') continue;
    const playersArr = [...m.players.values()].map(p => serializePlayer(p, now));
    broadcastMatch(m, { t: 'match_snapshot', matchId: m.id, serverTime: now, players: playersArr });
  }
}, 50);

// ==================== HTTP STATIC SERVER (WITH RANGE SUPPORT) ====================
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.svg': 'image/svg+xml',
};

const server = http.createServer((req, res) => {
  const rawUrl = decodeURIComponent((req.url || '/').split('?')[0]);
  if (rawUrl === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (rawUrl === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: true,
      server: 'XFire 1.4.4 — Two-Sided 1v1 & BR Server',
      build: BUILD,
      online: clients.size,
      queue1v1: queue1v1.length,
      queueBR: queueBR.length,
      activeMatches: matches.size,
    }));
    return;
  }

  let filePath = path.join(ROOT, rawUrl === '/' ? 'index.html' : rawUrl);
  if (!filePath.startsWith(ROOT)) { res.writeHead(403); res.end('Forbidden'); return; }

  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); res.end('Not found'); return; }
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME[ext] || 'application/octet-stream';
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d+)-(\d*)/.exec(range);
      if (m) {
        const start = parseInt(m[1], 10);
        const end = m[2] ? Math.min(parseInt(m[2], 10), st.size - 1) : st.size - 1;
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${st.size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1,
          'Content-Type': contentType,
        });
        fs.createReadStream(filePath, { start, end }).pipe(res);
        return;
      }
    }
    res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': st.size, 'Accept-Ranges': 'bytes' });
    fs.createReadStream(filePath).pipe(res);
  });
});

// ==================== WEBSOCKET HANDLER ====================
server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${wsAcceptKey(key)}\r\n\r\n`
  );

  const id = 'c_' + (nextClientId++);
  const c = { id, socket, closed: false, name: 'Player-' + id, user: null, profile: {}, avatar: null, matchId: null, room: null };
  clients.set(id, c);

  let buf = Buffer.alloc(0);
  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    const res = decodeWsFrames(buf, text => {
      let msg; try { msg = JSON.parse(text); } catch (_) { return; }
      const t = msg.t;

      const applyProfile = (prof) => {
        if (!prof || typeof prof !== 'object') return;
        c.profile = Object.assign({}, c.profile || {}, prof);
        const m = c.matchId ? matches.get(c.matchId) : null;
        const p = m ? m.players.get(c.id) : null;
        if (p) {
          p.profile = c.profile;
          broadcastMatch(m, { t: 'player_state', matchId: m.id, player: serializePlayer(p, Date.now()), serverTime: Date.now() });
        }
      };

      if (t === 'hello') {
        if (msg.name) c.name = String(msg.name).slice(0, 18);
        if (msg.profile) applyProfile(msg.profile);
        if (msg.avatar) c.avatar = msg.avatar;
      } else if (t === 'profile_set') {
        applyProfile(msg.profile || msg.look);
      } else if (t === 'auth_register' || t === 'register') {
        const u = String(msg.user || '').trim().slice(0, 16);
        const p = String(msg.pass || '');
        if (u.length < 2 || p.length < 4) return sendTo(c, { t: 'auth_fail', reason: 'الاسم أو كلمة السر قصيرة' });
        if (users[u]) return sendTo(c, { t: 'auth_fail', reason: 'الاسم مستخدم بالفعل' });
        const salt = crypto.randomBytes(8).toString('hex');
        users[u] = { salt, hash: hashPass(p, salt) };
        saveUsers();
        const tok = makeToken();
        tokens.set(tok, u);
        c.user = u; c.name = u; userToClient.set(u, c.id);
        sendTo(c, { t: 'auth_ok', user: u, token: tok, created: true });
      } else if (t === 'auth_login' || t === 'login') {
        const u = String(msg.user || '').trim().slice(0, 16);
        const p = String(msg.pass || '');
        const rec = users[u];
        if (!rec || hashPass(p, rec.salt) !== rec.hash) {
          return sendTo(c, { t: 'auth_fail', reason: 'اسم المستخدم أو كلمة السر خاطئة' });
        }
        const tok = makeToken();
        tokens.set(tok, u);
        c.user = u; c.name = u; userToClient.set(u, c.id);
        sendTo(c, { t: 'auth_ok', user: u, token: tok, created: false });
      } else if (t === 'auth_token') {
        const u = String(msg.user || '').trim();
        const tok = String(msg.token || '');
        if (u && (tokens.get(tok) === u || users[u])) {
          const validTok = tokens.get(tok) === u ? tok : makeToken();
          tokens.set(validTok, u);
          c.user = u; c.name = u; userToClient.set(u, c.id);
          sendTo(c, { t: 'auth_ok', user: u, token: validTok, silent: true });
        } else {
          sendTo(c, { t: 'auth_fail', reason: 'انتهت الجلسة' });
        }
      } else if (t === 'join') {
        c.room = String(msg.room || 'main-1v1');
        if (msg.name) c.name = String(msg.name).slice(0, 18);
        const others = [...clients.values()].filter(x => x.id !== c.id && x.room === c.room && !x.closed).map(x => ({ id: x.id, name: x.name }));
        sendTo(c, { t: 'welcome', id: c.id, players: others });
      } else if (t === 'match_queue' || t === 'match_join' || t === 'match_group_ready') {
        if (msg.name) c.name = String(msg.name).slice(0, 18);
        if (msg.profile) applyProfile(msg.profile);
        const mode = msg.mode === 'br' ? 'br' : '1v1';
        const q = mode === '1v1' ? queue1v1 : queueBR;
        if (!q.includes(c.id)) q.push(c.id);
        sendTo(c, { t: t === 'match_group_ready' ? 'match_waiting' : 'match_queue', mode });
        tryMatchmake(mode);
      } else if (t === 'match_ready') {
        const m = c.matchId ? matches.get(c.matchId) : null;
        if (!m) return;
        m.readyNext.add(c.id);
        if (m.readyNext.size >= m.players.size) startNextRound(m);
        else sendTo(c, { t: 'match_waiting' });
      } else if (t === 'match_leave') {
        removeFromMatch(c);
      } else if (t === 'pose') {
        const m = c.matchId ? matches.get(c.matchId) : null;
        const p = m ? m.players.get(c.id) : null;
        if (!p || !p.alive) return;
        p.seq = Number(msg.seq) || p.seq + 1;
        p.x = Number(msg.x) || p.x;
        p.y = Number(msg.y) || p.y;
        p.z = Number(msg.z) || p.z;
        p.yaw = Number(msg.yaw) || p.yaw;
        p.pitch = Number(msg.pitch) || 0;
        p.crouch = !!msg.crouch;
        p.jump = !!msg.jump;
        if (msg.emote) {
          p.emote = String(msg.emote).slice(0, 24);
          p.animation = 'emote';
        } else {
          p.emote = null;
          p.animation = String(msg.animation || 'idle').slice(0, 16);
        }
        // Enforce opposite pen clamping during prep phase
        if (m.phase === 'prep' && m.mode === '1v1') {
          p.x = Math.max(-3.6, Math.min(3.6, p.x));
          if (p.spawnSide === 'B') p.z = Math.max(-PVP_R + 0.4, Math.min(-PVP_R + 7.6, p.z));
          else p.z = Math.max(PVP_R - 7.6, Math.min(PVP_R - 0.4, p.z));
        }
      } else if (t === 'loadout_set') {
        const m = c.matchId ? matches.get(c.matchId) : null;
        const p = m ? m.players.get(c.id) : null;
        if (!p) return;
        if (WEAPONS[msg.weapon]) p.weapon = msg.weapon;
        if (msg.gear) {
          p.armor = !!msg.gear.armor;
          p.helmet = !!msg.gear.helmet;
          p.xarmor = !!msg.gear.xarmor;
        }
        sendTo(c, { t: 'loadout_ok', armor: p.armor ? 1 : 0, helmet: p.helmet ? 1 : 0, xarmor: p.xarmor, ammo: p.ammoByWeapon[p.weapon] });
      } else if (t === 'shot') {
        const m = c.matchId ? matches.get(c.matchId) : null;
        if (m) handleShot(c, m, msg);
      } else if (t === 'emote' || t === 'emote_stop') {
        const m = c.matchId ? matches.get(c.matchId) : null;
        const p = m ? m.players.get(c.id) : null;
        if (!p) return;
        p.emote = t === 'emote' ? String(msg.key || '').slice(0, 24) : null;
        p.animation = p.emote ? 'emote' : 'idle';
        broadcastMatch(m, { t: 'player_emote', matchId: m.id, playerId: p.id, key: p.emote });
      } else if (t === 'heal_start') {
        const m = c.matchId ? matches.get(c.matchId) : null;
        const p = m ? m.players.get(c.id) : null;
        if (!p || !p.alive || p.medkits <= 0 || p.hp >= MAX_HP) {
          return sendTo(c, { t: 'match_error', reason: 'heal_unavailable' });
        }
        p.medkits--;
        sendTo(c, { t: 'heal_started', medkits: p.medkits });
        p.healTimer = setTimeout(() => {
          if (!p.alive) return;
          const healed = Math.min(50, MAX_HP - p.hp);
          p.hp = Math.min(MAX_HP, p.hp + 50);
          sendTo(c, { t: 'heal_done', hp: p.hp, medkits: p.medkits, healed });
        }, 3000);
      } else if (t === 'heal_cancel') {
        const m = c.matchId ? matches.get(c.matchId) : null;
        const p = m ? m.players.get(c.id) : null;
        if (p && p.healTimer) { clearTimeout(p.healTimer); p.healTimer = null; sendTo(c, { t: 'heal_cancelled' }); }
      } else if (t === 'look_set') {
        if (msg.look) applyProfile(msg.look);
        const tid = msg.to ? userToClient.get(msg.to) : null;
        const tc = tid ? clients.get(tid) : null;
        if (tc && !tc.closed) sendTo(tc, { t: 'look_set', from: c.name, look: msg.look || c.profile });
      } else if (t === 'look_req' && msg.to) {
        const tid = userToClient.get(msg.to);
        const tc = tid ? clients.get(tid) : null;
        if (tc && !tc.closed) sendTo(tc, { t: 'look_req', from: c.name });
      } else if (t === 'who') {
        const list = [...clients.values()].filter(x => !x.closed).map(x => ({ name: x.name, avatar: x.avatar, look: x.profile }));
        sendTo(c, { t: 'who_res', list });
      } else if (t === 'mm_join') {
        const modeKey = String(msg.mode || '1v1');
        if (msg.name) c.name = String(msg.name).slice(0, 18);
        if (msg.outfit) applyProfile({ outfit: msg.outfit, o: msg.outfit });
        if (c.mmMode && c.mmMode !== modeKey) {
          const oldQ = getMmQueue(c.mmMode);
          const oi = oldQ.indexOf(c.id); if (oi >= 0) oldQ.splice(oi, 1);
          broadcastMmUpdate(c.mmMode);
        }
        c.mmMode = modeKey;
        const q = getMmQueue(modeKey);
        if (!q.includes(c.id)) q.push(c.id);
        tryMmMatch(modeKey);
      } else if (t === 'mm_cancel') {
        if (c.mmMode) {
          const oldQ = getMmQueue(c.mmMode);
          const oi = oldQ.indexOf(c.id); if (oi >= 0) oldQ.splice(oi, 1);
          broadcastMmUpdate(c.mmMode);
          c.mmMode = null;
        }
      } else if (t === 'ping') {
        sendTo(c, { t: 'pong', ts: msg.ts });
      } else if ((t === 'dm' || t === 'dm_ack' || t === 'dm_typing' || t === 'freq' || t === 'freq_ans' || t === 'sq_inv' || t === 'sq_ans' || t === 'sq_leave') && msg.to) {
        const tid = userToClient.get(msg.to);
        const tc = tid ? clients.get(tid) : null;
        if (tc && !tc.closed) sendTo(tc, Object.assign({}, msg, { from: c.name }));
      }
    });
    buf = res.rest;
    if (res.close) socket.end();
  });

  const cleanup = () => {
    if (c.closed) return;
    c.closed = true;
    clients.delete(c.id);
    if (c.user && userToClient.get(c.user) === c.id) userToClient.delete(c.user);
    removeFromMatch(c);
  };
  socket.on('close', cleanup);
  socket.on('error', cleanup);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`XFire 1.4.4 Gameplay Server running at http://localhost:${PORT} (1v1 opposite sides A/B ready!)`);
});
