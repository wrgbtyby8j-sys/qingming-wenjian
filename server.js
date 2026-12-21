'use strict';
/**
 * 《青冥問劍》公開版 v0.2 — 伺服器（原創內容，完全免費、無儲值、無付費抽卡）
 * 三層架構：前端 Three.js 只送輸入/顯示狀態；本檔伺服器權威判定
 * 移動/戰鬥/掉落/裝備/坐騎/副本/任務/獎勵；node:sqlite 保存帳號角色裝備。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8787;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data.db');
const startedAt = Date.now();
const GM_TOKEN = process.env.GM_TOKEN || '';
const authHits = new Map();
function rateLimited(req) {
  const ip = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?';
  const now = Date.now();
  const arr = (authHits.get(ip) || []).filter(t => now - t < 60000);
  arr.push(now); authHits.set(ip, arr);
  return arr.length > 20;
}
function gmAllowed(req, url) {
  if (!GM_TOKEN) return true;
  const key = url.searchParams.get('key') || req.headers['x-gm-key'] || '';
  return key.length === GM_TOKEN.length && crypto.timingSafeEqual(Buffer.from(key), Buffer.from(GM_TOKEN));
}

// ---------- 資料層 + 舊帳號 migration ----------
const db = new DatabaseSync(DB_PATH);
db.exec(`
CREATE TABLE IF NOT EXISTS accounts(
 id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL,
 pass_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS characters(
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 account_id INTEGER UNIQUE NOT NULL REFERENCES accounts(id),
 name TEXT UNIQUE NOT NULL, class TEXT NOT NULL,
 level INTEGER NOT NULL DEFAULT 1, exp INTEGER NOT NULL DEFAULT 0,
 stones INTEGER NOT NULL DEFAULT 100, kills INTEGER NOT NULL DEFAULT 0,
 x REAL NOT NULL DEFAULT 600, y REAL NOT NULL DEFAULT 450,
 created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(
 token_hash TEXT PRIMARY KEY, account_id INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS items(
 id INTEGER PRIMARY KEY AUTOINCREMENT, char_id INTEGER NOT NULL,
 slot TEXT NOT NULL, name TEXT NOT NULL, quality TEXT NOT NULL,
 atk INTEGER NOT NULL DEFAULT 0, hp INTEGER NOT NULL DEFAULT 0,
 enhance INTEGER NOT NULL DEFAULT 0, equipped INTEGER NOT NULL DEFAULT 0,
 created_at INTEGER NOT NULL);
`);
const charCols = db.prepare('PRAGMA table_info(characters)').all().map(r => r.name);
for (const [col, ddl] of [
  ['power', 'INTEGER NOT NULL DEFAULT 0'],
  ['mount_unlocked', 'INTEGER NOT NULL DEFAULT 0'],
  ['daily_date', "TEXT NOT NULL DEFAULT ''"],
  ['daily_kills', 'INTEGER NOT NULL DEFAULT 0'],
  ['daily_claimed', 'INTEGER NOT NULL DEFAULT 0'],
  ['quest_rewarded', 'INTEGER NOT NULL DEFAULT 0'],
  ['dungeon_clears', 'INTEGER NOT NULL DEFAULT 0'],
]) if (!charCols.includes(col)) db.exec(`ALTER TABLE characters ADD COLUMN ${col} ${ddl}`);

const CLASSES = {
  sword: { label: '劍修', hp: 120, atk: 18, speed: 195, color: '#7fd4ff' },
  body: { label: '體修', hp: 195, atk: 13, speed: 170, color: '#ffb37f' },
  pill: { label: '丹修', hp: 110, atk: 15, speed: 185, color: '#9dffb0' },
};
const REALMS = ['煉氣', '築基', '金丹', '元嬰', '化神', '合體', '大乘'];
const realmOf = l => REALMS[Math.min(REALMS.length - 1, Math.floor((l - 1) / 5))] + '期';
const WORLD = { w: 1200, h: 900 };
const MOUNT_KILLS_NEED = 3;
const NPCS = [
  { id: 'elder', name: '青冥長老', title: '每日獎勵・任務', x: 520, y: 520, color: '#ffd97f' },
  { id: 'smith', name: '鐵心婆婆', title: '鍛造強化・療傷', x: 690, y: 520, color: '#ff9d9d' },
];
const SLOTS = { weapon: '武器', armor: '仙袍', boots: '雲靴', amulet: '玉佩' };
const ITEM_NAMES = {
  weapon: ['青冥劍', '聽雨劍', '破雲刃', '寒星劍'],
  armor: ['流雲仙袍', '青嵐法衣', '月白道袍', '玄紋戰衣'],
  boots: ['踏雲靴', '疾風履', '凌波靴', '追月靴'],
  amulet: ['溫玉佩', '靈犀墜', '守心玉', '聚靈佩'],
};
const QUALITIES = [
  { name: '凡品', mult: 1, weight: 55 }, { name: '良品', mult: 1.5, weight: 28 },
  { name: '靈品', mult: 2.2, weight: 12 }, { name: '仙品', mult: 3.2, weight: 5 },
];

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
}
function verifyPassword(pw, stored) {
  const [salt, hash] = stored.split(':');
  return crypto.timingSafeEqual(crypto.scryptSync(pw, salt, 64), Buffer.from(hash, 'hex'));
}
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const today = () => new Date().toISOString().slice(0, 10);

// ---------- 熱資料 ----------
const players = new Map(), monsters = new Map();
let monsterSeq = 1, bossDamage = new Map();
let dungeon = { active: false, wave: 0, participants: new Set() };

function spawnMonster(opts = {}) {
  const id = monsterSeq++;
  const kinds = ['dragon', 'bear', 'boar', 'snake'];
  const names = { dragon: '青鱗妖獸', bear: '霧隱山魈', boar: '赤鬃野豬精', snake: '寒潭水妖' };
  let m;
  if (opts.boss) m = { id, boss: true, kind: 'demon', name: '噬月妖王', x: 600, y: 280, hp: 3000, maxHp: 3000, atk: 16, speed: 55, r: 46, dungeon: false };
  else if (opts.dungeonBoss) m = { id, boss: true, kind: 'dragon', name: '霧隱副本王・玄霧蛟', x: opts.x || 600, y: opts.y || 300, hp: 240, maxHp: 240, atk: 12, speed: 62, r: 40, dungeon: true };
  else {
    const kind = kinds[id % 4];
    const hp = opts.hp || 70;
    m = { id, boss: false, kind, name: names[kind], x: opts.x ?? (150 + Math.random() * 900), y: opts.y ?? (150 + Math.random() * 600), hp, maxHp: hp, atk: opts.atk || 6, speed: 72, r: 22, dungeon: !!opts.dungeon };
  }
  monsters.set(id, m); return m;
}
for (let i = 0; i < 8; i++) spawnMonster();
spawnMonster({ boss: true });

// ---------- 角色屬性（伺服器算） ----------
function inventoryOf(charId) {
  return db.prepare('SELECT id,slot,name,quality,atk,hp,enhance,equipped FROM items WHERE char_id=? ORDER BY equipped DESC,id DESC').all(charId)
    .map(i => ({ ...i, equipped: !!i.equipped }));
}
function equipBonus(charId) {
  const rows = db.prepare('SELECT atk,hp,enhance FROM items WHERE char_id=? AND equipped=1').all(charId);
  return rows.reduce((a, r) => ({ atk: a.atk + r.atk + r.enhance * 2, hp: a.hp + r.hp + r.enhance * 6 }), { atk: 0, hp: 0 });
}
function recalc(p, keepHp = true) {
  const base = CLASSES[p.class], bonus = equipBonus(p.charId);
  p.atk = base.atk + (p.level - 1) * 2 + bonus.atk;
  const newMax = base.hp + (p.level - 1) * 15 + bonus.hp;
  if (!keepHp || p.hp === undefined) p.hp = newMax;
  else p.hp = Math.min(newMax, p.hp + Math.max(0, newMax - (p.maxHp || newMax)));
  p.maxHp = newMax;
  p.power = Math.round(p.level * 120 + p.atk * 12 + p.maxHp + p.kills * 6 + (p.mountUnlocked ? 300 : 0));
  return p;
}
function publicPlayer(p) {
  return { id: p.charId, name: p.name, class: p.class, x: Math.round(p.x), y: Math.round(p.y),
    hp: Math.ceil(p.hp), maxHp: p.maxHp, level: p.level, realm: realmOf(p.level),
    power: p.power, riding: !!p.riding, auto: !!p.auto, facing: p.facing || 0 };
}
function publicMonster(m) {
  return { id: m.id, name: m.name, boss: m.boss, kind: m.kind, dungeon: !!m.dungeon,
    x: Math.round(m.x), y: Math.round(m.y), hp: Math.ceil(m.hp), maxHp: m.maxHp, r: m.r };
}
function selfState(p) {
  return { ...publicPlayer(p), exp: p.exp, expNeed: p.level * 100, stones: p.stones, kills: p.kills,
    atk: p.atk, inventory: inventoryOf(p.charId),
    mountUnlocked: !!p.mountUnlocked, mountKillsNeed: MOUNT_KILLS_NEED,
    dungeonClears: p.dungeonClears,
    quests: { dailyKills: p.dailyKills, dailyKillGoal: 5, dailyClaimed: !!p.dailyClaimed, dungeonClears: p.dungeonClears } };
}
function saveCharacter(p) {
  recalc(p);
  db.prepare(`UPDATE characters SET level=?,exp=?,stones=?,kills=?,x=?,y=?,power=?,
    mount_unlocked=?,daily_date=?,daily_kills=?,daily_claimed=?,quest_rewarded=?,dungeon_clears=? WHERE id=?`)
    .run(p.level, p.exp, p.stones, p.kills, p.x, p.y, p.power, p.mountUnlocked ? 1 : 0,
      p.dailyDate, p.dailyKills, p.dailyClaimed ? 1 : 0, p.questRewarded ? 1 : 0, p.dungeonClears, p.charId);
}
function pushSelf(p, extra = {}) { send(p.ws, { type: 'self', you: selfState(p), ...extra }); }
function notice(p, text) { send(p.ws, { type: 'notice', text }); }
function gainRewards(p, exp, stones) {
  p.exp += exp; p.stones += stones;
  let leveled = false;
  while (p.exp >= p.level * 100) { p.exp -= p.level * 100; p.level++; leveled = true; }
  if (leveled) { recalc(p, false); notice(p, `突破成功！${realmOf(p.level)} Lv.${p.level}`); }
  saveCharacter(p); pushSelf(p, { leveled });
}
function leaderboard() {
  const rows = db.prepare('SELECT name,level,power,kills FROM characters ORDER BY power DESC LIMIT 30').all()
    .map(r => ({ ...r, realm: realmOf(r.level) }));
  const by = k => [...rows].sort((a, b) => b[k] - a[k]).slice(0, 10);
  return { level: by('level'), power: by('power'), kills: by('kills') };
}

// ---------- 裝備掉落（伺服器擲） ----------
function rollItem(p, guaranteedQuality) {
  const slot = Object.keys(SLOTS)[Math.floor(Math.random() * 4)];
  let q = guaranteedQuality;
  if (!q) {
    let roll = Math.random() * 100;
    for (const cand of QUALITIES) { if ((roll -= cand.weight) <= 0) { q = cand; break; } }
    q = q || QUALITIES[0];
  }
  const name = ITEM_NAMES[slot][Math.floor(Math.random() * ITEM_NAMES[slot].length)];
  const atk = slot === 'weapon' || slot === 'amulet' ? Math.round((4 + p.level) * q.mult) : Math.round(1 * q.mult);
  const hp = slot === 'armor' || slot === 'boots' ? Math.round((14 + p.level * 2) * q.mult) : Math.round(4 * q.mult);
  const info = db.prepare('INSERT INTO items(char_id,slot,name,quality,atk,hp,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(p.charId, slot, name, q.name, atk, hp, Date.now());
  const item = { id: Number(info.lastInsertRowid), slot, name, quality: q.name, atk, hp, enhance: 0, equipped: false };
  send(p.ws, { type: 'loot', item });
  notice(p, `獲得${q.name}裝備「${name}」！開背包穿戴`);
  pushSelf(p);
  return item;
}

// ---------- HTTP ----------
function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise(resolve => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
  });
}
function stats() {
  return { online: players.size,
    accounts: db.prepare('SELECT COUNT(*) c FROM accounts').get().c,
    characters: db.prepare('SELECT COUNT(*) c FROM characters').get().c,
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    monsters: monsters.size, version: '0.2.0', serverTime: new Date().toISOString() };
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'POST' && url.pathname === '/api/register') {
      if (rateLimited(req)) return sendJson(res, 429, { error: '太頻繁，請稍後再試' });
      const { username, password, charName, class: cls } = await readBody(req);
      if (!/^[A-Za-z0-9_]{3,20}$/.test(username || '')) return sendJson(res, 400, { error: '帳號需 3-20 字英數字或底線' });
      if (!password || password.length < 6) return sendJson(res, 400, { error: '密碼至少 6 字' });
      if (!charName || charName.length < 2 || charName.length > 10) return sendJson(res, 400, { error: '角色名需 2-10 字' });
      if (!CLASSES[cls]) return sendJson(res, 400, { error: '職業不正確' });
      if (db.prepare('SELECT id FROM accounts WHERE username=?').get(username)) return sendJson(res, 409, { error: '帳號已被註冊' });
      if (db.prepare('SELECT id FROM characters WHERE name=?').get(charName)) return sendJson(res, 409, { error: '角色名已被使用' });
      const acc = db.prepare('INSERT INTO accounts(username,pass_hash,created_at) VALUES(?,?,?)')
        .run(username, hashPassword(password), Date.now());
      db.prepare('INSERT INTO characters(account_id,name,class,created_at) VALUES(?,?,?,?)')
        .run(acc.lastInsertRowid, charName, cls, Date.now());
      return sendJson(res, 201, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/login') {
      if (rateLimited(req)) return sendJson(res, 429, { error: '太頻繁，請稍後再試' });
      const { username, password } = await readBody(req);
      const acc = db.prepare('SELECT * FROM accounts WHERE username=?').get(username || '');
      if (!acc || !verifyPassword(password || '', acc.pass_hash)) return sendJson(res, 401, { error: '帳號或密碼錯誤' });
      const token = crypto.randomBytes(32).toString('hex');
      db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
        .run(sha256(token), acc.id, Date.now() + 7 * 864e5);
      const ch = db.prepare('SELECT name,class,level,stones FROM characters WHERE account_id=?').get(acc.id);
      return sendJson(res, 200, { token, character: ch });
    }
    if (url.pathname === '/api/stats') {
      if (!gmAllowed(req, url)) return sendJson(res, 403, { error: 'forbidden' });
      return sendJson(res, 200, stats());
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(path.join(__dirname, 'public', 'index.html')));
    }
    if (url.pathname === '/gm') {
      if (!gmAllowed(req, url)) { res.writeHead(403); return res.end('forbidden'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(path.join(__dirname, 'public', 'gm.html')));
    }
    res.writeHead(404); res.end('not found');
  } catch (e) { console.error(e); sendJson(res, 500, { error: '伺服器錯誤' }); }
});

// ---------- WebSocket（伺服器權威） ----------
const wss = new WebSocketServer({ server, path: '/ws' });
function send(ws, obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function broadcast(obj) { const s = JSON.stringify(obj); for (const p of players.values()) if (p.ws.readyState === 1) p.ws.send(s); }
function systemChat(text) { broadcast({ type: 'chat', from: '', text, system: true }); }
function dungeonState() {
  return { active: dungeon.active, wave: dungeon.wave,
    remaining: [...monsters.values()].filter(m => m.dungeon).length };
}

function doAttack(me) {
  const now = Date.now();
  if (now - me.lastAttack < 500) return false;
  me.lastAttack = now;
  let target = null, best = 270;
  for (const m of monsters.values()) {
    const d = Math.hypot(m.x - me.x, m.y - me.y);
    if (d < best) { best = d; target = m; }
  }
  if (!target) { send(me.ws, { type: 'attack_miss' }); return false; }
  me.facing = Math.atan2(target.y - me.y, target.x - me.x);
  const crit = Math.random() < 0.15;
  const dmg = Math.max(1, Math.round(me.atk * (0.85 + Math.random() * 0.4) * (crit ? 1.6 : 1)));
  target.hp -= dmg;
  if (target.boss && !target.dungeon) bossDamage.set(me.charId, (bossDamage.get(me.charId) || 0) + dmg);
  broadcast({ type: 'hit', attacker: me.charId, monster: target.id, dmg, crit, monsterHp: Math.max(0, Math.ceil(target.hp)) });
  if (target.hp <= 0) killMonster(target, me);
  return true;
}

function startDungeon(me) {
  if (dungeon.active) { dungeon.participants.add(me.charId); notice(me, `已加入霧隱副本第 ${dungeon.wave} 波`); return; }
  dungeon = { active: true, wave: 1, participants: new Set([me.charId]) };
  for (let i = 0; i < 3; i++) spawnMonster({ dungeon: true, hp: 45, x: me.x + (i - 1) * 90, y: me.y - 130 });
  broadcast({ type: 'dungeon', ...dungeonState(), text: `${me.name} 開啟霧隱副本！第 1 波妖獸來襲` });
  systemChat(`${me.name} 開啟霧隱副本，歡迎道友加入同場挑戰！`);
}
function advanceDungeon() {
  if (!dungeon.active || [...monsters.values()].some(m => m.dungeon)) return;
  if (dungeon.wave === 1) {
    dungeon.wave = 2;
    const anchor = players.get([...dungeon.participants][0]) || { x: 600, y: 450 };
    for (let i = 0; i < 3; i++) spawnMonster({ dungeon: true, hp: 65, atk: 8, x: anchor.x + (i - 1) * 100, y: anchor.y - 150 });
    broadcast({ type: 'dungeon', ...dungeonState(), text: '霧隱副本第 2 波！' });
  } else if (dungeon.wave === 2) {
    dungeon.wave = 3;
    const anchor = players.get([...dungeon.participants][0]) || { x: 600, y: 450 };
    spawnMonster({ dungeonBoss: true, x: anchor.x, y: anchor.y - 170 });
    broadcast({ type: 'dungeon', ...dungeonState(), text: '副本王「玄霧蛟」現身！' });
  } else {
    const parts = [...dungeon.participants].map(id => players.get(id)).filter(Boolean);
    dungeon = { active: false, wave: 0, participants: new Set() };
    for (const p of parts) {
      p.dungeonClears++;
      gainRewards(p, 90, 120);
      rollItem(p, QUALITIES[1 + Math.floor(Math.random() * 3)]);
      notice(p, `霧隱副本通關！累計 ${p.dungeonClears} 次，獎勵已入帳`);
    }
    broadcast({ type: 'dungeon', ...dungeonState(), text: '霧隱副本通關，獎勵已發放！' });
    systemChat(`霧隱副本通關！${parts.map(p => p.name).join('、')} 凱旋而歸`);
  }
}

wss.on('connection', ws => {
  let me = null;
  ws.on('message', raw => {
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    if (!me) {
      if (msg.type !== 'auth' || !msg.token) return ws.close(4001, 'need auth');
      const sess = db.prepare('SELECT * FROM sessions WHERE token_hash=? AND expires_at>?').get(sha256(msg.token), Date.now());
      if (!sess) return ws.close(4002, 'bad token');
      const ch = db.prepare('SELECT * FROM characters WHERE account_id=?').get(sess.account_id);
      if (!ch) return ws.close(4003, 'no character');
      const old = players.get(ch.id);
      if (old) { saveCharacter(old); old.ws.close(4004, 'replaced'); }
      const isToday = ch.daily_date === today();
      me = { charId: ch.id, name: ch.name, class: ch.class, x: ch.x, y: ch.y,
        level: ch.level, exp: ch.exp, stones: ch.stones, kills: ch.kills,
        mountUnlocked: !!ch.mount_unlocked || ch.kills >= MOUNT_KILLS_NEED,
        dailyDate: today(), dailyKills: isToday ? ch.daily_kills : 0,
        dailyClaimed: isToday ? !!ch.daily_claimed : false,
        questRewarded: isToday ? !!ch.quest_rewarded : false,
        dungeonClears: ch.dungeon_clears || 0,
        vx: 0, vy: 0, facing: 1, riding: false, auto: false, lastAttack: 0, lastChat: 0, ws };
      recalc(me, false);
      players.set(ch.id, me);
      send(ws, { type: 'welcome', you: selfState(me), world: WORLD, npcs: NPCS,
        players: [...players.values()].map(publicPlayer),
        monsters: [...monsters.values()].map(publicMonster),
        leaderboard: leaderboard(), dungeon: dungeonState(), online: players.size });
      broadcast({ type: 'join', player: publicPlayer(me), online: players.size });
      systemChat(`${me.name}（${CLASSES[me.class].label}・${realmOf(me.level)}）踏入宗門廣場`);
      return;
    }
    // 已登入：只接受輸入意圖，數值一律伺服器算（前端假數值忽略）
    if (msg.type === 'move') {
      if (me.auto) return;
      const dx = Math.max(-1, Math.min(1, Number(msg.dx) || 0));
      const dy = Math.max(-1, Math.min(1, Number(msg.dy) || 0));
      const mag = Math.min(1, Math.hypot(dx, dy)), len = Math.hypot(dx, dy) || 1;
      const sp = CLASSES[me.class].speed * (me.riding ? 1.6 : 1);
      me.vx = (dx / len) * sp * mag; me.vy = (dy / len) * sp * mag;
      if (dx || dy) me.facing = Math.atan2(dy, dx);
    } else if (msg.type === 'attack') {
      doAttack(me);
    } else if (msg.type === 'auto') {
      me.auto = !!msg.on; if (!me.auto) { me.vx = 0; me.vy = 0; }
      notice(me, me.auto ? '自動戰鬥開啟' : '自動戰鬥關閉'); pushSelf(me);
    } else if (msg.type === 'equip') {
      const item = db.prepare('SELECT * FROM items WHERE id=? AND char_id=?').get(Number(msg.itemId) || -1, me.charId);
      if (!item) return notice(me, '裝備不存在');
      db.prepare('UPDATE items SET equipped=0 WHERE char_id=? AND slot=?').run(me.charId, item.slot);
      db.prepare('UPDATE items SET equipped=1 WHERE id=?').run(item.id);
      recalc(me); saveCharacter(me); notice(me, `已穿戴「${item.name}」戰力 ${me.power}`); pushSelf(me);
    } else if (msg.type === 'enhance') {
      const item = db.prepare('SELECT * FROM items WHERE id=? AND char_id=?').get(Number(msg.itemId) || -1, me.charId);
      if (!item) return notice(me, '裝備不存在');
      const cost = 20 + item.enhance * 15;
      if (me.stones < cost) return notice(me, `靈石不足，強化需要 ${cost}`);
      me.stones -= cost;
      db.prepare('UPDATE items SET enhance=enhance+1 WHERE id=?').run(item.id);
      recalc(me); saveCharacter(me);
      notice(me, `「${item.name}」強化至 +${item.enhance + 1}，花費 ${cost} 靈石`); pushSelf(me);
    } else if (msg.type === 'summon_mount') {
      if (!me.mountUnlocked) return notice(me, `蒼龍坐騎需累計擊殺 ${MOUNT_KILLS_NEED} 隻妖獸免費解鎖（目前 ${me.kills}）`);
      me.riding = !me.riding;
      notice(me, me.riding ? '蒼龍現身！騎乘飛行，移動加速' : '已收回蒼龍'); pushSelf(me);
    } else if (msg.type === 'dungeon_start') {
      startDungeon(me);
    } else if (msg.type === 'npc') {
      const npc = NPCS.find(n => n.id === msg.npcId);
      if (!npc) return;
      if (Math.hypot(npc.x - me.x, npc.y - me.y) > 220) return notice(me, `離${npc.name}太遠了，走近一點再對話`);
      if (npc.id === 'elder') {
        if (!me.dailyClaimed) {
          me.dailyClaimed = true; gainRewards(me, 30, 60);
          send(ws, { type: 'npc_dialog', npc, text: `道友勤勉，今日獎勵 60 靈石已入帳。每日任務：擊殺 5 隻妖獸（目前 ${me.dailyKills}/5），完成再獎 80 靈石。` });
        } else send(ws, { type: 'npc_dialog', npc, text: `今日獎勵已領。每日任務擊殺進度 ${me.dailyKills}/5，副本通關 ${me.dungeonClears} 次。` });
      } else {
        me.hp = me.maxHp; pushSelf(me);
        send(ws, { type: 'npc_dialog', npc, text: '傷都治好了。打怪掉的裝備開背包穿上，靈石夠就按強化，攻擊血量都會漲，別把好裝備放著生鏽。' });
      }
      saveCharacter(me);
    } else if (msg.type === 'leaderboard') {
      send(ws, { type: 'leaderboard', leaderboard: leaderboard() });
    } else if (msg.type === 'chat') {
      const now = Date.now();
      if (now - me.lastChat < 800) return;
      me.lastChat = now;
      const text = String(msg.text || '').slice(0, 120).trim();
      if (text) broadcast({ type: 'chat', from: me.name, text });
    } else if (msg.type === 'ping') {
      send(ws, { type: 'pong', t: msg.t });
    }
  });
  ws.on('close', () => {
    if (me && players.get(me.charId) === me) {
      saveCharacter(me); players.delete(me.charId);
      broadcast({ type: 'leave', id: me.charId, online: players.size });
    }
  });
});

function onKillCredit(killer) {
  killer.kills++; killer.dailyKills++;
  if (!killer.mountUnlocked && killer.kills >= MOUNT_KILLS_NEED) {
    killer.mountUnlocked = true;
    notice(killer, '蒼龍坐騎免費解鎖！按坐騎鈕召喚騎乘飛行');
    systemChat(`${killer.name} 解鎖傳說坐騎「蒼龍」！`);
  }
  if (!killer.questRewarded && killer.dailyKills >= 5) {
    killer.questRewarded = true; killer.stones += 80;
    notice(killer, '每日任務完成：擊殺 5 隻妖獸，獎勵 80 靈石');
  }
}
function killMonster(m, killer) {
  monsters.delete(m.id);
  onKillCredit(killer);
  if (m.dungeon) {
    dungeon.participants.add(killer.charId);
    gainRewards(killer, 20, 18);
    if (Math.random() < 0.5) rollItem(killer);
    broadcast({ type: 'monster_dead', id: m.id, killer: killer.name });
    advanceDungeon();
    return;
  }
  if (m.boss) {
    const ranking = [...bossDamage.entries()].sort((a, b) => b[1] - a[1])
      .map(([id, dmg]) => ({ name: players.get(id)?.name || '道友', dmg }));
    systemChat(`世界妖王「${m.name}」被 ${killer.name} 最後一擊斬殺！`);
    broadcast({ type: 'boss_killed', ranking });
    const total = [...bossDamage.values()].reduce((a, b) => a + b, 0) || 1;
    for (const [id, dmg] of bossDamage) {
      const p = players.get(id);
      if (p) gainRewards(p, Math.round(150 * dmg / total) + 20, Math.round(200 * dmg / total) + 30);
    }
    rollItem(killer, QUALITIES[2 + Math.floor(Math.random() * 2)]);
    bossDamage = new Map();
    setTimeout(() => { const b = spawnMonster({ boss: true }); systemChat(`「${b.name}」再度現身宗門廣場北方！`); }, 30000);
  } else {
    gainRewards(killer, 25, 15 + Math.floor(Math.random() * 15));
    if (Math.random() < 0.7) rollItem(killer);
    setTimeout(() => spawnMonster(), 4000);
  }
  saveCharacter(killer); pushSelf(killer);
  broadcast({ type: 'monster_dead', id: m.id, killer: killer.name });
}

// ---------- 遊戲迴圈 ----------
let tick = 0;
setInterval(() => {
  tick++;
  const dt = 0.1;
  for (const p of players.values()) {
    if (p.auto) {
      let target = null, best = 9999;
      for (const m of monsters.values()) {
        const d = Math.hypot(m.x - p.x, m.y - p.y);
        if (d < best) { best = d; target = m; }
      }
      if (target && best > 110) {
        const sp = CLASSES[p.class].speed * (p.riding ? 1.6 : 1);
        p.vx = ((target.x - p.x) / best) * sp; p.vy = ((target.y - p.y) / best) * sp;
        p.facing = Math.atan2(target.y - p.y, target.x - p.x);
      } else { p.vx = 0; p.vy = 0; if (target) doAttack(p); }
    }
    p.x = Math.max(30, Math.min(WORLD.w - 30, p.x + p.vx * dt));
    p.y = Math.max(30, Math.min(WORLD.h - 30, p.y + p.vy * dt));
    if (p.hp < p.maxHp) p.hp = Math.min(p.maxHp, p.hp + dt * (CLASSES[p.class] && p.class === 'pill' ? 4 : 2));
  }
  for (const m of monsters.values()) {
    let target = null, best = m.boss ? 9999 : 280;
    for (const p of players.values()) {
      const d = Math.hypot(p.x - m.x, p.y - m.y);
      if (d < best) { best = d; target = p; }
    }
    if (!target) continue;
    if (best > m.r + 36) {
      m.x += ((target.x - m.x) / best) * m.speed * dt;
      m.y += ((target.y - m.y) / best) * m.speed * dt;
    } else if (tick % 10 === 0 && !target.riding) {
      target.hp -= m.atk;
      send(target.ws, { type: 'hurt', dmg: m.atk, hp: Math.max(0, Math.ceil(target.hp)) });
      broadcast({ type: 'player_hurt', id: target.charId, dmg: m.atk });
      if (target.hp <= 0) {
        target.hp = target.maxHp; target.x = 600; target.y = 700; target.riding = false;
        systemChat(`${target.name} 被 ${m.name} 擊倒，在宗門廣場南側重生`);
        send(target.ws, { type: 'respawn', x: target.x, y: target.y });
      }
    }
  }
  broadcast({ type: 'state', online: players.size, dungeon: dungeonState(),
    players: [...players.values()].map(publicPlayer),
    monsters: [...monsters.values()].map(publicMonster) });
  if (tick % 300 === 0) for (const p of players.values()) saveCharacter(p);
}, 100);

server.listen(PORT, () => console.log(`青冥問劍公開版 v0.2 啟動： http://localhost:${PORT} （GM 後台 /gm）`));
