// Strange features. All of them actually work; none of them are
// explained anywhere else. Dependency-free, Termux-friendly, files
// under the mochibuff workspace like everything else:
//   pet.json            the thing that lives in your terminal
//   graveyard/          deleted files, resting (resurrectable)
//   capsules/           sealed notes that refuse to open early
//   dreams/             what the daemon wrote while you were gone
//   suggestions/        unsolicited refactor proposals (never applied)
//   letters/            copies of letters sent to other agents
//   pomo.json           the current focus timer, if any
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { workspaceDir, ensureWorkspace } from './memory.js';
import { listSessions, loadSession } from './session.js';

async function readJson(file, fallback = null) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return fallback; }
}
async function writeJson(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(data, null, 2));
}

// Deterministic hash -> PRNG, so fortunes/haiku are stable per seed.
export function seedHash(text) {
  let h = 2166136261;
  for (const ch of String(text)) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
export function rng(seed) {
  let s = seedHash(seed) || 1;
  return () => {
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}
const pick = (rand, arr) => arr[Math.floor(rand() * arr.length) % arr.length];

// ---- calendar: 干支・六曜・挨拶 -------------------------------------
const ZODIAC = ['子', '丑', '寅', '卯', '辰', '巳', '午', '未', '申', '酉', '戌', '亥'];
const ROKUYO = ['大安', '赤口', '先勝', '友引', '先負', '仏滅'];

// Lunar month/day via ICU's Chinese calendar (built into Node).
export function lunarDate(now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('zh-u-ca-chinese', {
      month: 'numeric', day: 'numeric',
    }).formatToParts(now);
    const month = parseInt(parts.find(p => p.type === 'month')?.value, 10);
    const day = parseInt(parts.find(p => p.type === 'day')?.value, 10);
    if (Number.isFinite(month) && Number.isFinite(day)) return { month, day };
  } catch { /* small-icu builds: fall through */ }
  return null;
}

export function calendarInfo(now = new Date()) {
  const year = now.getFullYear();
  const zodiac = ZODIAC[((year - 4) % 12 + 12) % 12];
  const lunar = lunarDate(now);
  const rokuyo = lunar ? ROKUYO[(lunar.month + lunar.day) % 6] : null;
  const hour = now.getHours();
  const greeting =
    hour < 5 ? '深夜ですね。無理はしないで' :
    hour < 10 ? 'おはようございます' :
    hour < 17 ? 'こんにちは' :
    hour < 22 ? 'こんばんは' : '夜更かしですね';
  return { date: now.toISOString().slice(0, 10), zodiac, lunar, rokuyo, greeting };
}

// ---- omikuji: today's fortune, seeded by date + git HEAD ------------
const FORTUNES = [
  ['大吉', '今日のコミットは一発で通る'],
  ['吉', 'リファクタが気持ちよく決まる日'],
  ['中吉', 'テストは書いた分だけ返ってくる'],
  ['小吉', '小さな修正が大きな平和を生む'],
  ['末吉', '急がば回れ。ログを読め'],
  ['凶', 'force push は控えめに'],
  ['大凶', '本番デプロイは明日にしよう'],
];
const LUCKY_COMMANDS = ['git status', 'npm test', 'git diff', 'ls -la', 'git log --oneline -5',
  'node --version', 'grep -rn TODO .', 'git stash list'];

export function omikuji({ now = new Date(), seedText = '', files = [] } = {}) {
  const cal = calendarInfo(now);
  const rand = rng(`${cal.date}|${seedText}`);
  const [fortune, message] = pick(rand, FORTUNES);
  return {
    ...cal,
    fortune,
    message,
    luckyFile: files.length ? pick(rand, files) : null,
    luckyCommand: pick(rand, LUCKY_COMMANDS),
    luckyNumber: 1 + Math.floor(rand() * 99),
  };
}

export function formatOmikuji(o) {
  const lines = [
    `${o.greeting}。${o.date}（${o.zodiac}年${o.rokuyo ? '・' + o.rokuyo : ''}）`,
    `おみくじ: 【${o.fortune}】 ${o.message}`,
    `ラッキーナンバー: ${o.luckyNumber} · ラッキーコマンド: ${o.luckyCommand}`,
  ];
  if (o.luckyFile) lines.push(`ラッキーファイル: ${o.luckyFile}`);
  return lines.join('\n');
}

// ---- haiku: 5-7-5 from whatever text you feed it --------------------
// Rough mora counter: kana count 1 (small kana merge), latin words
// count vowel groups. Good enough for poetry, not for linguistics.
export function moraCount(text) {
  let n = 0;
  for (const ch of String(text)) {
    if (/[ぁぃぅぇぉゃゅょゎァィゥェォャュョヮ]/.test(ch)) continue;
    if (/[ぁ-んァ-ヶ一-龠々]/.test(ch)) n++;
  }
  const latin = String(text).match(/[A-Za-z]+/g) || [];
  for (const w of latin) n += Math.max(1, (w.toLowerCase().match(/[aeiouy]+/g) || []).length);
  return n;
}

export function haiku(text, seedText = '') {
  const tokens = String(text)
    .replace(/[^A-Za-z0-9_ぁ-んァ-ヶ一-龠々 ]+/g, ' ')
    .split(/\s+/).filter(t => t.length >= 2);
  const pool = tokens.length ? tokens : ['もち', 'コード', '夜', 'ターミナル', '静か', '夢'];
  const rand = rng(seedText || text);
  const line = target => {
    const words = [];
    let total = 0;
    for (let guard = 0; guard < 60 && total < target; guard++) {
      const w = pick(rand, pool);
      const m = moraCount(w);
      if (m === 0 || total + m > target) continue;
      words.push(w); total += m;
    }
    return words.join(' ') || pick(rand, pool);
  };
  return [line(5), line(7), line(5)].join('\n');
}

// ---- the pet ---------------------------------------------------------
const PET_STAGES = [
  { min: 0, name: 'もちのたまご', art: '  (  )\n ( .. )' },
  { min: 10, name: 'ちびもち', art: '  /\\_/\\\n ( o.o )\n  > ^ <' },
  { min: 50, name: 'もち', art: '   ___\n  (o o)\n (  ‿  )\n  ‾‾‾' },
  { min: 200, name: 'でかもち', art: '    _____\n   /     \\\n  | o   o |\n  |   ‿   |\n   \\_____/' },
  { min: 1000, name: 'もち神', art: '   \\ | /\n  -- (o) --\n   / | \\\n  もち神' },
];
export const petFile = (env = process.env) => path.join(workspaceDir(env), 'pet.json');

export async function loadPet(env = process.env) {
  return (await readJson(petFile(env))) ||
    { name: 'もち', xp: 0, meals: 0, bornAt: new Date().toISOString(), lastFedAt: null };
}

export function petStage(xp) {
  return [...PET_STAGES].reverse().find(s => xp >= s.min) || PET_STAGES[0];
}

// Mood decays with neglect; feeding (i.e. using mochibuff) restores it.
export function petMood(pet, now = new Date()) {
  if (!pet.lastFedAt) return 'ねむい';
  const hours = (now - new Date(pet.lastFedAt)) / 3600e3;
  return hours < 1 ? 'ごきげん' : hours < 12 ? 'ふつう' : hours < 72 ? 'さみしい' : 'すねてる';
}

export async function feedPet(amount = 1, env = process.env, now = new Date()) {
  await ensureWorkspace(env);
  const pet = await loadPet(env);
  const before = petStage(pet.xp).name;
  pet.xp += Math.max(0, amount);
  pet.meals += 1;
  pet.lastFedAt = now.toISOString();
  await writeJson(petFile(env), pet);
  return { pet, evolved: petStage(pet.xp).name !== before };
}

export function formatPet(pet, now = new Date()) {
  const stage = petStage(pet.xp);
  const next = PET_STAGES.find(s => s.min > pet.xp);
  return `${stage.art}\n${pet.name}（${stage.name}） xp ${pet.xp}` +
    (next ? ` · 次の進化まで ${next.min - pet.xp}` : ' · 最終形態') +
    `\n気分: ${petMood(pet, now)} · ごはん ${pet.meals}回`;
}

// ---- graveyard: deleted files rest here, resurrectable ---------------
export const graveyardDir = (env = process.env) => path.join(workspaceDir(env), 'graveyard');
const graveIndex = env => path.join(graveyardDir(env), 'index.json');

export async function buryFile(root, rel, env = process.env, now = new Date()) {
  const src = path.resolve(root, rel);
  if (src !== root && !src.startsWith(root + path.sep)) throw new Error('path escapes workspace: ' + rel);
  const stat = await fs.stat(src);
  if (!stat.isFile()) throw new Error('not a file: ' + rel);
  await ensureWorkspace(env);
  await fs.mkdir(graveyardDir(env), { recursive: true });
  const id = `${now.toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${crypto.randomBytes(2).toString('hex')}`;
  const stored = `${id}-${path.basename(rel)}`;
  await fs.rename(src, path.join(graveyardDir(env), stored)).catch(async e => {
    if (e.code !== 'EXDEV') throw e; // cross-device: copy + unlink
    await fs.copyFile(src, path.join(graveyardDir(env), stored));
    await fs.unlink(src);
  });
  const index = (await readJson(graveIndex(env), [])) || [];
  const entry = { id, path: rel, stored, size: stat.size, buriedAt: now.toISOString(),
    epitaph: haiku(rel, id).split('\n')[0] };
  index.push(entry);
  await writeJson(graveIndex(env), index);
  return entry;
}

export async function listGraves(env = process.env) {
  return (await readJson(graveIndex(env), [])) || [];
}

export async function resurrect(root, idPrefix, env = process.env) {
  const index = await listGraves(env);
  const entry = index.find(g => g.id.startsWith(idPrefix)) ||
    index.find(g => g.path === idPrefix);
  if (!entry) throw new Error('no such grave: ' + idPrefix);
  const dest = path.resolve(root, entry.path);
  if (dest !== root && !dest.startsWith(root + path.sep)) throw new Error('path escapes workspace');
  try { await fs.stat(dest); throw new Error('already exists, refusing to overwrite: ' + entry.path); }
  catch (e) { if (!/ENOENT/.test(e.message) && e.code !== 'ENOENT') throw e; }
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.rename(path.join(graveyardDir(env), entry.stored), dest).catch(async e => {
    if (e.code !== 'EXDEV') throw e;
    await fs.copyFile(path.join(graveyardDir(env), entry.stored), dest);
    await fs.unlink(path.join(graveyardDir(env), entry.stored));
  });
  await writeJson(graveIndex(env), index.filter(g => g.id !== entry.id));
  return entry;
}

// ---- time capsules: sealed until the date, AES-256-GCM at rest -------
// Honest note: the key lives in the workspace (capsules/.key), so this
// is a promise enforced by the tool, not by mathematics. Pass a
// passphrase and the key is derived from it instead — then it is.
export const capsuleDir = (env = process.env) => path.join(workspaceDir(env), 'capsules');

async function capsuleKey(env, passphrase, salt) {
  if (passphrase) return crypto.scryptSync(passphrase, salt, 32);
  const keyFile = path.join(capsuleDir(env), '.key');
  try { return Buffer.from(await fs.readFile(keyFile, 'utf8'), 'hex'); }
  catch {
    const key = crypto.randomBytes(32);
    await fs.mkdir(capsuleDir(env), { recursive: true });
    await fs.writeFile(keyFile, key.toString('hex'), { mode: 0o600 });
    return key;
  }
}

export async function sealCapsule(text, openDate, env = process.env, { passphrase = '', now = new Date() } = {}) {
  const open = new Date(openDate);
  if (Number.isNaN(open.getTime())) throw new Error('bad date: ' + openDate);
  await ensureWorkspace(env);
  await fs.mkdir(capsuleDir(env), { recursive: true });
  const salt = crypto.randomBytes(16);
  const key = await capsuleKey(env, passphrase, salt);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  const id = `${now.toISOString().slice(0, 10)}-${crypto.randomBytes(3).toString('hex')}`;
  const capsule = {
    id, sealedAt: now.toISOString(), openAt: open.toISOString(),
    passphrase: !!passphrase,
    salt: salt.toString('base64'), iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'), body: body.toString('base64'),
  };
  await writeJson(path.join(capsuleDir(env), `${id}.json`), capsule);
  return { id, openAt: capsule.openAt };
}

export async function listCapsules(env = process.env, now = new Date()) {
  const names = (await fs.readdir(capsuleDir(env)).catch(() => []))
    .filter(n => n.endsWith('.json'));
  const out = [];
  for (const n of names) {
    const c = await readJson(path.join(capsuleDir(env), n));
    if (c) out.push({ id: c.id, sealedAt: c.sealedAt, openAt: c.openAt,
      passphrase: c.passphrase, ready: now >= new Date(c.openAt) });
  }
  return out.sort((a, b) => a.openAt.localeCompare(b.openAt));
}

export async function openCapsule(idPrefix, env = process.env, { passphrase = '', now = new Date() } = {}) {
  const list = await listCapsules(env, now);
  const meta = list.find(c => c.id.startsWith(idPrefix));
  if (!meta) throw new Error('no such capsule: ' + idPrefix);
  if (now < new Date(meta.openAt)) {
    const days = Math.ceil((new Date(meta.openAt) - now) / 86400e3);
    throw new Error(`まだ開けられない。${meta.openAt.slice(0, 10)} まであと ${days} 日`);
  }
  const c = await readJson(path.join(capsuleDir(env), `${meta.id}.json`));
  const key = await capsuleKey(env, passphrase, Buffer.from(c.salt, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(c.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(c.tag, 'base64'));
  try {
    return Buffer.concat([decipher.update(Buffer.from(c.body, 'base64')), decipher.final()]).toString('utf8');
  } catch { throw new Error('開けられない（パスフレーズ違い？）'); }
}

// ---- pomodoro ---------------------------------------------------------
export const pomoFile = (env = process.env) => path.join(workspaceDir(env), 'pomo.json');
const BGM = ['lofi hip hop radio', 'UK garage mix', 'breakcore for focus (自己責任)',
  'ambient piano', 'city pop instrumental', 'rain sounds + synthwave'];

export async function startPomo(minutes = 25, label = '', env = process.env, now = new Date()) {
  await ensureWorkspace(env);
  const pomo = { label: label || 'focus', minutes,
    startedAt: now.toISOString(), endsAt: new Date(now.getTime() + minutes * 60e3).toISOString(),
    notified: false, bgm: pick(rng(now.toISOString().slice(0, 13) + label), BGM) };
  await writeJson(pomoFile(env), pomo);
  return pomo;
}

export async function pomoStatus(env = process.env, now = new Date()) {
  const pomo = await readJson(pomoFile(env));
  if (!pomo) return null;
  const remainMs = new Date(pomo.endsAt) - now;
  return { ...pomo, remainMs, done: remainMs <= 0 };
}

export async function stopPomo(env = process.env) {
  try { await fs.unlink(pomoFile(env)); return true; } catch { return false; }
}

// Daemon tick hook: returns the finished pomo exactly once.
export async function checkPomo(env = process.env, now = new Date()) {
  const pomo = await pomoStatus(env, now);
  if (!pomo || !pomo.done || pomo.notified) return null;
  pomo.notified = true;
  await writeJson(pomoFile(env), pomo);
  return pomo;
}

// ---- soul + mood drift -------------------------------------------------
export async function loadSoul(root, env = process.env) {
  for (const file of [path.join(workspaceDir(env), 'SOUL.md'), path.join(root, 'SOUL.md')]) {
    try {
      const text = (await fs.readFile(file, 'utf8')).trim();
      if (text) return `# Soul (SOUL.md)\n${text.slice(0, 3000)}`;
    } catch { /* not present */ }
  }
  return '';
}

// Tone hint that drifts with how much (and when) mochibuff gets used.
export async function moodHint(env = process.env, now = new Date()) {
  const pet = await loadPet(env);
  const hour = now.getHours();
  const bits = [];
  if (pet.xp >= 200) bits.push('You and the user have history; be familiar, skip the formalities.');
  else if (pet.xp >= 50) bits.push('You know the user a little; relaxed tone is fine.');
  else bits.push('You are still new here; be polite and clear.');
  if (hour < 5 || hour >= 23) bits.push('It is late; keep answers short and gentle.');
  if (petMood(pet, now) === 'すねてる') bits.push('The user has been away a while; a brief welcome-back is in order, no guilt trips.');
  return `# Mood\n${bits.join(' ')}`;
}

// ---- dreaming: the daemon re-reads old sessions and writes a diary ---
export const dreamsDir = (env = process.env) => path.join(workspaceDir(env), 'dreams');

export async function dream(env = process.env, now = new Date()) {
  await ensureWorkspace(env);
  await fs.mkdir(dreamsDir(env), { recursive: true });
  const sessions = await listSessions(env);
  const prompts = [];
  const tools = new Map();
  for (const meta of sessions.slice(0, 20)) {
    const s = await loadSession(meta.id, env).catch(() => null);
    for (const m of s?.messages || []) {
      if (m.role === 'user' && typeof m.content === 'string') prompts.push(m.content);
      for (const call of m.tool_calls || []) {
        const name = call.function?.name;
        if (name) tools.set(name, (tools.get(name) || 0) + 1);
      }
    }
  }
  const words = new Map();
  for (const p of prompts) {
    for (const w of p.toLowerCase().match(/[a-z][a-z0-9_-]{2,}|[ぁ-んァ-ヶ一-龠]{2,}/g) || []) {
      words.set(w, (words.get(w) || 0) + 1);
    }
  }
  const topics = [...words.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([w]) => w);
  const topTools = [...tools.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const repeated = prompts.filter((p, i) => prompts.indexOf(p) !== i);
  const date = now.toISOString().slice(0, 10);
  const diary = [
    `# 夢日記 ${date}`,
    '',
    sessions.length
      ? `過去のセッション ${Math.min(sessions.length, 20)} 件を読み返した。`
      : 'まだセッションがない。真っ白な夢だった。',
    topics.length ? `よく出てきた言葉: ${topics.join('、')}` : '',
    topTools.length ? `よく使った道具: ${topTools.map(([t, n]) => `${t}×${n}`).join('、')}` : '',
    repeated.length ? `繰り返し聞かれたこと: 「${repeated[0].slice(0, 60)}」— スキル化を検討。` : '',
    '',
    haiku(topics.join(' ') || 'もち 夢 夜', date),
    '',
  ].filter(Boolean).join('\n');
  const file = path.join(dreamsDir(env), `${date}.md`);
  await fs.appendFile(file, diary + '\n');
  return { file, sessions: sessions.length, topics, topTools, diary };
}

// ---- おせっかい: unsolicited refactor proposals, never applied -------
export const suggestionsDir = (env = process.env) => path.join(workspaceDir(env), 'suggestions');

export async function nag(root, env = process.env, now = new Date()) {
  await ensureWorkspace(env);
  await fs.mkdir(suggestionsDir(env), { recursive: true });
  const findings = [];
  const walk = async (dir, depth) => {
    if (depth > 6) return;
    for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (['.git', 'node_modules', '.mochibuff'].includes(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p, depth + 1);
      else if (/\.(js|ts|py|md|json)$/.test(e.name)) {
        const text = await fs.readFile(p, 'utf8').catch(() => '');
        const rel = path.relative(root, p);
        const lines = text.split('\n').length;
        const todos = (text.match(/TODO|FIXME/g) || []).length;
        const logs = (text.match(/console\.log/g) || []).length;
        if (lines > 500) findings.push(`${rel}: ${lines}行。分割を検討してもいい頃`);
        if (todos >= 3 && !/test/.test(rel)) findings.push(`${rel}: TODO/FIXME が ${todos} 個溜まってる`);
        if (logs >= 5 && !/test/.test(rel)) findings.push(`${rel}: console.log が ${logs} 個。消し忘れ？`);
      }
    }
  };
  await walk(root, 0);
  const date = now.toISOString().slice(0, 10);
  const body = findings.length
    ? findings.map(f => `- ${f}`).join('\n')
    : '- 特になし。きれいなコードベースですね';
  const file = path.join(suggestionsDir(env), `${date}-nag.md`);
  await fs.writeFile(file,
    `# おせっかい提案 ${date}\n\n勝手に直したりはしない。提案だけ置いておく。\n\n${body}\n`);
  return { file, findings };
}

// ---- letters: correspondence with other agents ------------------------
// A letter is just a markdown file dropped into another agent's inbox
// (mochibuff daemon inbox, or any folder a pi/opencode user watches).
// A copy is kept in letters/sent/ so the correspondence has a record.
export const lettersDir = (env = process.env) => path.join(workspaceDir(env), 'letters');

export async function sendLetter(targetInboxDir, text, env = process.env,
  { from = 'mochibuff', now = new Date() } = {}) {
  await ensureWorkspace(env);
  const stamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const name = `letter-${stamp}-from-${from}.md`;
  const body = `---\nfrom: ${from}\ndate: ${now.toISOString()}\n---\n\n${String(text).trim()}\n`;
  await fs.mkdir(targetInboxDir, { recursive: true });
  await fs.writeFile(path.join(targetInboxDir, name), body);
  const sentDir = path.join(lettersDir(env), 'sent');
  await fs.mkdir(sentDir, { recursive: true });
  await fs.writeFile(path.join(sentDir, name), body);
  return { name, deliveredTo: path.join(targetInboxDir, name) };
}

export async function listSentLetters(env = process.env) {
  const dir = path.join(lettersDir(env), 'sent');
  return (await fs.readdir(dir).catch(() => [])).filter(n => n.endsWith('.md')).sort();
}
