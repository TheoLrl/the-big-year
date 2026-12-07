import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MEMBER_COLORS = [
  '#C4573B', '#4A7856', '#446E85', '#B36270',
  '#B8822E', '#7E5C78', '#6B7F4B', '#53688A',
  '#C97A4B', '#A84A32', '#5C493E', '#6E665D'
];

const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB

function sanitizeId(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim();
  if (!/^[a-zA-Z0-9_-]{4,40}$/.test(clean)) return null;
  return clean;
}

function sanitizeName(raw, fallback = 'Guest') {
  if (typeof raw !== 'string') return fallback;
  const clean = raw.trim().replace(/\s+/g, ' ').slice(0, 32);
  return clean || fallback;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (total === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

export function createApp(options = {}) {
  const dataDir = path.resolve(options.dataDir || process.env.DATA_DIR || path.join(__dirname, 'data'));
  const calendarsDir = path.join(dataDir, 'calendars');
  const publicDir = path.resolve(options.publicDir || path.join(__dirname, 'public'));
  const maxMembersDefault = Math.max(
    2,
    Math.min(50, Number(options.maxMembers || process.env.MAX_MEMBERS_PER_CALENDAR || 12) || 12)
  );

  fs.mkdirSync(calendarsDir, { recursive: true });

  // SSE clients keyed by calendarId -> Set<http.ServerResponse>
  const sseRooms = new Map();

  function calFilePath(id) {
    return path.join(calendarsDir, `${id}.json`);
  }

  function loadCalendar(id) {
    const fp = calFilePath(id);
    if (!fs.existsSync(fp)) return null;
    try {
      return JSON.parse(fs.readFileSync(fp, 'utf8'));
    } catch {
      return null;
    }
  }

  function saveCalendar(cal) {
    const fp = calFilePath(cal.id);
    const tmp = `${fp}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cal, null, 2), 'utf8');
    fs.renameSync(tmp, fp);
  }

  function countCalendars() {
    try {
      return fs.readdirSync(calendarsDir).filter((f) => f.endsWith('.json')).length;
    } catch {
      return 0;
    }
  }

  function broadcast(calId, eventName, payload) {
    const clients = sseRooms.get(calId);
    if (!clients || clients.size === 0) return;
    const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of clients) {
      try {
        client.write(msg);
      } catch {
        clients.delete(client);
      }
    }
  }

  function upsertMember(cal, memberId, memberName) {
    const now = new Date().toISOString();
    const safeId = sanitizeId(memberId) || `m_${crypto.randomBytes(6).toString('hex')}`;
    const existing = cal.members.find((m) => m.memberId === safeId);
    if (existing) {
      if (memberName) existing.name = sanitizeName(memberName, existing.name);
      existing.lastSeen = now;
      return { ok: true, member: existing, changed: false };
    }
    const cap = cal.maxMembers || maxMembersDefault;
    if (cal.members.length >= cap) {
      return { ok: false, maxMembers: cap };
    }
    const member = {
      memberId: safeId,
      name: sanitizeName(memberName, `Friend ${cal.members.length + 1}`),
      color: MEMBER_COLORS[cal.members.length % MEMBER_COLORS.length],
      joinedAt: now,
      lastSeen: now
    };
    cal.members.push(member);
    return { ok: true, member, changed: true };
  }

  function redactForViewer(cal) {
    return {
      id: cal.id,
      title: cal.title,
      version: cal.version,
      createdAt: cal.createdAt,
      updatedAt: cal.updatedAt,
      maxMembers: cal.maxMembers,
      members: cal.members.map((m) => ({ name: m.name, color: m.color })),
      planner: cal.planner,
      desk: cal.desk
    };
  }

  function serveHtml(res, filename) {
    const full = path.join(publicDir, filename);
    if (!fs.existsSync(full)) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const html = fs.readFileSync(full, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(html),
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin'
    });
    res.end(html);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    try {
      // Health check
      if (method === 'GET' && pathname === '/healthz') {
        sendJson(res, 200, {
          ok: true,
          uptime: Math.round(process.uptime()),
          calendarsCount: countCalendars(),
          maxMembersPerCalendar: maxMembersDefault
        });
        return;
      }

      // Page routes (both editions + clean share URLs)
      if (method === 'GET' && (pathname === '/' || pathname === '/index.html' || /^\/c\/[a-zA-Z0-9_-]{6,32}$/.test(pathname))) {
        serveHtml(res, 'index.html');
        return;
      }
      if (method === 'GET' && (pathname === '/desk' || pathname === '/cozy-desk.html' || /^\/desk\/c\/[a-zA-Z0-9_-]{6,32}$/.test(pathname))) {
        serveHtml(res, 'cozy-desk.html');
        return;
      }

      // Create shared calendar
      if (method === 'POST' && pathname === '/api/calendars') {
        const body = await readJsonBody(req);
        const id = crypto.randomBytes(6).toString('hex');
        const readToken = crypto.randomBytes(6).toString('hex');
        const now = new Date().toISOString();

        const cal = {
          id,
          readToken,
          title: sanitizeName(body.title, 'Our Shared Big Year'),
          version: 1,
          createdAt: now,
          updatedAt: now,
          maxMembers: maxMembersDefault,
          members: [],
          planner: body.planner && typeof body.planner === 'object' ? body.planner : null,
          desk: body.desk && typeof body.desk === 'object' ? body.desk : null
        };

        upsertMember(cal, body.memberId, body.memberName || 'Host');
        saveCalendar(cal);
        sendJson(res, 201, { calendar: cal, role: 'editor' });
        return;
      }

      // Match /api/calendars/:id/events (SSE)
      const sseMatch = /^\/api\/calendars\/([a-zA-Z0-9_-]{6,32})\/events$/.exec(pathname);
      if (method === 'GET' && sseMatch) {
        const calId = sanitizeId(sseMatch[1]);
        const cal = calId ? loadCalendar(calId) : null;
        if (!cal) {
          sendJson(res, 404, { error: 'calendar_not_found' });
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no'
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ version: cal.version })}\n\n`);

        if (!sseRooms.has(calId)) sseRooms.set(calId, new Set());
        sseRooms.get(calId).add(res);

        const heartbeat = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            clearInterval(heartbeat);
          }
        }, 25000);

        req.on('close', () => {
          clearInterval(heartbeat);
          const room = sseRooms.get(calId);
          if (room) {
            room.delete(res);
            if (room.size === 0) sseRooms.delete(calId);
          }
        });
        return;
      }

      // Match /api/calendars/:id/leave
      const leaveMatch = /^\/api\/calendars\/([a-zA-Z0-9_-]{6,32})\/leave$/.exec(pathname);
      if (method === 'POST' && leaveMatch) {
        const calId = sanitizeId(leaveMatch[1]);
        const cal = calId ? loadCalendar(calId) : null;
        if (!cal) {
          sendJson(res, 404, { error: 'calendar_not_found' });
          return;
        }
        const body = await readJsonBody(req);
        const memberId = sanitizeId(body.memberId);
        if (memberId) {
          const before = cal.members.length;
          cal.members = cal.members.filter((m) => m.memberId !== memberId);
          if (cal.members.length !== before) {
            saveCalendar(cal);
            broadcast(calId, 'members', { members: cal.members, version: cal.version });
          }
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      // Match /api/calendars/:id
      const calMatch = /^\/api\/calendars\/([a-zA-Z0-9_-]{6,32})$/.exec(pathname);
      if (calMatch) {
        const calId = sanitizeId(calMatch[1]);
        const cal = calId ? loadCalendar(calId) : null;
        if (!cal) {
          sendJson(res, 404, { error: 'calendar_not_found', message: 'Shared calendar not found.' });
          return;
        }

        if (method === 'GET') {
          const roToken = url.searchParams.get('ro');
          if (roToken && roToken === cal.readToken) {
            sendJson(res, 200, { calendar: redactForViewer(cal), role: 'viewer' });
            return;
          }

          const memberId = url.searchParams.get('memberId');
          const memberName = url.searchParams.get('memberName');
          const joinRes = upsertMember(cal, memberId, memberName);
          if (!joinRes.ok) {
            sendJson(res, 403, {
              error: 'calendar_full',
              message: `This shared calendar has reached its ${joinRes.maxMembers}-person limit. Ask the owner for the View-Only link instead!`,
              maxMembers: joinRes.maxMembers
            });
            return;
          }
          saveCalendar(cal);
          if (joinRes.changed) {
            broadcast(calId, 'members', { members: cal.members, version: cal.version });
          }
          sendJson(res, 200, { calendar: cal, role: 'editor' });
          return;
        }

        if (method === 'PUT') {
          const body = await readJsonBody(req);
          const joinRes = upsertMember(cal, body.memberId, body.memberName);
          if (!joinRes.ok) {
            sendJson(res, 403, {
              error: 'calendar_full',
              message: `This shared calendar has reached its ${joinRes.maxMembers}-person limit.`,
              maxMembers: joinRes.maxMembers
            });
            return;
          }

          if (typeof body.version === 'number' && body.version !== cal.version) {
            sendJson(res, 409, { error: 'version_conflict', calendar: cal });
            return;
          }

          if (typeof body.title === 'string' && body.title.trim()) {
            cal.title = sanitizeName(body.title, cal.title);
          }
          if (body.section === 'planner' && body.data && typeof body.data === 'object') {
            cal.planner = body.data;
          } else if (body.section === 'desk' && body.data && typeof body.data === 'object') {
            cal.desk = body.data;
          } else {
            sendJson(res, 400, { error: 'invalid_section' });
            return;
          }

          cal.version += 1;
          cal.updatedAt = new Date().toISOString();
          saveCalendar(cal);

          broadcast(calId, 'update', {
            version: cal.version,
            updatedAt: cal.updatedAt,
            section: body.section,
            updatedBy: joinRes.member.name,
            members: cal.members
          });

          sendJson(res, 200, {
            version: cal.version,
            updatedAt: cal.updatedAt,
            members: cal.members
          });
          return;
        }
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const status = err && err.status ? err.status : 500;
      sendJson(res, status, { error: err.message || 'Internal server error' });
    }
  });

  return { server, dataDir, calendarsDir, maxMembersDefault };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';
  const { server, dataDir, maxMembersDefault } = createApp();
  server.listen(port, host, () => {
    console.log(`The Big Year running at http://${host}:${port} (data: ${dataDir}, maxMembers: ${maxMembersDefault})`);
  });
}
