import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Database } from 'bun:sqlite';
import { app, config } from '../src/http/app.js';
import { loadConfig } from '../src/http/config.js';
import * as store from '../src/boxes/store/index.js';
import * as auth from '../src/boxes/auth/index.js';
import * as shared from '../src/boxes/shared/index.js';
import * as scope from '../src/boxes/scope/index.js';
import * as session from '../src/http/session.js';

const HOST = { host: '127.0.0.1:3000' };
let COOKIE = '';
let tmp = '';
let db: Database;

async function call(
  path: string,
  opts: { method?: string; body?: unknown; headers?: Record<string, string>; raw?: string } = {},
) {
  const headers: Record<string, string> = { ...HOST, ...(COOKIE ? { cookie: COOKIE } : {}), ...(opts.headers ?? {}) };
  let body: string | undefined = opts.raw;
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const res = await app.request(path, { method: opts.method ?? 'GET', headers, body });
  const json = await res.json().catch(() => null);
  return { res, json };
}

beforeAll(async () => {
  process.env.PORT = '3000';
  tmp = mkdtempSync('/tmp/opencode/ms-http-');
  process.env.DATA_DIR = tmp;
  auth.open(join(tmp, 'auth.db'));
  auth.migrate();
  shared.open(join(tmp, 'shared.db'));
  shared.migrate();
  if (!auth.hasUsers()) {
    await auth.createUser({ username: 'tester', passphrase: 'test passphrase long', admin: true, kdfCost: { N: 16, r: 8, p: 1 } });
  }
});
afterAll(() => {
  auth.close(); shared.close(); store.close(); session.clear();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  session.clear();
  db = store.open(':memory:');
  store.migrate();
  COOKIE = `ms_session=${session.create({
    userId: 1, username: 'tester', isAdmin: true, epoch: auth.passphraseEpoch(1)!, keys: scope.devKeys(), db,
  })}`;
});

describe('static responses carry security headers', () => {
  it('puts CSP and nosniff on /, JS, CSS, the SPA fallback and the traversal guard', async () => {
    for (const path of ['/', '/app.js', '/css/base.css', '/nope.js']) {
      const res = await app.request(path, { headers: HOST });
      expect(res.status, path).toBe(200);
      expect(res.headers.get('content-security-policy'), path).toContain("script-src 'self'");
      expect(res.headers.get('x-content-type-options'), path).toBe('nosniff');
      expect(res.headers.get('x-frame-options'), path).toBe('DENY');
      await res.body?.cancel();
    }
    const guard = await app.request('/shared/..%2fpackage.json', { headers: HOST });
    expect(guard.status).toBe(403);
    expect(guard.headers.get('x-content-type-options')).toBe('nosniff');
    expect(guard.headers.get('content-security-policy')).toContain("script-src 'self'");
  });

  it('derives the secure cookie and allowed origins from the parsed PUBLIC_ORIGIN', () => {
    const saved = process.env.PUBLIC_ORIGIN;
    try {
      process.env.PUBLIC_ORIGIN = '  https://study.example.com  ';
      const c = loadConfig();
      expect(c.secureCookie).toBe(true);
      expect(c.oauthIssuer).toBe('https://study.example.com');
      expect(c.isAllowedOrigin('https://study.example.com')).toBe(true);
      expect(c.isAllowedOrigin('http://study.example.com')).toBe(false);
      expect(c.isAllowedHost('study.example.com')).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.PUBLIC_ORIGIN; else process.env.PUBLIC_ORIGIN = saved;
    }
  });
});

describe('security and error envelope', () => {
  it('rejects a foreign host with 403', async () => {
    const res = await app.request('/api/decks', { headers: { host: 'evil.example' } });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects a foreign origin with 403', async () => {
    const res = await app.request('/api/decks', { headers: { ...HOST, origin: 'http://evil.example' } });
    expect(res.status).toBe(403);
  });

  it('returns JSON 404 for an unknown /api route', async () => {
    const { res, json } = await call('/api/nope');
    expect(res.status).toBe(404);
    expect(json).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('returns 400 for a wrong content-type', async () => {
    const { res, json } = await call('/api/decks', {
      method: 'POST', raw: '{"name":"X"}', headers: { 'content-type': 'text/plain' },
    });
    expect(res.status).toBe(400);
    expect(json).toMatchObject({ code: 'VALIDATION', field: 'content-type' });
  });

  it('returns 400 (not 500) for malformed JSON', async () => {
    const { res, json } = await call('/api/decks', {
      method: 'POST', raw: '{bad', headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(400);
    expect(json).toMatchObject({ code: 'VALIDATION' });
  });

  it('accepts a charset on the JSON content-type', async () => {
    const { res, json } = await call('/api/decks', {
      method: 'POST', raw: '{"name":"Charset"}',
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
    expect(res.status).toBe(200);
    expect(json.deck.name).toBe('Charset');
  });

  it('rejects a non-numeric id like the old ^\\d+$ routes', async () => {
    const { res } = await call('/api/decks/1e3', {
      method: 'PATCH', body: { name: 'x' },
    });
    expect(res.status).toBe(404);
  });

  it('returns 404 JSON for an unmatched non-GET request', async () => {
    const { res, json } = await call('/not-a-route', { method: 'POST' });
    expect(res.status).toBe(404);
    expect(json).toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('byte-counted body cap', () => {
  function chunked(body: string): ReadableStream<Uint8Array> {
    const enc = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(enc.encode(body.slice(0, 1024))); c.enqueue(enc.encode(body.slice(1024))); c.close(); },
    });
  }

  it('rejects a 3 MiB chunked login body with 413 and no Content-Length trust', async () => {
    const huge = JSON.stringify({ username: 'tester', passphrase: 'x'.repeat(1024), pad: 'p'.repeat(3 * 1024 * 1024) });
    const res = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { ...HOST, 'content-type': 'application/json' },
      body: chunked(huge),
      // @ts-expect-error Bun stream bodies need duplex in fetch init typing
      duplex: 'half',
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: 'VALIDATION' });
  });

  it('rejects an oversized chunked deck body', async () => {
    const huge = JSON.stringify({ name: 'Big', pad: 'p'.repeat(3 * 1024 * 1024) });
    const res = await app.request('/api/decks', {
      method: 'POST',
      headers: { ...HOST, cookie: COOKIE, 'content-type': 'application/json' },
      body: chunked(huge),
      // @ts-expect-error Bun stream bodies need duplex in fetch init typing
      duplex: 'half',
    });
    expect(res.status).toBe(413);
  });

  it('still accepts a legitimate ~1 MiB login body', async () => {
    const body = JSON.stringify({
      username: 'tester', passphrase: 'test passphrase long', pad: 'p'.repeat(1024 * 1024),
    });
    const res = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { ...HOST, 'content-type': 'application/json' },
      body,
    });
    expect(res.status).toBe(200);
  });
});

describe('mock adapter gate', () => {
  it('serves api.mock.ts only under MOCK_UI=1', async () => {
    const saved = process.env.MOCK_UI;
    try {
      delete process.env.MOCK_UI;
      Object.assign(config, loadConfig());
      const off = await app.request('/api.mock.js', { headers: HOST });
      expect(off.status).toBe(404);
      process.env.MOCK_UI = '1';
      Object.assign(config, loadConfig());
      const on = await app.request('/api.mock.js', { headers: HOST });
      expect(on.status).toBe(200);
    } finally {
      if (saved === undefined) delete process.env.MOCK_UI; else process.env.MOCK_UI = saved;
      Object.assign(config, loadConfig());
    }
  });
});

describe('decks, cards and quizzes', () => {
  it('creates, lists, updates and deletes a deck', async () => {
    const created = await call('/api/decks', { method: 'POST', body: { name: 'Alpha', description: 'A' } });
    expect(created.res.status).toBe(200);
    expect(created.json.deck).toMatchObject({ name: 'Alpha', description: 'A' });
    const id = created.json.deck.id;

    const listed = await call('/api/decks');
    expect(listed.json.decks).toHaveLength(1);

    const updated = await call(`/api/decks/${id}`, { method: 'PATCH', body: { name: 'Beta' } });
    expect(updated.json.deck.name).toBe('Beta');

    const removed = await call(`/api/decks/${id}`, {
      method: 'DELETE', body: { confirm_name: 'Beta' },
    });
    expect(removed.json).toEqual({ ok: true });
    expect((await call('/api/decks')).json.decks).toHaveLength(0);
  });

  it('adds, searches and deletes cards', async () => {
    const deck = (await call('/api/decks', { method: 'POST', body: { name: 'Cards' } })).json.deck;
    const added = await call('/api/cards', {
      method: 'POST',
      body: { deck: deck.id, cards: [{ front: 'Q?', back: 'A', tags: ['t'] }] },
    });
    expect(added.res.status).toBe(200);
    expect(added.json.card_ids).toHaveLength(1);

    const found = await call(`/api/cards?deck=${deck.id}&limit=20`);
    expect(found.json.total).toBe(1);
    expect(found.json.cards[0].tags_json).toBeDefined();

    const removed = await call('/api/cards', {
      method: 'DELETE', body: { card_ids: added.json.card_ids },
    });
    expect(removed.json).toEqual({ ok: true });
    expect((await call(`/api/cards?deck=${deck.id}`)).json.total).toBe(0);
  });

  it('creates and fetches a quiz', async () => {
    const created = await call('/api/quizzes', {
      method: 'POST',
      body: {
        title: 'Quiz',
        questions: [{ type: 'mcq', prompt: 'P?', choices: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correct: 'b' }],
      },
    });
    expect(created.res.status).toBe(200);
    const id = created.json.id;
    const got = await call(`/api/quizzes/${id}`);
    expect(got.json.quiz.title).toBe('Quiz');
    expect(got.json.questions).toHaveLength(1);
    expect(got.json.questions[0].answer).toEqual({ correct: 'b' });

    const without = await call(`/api/quizzes/${id}?include_answers=false`);
    expect(without.json.questions[0].answer).toBeUndefined();
  });

  it('caps a quiz at 200 questions in total', async () => {
    const mk = (n: number) => ({ type: 'mcq', prompt: 'P?', choices: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correct: 'a' });
    const created = await call('/api/quizzes', {
      method: 'POST', body: { title: 'Cap', questions: Array.from({ length: 100 }, () => mk(0)) },
    });
    expect(created.res.status).toBe(200);
    const id = created.json.id;
    const more = await call(`/api/quizzes/${id}/questions`, {
      method: 'POST', body: { questions: Array.from({ length: 100 }, () => mk(0)) },
    });
    expect(more.res.status).toBe(200);
    const over = await call(`/api/quizzes/${id}/questions`, {
      method: 'POST', body: { questions: [mk(0)] },
    });
    expect(over.res.status).toBe(400);
    expect(over.json.message).toContain('at most 200 questions');
    const got = await call(`/api/quizzes/${id}`);
    expect(got.json.questions).toHaveLength(200);
  });

  it('creates a shuffled quiz and toggles shuffle with PATCH', async () => {
    const created = await call('/api/quizzes', {
      method: 'POST',
      body: {
        title: 'Shuffle',
        shuffle: true,
        questions: [
          { type: 'mcq', prompt: 'P?', choices: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correct: 'a' },
        ],
      },
    });
    expect(created.res.status).toBe(200);
    const id = created.json.id;
    expect((await call(`/api/quizzes/${id}`)).json.quiz.shuffle).toBe(1);

    const patched = await call(`/api/quizzes/${id}`, { method: 'PATCH', body: { shuffle: false } });
    expect(patched.res.status).toBe(200);
    expect(patched.json.quiz.shuffle).toBe(0);
    expect((await call(`/api/quizzes/${id}`)).json.quiz.shuffle).toBe(0);
  });
});

describe('attempts, grading and stats', () => {
  async function seedQuiz() {
    return (await call('/api/quizzes', {
      method: 'POST',
      body: {
        title: 'Flow',
        questions: [
          { type: 'mcq', prompt: 'P?', choices: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correct: 'b' },
          { type: 'latex', prompt: 'Show', reference: 'x' },
        ],
      },
    })).json;
  }

  it('runs start -> answer -> submit -> grade', async () => {
    const quiz = await seedQuiz();
    const started = await call('/api/attempts', { method: 'POST', body: { quiz_id: quiz.id } });
    expect(started.res.status).toBe(200);
    const attemptId = started.json.id;
    const questions = (await call(`/api/quizzes/${quiz.id}`)).json.questions;

    const answered = await call(`/api/attempts/${attemptId}/answers/${questions[0].id}`, {
      method: 'PATCH', body: { response: 'b' },
    });
    expect(answered.json.ok).toBe(true);
    const pending = await call(`/api/attempts/${attemptId}/answers/${questions[1].id}`, {
      method: 'PATCH', body: { response: 'x' },
    });
    expect(pending.json.ok).toBe(true);

    const submitted = await call(`/api/attempts/${attemptId}/submit`, { method: 'POST' });
    expect(submitted.json.attempt.status).toBe('submitted');

    const pendingList = await call('/api/grading/pending');
    expect(pendingList.json.answers).toHaveLength(1);
    const answerId = pendingList.json.answers[0].answer_id;

    const graded = await call(`/api/grading/${answerId}`, {
      method: 'POST', body: { points: 1, feedback: 'ok' },
    });
    expect(graded.json.attempt.status).toBe('graded');
    expect((await call(`/api/attempts/${attemptId}`)).json.attempt.status).toBe('graded');
  });

  it('a re-submit decrypts no graded questions and keeps the score', async () => {
    const quiz = await seedQuiz();
    const started = await call('/api/attempts', { method: 'POST', body: { quiz_id: quiz.id } });
    const attemptId = started.json.id;
    const questions = (await call(`/api/quizzes/${quiz.id}`)).json.questions;
    await call(`/api/attempts/${attemptId}/answers/${questions[0].id}`, { method: 'PATCH', body: { response: 'b' } });
    await call(`/api/attempts/${attemptId}/answers/${questions[1].id}`, { method: 'PATCH', body: { response: 'x' } });
    await call(`/api/attempts/${attemptId}/submit`, { method: 'POST' });
    const graded = await call('/api/grading/pending');
    await call(`/api/grading/${graded.json.answers[0].answer_id}`, { method: 'POST', body: { points: 1, feedback: 'ok' } });
    // Corrupt every graded question's ciphertext: a second submit must not
    // need to decrypt any of them.
    store.run('UPDATE questions SET prompt=? WHERE quiz_id=?', ['not-sealed', quiz.id]);
    const again = await call(`/api/attempts/${attemptId}/submit`, { method: 'POST' });
    expect(again.res.status).toBe(200);
    expect(again.json.attempt).toMatchObject({ status: 'graded', score: 2 });
  });

  it('serves one stable, shuffled question order for an attempt', async () => {
    const originalRandom = Math.random;
    Math.random = () => 0; // deterministic Fisher-Yates reversal
    try {
      const quiz = (await call('/api/quizzes', {
        method: 'POST',
        body: {
          title: 'Order',
          shuffle: true,
          questions: [1, 2, 3, 4].map((n) => ({
            type: 'mcq', prompt: `Q${n}?`,
            choices: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correct: 'a',
          })),
        },
      })).json;
      const authored = (await call(`/api/quizzes/${quiz.id}`)).json.questions.map((q: { id: number }) => q.id);
      const started = await call('/api/attempts', { method: 'POST', body: { quiz_id: quiz.id } });
      const attemptId = started.json.id;

      const first = await call(`/api/attempts/${attemptId}?include_answers=false`);
      const second = await call(`/api/attempts/${attemptId}?include_answers=false`);
      const order = first.json.questions.map((q: { id: number }) => q.id);
      expect(order).not.toEqual(authored);
      expect([...order].sort((a, b) => a - b)).toEqual([...authored].sort((a, b) => a - b));
      expect(second.json.questions.map((q: { id: number }) => q.id)).toEqual(order);
      expect(first.json.questions[0].answer).toBeUndefined();

      const withAnswers = await call(`/api/attempts/${attemptId}`);
      expect(withAnswers.json.questions[0].answer).toEqual({ correct: 'a' });
    } finally {
      Math.random = originalRandom;
    }
  });

  it('reports all three new stats fields with a deck filter', async () => {
    const deck = (await call('/api/decks', { method: 'POST', body: { name: 'Stats' } })).json.deck;
    await call('/api/cards', {
      method: 'POST',
      body: { deck: deck.id, cards: [{ front: 'Q', back: 'A', tags: ['t'] }] },
    });
    const { json } = await call(`/api/stats?deck=${deck.id}&days=30`);
    expect(json.total).toBe(1);
    expect(json).toHaveProperty('retention');
    expect(json.interval_distribution.map((b: { bucket: string }) => b.bucket)).toEqual(['new', 'learning', 'mature']);
    expect(Array.isArray(json.weakest_tags)).toBe(true);
  });

  it('treats an empty deck query as no filter', async () => {
    const { res } = await call('/api/stats?deck=');
    expect(res.status).toBe(200);
  });

  it('caps concurrent event streams per user at four', async () => {
    const streams: Response[] = [];
    try {
      for (let i = 0; i < 4; i += 1) {
        const res = await app.request('/api/events', { headers: { ...HOST, cookie: COOKIE } });
        expect(res.status).toBe(200);
        streams.push(res);
      }
      const fifth = await app.request('/api/events', { headers: { ...HOST, cookie: COOKIE } });
      expect(fifth.status).toBe(429);
      await streams[0]!.body?.cancel();
      await new Promise((r) => setTimeout(r, 50));
      const again = await app.request('/api/events', { headers: { ...HOST, cookie: COOKIE } });
      expect(again.status).toBe(200);
      streams.push(again);
    } finally {
      for (const s of streams) await s.body?.cancel().catch(() => undefined);
    }
  });

  it('exposes an SSE event stream', async () => {
    const res = await app.request('/api/events', { headers: { ...HOST, cookie: COOKIE } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    await res.body?.cancel();
  });
});

describe('shared quizzes over HTTP', () => {
  it('requires a session for the shared library', async () => {
    const { res } = await call('/api/shared/quizzes', { headers: { cookie: '' } });
    expect(res.status).toBe(401);
  });

  it('publishes, lists, previews, imports and unpublishes a quiz', async () => {
    const created = await call('/api/quizzes', {
      method: 'POST',
      body: {
        title: 'HTTP shared quiz',
        questions: [{
          type: 'mcq', prompt: 'Pick one',
          choices: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correct: 'b',
        }],
      },
    });
    expect(created.res.status).toBe(200);
    const quizId = created.json.id as number;

    const published = await call('/api/shared/quizzes', { method: 'POST', body: { quiz_id: quizId } });
    expect(published.res.status).toBe(200);
    const sharedId = published.json.quiz.id as number;
    expect(published.json.quiz.mine).toBe(true);

    const listed = await call('/api/shared/quizzes');
    expect(listed.json.quizzes.some((q: { id: number }) => q.id === sharedId)).toBe(true);
    const mine = await call('/api/shared/quizzes?mine=1');
    expect(mine.json.quizzes.some((q: { id: number }) => q.id === sharedId)).toBe(true);
    const status = await call(`/api/shared/status?quiz_id=${quizId}`);
    expect(status.json.status).toMatchObject({ shared_id: sharedId, stale: false });
    const detail = await call(`/api/shared/quizzes/${sharedId}`);
    expect(detail.json.questions).toHaveLength(1);

    const imported = await call(`/api/shared/quizzes/${sharedId}/import`, { method: 'POST' });
    expect(imported.res.status).toBe(200);
    expect(imported.json.quizzes_created).toBe(1);

    const removed = await call(`/api/shared/quizzes/${sharedId}`, { method: 'DELETE' });
    expect(removed.res.status).toBe(200);
    const after = await call(`/api/shared/quizzes/${sharedId}`);
    expect(after.res.status).toBe(404);
  });

  it('deleting the source quiz unpublishes its shared snapshot', async () => {
    const created = await call('/api/quizzes', {
      method: 'POST',
      body: {
        title: 'Delete-source quiz',
        questions: [{
          type: 'mcq', prompt: 'Pick one',
          choices: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correct: 'b',
        }],
      },
    });
    const quizId = created.json.id as number;
    const published = await call('/api/shared/quizzes', { method: 'POST', body: { quiz_id: quizId } });
    const sharedId = published.json.quiz.id as number;
    const removed = await call(`/api/quizzes/${quizId}`, {
      method: 'DELETE', body: { confirm_title: 'Delete-source quiz' },
    });
    expect(removed.res.status).toBe(200);
    expect((await call(`/api/shared/quizzes/${sharedId}`)).res.status).toBe(404);
    const listed = await call('/api/shared/quizzes');
    expect(listed.json.quizzes.some((q: { id: number }) => q.id === sharedId)).toBe(false);
  });
});
