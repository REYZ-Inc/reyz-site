/* サーバー間受付（2者合意版 5章 方式B）: 企業のサーバーだけが持つ Ed25519 秘密鍵で HTTP メッセージに署名する（RFC 9421）。
   REYZ が持つのは公開鍵だけ（TENANTS の server_keys）。漏れても受付を偽造できない。
   署名する要素は固定: "@method" "@target-uri" "content-digest"（RFC 9530 の sha-256）。パラメータ created・expires・nonce・keyid・alg・tag は必須。
   - 期限: created から 300 秒以内、expires は created より後で created+300 以内、現在時刻は created-30 〜 expires の間
   - nonce: 台帳 nonces に UNIQUE で記録し、同じ nonce の 2 回目は拒む（再送は新しい nonce で署名し直す）
   - 鍵: keyid が登録済みで revoked でないこと。企業は鍵から決まる（Origin は見ない）
   戻り値: { ok: true, tenantId, keyid } / { ok: false, code } */

export const SIG_TAG = 'reyz-contact';
const COMPONENTS = '"@method" "@target-uri" "content-digest"';
const WINDOW_S = 300, SKEW_S = 30;

export function isSigned(request) {
  return request.headers.has('Signature-Input') || request.headers.has('Signature');
}

/* Signature-Input の sig1 を厳密に読む。余計な要素・並び替え・別ラベルは受け付けない */
export function parseSignatureInput(value) {
  const m = /^sig1=\(([^)]*)\)((?:;[a-z]+=(?:\d+|"[^"\\]*"))+)$/.exec(String(value || '').trim());
  if (!m || m[1] !== COMPONENTS) return null;
  const params = {}; const order = [];
  for (const p of m[2].slice(1).split(';')) {
    const i = p.indexOf('='); const k = p.slice(0, i); let v = p.slice(i + 1);
    if (k in params) return null;
    v = v.startsWith('"') ? v.slice(1, -1) : Number(v);
    params[k] = v; order.push(k);
  }
  const need = ['created', 'expires', 'nonce', 'keyid', 'alg', 'tag'];
  if (order.length !== need.length || !need.every(k => k in params)) return null;
  if (!Number.isInteger(params.created) || !Number.isInteger(params.expires)) return null;
  if (params.alg !== 'ed25519' || params.tag !== SIG_TAG) return null;
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(params.nonce) || !/^[A-Za-z0-9._-]{1,64}$/.test(params.keyid)) return null;
  return { params, raw: '(' + m[1] + ')' + m[2] };
}

function b64(bytes) { let s = ''; for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b); return btoa(s); }
function unb64(s) { const bin = atob(s); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; }

export async function contentDigest(bodyText) {
  return 'sha-256=:' + b64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(bodyText))) + ':';
}

export function signatureBase(method, targetUri, digest, sigParamsRaw) {
  return `"@method": ${method}\n"@target-uri": ${targetUri}\n"content-digest": ${digest}\n"@signature-params": ${sigParamsRaw}`;
}

/* 登録済み公開鍵の一覧: TENANTS[企業ID].server_keys = [{ kid, x (Ed25519 公開鍵の base64url), revoked? }] */
export function findKey(env, keyid) {
  let map = {}; try { map = JSON.parse(env.TENANTS || '{}'); } catch (err) { return null; }
  for (const [id, t] of Object.entries(map)) {
    if (!/^[a-z0-9-]{2,40}$/.test(id) || id === (env.TENANT || 'reyz') || !t || t.disabled === true || !Array.isArray(t.server_keys)) continue;
    for (const k of t.server_keys) if (k && k.kid === keyid && typeof k.x === 'string') return { tenantId: id, key: k };
  }
  return null;
}

export async function verifySigned(request, bodyText, env, db, now) {
  const input = parseSignatureInput(request.headers.get('Signature-Input'));
  if (!input) return { ok: false, code: 'signature-input' };
  const sm = /^sig1=:([A-Za-z0-9+/]+={0,2}):$/.exec((request.headers.get('Signature') || '').trim());
  if (!sm) return { ok: false, code: 'signature' };
  const { created, expires, nonce, keyid } = input.params;
  const t = Math.floor(now / 1000);
  if (expires <= created || expires - created > WINDOW_S || t < created - SKEW_S || t > expires) return { ok: false, code: 'expired' };
  const digest = request.headers.get('Content-Digest') || '';
  if (digest !== await contentDigest(bodyText)) return { ok: false, code: 'content-digest' };
  const found = findKey(env, keyid);
  if (!found) return { ok: false, code: 'unknown-key' };
  if (found.key.revoked === true) return { ok: false, code: 'revoked-key' };
  let ok = false;
  try {
    const key = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x: found.key.x }, { name: 'Ed25519' }, false, ['verify']);
    ok = await crypto.subtle.verify({ name: 'Ed25519' }, key, unb64(sm[1]), new TextEncoder().encode(signatureBase(request.method, request.url, digest, input.raw)));
  } catch (err) { ok = false; }
  if (!ok) return { ok: false, code: 'bad-signature' };
  // nonce は署名が正しい時だけ消費する（他人が nonce を先に潰す妨害を防ぐ）。台帳が無ければ受け付けない
  if (!db) return { ok: false, code: 'no-ledger' };
  try {
    await db.prepare('INSERT INTO nonces (tenant, nonce, at) VALUES (?, ?, ?)').bind(found.tenantId, nonce, now).run();
  } catch (err) {
    return { ok: false, code: /UNIQUE|constraint/i.test(String(err)) ? 'nonce-reused' : 'ledger' };
  }
  return { ok: true, tenantId: found.tenantId, keyid };
}
