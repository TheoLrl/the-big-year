import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../server.js';

const ROOT = path.resolve(import.meta.dirname, '..');

function checkHtmlFile(relPath) {
  const full = path.join(ROOT, relPath);
  const html = fs.readFileSync(full, 'utf8');
  const styleMatch = /<style>([\s\S]*?)<\/style>/.exec(html);
  assert.ok(styleMatch, `${relPath}: missing <style>`);
  const cssWithoutComments = styleMatch[1].replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/:root\b/.test(cssWithoutComments), `${relPath}: must not declare :root rules`);

  const scriptMatches = [...html.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/g)];
  const inlineScripts = scriptMatches.filter((m) => m[1].trim().length > 0);
  assert.equal(inlineScripts.length, 1, `${relPath}: expected 1 inline <script>`);
  new vm.Script(inlineScripts[0][1], { filename: relPath });

  const idMatches = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  const seen = new Set();
  for (const id of idMatches) {
    assert.ok(!seen.has(id), `${relPath}: duplicate id "${id}"`);
    seen.add(id);
  }
  console.log(`✓ Static & JS syntax checks passed for ${relPath} (${idMatches.length} unique IDs)`);
}

async function runApiTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'big-year-test-'));
  const { server } = createApp({ dataDir: tmpDir, maxMembers: 4 });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Health & HTML routes
    const health = await fetch(`${baseUrl}/healthz`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.maxMembersPerCalendar, 4);

    for (const route of ['/', '/desk', '/c/abc123def', '/desk/c/abc123def']) {
      const res = await fetch(`${baseUrl}${route}`);
      assert.equal(res.status, 200, `Expected 200 on ${route}`);
      const text = await res.text();
      assert.ok(text.includes('The Big Year'), `Expected title on ${route}`);
    }
    console.log('✓ Health check & HTML routes passed');

    // 2. Create shared calendar
    const createRes = await fetch(`${baseUrl}/api/calendars`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Our 2026 Adventure',
        memberId: 'mem_host',
        memberName: 'Alex',
        planner: { events: [{ id: 'ev1', title: 'Kyoto' }], categories: [], misogiByYear: {} }
      })
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    const calId = created.calendar.id;
    const readToken = created.calendar.readToken;
    assert.equal(created.calendar.members.length, 1);
    assert.equal(created.calendar.version, 1);
    console.log('✓ Create shared calendar passed');

    // 3. Connect SSE stream before updating
    const sseReceived = [];
    const sseReq = http.get(`${baseUrl}/api/calendars/${calId}/events`, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => sseReceived.push(chunk));
    });
    await new Promise((r) => setTimeout(r, 80));

    // 4. Join up to maxMembers (4), verify 5th editor is blocked (403)
    for (const [id, name] of [['mem_2', 'Sam'], ['mem_3', 'Maya'], ['mem_4', 'Leo']]) {
      const r = await fetch(`${baseUrl}/api/calendars/${calId}?memberId=${id}&memberName=${name}`);
      assert.equal(r.status, 200);
    }
    const fifthRes = await fetch(`${baseUrl}/api/calendars/${calId}?memberId=mem_5&memberName=Extra`);
    assert.equal(fifthRes.status, 403);
    const fifthBody = await fifthRes.json();
    assert.equal(fifthBody.error, 'calendar_full');
    console.log('✓ Collaborator limit enforcement (4/4 allowed, 5th rejected) passed');

    // 5. Read-only link works even when editor slots are full & redacts secrets
    const roRes = await fetch(`${baseUrl}/api/calendars/${calId}?ro=${readToken}`);
    assert.equal(roRes.status, 200);
    const roBody = await roRes.json();
    assert.equal(roBody.role, 'viewer');
    assert.equal(roBody.calendar.readToken, undefined, 'readToken must be redacted for viewer');
    assert.equal(roBody.calendar.members[0].memberId, undefined, 'memberId must be redacted for viewer');
    console.log('✓ Read-only viewer link & secret redaction passed');

    // 6. Optimistic concurrency PUT & 409 conflict
    const putOk = await fetch(`${baseUrl}/api/calendars/${calId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        memberId: 'mem_2',
        memberName: 'Sam',
        version: 1,
        section: 'desk',
        data: { tapes: [{ id: 'tp1', title: 'Lake Week' }], stamps: [], stickies: [], strokes: [], dayNotes: {}, misogiByYear: {} }
      })
    });
    assert.equal(putOk.status, 200);
    const putData = await putOk.json();
    assert.equal(putData.version, 2);

    const putStale = await fetch(`${baseUrl}/api/calendars/${calId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        memberId: 'mem_3',
        memberName: 'Maya',
        version: 1,
        section: 'planner',
        data: { events: [] }
      })
    });
    assert.equal(putStale.status, 409);
    console.log('✓ Optimistic versioned save & 409 conflict detection passed');

    // 7. Verify SSE received live update event
    await new Promise((r) => setTimeout(r, 80));
    const sseText = sseReceived.join('');
    assert.ok(sseText.includes('event: connected'), 'Expected SSE connected event');
    assert.ok(sseText.includes('event: update'), 'Expected SSE update event');
    sseReq.destroy();
    console.log('✓ Live SSE broadcast passed');

    // 8. Leave calendar frees slot for 5th person
    const leaveRes = await fetch(`${baseUrl}/api/calendars/${calId}/leave`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ memberId: 'mem_4' })
    });
    assert.equal(leaveRes.status, 200);

    const retryFifth = await fetch(`${baseUrl}/api/calendars/${calId}?memberId=mem_5&memberName=Extra`);
    assert.equal(retryFifth.status, 200);
    console.log('✓ Leave calendar frees collaborator slot passed');
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

checkHtmlFile('public/index.html');
checkHtmlFile('public/cozy-desk.html');
await runApiTests();
console.log('\nALL DEPLOYABLE APP & SHARING TESTS PASSED!');
