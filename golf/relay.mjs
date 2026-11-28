import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const assets = {
  '/golf/': ['index.html', 'text/html; charset=utf-8'],
  '/golf/replay.js': ['replay.js', 'text/javascript; charset=utf-8'],
};
const views = new Set(['front', 'rear', 'both']);
const actions = new Set(['play', 'pause', 'restart']);
const speeds = new Set([0.25, 0.5, 1]);
const rooms = new Map();
const ttl = 4 * 60 * 60 * 1000;
const hash = value => createHash('sha256').update(value).digest();
const mint = () => randomBytes(24).toString('base64url');

async function readJSON(req) {
  const chunks = [];
  let remaining = 2048;
  for await (const chunk of req) {
    remaining -= chunk.length;
    if (remaining < 0) throw new Error('Request too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks));
}

function updateState(state, command) {
  if (!command || typeof command !== 'object' || Array.isArray(command)) return null;
  const { view, action, speed } = command;
  if (Object.keys(command).some(key => !['view', 'action', 'speed'].includes(key))) return null;
  if ((view !== undefined && !views.has(view)) || (action !== undefined && !actions.has(action)) ||
      (speed !== undefined && !speeds.has(speed)) || [view, action, speed].every(value => value === undefined)) return null;
  return {
    view: view ?? state.view,
    playing: action === undefined ? state.playing : action !== 'pause',
    speed: speed ?? state.speed,
    restart: state.restart + Number(action === 'restart'),
    revision: state.revision + 1,
  };
}

export async function serveGolf(req, res, pathname) {
  const respond = (status, value) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
  };

  if (pathname === '/golf' && req.method === 'GET') {
    res.writeHead(302, { Location: '/golf/' });
    res.end();
    return;
  }
  if (assets[pathname] && req.method === 'GET') {
    const [file, type] = assets[pathname];
    const content = await readFile(new URL(file, import.meta.url));
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    res.end(content);
    return;
  }
  if (pathname === '/golf/api/rooms' && req.method === 'POST') {
    if (!req.headers['content-type']?.startsWith('application/json')) return respond(415, {});
    for (const [key, room] of rooms) {
      if (Date.now() > room.expires) rooms.delete(key);
    }
    if (rooms.size >= 200) return respond(503, {});
    const id = mint(), controlToken = mint(), displayToken = mint();
    rooms.set(id, {
      controlToken: hash(controlToken),
      displayToken: hash(displayToken),
      expires: Date.now() + ttl,
      lastSeen: 0,
      ready: { front: false, rear: false },
      report: null,
      state: { view: 'both', speed: 1, playing: false, restart: 0, revision: 0 },
    });
    return respond(201, { id, controlToken, displayToken });
  }
  const match = pathname.match(/^\/golf\/api\/rooms\/([A-Za-z0-9_-]{32})$/);
  if (!match) return respond(404, {});
  const room = rooms.get(match[1]);
  if (!room || room.expires < Date.now()) return respond(404, {});
  const token = hash((req.headers.authorization ?? '').replace(/^Bearer /, ''));
  const controller = timingSafeEqual(token, room.controlToken);
  const display = timingSafeEqual(token, room.displayToken);
  if (!controller && !display) return respond(401, {});

  if (req.method === 'GET') {
    return respond(200, {
      state: room.state,
      online: Date.now() - room.lastSeen < 4500,
      ready: room.ready,
      report: room.report,
    });
  }
  if (req.method !== 'POST') return respond(405, {});
  if (!req.headers['content-type']?.startsWith('application/json')) return respond(415, {});
  let body;
  try { body = await readJSON(req); } catch { return respond(400, {}); }
  if (display) {
    if (typeof body?.front !== 'boolean' || typeof body?.rear !== 'boolean') return respond(400, {});
    room.lastSeen = Date.now();
    room.ready = { front: body.front, rear: body.rear };
    if (body.report && body.report.revision === room.state.revision && typeof body.report.ok === 'boolean') {
      room.report = { revision: body.report.revision, ok: body.report.ok };
    }
    return respond(200, { state: room.state });
  }
  const state = updateState(room.state, body);
  if (!state) return respond(400, {});
  const canPlay = state.view === 'both' ? room.ready.front && room.ready.rear : room.ready[state.view];
  if (Date.now() - room.lastSeen >= 4500 || (state.playing && !canPlay)) return respond(409, {});
  room.state = state;
  room.report = null;
  return respond(200, { state });
}
