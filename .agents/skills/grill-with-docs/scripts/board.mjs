#!/usr/bin/env node

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SKILL_ROOT = path.resolve(__dirname, '..');
const DEFAULT_TEMPLATE_PATH = path.join(SKILL_ROOT, 'assets', 'decision-board.html');

export const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_SUBMIT_BYTES = 2 * 1024 * 1024;
const MAX_NOTIFY_BYTES = 64 * 1024;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertNonEmptyString(value, fieldName) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Invalid or missing "${fieldName}": expected non-empty string`);
  }
}

/**
 * Validate a screen payload before publishing to a session.
 * Throws a descriptive Error if the payload violates the board schema.
 */
export function validateScreenPayload(payload) {
  if (!isPlainObject(payload)) {
    throw new Error('Screen payload must be a JSON object');
  }
  if (payload.kind !== 'round' && payload.kind !== 'review') {
    throw new Error(`Invalid "kind": expected "round" or "review", got ${JSON.stringify(payload.kind)}`);
  }
  if (typeof payload.id !== 'string' || !SAFE_ID_RE.test(payload.id)) {
    throw new Error(`Invalid "id": must match ${SAFE_ID_RE.toString()}, got ${JSON.stringify(payload.id)}`);
  }
  assertNonEmptyString(payload.title, 'title');

  if (payload.kind === 'round') {
    if (!Array.isArray(payload.questions)) {
      throw new Error('Round payload must include a "questions" array');
    }
    const hasAutoResolved = Array.isArray(payload.autoResolved) && payload.autoResolved.length > 0;
    if (payload.questions.length === 0 && !hasAutoResolved) {
      throw new Error('Round payload must contain at least one question or one autoResolved entry');
    }

    for (let i = 0; i < payload.questions.length; i += 1) {
      const q = payload.questions[i];
      if (!isPlainObject(q)) {
        throw new Error(`questions[${i}] must be an object`);
      }
      assertNonEmptyString(q.id, `questions[${i}].id`);
      assertNonEmptyString(q.title, `questions[${i}].title`);
      if (q.mode !== undefined && !['full', 'fast-track', 'conflict'].includes(q.mode)) {
        throw new Error(`questions[${i}].mode must be "full", "fast-track", or "conflict"`);
      }
      if (q.reversibility !== undefined && !['one-way', 'two-way'].includes(q.reversibility)) {
        throw new Error(`questions[${i}].reversibility must be "one-way" or "two-way"`);
      }
      if (!Array.isArray(q.options) || q.options.length === 0) {
        throw new Error(`questions[${i}].options must be a non-empty array`);
      }
      for (let j = 0; j < q.options.length; j += 1) {
        const opt = q.options[j];
        if (!isPlainObject(opt)) {
          throw new Error(`questions[${i}].options[${j}] must be an object`);
        }
        assertNonEmptyString(opt.id, `questions[${i}].options[${j}].id`);
        assertNonEmptyString(opt.label, `questions[${i}].options[${j}].label`);
      }
    }
  } else {
    const hasPrinciples = Array.isArray(payload.principles);
    const hasAdrs = Array.isArray(payload.adrs);
    if (!hasPrinciples && !hasAdrs) {
      throw new Error('Review payload must include a "principles" or "adrs" array');
    }
    if (hasPrinciples) {
      for (let i = 0; i < payload.principles.length; i += 1) {
        const p = payload.principles[i];
        if (!isPlainObject(p)) {
          throw new Error(`principles[${i}] must be an object`);
        }
        assertNonEmptyString(p.id, `principles[${i}].id`);
        assertNonEmptyString(p.title, `principles[${i}].title`);
        if (!['add', 'promote', 'refine', 'retire'].includes(p.action)) {
          throw new Error(`principles[${i}].action must be add|promote|refine|retire`);
        }
      }
    }
    if (hasAdrs) {
      for (let i = 0; i < payload.adrs.length; i += 1) {
        const adr = payload.adrs[i];
        if (!isPlainObject(adr)) {
          throw new Error(`adrs[${i}] must be an object`);
        }
        assertNonEmptyString(adr.filename, `adrs[${i}].filename`);
        assertNonEmptyString(adr.title, `adrs[${i}].title`);
        if (typeof adr.content !== 'string') {
          throw new Error(`adrs[${i}].content must be a string`);
        }
      }
    }
  }

  return payload;
}

function ensureSessionDirs(sessionDir) {
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.mkdirSync(path.join(sessionDir, 'screens'), { recursive: true });
  fs.mkdirSync(path.join(sessionDir, 'responses'), { recursive: true });
}

function atomicWriteJson(filePath, data) {
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function safeReadJson(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function loadSessionState(sessionDir, fallbackTitle = 'Decision Board') {
  const screensDir = path.join(sessionDir, 'screens');
  const responsesDir = path.join(sessionDir, 'responses');
  const currentMeta = safeReadJson(path.join(sessionDir, 'current.json'));

  const screens = [];
  if (fs.existsSync(screensDir)) {
    for (const file of fs.readdirSync(screensDir)) {
      if (!file.endsWith('.json')) continue;
      const data = safeReadJson(path.join(screensDir, file));
      if (data && typeof data.id === 'string') {
        screens.push(data);
      }
    }
  }
  screens.sort((a, b) => {
    const ta = a.publishedAt || '';
    const tb = b.publishedAt || '';
    if (ta !== tb) return ta.localeCompare(tb);
    return String(a.id).localeCompare(String(b.id));
  });

  const responses = {};
  if (fs.existsSync(responsesDir)) {
    for (const file of fs.readdirSync(responsesDir)) {
      if (!file.endsWith('.json')) continue;
      const data = safeReadJson(path.join(responsesDir, file));
      if (data && typeof data.id === 'string') {
        responses[data.id] = data;
      }
    }
  }

  const currentId =
    (currentMeta && currentMeta.id) ||
    (screens.length > 0 ? screens[screens.length - 1].id : null);
  const current = screens.find((s) => s.id === currentId) || null;

  return {
    title: fallbackTitle || (current && current.title) || 'Decision Board',
    sessionId: path.basename(sessionDir),
    currentId,
    current,
    screens,
    responses,
  };
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

/**
 * Create the local HTTP + SSE server for a decision board session.
 */
export function createBoardHttpServer({
  sessionDir,
  templatePath = DEFAULT_TEMPLATE_PATH,
  title = 'Grill Decision Board',
  idleMinutes = 60,
  onShutdown = null,
}) {
  ensureSessionDirs(sessionDir);

  const sseClients = new Set();
  let closed = false;
  let idleTimer = null;

  function broadcastSse(eventName, data) {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  const heartbeatTimer = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(': ping\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, 20_000);
  heartbeatTimer.unref?.();

  let server = null;

  function shutdown() {
    if (closed) return Promise.resolve();
    closed = true;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    clearInterval(heartbeatTimer);

    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // ignore client teardown errors
      }
    }
    sseClients.clear();

    const serverJsonPath = path.join(sessionDir, 'server.json');
    const info = safeReadJson(serverJsonPath);
    if (info && info.pid === process.pid) {
      try {
        fs.unlinkSync(serverJsonPath);
      } catch {
        // ignore
      }
    }

    return new Promise((resolve) => {
      if (!server) {
        if (onShutdown) onShutdown();
        resolve();
        return;
      }
      server.close(() => {
        if (onShutdown) onShutdown();
        resolve();
      });
      server.closeAllConnections?.();
    });
  }

  function resetIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (idleMinutes > 0 && !closed) {
      idleTimer = setTimeout(() => {
        shutdown();
      }, idleMinutes * 60_000);
      idleTimer.unref?.();
    }
  }

  server = http.createServer(async (req, res) => {
    resetIdleTimer();
    const urlPath = (req.url || '/').split('?')[0];

    try {
      if (req.method === 'GET' && urlPath === '/') {
        if (!fs.existsSync(templatePath)) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Board template not found');
          return;
        }
        const html = fs.readFileSync(templatePath, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && urlPath === '/api/health') {
        const currentMeta = safeReadJson(path.join(sessionDir, 'current.json'));
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          sessionDir,
          currentId: currentMeta?.id || null,
          title,
        });
        return;
      }

      if (req.method === 'GET' && urlPath === '/api/state') {
        sendJson(res, 200, loadSessionState(sessionDir, title));
        return;
      }

      if (req.method === 'GET' && urlPath === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        const currentMeta = safeReadJson(path.join(sessionDir, 'current.json'));
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, currentId: currentMeta?.id || null })}\n\n`);
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      if (req.method === 'POST' && urlPath === '/api/submit') {
        const raw = await readRequestBody(req, MAX_SUBMIT_BYTES);
        let body;
        try {
          body = JSON.parse(raw);
        } catch {
          sendJson(res, 400, { ok: false, error: 'Malformed JSON body' });
          return;
        }
        if (!isPlainObject(body) || typeof body.id !== 'string' || !SAFE_ID_RE.test(body.id)) {
          sendJson(res, 400, { ok: false, error: `Invalid "id": must match ${SAFE_ID_RE.toString()}` });
          return;
        }

        const submittedAt = new Date().toISOString();
        const record = { ...body, submittedAt };
        const responsePath = path.join(sessionDir, 'responses', `${body.id}.json`);
        atomicWriteJson(responsePath, record);

        const eventEntry = {
          type: 'response-saved',
          id: body.id,
          kind: body.kind || null,
          submittedAt,
        };
        fs.appendFileSync(path.join(sessionDir, 'events.jsonl'), `${JSON.stringify(eventEntry)}\n`, 'utf8');

        broadcastSse('response-saved', { id: body.id, kind: body.kind || null, submittedAt });
        sendJson(res, 200, { ok: true, id: body.id, submittedAt });
        return;
      }

      if (req.method === 'POST' && urlPath === '/api/notify') {
        const raw = await readRequestBody(req, MAX_NOTIFY_BYTES);
        let body = {};
        if (raw.trim()) {
          try {
            body = JSON.parse(raw);
          } catch {
            sendJson(res, 400, { ok: false, error: 'Malformed JSON body' });
            return;
          }
        }
        const eventType = typeof body.type === 'string' && SAFE_ID_RE.test(body.type)
          ? body.type
          : 'screen-updated';
        broadcastSse(eventType, { type: eventType, id: body.id || null });
        sendJson(res, 200, { ok: true, type: eventType, id: body.id || null });
        return;
      }

      if (req.method === 'POST' && urlPath === '/api/shutdown') {
        sendJson(res, 200, { ok: true });
        setImmediate(() => {
          shutdown();
        });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      const status = err?.statusCode || 500;
      sendJson(res, status, { ok: false, error: err?.message || 'Internal server error' });
    }
  });

  resetIdleTimer();
  return { server, shutdown, broadcastSse };
}

async function fetchJson(url, options = {}, timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { ok: res.ok, status: res.status, json };
  } catch (err) {
    return { ok: false, status: 0, error: err?.message || 'request failed' };
  } finally {
    clearTimeout(timer);
  }
}

function findExecutableInPath(binName) {
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // keep searching
    }
  }
  return null;
}

function openBrowserBestEffort(url) {
  try {
    if (process.platform === 'darwin') {
      const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
      return true;
    }
    if (process.platform === 'win32') {
      const child = spawn('cmd', ['/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.on('error', () => {});
      child.unref();
      return true;
    }
    if (process.platform === 'linux') {
      if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
        return false;
      }
      const xdgOpen = findExecutableInPath('xdg-open');
      if (!xdgOpen) return false;
      const child = spawn(xdgOpen, [url], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Start (or reuse) the detached board server for a given session directory.
 */
export async function startServerProcess({
  sessionDir,
  title = 'Grill Decision Board',
  port = 0,
  idleMinutes = 60,
  open = false,
}) {
  ensureSessionDirs(sessionDir);
  const serverJsonPath = path.join(sessionDir, 'server.json');

  const existing = safeReadJson(serverJsonPath);
  if (existing && typeof existing.port === 'number') {
    const health = await fetchJson(`http://127.0.0.1:${existing.port}/api/health`, {}, 1000);
    if (health.ok && health.json?.ok) {
      return {
        ok: true,
        reused: true,
        url: existing.url || `http://127.0.0.1:${existing.port}`,
        pid: existing.pid,
        port: existing.port,
        sessionDir,
        opened: false,
      };
    }
    try {
      fs.unlinkSync(serverJsonPath);
    } catch {
      // ignore stale server.json removal errors
    }
  }

  const logPath = path.join(sessionDir, 'server.log');
  const logFd = fs.openSync(logPath, 'a');
  let childExited = false;
  let exitInfo = '';

  const childArgs = [
    __filename,
    '_serve',
    '--session',
    sessionDir,
    '--title',
    title,
    '--port',
    String(port),
    '--idle-minutes',
    String(idleMinutes),
  ];

  const child = spawn(process.execPath, childArgs, {
    detached: true,
    stdio: ['ignore', logFd, logFd],
  });
  fs.closeSync(logFd);

  child.on('exit', (code, signal) => {
    childExited = true;
    exitInfo = `code=${code}, signal=${signal}`;
  });
  child.unref();

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (childExited) {
      const logTail = fs.existsSync(logPath)
        ? fs.readFileSync(logPath, 'utf8').slice(-800)
        : '';
      throw new Error(`Board server exited prematurely (${exitInfo}). ${logTail}`.trim());
    }
    const info = safeReadJson(serverJsonPath);
    if (info && typeof info.port === 'number') {
      const health = await fetchJson(`http://127.0.0.1:${info.port}/api/health`, {}, 500);
      if (health.ok && health.json?.ok) {
        const opened = open ? openBrowserBestEffort(info.url) : false;
        return {
          ok: true,
          reused: false,
          url: info.url,
          pid: info.pid,
          port: info.port,
          sessionDir,
          opened,
        };
      }
    }
    await sleep(50);
  }

  throw new Error(`Timed out waiting for board server in ${sessionDir}`);
}

export function initSession({ project = 'session' } = {}) {
  const slug = String(project)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'session';
  const shortId = crypto.randomBytes(3).toString('hex');
  const sessionDir = path.join(os.tmpdir(), 'grill-with-docs', `${slug}-${shortId}`);
  ensureSessionDirs(sessionDir);
  return { ok: true, sessionDir };
}

export async function publishScreen({
  sessionDir,
  payload,
  autoStart = false,
  title,
  port = 0,
  idleMinutes = 60,
  open = false,
}) {
  validateScreenPayload(payload);
  ensureSessionDirs(sessionDir);

  const enriched = {
    ...payload,
    publishedAt: payload.publishedAt || new Date().toISOString(),
  };

  const screenPath = path.join(sessionDir, 'screens', `${enriched.id}.json`);
  atomicWriteJson(screenPath, enriched);
  atomicWriteJson(path.join(sessionDir, 'current.json'), {
    id: enriched.id,
    kind: enriched.kind,
    title: enriched.title,
    publishedAt: enriched.publishedAt,
  });

  let serverInfo = null;
  if (autoStart) {
    serverInfo = await startServerProcess({
      sessionDir,
      title: title || enriched.title,
      port,
      idleMinutes,
      open,
    });
  } else {
    const existing = safeReadJson(path.join(sessionDir, 'server.json'));
    if (existing && typeof existing.port === 'number') {
      const health = await fetchJson(`http://127.0.0.1:${existing.port}/api/health`, {}, 800);
      if (health.ok) {
        serverInfo = existing;
      }
    }
  }

  if (serverInfo && serverInfo.port) {
    await fetchJson(`http://127.0.0.1:${serverInfo.port}/api/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'screen-updated', id: enriched.id }),
    });
  }

  return {
    ok: true,
    id: enriched.id,
    kind: enriched.kind,
    url: serverInfo?.url || null,
    opened: Boolean(serverInfo?.opened),
    sessionDir,
    screenPath,
    responsePath: path.join(sessionDir, 'responses', `${enriched.id}.json`),
  };
}

function resolveTargetScreenId(sessionDir, explicitId) {
  if (explicitId) {
    if (!SAFE_ID_RE.test(explicitId)) {
      throw new Error(`Invalid screen id: ${explicitId}`);
    }
    return explicitId;
  }
  const current = safeReadJson(path.join(sessionDir, 'current.json'));
  if (!current || !current.id) {
    throw new Error(`No screen specified and no current.json found in ${sessionDir}`);
  }
  return current.id;
}

export function readResponse({ sessionDir, id }) {
  const targetId = resolveTargetScreenId(sessionDir, id);
  const responsePath = path.join(sessionDir, 'responses', `${targetId}.json`);
  const response = safeReadJson(responsePath);
  if (!response) {
    return { ok: true, id: targetId, submitted: false, response: null };
  }
  return { ok: true, id: targetId, submitted: true, response };
}

export async function waitForResponse({ sessionDir, id, timeoutSeconds = 300 }) {
  const targetId = resolveTargetScreenId(sessionDir, id);
  const responsePath = path.join(sessionDir, 'responses', `${targetId}.json`);
  const deadline = Date.now() + timeoutSeconds * 1000;

  while (true) {
    const response = safeReadJson(responsePath);
    if (response) {
      return { ok: true, id: targetId, submitted: true, response };
    }
    if (Date.now() >= deadline) {
      return null;
    }
    await sleep(250);
  }
}

export async function getStatus({ sessionDir }) {
  const serverInfo = safeReadJson(path.join(sessionDir, 'server.json'));
  let running = false;
  let health = null;
  if (serverInfo && typeof serverInfo.port === 'number') {
    const res = await fetchJson(`http://127.0.0.1:${serverInfo.port}/api/health`, {}, 1000);
    if (res.ok && res.json?.ok) {
      running = true;
      health = res.json;
    }
  }
  const state = loadSessionState(sessionDir);
  return {
    ok: true,
    sessionDir,
    running,
    url: running ? serverInfo.url : null,
    pid: running ? serverInfo.pid : null,
    currentId: state.currentId,
    screens: state.screens.map((s) => ({
      id: s.id,
      kind: s.kind,
      title: s.title,
      submitted: Boolean(state.responses[s.id]),
      submittedAt: state.responses[s.id]?.submittedAt || null,
    })),
    health,
  };
}

export async function stopServer({ sessionDir }) {
  const serverJsonPath = path.join(sessionDir, 'server.json');
  const info = safeReadJson(serverJsonPath);
  if (!info) {
    return { ok: true, stopped: false, reason: 'No server.json found' };
  }

  let stoppedGracefully = false;
  if (typeof info.port === 'number') {
    const res = await fetchJson(`http://127.0.0.1:${info.port}/api/shutdown`, { method: 'POST' }, 1500);
    if (res.ok) {
      stoppedGracefully = true;
      for (let i = 0; i < 20; i += 1) {
        if (!fs.existsSync(serverJsonPath)) break;
        await sleep(50);
      }
    }
  }

  if (!stoppedGracefully && typeof info.pid === 'number') {
    try {
      process.kill(info.pid, 'SIGTERM');
    } catch {
      // process already gone
    }
  }

  try {
    if (fs.existsSync(serverJsonPath)) {
      fs.unlinkSync(serverJsonPath);
    }
  } catch {
    // ignore
  }

  return { ok: true, stopped: true, pid: info.pid || null, graceful: stoppedGracefully };
}

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  const positional = [];

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }

  return { command, flags, positional };
}

async function runServe(flags) {
  const sessionDir = flags.session;
  if (!sessionDir) {
    throw new Error('--session is required');
  }
  const title = typeof flags.title === 'string' ? flags.title : 'Grill Decision Board';
  const port = flags.port !== undefined ? Number(flags.port) : 0;
  const idleMinutes = flags['idle-minutes'] !== undefined ? Number(flags['idle-minutes']) : 60;

  let instance;
  const onSignal = () => {
    if (instance) {
      instance.shutdown().finally(() => process.exit(0));
    } else {
      process.exit(0);
    }
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  instance = createBoardHttpServer({
    sessionDir,
    title,
    idleMinutes,
    onShutdown: () => {
      process.exit(0);
    },
  });

  await new Promise((resolve, reject) => {
    instance.server.once('error', reject);
    instance.server.listen(port, '127.0.0.1', resolve);
  });

  const addr = instance.server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const url = `http://127.0.0.1:${actualPort}`;
  atomicWriteJson(path.join(sessionDir, 'server.json'), {
    pid: process.pid,
    port: actualPort,
    url,
    title,
    startedAt: new Date().toISOString(),
  });
}

async function main() {
  const { command, flags } = parseCliArgs(process.argv.slice(2));
  if (!command || command === '--help' || command === 'help') {
    console.log(
      [
        'Usage: board.mjs <command> [options]',
        '',
        'Commands:',
        '  init [--project <name>]',
        '  start --session <dir> [--title <str>] [--port <0>] [--idle-minutes <60>] [--open]',
        '  publish --session <dir> --file <path|-> [--auto-start] [--title <str>] [--open]',
        '  read --session <dir> [--id <screenId>]',
        '  wait --session <dir> [--id <screenId>] [--timeout <300>]',
        '  status --session <dir>',
        '  stop --session <dir>',
      ].join('\n')
    );
    return;
  }

  switch (command) {
    case 'init': {
      const res = initSession({ project: typeof flags.project === 'string' ? flags.project : 'session' });
      console.log(JSON.stringify(res, null, 2));
      break;
    }
    case 'start': {
      if (!flags.session) throw new Error('--session is required');
      const res = await startServerProcess({
        sessionDir: path.resolve(flags.session),
        title: typeof flags.title === 'string' ? flags.title : 'Grill Decision Board',
        port: flags.port !== undefined ? Number(flags.port) : 0,
        idleMinutes: flags['idle-minutes'] !== undefined ? Number(flags['idle-minutes']) : 60,
        open: Boolean(flags.open),
      });
      console.log(JSON.stringify(res, null, 2));
      break;
    }
    case 'publish': {
      if (!flags.session) throw new Error('--session is required');
      if (!flags.file) throw new Error('--file is required');
      const raw = flags.file === '-'
        ? fs.readFileSync(0, 'utf8')
        : fs.readFileSync(path.resolve(flags.file), 'utf8');
      const payload = JSON.parse(raw);
      const res = await publishScreen({
        sessionDir: path.resolve(flags.session),
        payload,
        autoStart: Boolean(flags['auto-start']),
        title: typeof flags.title === 'string' ? flags.title : undefined,
        port: flags.port !== undefined ? Number(flags.port) : 0,
        idleMinutes: flags['idle-minutes'] !== undefined ? Number(flags['idle-minutes']) : 60,
        open: Boolean(flags.open),
      });
      console.log(JSON.stringify(res, null, 2));
      break;
    }
    case 'read': {
      if (!flags.session) throw new Error('--session is required');
      const res = readResponse({
        sessionDir: path.resolve(flags.session),
        id: typeof flags.id === 'string' ? flags.id : undefined,
      });
      console.log(JSON.stringify(res, null, 2));
      break;
    }
    case 'wait': {
      if (!flags.session) throw new Error('--session is required');
      const timeout = flags.timeout !== undefined ? Number(flags.timeout) : 300;
      const res = await waitForResponse({
        sessionDir: path.resolve(flags.session),
        id: typeof flags.id === 'string' ? flags.id : undefined,
        timeoutSeconds: timeout,
      });
      if (!res) {
        console.error(JSON.stringify({ ok: false, error: 'timeout' }));
        process.exit(124);
      }
      console.log(JSON.stringify(res, null, 2));
      break;
    }
    case 'status': {
      if (!flags.session) throw new Error('--session is required');
      const res = await getStatus({ sessionDir: path.resolve(flags.session) });
      console.log(JSON.stringify(res, null, 2));
      break;
    }
    case 'stop': {
      if (!flags.session) throw new Error('--session is required');
      const res = await stopServer({ sessionDir: path.resolve(flags.session) });
      console.log(JSON.stringify(res, null, 2));
      break;
    }
    case '_serve': {
      await runServe(flags);
      break;
    }
    default:
      throw new Error(`Unknown command: ${command}`);
  }
}

function isCliEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(__filename) === fs.realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isCliEntrypoint()) {
  main().catch((err) => {
    console.error(JSON.stringify({ ok: false, error: err?.message || String(err) }));
    process.exit(1);
  });
}
