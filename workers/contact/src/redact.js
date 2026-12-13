/* 段階2a（段階2_AI返信下書き_実装設計 3.2）: AI に渡す前に、個人を特定できる部分を記号に置き換える。
   決まった処理だけで行う（AI は使わない）。置き換えの漏れは test/redact.test.js の試験セットで測る。
   置き換え: 申込者の名前・担当者名（フォームの欄の値）→[氏名]、メール→[メール]、電話→[電話]、郵便番号→[郵便番号]、
   住所（都道府県で始まる部分と、続く建物の階・号室）→[住所]、URL→[URL]、ID の申告→[ID]、@アカウント名→[SNS]。数字の羅列（口座・会員番号らしきもの 8 桁以上）→[番号]。 */
const PREF = '北海道|青森県|岩手県|宮城県|秋田県|山形県|福島県|茨城県|栃木県|群馬県|埼玉県|千葉県|東京都|神奈川県|新潟県|富山県|石川県|福井県|山梨県|長野県|岐阜県|静岡県|愛知県|三重県|滋賀県|京都府|大阪府|兵庫県|奈良県|和歌山県|鳥取県|島根県|岡山県|広島県|山口県|徳島県|香川県|愛媛県|高知県|福岡県|佐賀県|長崎県|熊本県|大分県|宮崎県|鹿児島県|沖縄県';
// 全角の英数字・記号を半角に。長音「ー」は数字に挟まれた時だけハイフンにする（「メール」を壊さない）
const Z2H = s => s.replace(/[！-～]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/[－―‐−]/g, '-').replace(/(?<=\d)ー(?=\d)/g, '-');
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function redact(text, fields = {}) {
  let s = Z2H(String(text || ''));
  // 申込者の名前（欄の値）: 全体と、空白で分けた各部分（2文字以上）
  const names = [];
  for (const v of [fields.name, fields.person]) {
    const t = Z2H(String(v || '')).trim(); if (!t) continue;
    names.push(t, t.replace(/[\s　]+/g, ''));
    for (const p of t.split(/[\s　]+/)) if (p.length >= 2) names.push(p);
  }
  for (const n of [...new Set(names)].sort((a, b) => b.length - a.length)) s = s.replace(new RegExp(esc(n), 'g'), '[氏名]');
  s = s.replace(/https?:\/\/[^\s　]+/g, '[URL]');
  s = s.replace(/\b(?:ID|id|Id)\s*[:：]?\s*[A-Za-z0-9._-]{3,}/g, '[ID]');   // LINE ID などの申告
  s = s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[メール]');
  s = s.replace(/(?<![\d-])(?:\+81[-\s]?|0)\d{1,4}[-\s(）)]?\d{1,4}[-\s)）]?\d{3,4}(?!\d)/g, '[電話]');
  s = s.replace(/〒?\s?(?<![\d-])\d{3}-\d{4}(?![\d-])/g, '[郵便番号]');
  s = s.replace(/〒\s?\d{7}(?!\d)/g, '[郵便番号]');
  s = s.replace(new RegExp(`(?:${PREF})[^\\s　、。,，]*(?:[\\s　]+[^\\s　、。,，]*\\d+\\s?(?:F|階|号室|号)(?![^\\s　、。,，]))?`, 'g'), '[住所]');
  s = s.replace(/\d{8,}/g, '[番号]');
  s = s.replace(/(?<![A-Za-z0-9.])@[A-Za-z0-9_.]{2,}/g, '[SNS]');   // SNS のアカウント名（メールは先に置き換え済み）
  return s;
}
