#!/usr/bin/env node
// 元ログから発言を取り出して、記事の本文（<div class="turn ...">）を作る。作った記事を元ログと照合する。
//
// なぜ要るか:
//   以前は Claude が元ログを読みながら記事を手で書いていたので、打ち間違いの訂正・表記の統一・
//   改行の空行化など、指示していない書き換えが紛れ込んだ（2026-11-22 に全記事を照合して判明）。
//   取り出しを機械にやらせれば、本文は元ログと一字一句同じになり、Claude が触るのは剪定だけになる。
//
// 読める元ログ:
//   claude.ai:<uuid>      previous_chat/conversations.json の会話（uuid は先頭の数文字でよい）
//   claude-code:<id>      ~/.claude/projects と Windows 側 /mnt/c/Users/*/.claude/projects の <id>.jsonl
//   （INVENTORY.md の <!-- id:... --> の値をそのまま渡せる）
//   .mhtml には対応していない（HTML を markdown に戻す必要があるため。手で変換し、照合も目で行う）
//
// 使い方:
//   node scripts/extract-turns.mjs list   <元ログ>                     発言に番号を振って一覧する（切り出す範囲を決める）
//   node scripts/extract-turns.mjs build  <元ログ> [--turns 0-5,8]     本文を標準出力に出す（--turns 省略で全部）
//   node scripts/extract-turns.mjs verify <元ログ> <記事.md>          記事の各発言を元ログと照合し、違う行を出す
//
// 取り出し方（kijika Skill の規則をここで固定している）:
//   - claude.ai: content の type:"text" ブロックだけを改行1つでつなぐ（text フィールドは英語の思考が混ざるので使わない）。
//     tool_use / tool_result（Web 検索など）は載せない。
//   - Claude Code: isMeta（スキル・プロフィールの自動差し込み）、isSidechain（サブエージェント）、
//     `<` で始まる発言（コマンド・システムの差し込み）、[Request interrupted、Caveat: は落とす。ツールの呼び出しと結果も落とす。
//     ツールを挟んで分かれた Claude の文章は、空行でつないで1つの発言にまとめる。
//     AskUserQuestion（選択肢の質問）は「**見出し**：質問」と選択肢の箇条書きにして Claude の発言の末尾に付け、
//     回答は「**見出し**：回答」としてユーザーの発言にする。
//   - 改行は元ログのまま。前後の空白だけ落とす。

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const [cmd, src, ...rest] = process.argv.slice(2);
if (!cmd || !src) {
  console.error('使い方: node scripts/extract-turns.mjs list|build|verify <claude.ai:uuid|claude-code:id> [...]');
  process.exit(1);
}

// ---- 元ログを読む → [{ role: 'user'|'claude', text }] ----
function loadClaudeAi(prefix) {
  const path = 'previous_chat/conversations.json';
  if (!existsSync(path)) fail(`${path} がありません`);
  const conv = JSON.parse(readFileSync(path, 'utf8')).filter((c) => c.uuid.startsWith(prefix));
  if (conv.length !== 1) fail(`claude.ai の会話が ${conv.length} 件見つかりました（uuid をもっと長く指定してください）`);
  const turns = [];
  for (const m of conv[0].chat_messages) {
    const text = (m.content || []).filter((x) => x.type === 'text').map((x) => x.text).join('\n').trim();
    if (!text) { console.error(`⚠ 本文が空の発言があります（${m.sender}）。Export の欠落かもしれません`); continue; }
    turns.push({ role: m.sender === 'human' ? 'user' : 'claude', text });
  }
  return turns;
}

function findJsonl(prefix) {
  const roots = [join(homedir(), '.claude', 'projects')];
  if (existsSync('/mnt/c/Users')) for (const u of readdirSync('/mnt/c/Users')) roots.push(join('/mnt/c/Users', u, '.claude', 'projects'));
  const hits = [];
  for (const r of roots) {
    let projs; try { projs = readdirSync(r); } catch { continue; }
    for (const p of projs) {
      let files; try { if (!statSync(join(r, p)).isDirectory()) continue; files = readdirSync(join(r, p)); } catch { continue; }
      for (const f of files) if (f.startsWith(prefix) && f.endsWith('.jsonl')) hits.push(join(r, p, f));
    }
  }
  if (hits.length !== 1) fail(`Claude Code の履歴が ${hits.length} 件見つかりました: ${hits.join(', ')}`);
  return hits[0];
}

function loadClaudeCode(prefix) {
  const turns = [];
  const push = (role, text) => {
    text = text.trim();
    if (!text) return;
    const last = turns[turns.length - 1];
    if (last && last.role === role) last.text += '\n\n' + text; // ツールを挟んで分かれた発言を1つにまとめる
    else turns.push({ role, text });
  };
  const asks = {}; // tool_use_id → AskUserQuestion の質問（回答に見出しを付けるため）
  for (const line of readFileSync(findJsonl(prefix), 'utf8').split('\n')) {
    if (!line) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.isMeta || o.isSidechain || (o.type !== 'user' && o.type !== 'assistant')) continue;
    const c = o.message?.content;
    const parts = typeof c === 'string' ? [{ type: 'text', text: c }] : Array.isArray(c) ? c : [];
    for (const x of parts) {
      if (o.type === 'assistant') {
        if (x.type === 'text') push('claude', x.text);
        if (x.type === 'tool_use' && x.name === 'AskUserQuestion' && x.input?.questions) {
          asks[x.id] = x.input.questions;
          push('claude', x.input.questions.map((q) =>
            `**${q.header}**：${q.question}\n\n` + q.options.map((op) => `- ${op.label} — ${op.description}`).join('\n')).join('\n\n'));
        }
      } else {
        if (x.type === 'text' && !/^\s*(<|\[Request interrupted|Caveat:)/.test(x.text)) push('user', x.text);
        if (x.type === 'tool_result' && asks[x.tool_use_id]) {
          const ans = o.toolUseResult?.answers || {};
          push('user', asks[x.tool_use_id].map((q) => `**${q.header}**：${ans[q.question] ?? '（回答なし）'}`).join('\n\n'));
        }
      }
    }
  }
  return turns;
}

function fail(msg) { console.error('✗ ' + msg); process.exit(1); }

const [kind, id] = src.split(/:(.*)/s);
const turns = kind === 'claude.ai' ? loadClaudeAi(id) : kind === 'claude-code' ? loadClaudeCode(id) : fail(`元ログの指定が読めません: ${src}`);

// ---- list ----
if (cmd === 'list') {
  turns.forEach((t, i) => console.log(`${String(i).padStart(3)} ${t.role === 'user' ? 'あなた' : 'Claude'} ${String(t.text.length).padStart(6)}字  ${t.text.replace(/\s+/g, ' ').slice(0, 70)}`));
  process.exit(0);
}

// ---- build ----
if (cmd === 'build') {
  const i = rest.indexOf('--turns');
  let idx = turns.map((_, k) => k);
  if (i >= 0) {
    idx = [];
    for (const part of rest[i + 1].split(',')) {
      const [a, b] = part.split('-').map(Number);
      for (let k = a; k <= (isNaN(b) ? a : b); k++) idx.push(k);
    }
  }
  console.log(idx.map((k) => `<div class="turn ${turns[k].role}">\n\n${turns[k].text}\n\n</div>\n`).join('\n'));
  process.exit(0);
}

// ---- verify ----
if (cmd === 'verify') {
  const md = readFileSync(rest[0], 'utf8');
  const article = [...md.matchAll(/<div class="turn (user|claude)">\n\n([\s\S]*?)\n\n<\/div>/g)].map((m) => ({ role: m[1], text: m[2].trim() }));
  const bigrams = (s) => { const set = new Set(); for (let k = 0; k < s.length - 1; k++) set.add(s.slice(k, k + 2)); return set; };
  const sim = (a, b) => { const A = bigrams(a), B = bigrams(b); let n = 0; for (const x of A) if (B.has(x)) n++; return n / Math.max(1, Math.min(A.size, B.size)); };
  let same = 0, diffTurns = 0;
  for (const [k, t] of article.entries()) {
    let best = -1, score = -1;
    turns.forEach((s, j) => { if (s.role !== t.role) return; const v = sim(t.text, s.text); if (v > score) { score = v; best = j; } });
    const s = turns[best]?.text ?? '';
    if (s === t.text) { same++; continue; }
    diffTurns++;
    console.log(`\n=== 記事の${k}番目（${t.role}）↔ 元ログの${best}番目：違いあり ===`);
    // 行単位の差分（LCS）
    const a = s.split('\n'), b = t.text.split('\n');
    const L = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
    for (let x = a.length - 1; x >= 0; x--) for (let y = b.length - 1; y >= 0; y--) L[x][y] = a[x] === b[y] ? L[x + 1][y + 1] + 1 : Math.max(L[x + 1][y], L[x][y + 1]);
    let x = 0, y = 0;
    while (x < a.length || y < b.length) {
      if (x < a.length && y < b.length && a[x] === b[y]) { x++; y++; }
      else if (y < b.length && (x >= a.length || L[x][y + 1] >= L[x + 1][y])) console.log('  記事 + ' + b[y++]);
      else console.log('  元   - ' + a[x++]);
    }
  }
  console.log(`\n記事の発言 ${article.length} 件：元ログと一致 ${same} 件、違いあり ${diffTurns} 件`);
  console.log('違いが剪定した箇所だけなら問題ない。それ以外の違いは原文に戻す。');
  process.exit(0);
}

fail(`不明なコマンド: ${cmd}`);
