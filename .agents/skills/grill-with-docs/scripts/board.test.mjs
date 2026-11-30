import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import {
  validateScreenPayload,
  initSession,
  startServerProcess,
  publishScreen,
  readResponse,
  waitForResponse,
  getStatus,
  stopServer,
} from './board.mjs';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SKILL_ROOT = path.resolve(__dirname, '..');
const BOARD_CLI = path.join(__dirname, 'board.mjs');
const TEMPLATE_PATH = path.join(SKILL_ROOT, 'assets', 'decision-board.html');

function makeValidRound(id = 'round-1') {
  return {
    kind: 'round',
    id,
    roundNumber: 1,
    title: 'Round 1 — Queue & Storage',
    subtitle: '1 question, 1 auto-resolved',
    questions: [
      {
        id: 'Q1',
        title: 'Background job queue storage',
        mode: 'full',
        reversibility: 'one-way',
        context: 'System currently uses Postgres only.',
        matchedPrinciples: [
          {
            id: 'P01',
            status: 'validated',
            title: 'Reuse existing infra first',
            alignment: 'supports',
            note: 'Fits current throughput',
          },
        ],
        before: {
          title: 'Current (As-Is)',
          summary: 'Synchronous HTTP call inside request',
          diagram: {
            type: 'mermaid',
            content: 'sequenceDiagram\nClient->>API: POST\nAPI->>Webhook: Sync',
          },
          painPoints: ['Slow responses'],
        },
        options: [
          {
            id: 'A',
            label: 'Option A: Postgres Outbox',
            recommended: true,
            summary: 'Use jobs table with SKIP LOCKED',
            diagram: {
              type: 'diff',
              content: '+ tx.insert(jobs)\n- fetch(webhook)',
            },
            changesFromBefore: [{ type: 'add', text: 'Add jobs table' }],
            pros: ['Zero new infra'],
            cons: ['Polling latency'],
          },
          {
            id: 'B',
            label: 'Option B: Redis BullMQ',
            recommended: false,
            summary: 'Introduce Redis',
            pros: ['Low latency'],
            cons: ['Extra ops'],
          },
        ],
        comparisonMatrix: {
          columns: ['Dimension', 'As-Is', 'Option A', 'Option B'],
          rows: [['Ops', 'Low', 'Low', 'Medium']],
        },
      },
    ],
    autoResolved: [
      {
        id: 'A1',
        title: 'Config file format',
        decision: 'Keep JSON + zod',
        principleIds: ['P01'],
        rationale: 'Local two-way door matching P01',
        alternatives: ['YAML'],
      },
    ],
  };
}

function makeValidReview(id = 'review-1') {
  return {
    kind: 'review',
    id,
    title: 'Confirm Distilled Principles & ADRs',
    principles: [
      {
        id: 'P02',
        action: 'add',
        defaultChecked: true,
        suggestedStatus: 'hypothesis',
        title: 'Prefer explicit dependency injection',
        domain: 'architecture',
        when: 'Wiring cross-module dependencies',
        rule: 'Pass dependencies explicitly via constructor or parameters',
        tradeoff: 'More boilerplate for clearer call graphs',
        unless: 'Pure tracing metadata across >4 layers',
        evidence: ['2026-11-30: Q2'],
      },
      {
        id: 'P01',
        action: 'promote',
        suggestedStatus: 'validated',
        title: 'Reuse existing infra first',
        previous: { status: 'hypothesis', title: 'Reuse existing infra first' },
      },
      {
        id: 'P03',
        action: 'refine',
        suggestedStatus: 'validated',
        title: 'Keep synchronous boundaries simple',
        previous: { status: 'validated', title: 'Always sync' },
      },
      {
        id: 'P04',
        action: 'retire',
        suggestedStatus: 'validated',
        title: 'Deprecated rule',
      },
    ],
    adrs: [
      {
        id: 'ADR-0001',
        filename: '0001-postgres-outbox.md',
        defaultChecked: true,
        title: 'Use Postgres Outbox',
        criteria: {
          hardToReverse: 'Schema + worker coupling',
          surprisingWithoutContext: 'Why not Redis',
          realTradeoff: 'Ops simplicity vs sub-ms latency',
        },
        content: '# Use Postgres Outbox\n\nDecision text.',
      },
    ],
  };
}

test('validateScreenPayload accepts valid round and review payloads and rejects invalid ones', () => {
  assert.doesNotThrow(() => validateScreenPayload(makeValidRound()));
  assert.doesNotThrow(() => validateScreenPayload(makeValidReview()));

  assert.throws(() => validateScreenPayload(null), /JSON object/);
  assert.throws(() => validateScreenPayload({ kind: 'unknown', id: 'x', title: 't' }), /kind/);
  assert.throws(() => validateScreenPayload({ kind: 'round', id: '../evil', title: 't', questions: [] }), /Invalid "id"/);
  assert.throws(() => validateScreenPayload({ kind: 'round', id: 'r1', title: '', questions: [] }), /title/);
  assert.throws(() => validateScreenPayload({ kind: 'round', id: 'r1', title: 'Round', questions: [] }), /at least one question/);
  assert.throws(
    () => validateScreenPayload({ kind: 'round', id: 'r1', title: 'Round', questions: [{ id: 'Q1', title: 'T', options: [] }] }),
    /non-empty array/
  );
  assert.throws(() => validateScreenPayload({ kind: 'review', id: 'rev1', title: 'Review' }), /principles.*adrs/);
});

test('Full CLI + detached HTTP/SSE lifecycle works cleanly without hanging', async (t) => {
  const { sessionDir } = initSession({ project: 'test-grill' });
  t.after(async () => {
    await stopServer({ sessionDir }).catch(() => {});
    fs.rmSync(sessionDir, { recursive: true, force: true });
  });

  assert.ok(sessionDir.startsWith(path.join(os.tmpdir(), 'grill-with-docs')));
  assert.ok(fs.existsSync(path.join(sessionDir, 'screens')));
  assert.ok(fs.existsSync(path.join(sessionDir, 'responses')));

  // Start server via CLI subprocess to ensure detached child does NOT hang parent process
  const startOut = await execFileAsync(process.execPath, [
    BOARD_CLI,
    'start',
    '--session',
    sessionDir,
    '--title',
    'Test Session',
    '--idle-minutes',
    '10',
  ], { timeout: 8000 });
  const startInfo = JSON.parse(startOut.stdout);
  assert.equal(startInfo.ok, true);
  assert.equal(startInfo.reused, false);
  assert.match(startInfo.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(fs.existsSync(path.join(sessionDir, 'server.json')));

  // Calling start a second time reuses the live server
  const secondStart = await startServerProcess({ sessionDir, title: 'Ignored' });
  assert.equal(secondStart.ok, true);
  assert.equal(secondStart.reused, true);
  assert.equal(secondStart.pid, startInfo.pid);

  // Verify GET / and GET /api/health
  const [homeRes, healthRes] = await Promise.all([
    fetch(startInfo.url + '/'),
    fetch(startInfo.url + '/api/health'),
  ]);
  assert.equal(homeRes.status, 200);
  const homeHtml = await homeRes.text();
  assert.ok(homeHtml.includes('Grill with Docs'));
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.pid, startInfo.pid);

  // Connect an SSE client and collect events
  const sseController = new AbortController();
  t.after(() => sseController.abort());
  const sseRes = await fetch(startInfo.url + '/api/events', { signal: sseController.signal });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = '';

  async function waitForSseMatch(pattern, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    while (!pattern.test(sseBuffer)) {
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for SSE ${pattern}. Buffer:\n${sseBuffer}`);
      }
      const chunk = await Promise.race([
        reader.read(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('SSE read timeout')), timeoutMs)),
      ]);
      if (chunk.done) break;
      sseBuffer += decoder.decode(chunk.value, { stream: true });
    }
  }

  await waitForSseMatch(/event: connected/);

  // Publish round-1 via CLI
  const round1Path = path.join(sessionDir, 'tmp-round-1.json');
  fs.writeFileSync(round1Path, JSON.stringify(makeValidRound('round-1')), 'utf8');
  const pubOut = await execFileAsync(process.execPath, [
    BOARD_CLI,
    'publish',
    '--session',
    sessionDir,
    '--file',
    round1Path,
  ], { timeout: 8000 });
  const pubJson = JSON.parse(pubOut.stdout);
  assert.equal(pubJson.ok, true);
  assert.equal(pubJson.id, 'round-1');

  await waitForSseMatch(/event: screen-updated[\s\S]*round-1/);

  const stateRes = await fetch(startInfo.url + '/api/state');
  const stateJson = await stateRes.json();
  assert.equal(stateJson.currentId, 'round-1');
  assert.equal(stateJson.screens.length, 1);

  // Path traversal ID on submit is rejected with 400
  const badSubmit = await fetch(startInfo.url + '/api/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: '../bad', kind: 'round' }),
  });
  assert.equal(badSubmit.status, 400);

  // Read before submit returns submitted: false
  const beforeRead = readResponse({ sessionDir, id: 'round-1' });
  assert.equal(beforeRead.submitted, false);

  // Submit valid round-1 response
  const roundResp = {
    id: 'round-1',
    kind: 'round',
    answers: [{ questionId: 'Q1', choiceId: 'A', isCustom: false, customText: '', note: 'Prefer zero extra ops' }],
    autoResolvedOverrides: [],
    generalNote: '',
  };
  const submitRes = await fetch(startInfo.url + '/api/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(roundResp),
  });
  assert.equal(submitRes.status, 200);
  await waitForSseMatch(/event: response-saved[\s\S]*round-1/);

  // Read after submit returns submitted: true with payload
  const afterRead = readResponse({ sessionDir, id: 'round-1' });
  assert.equal(afterRead.submitted, true);
  assert.equal(afterRead.response.answers[0].choiceId, 'A');
  assert.ok(fs.existsSync(path.join(sessionDir, 'events.jsonl')));

  // Publish review-1 and test waitForResponse resolving when posted asynchronously
  await publishScreen({ sessionDir, payload: makeValidReview('review-1') });
  const waitPromise = waitForResponse({ sessionDir, id: 'review-1', timeoutSeconds: 5 });
  setTimeout(async () => {
    await fetch(startInfo.url + '/api/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'review-1', kind: 'review', principles: [], adrs: [], generalNote: 'ok' }),
    });
  }, 150);
  const waited = await waitPromise;
  assert.equal(waited.submitted, true);
  assert.equal(waited.id, 'review-1');

  // State preserves round-1 in history while currentId is review-1
  const status = await getStatus({ sessionDir });
  assert.equal(status.running, true);
  assert.equal(status.currentId, 'review-1');
  assert.equal(status.screens.length, 2);
  assert.equal(status.screens.every((s) => s.submitted), true);

  sseController.abort();

  // Stop cleans up server.json and stops process
  const stopOut = await execFileAsync(process.execPath, [BOARD_CLI, 'stop', '--session', sessionDir], { timeout: 8000 });
  const stopJson = JSON.parse(stopOut.stdout);
  assert.equal(stopJson.ok, true);
  assert.equal(stopJson.stopped, true);
  assert.equal(fs.existsSync(path.join(sessionDir, 'server.json')), false);
});

test('decision-board.html JavaScript parses cleanly and sanitizes XSS/SVG', () => {
  const html = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'Expected inline <script> in decision-board.html');
  const scriptCode = scriptMatch[1];

  // Verify syntax with vm.Script (throws SyntaxError if malformed)
  const compiled = new vm.Script(scriptCode, { filename: 'decision-board.inline.js' });
  const sandbox = {
    window: undefined,
    document: undefined,
    console,
    setTimeout,
    clearTimeout,
    RegExp,
    String,
    Array,
    Object,
    Boolean,
    encodeURIComponent,
    decodeURIComponent,
  };
  vm.createContext(sandbox);
  compiled.runInContext(sandbox);

  // Test escapeHtml on TypeScript generics & dangerous HTML characters
  assert.equal(
    sandbox.escapeHtml('Array<Record<string, unknown>> & "test" \'quote\''),
    'Array&lt;Record&lt;string, unknown&gt;&gt; &amp; &quot;test&quot; &#39;quote&#39;'
  );

  // Test sanitizeSvg strips script, iframe, foreignObject, inline event handlers, and javascript: URIs
  const dirtySvg = `
    <svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">
      <script>alert('xss')</script>
      <iframe src="https://evil.test"></iframe>
      <foreignObject><div>bad</div></foreignObject>
      <a href="javascript:alert(2)"><rect width="10" height="10" onclick="steal()" /></a>
      <a xlink:href="https://example.com"><circle cx="5" cy="5" r="4" /></a>
    </svg>
  `;
  const cleanSvg = sandbox.sanitizeSvg(dirtySvg);
  assert.ok(cleanSvg.startsWith('<svg'));
  assert.equal(/<script/i.test(cleanSvg), false);
  assert.equal(/<iframe/i.test(cleanSvg), false);
  assert.equal(/<foreignObject/i.test(cleanSvg), false);
  assert.equal(/onload=/i.test(cleanSvg), false);
  assert.equal(/onclick=/i.test(cleanSvg), false);
  assert.equal(/javascript:/i.test(cleanSvg), false);
  assert.ok(cleanSvg.includes('<circle cx="5" cy="5" r="4"'));
  assert.ok(cleanSvg.includes('xlink:href="https://example.com"'));

  // Test Mermaid disables htmlLabels so labels render as SVG <text> instead of stripped <foreignObject>
  assert.match(scriptCode, /htmlLabels:\s*false/);
  assert.match(scriptCode, /flowchart:\s*\{\s*htmlLabels:\s*false\s*\}/);

  // Test sanitizeSvg preserves SVG <text>/<tspan> labels while stripping <foreignObject>
  const mermaidSvg = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100">
      <g class="node"><rect width="120" height="40" /><text><tspan>节点文字</tspan></text></g>
      <foreignObject width="100" height="30"><div>stripped</div></foreignObject>
    </svg>
  `;
  const cleanMermaidSvg = sandbox.sanitizeSvg(mermaidSvg);
  assert.ok(cleanMermaidSvg.includes('<text><tspan>节点文字</tspan></text>'));
  assert.equal(/<foreignObject/i.test(cleanMermaidSvg), false);
});
