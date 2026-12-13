// 試験用の入口（本番では使わない。main は src/index.js）。.github/workflows/contact-staging.yml が reyz-contact-staging として workers.dev にだけ配備する。
// 本物の Cloudflare（D1・Workers の Ed25519・Turnstile siteverify・Rate Limiting）で受付を試すため、Google（OAuth・Gmail）への通信だけを偽の応答に置き換える。
// メールは一通も送らない。Google 以外の通信はそのまま通す。
import { handle } from '../src/index.js';
import worker from '../src/index.js';

const FAKE = new Map([
  ['https://oauth2.googleapis.com/token', () => Response.json({ access_token: 'staging-fake', expires_in: 3600 })],
  ['https://gmail.googleapis.com/gmail/v1/users/me/messages/send', () => Response.json({ id: 'staging-' + crypto.randomUUID() })],
]);

export default {
  async fetch(request, env) {
    if (env.STAGING !== '1') return new Response('staging only', { status: 500 });   // 本番の設定で誤って使われても動かない
    const deps = { now: () => Date.now(), fetch: async (url, init) => { const f = FAKE.get(String(url)); if (f) return f(); if (/googleapis\.com/.test(String(url))) return new Response('blocked in staging', { status: 599 }); return fetch(url, init); } };
    return handle(request, env, deps);
  },
  scheduled: worker.scheduled,
};
