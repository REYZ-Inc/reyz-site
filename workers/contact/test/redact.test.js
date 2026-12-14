// 置き換えの漏れの試験（T2-02）。見本はすべて作ったもので、実在の人の情報は使わない。
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { redact } from '../src/redact.js';
const leaks = (out, secrets) => secrets.filter(x => out.includes(x));
const CASES = [
  { f: { name: '見本 花子' }, m: '見本花子です。連絡は mihon.hanako@example.co.jp か 090-1234-5678 へ。', s: ['見本', '花子', 'mihon.hanako@example.co.jp', '090-1234-5678'] },
  { f: { name: '株式会社見本工務店', person: '試験 太郎' }, m: '〒150-0001 東京都渋谷区神宮前1-2-3 見本ビル4F の試験です。03(1234)5678', s: ['150-0001', '東京都渋谷区神宮前1-2-3', '試験', '太郎', '1234)5678'] },
  { f: { name: '見本 次郎' }, m: '電話は０８０－９８７６－５４３２、メールは ｍｉｈｏｎ＠example.jp ではなく mihon@example.jp です', s: ['9876', '5432', 'mihon@example.jp', 'ｍｉｈｏｎ', 'mihon@'] },
  { f: { name: 'Mihon Taro' }, m: 'I am Mihon Taro, call +81 90 1111 2222. Site https://example.com/me', s: ['Mihon', 'Taro', '1111 2222', 'https://example.com/me'] },
  { f: { name: '見本 三郎' }, m: '大阪府大阪市北区梅田9丁目 に住んでいます。会員番号 123456789012', s: ['大阪府大阪市北区梅田9丁目', '123456789012'] },
  { f: { name: '見本 一郎' }, m: '署名\n見本一郎\nTEL 06-1234-5678 FAX 06-1234-5679 携帯09012345678', s: ['見本', '一郎', '06-1234-5678', '06-1234-5679', '09012345678'] },
  { f: { name: '見本 一郎' }, m: '神奈川県横浜市中区見本町1丁目2番3号 見本マンション101号室', s: ['神奈川県横浜市中区見本町1丁目2番3号', 'マンション101'] },
  { f: { name: '見本 一郎' }, m: '東京都港区芝1-2-3 サンプルタワー10F にて', s: ['東京都港区芝1-2-3', 'サンプルタワー10F'] },
  { f: { name: '見本 一郎' }, m: 'メアド: mihon_1+test@sub.example.ne.jp、〒1500001', s: ['mihon_1+test@sub.example.ne.jp', '1500001'] },
  { f: { name: 'みほん はなこ' }, m: 'みほんはなこ と申します。電話 0120-123-456', s: ['みほん', 'はなこ', '0120-123-456'] },
  { f: { name: '見本 一郎' }, m: 'TikTok は @mihon_ichiro、LINE ID: mihon-ichiro です。父の見本二郎も', s: ['@mihon_ichiro', 'mihon-ichiro', '見本二郎'] },
];
test('試験セットで漏れ 0 件（氏名・メール・電話・郵便番号・住所・URL・長い番号）', () => {
  const all = [];
  for (const c of CASES) { const out = redact(c.m, c.f); const l = leaks(out, c.s); if (l.length) all.push({ out, l }); }
  assert.deepEqual(all, []);
});
test('本文の意味は残る（相談の種類・数字の短いもの）', () => {
  const out = redact('配信は週3回、月40時間です。見本花子より', { name: '見本 花子' });
  assert.match(out, /週3回、月40時間/); assert.match(redact('メールでお願いします'), /メール/); assert.ok(!out.includes('花子'));
});
test('空の入力でも落ちない', () => { assert.equal(redact('', {}), ''); assert.equal(redact(null), ''); });
