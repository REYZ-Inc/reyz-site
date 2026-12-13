/* 段階2b（未接続・本番は機能オフ）: drafts.js の差し込み口 deps.ai に入れる AI の接続。
   - Anthropic Messages API: 形（URL・anthropic-version・Authorization・content[].text）は workers/consensus/src/index.js 16〜17・205〜218行と同じ（本番で動いている型）。
   - OpenAI: 鍵の有無（★T2-03）と API の形の一次資料確認が済むまで作らない。比較は compare() に接続を並べる形で、2つ目は後から足す。
   - 指示文・入力・出力の形は全部の接続で同じ（同条件比較）。出力は JSON {guide_id, draft, reasons, missing} だけを受け取る。 */
const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2026-10-21';   // consensus と同じ値（platform.claude.com/docs/en/api/versioning、2026-10-31 確認の記録）
const TIMEOUT_MS = 25_000;

export function instructions() {
  return [
    'あなたは企業の問い合わせ担当者を手伝う。返信の下書きを日本語で作る。下書きは担当者が確認してから送る。',
    '入力の guides は企業が承認した案内文。合うものがあれば、その id を guide_id に入れ、案内文を土台に書く。合うものが無ければ guide_id は null にし、draft は「担当者が判断」とする。',
    '料金・契約・納期・成果の約束は、案内文に書かれていること以外は書かない。分からないことは missing に書く。',
    '本文の [氏名] [メール] [電話] [住所] などの記号は、置き換えた個人情報。推測で埋めない。',
    '出力は JSON だけ: {"guide_id": string|null, "draft": string, "reasons": string, "missing": string}'
  ].join('\n');
}

export function parseDraft(text) {
  const raw = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const i = raw.indexOf('{'), k = raw.lastIndexOf('}');
  if (i < 0 || k < i) return null;
  let j; try { j = JSON.parse(raw.slice(i, k + 1)); } catch (err) { return null; }
  if (typeof j.draft !== 'string' || !j.draft.trim()) return null;
  return { guide_id: typeof j.guide_id === 'string' ? j.guide_id : null, draft: j.draft, reasons: [j.reasons, j.missing ? '不足: ' + j.missing : ''].filter(Boolean).join('　') };
}

export function anthropic(env, deps) {
  if (!env.ANTHROPIC_API_KEY || !env.AI_MODEL_ANTHROPIC) return null;   // 鍵とモデル名が両方ある時だけ
  return async input => {
    const res = await deps.fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'anthropic-version': ANTHROPIC_VERSION, Authorization: `Bearer ${env.ANTHROPIC_API_KEY}` },
      body: JSON.stringify({ model: env.AI_MODEL_ANTHROPIC, max_tokens: 900, temperature: 0.2, system: instructions(), messages: [{ role: 'user', content: JSON.stringify(input) }] }),
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(TIMEOUT_MS) : undefined
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error('anthropic ' + res.status);
    const text = Array.isArray(j.content) ? j.content.filter(b => b && b.type === 'text').map(b => b.text).join('') : '';
    const d = parseDraft(text);
    if (!d) throw new Error('anthropic shape');
    return { model: 'anthropic:' + env.AI_MODEL_ANTHROPIC, ...d };
  };
}

/* 接続を並べて1つの deps.ai にする。今は1つ目だけを返す（2つ目が入るまで比較は始めない＝設計 ★T2-03）。 */
export function aiFrom(env, deps) {
  const list = [anthropic(env, deps)].filter(Boolean);
  return list.length ? list[0] : undefined;
}
