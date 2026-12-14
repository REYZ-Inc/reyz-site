// 段階2b の接続（偽の fetch。本物の API・鍵は使わない）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { anthropic, aiFrom, parseDraft } from '../src/ai_adapters.js';

const input = { type: '料金', message: '[氏名]です。料金を教えてください。', guides: [{ id: 'G1', title: '料金', conditions: '', body: '料金表は…' }] };
const reply = { content: [{ type: 'text', text: '```json\n{"guide_id":"G1","draft":"料金表をご案内します。","reasons":"料金の質問","missing":"台数"}\n```' }] };

test('鍵かモデル名が無ければ接続しない（本番の既定）', () => {
  assert.equal(anthropic({}, {}), null);
  assert.equal(anthropic({ ANTHROPIC_API_KEY: 'x' }, {}), null);
  assert.equal(aiFrom({}, {}), undefined);
});

test('送る形は consensus と同じ（URL・版・認可）、置き換え済みの入力だけを送る', async () => {
  let sent;
  const f = anthropic({ ANTHROPIC_API_KEY: 'test-key', AI_MODEL_ANTHROPIC: 'model-x' }, { fetch: async (url, o) => { sent = { url, o }; return Response.json(reply); } });
  const r = await f(input);
  assert.equal(sent.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(sent.o.headers['anthropic-version'], '2026-10-21');
  const body = JSON.parse(sent.o.body);
  assert.equal(body.model, 'model-x'); assert.deepEqual(JSON.parse(body.messages[0].content), input);
  assert.equal(r.guide_id, 'G1'); assert.equal(r.model, 'anthropic:model-x'); assert.match(r.reasons, /不足: 台数/);
});

test('API の失敗・形の崩れは例外（drafts.js が ai_error にする）', async () => {
  const bad = anthropic({ ANTHROPIC_API_KEY: 'k', AI_MODEL_ANTHROPIC: 'm' }, { fetch: async () => new Response('{}', { status: 529 }) });
  await assert.rejects(bad(input));
  const shape = anthropic({ ANTHROPIC_API_KEY: 'k', AI_MODEL_ANTHROPIC: 'm' }, { fetch: async () => Response.json({ content: [{ type: 'text', text: 'こんにちは' }] }) });
  await assert.rejects(shape(input));
});

test('parseDraft は空の下書きを受け取らない', () => {
  assert.equal(parseDraft('{"draft":"  "}'), null);
  assert.equal(parseDraft('not json'), null);
});

test('担当画面への AI の接続は AI_DRAFTS=on・鍵・モデル名の3つがそろった時だけ（本番の既定は渡さない）', async () => {
  const { deskDeps } = await import('../src/index.js');
  const base = { fetch: async () => { throw new Error('呼ばれてはいけない'); }, now: () => 0 };
  assert.equal(deskDeps({}, base).ai, undefined);
  assert.equal(deskDeps({ ANTHROPIC_API_KEY: 'k', AI_MODEL_ANTHROPIC: 'm' }, base).ai, undefined);   // 鍵があっても AI_DRAFTS が無ければ渡さない
  assert.equal(deskDeps({ AI_DRAFTS: 'on', AI_MODEL_ANTHROPIC: 'm' }, base).ai, undefined);
  assert.equal(typeof deskDeps({ AI_DRAFTS: 'on', ANTHROPIC_API_KEY: 'k', AI_MODEL_ANTHROPIC: 'm' }, base).ai, 'function');
});
