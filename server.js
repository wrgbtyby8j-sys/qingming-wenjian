'use strict';
/**
* 《青冥問劍》公開版 MVP — 伺服器
* 三層架構（參考「Ai養成筆記」公開教學，內容全部原創）：
* 1. 前端表現層：WebGL 渲染，只送輸入、顯示狀態（public/index.html）
* 2. 伺服器權威層：本檔。移動/戰鬥/獎勵全部由伺服器判定，WebSocket 同步
* 3. 資料層：node:sqlite 保存帳號與角色；熱資料（在線玩家/怪物）in-memory 快取
* 完全免費、無儲值、無付費抽卡、無收款功能。
*/
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync} = require('node:sqlite');
const { WebSocketServer} = require('ws');

const PORT = process.env.PORT || 8787;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data.db');
const startedAt = Date.now();
const GM_TOKEN = process.env.GM_TOKEN || '';
const authHits = new Map(); // ip -> [timestamps] 登入/註冊限流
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

// ---------- 資料層 ----------
const db = new DatabaseSync(DB_PATH);
db.exec(`
CREATE TABLE IF NOT EXISTS accounts(
id INTEGER PRIMARY KEY AUTOINCREMENT,
username TEXT UNIQUE NOT NULL,
pass_hash TEXT NOT NULL,
created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS characters(
id INTEGER PRIMARY KEY AUTOINCREMENT,
account_id INTEGER UNIQUE NOT NULL REFERENCES accounts(id),
name TEXT UNIQUE NOT NULL,
class TEXT NOT NULL,
level INTEGER NOT NULL DEFAULT 1,
exp INTEGER NOT NULL DEFAULT 0,
stones INTEGER NOT NULL DEFAULT 100,
kills INTEGER NOT NULL DEFAULT 0,
x REAL NOT NULL DEFAULT 600, y REAL NOT NULL DEFAULT 450,
created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(
token_hash TEXT PRIMARY KEY,
account_id INTEGER NOT NULL,
expires_at INTEGER NOT NULL);
`);

const CLASSES = {
sword: { label: '劍修', hp: 120, atk: 18, speed: 190, color: '#7fd4ff'},
body: { label: '體修', hp: 190, atk: 12, speed: 165, color: '#ffb37f'},
pill: { label: '丹修', hp: 105, atk: 14, speed: 180, color: '#9dffb0'},
};
const REALMS = ['煉氣', '築基', '金丹', '元嬰', '化神', '合體', '大乘'];
const realmOf = (level) => REALMS[Math.min(REALMS.length - 1, Math.floor((level - 1) / 5))] + '期';
const WORLD = { w: 1200, h: 900};

function hashPassword(pw) {
const salt = crypto.randomBytes(16).toString('hex');
const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
return salt + ':' + hash;
}
function verifyPassword(pw, stored) {
const [salt, hash] = stored.split(':');
const calc = crypto.scryptSync(pw, salt, 64);
return crypto.timingSafeEqual(calc, Buffer.from(hash, 'hex'));
}
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

// ---------- 熱資料快取 ----------
const players = new Map(); // charId -> player state（在線）
const monsters = new Map(); // id -> monster
let monsterSeq = 1;
let bossDamage = new Map(); // charId -> 對世界妖王累計傷害（本輪）

function spawnMonster(boss = false) {
const id = monsterSeq++;
const m = boss
? { id, boss: true, name: '噬月妖王', x: 600, y: 300, hp: 3000, maxHp: 3000, atk: 16, speed: 55, r: 42}
: { id, boss: false, name: ['青鱗妖獸', '霧隱山魈', '赤鬃野豬精', '寒潭水妖'][id % 4],
x: 150 + Math.random() * 900, y: 150 + Math.random() * 600,
hp: 70, maxHp: 70, atk: 6, speed: 70, r: 20};
monsters.set(id, m);
return m;
}
for (let i = 0; i < 8; i++) spawnMonster();
spawnMonster(true);

function publicPlayer(p) {
return { id: p.charId, name: p.name, class: p.class, x: Math.round(p.x), y: Math.round(p.y),
hp: Math.ceil(p.hp), maxHp: p.maxHp, level: p.level, realm: realmOf(p.level)};
}
function publicMonster(m) {
return { id: m.id, name: m.name, boss: m.boss, x: Math.round(m.x), y: Math.round(m.y),
hp: Math.ceil(m.hp), maxHp: m.maxHp, r: m.r};
}
function saveCharacter(p) {
db.prepare('UPDATE characters SET level=?,exp=?,stones=?,kills=?,x=?,y=? WHERE id=?')
.run(p.level, p.exp, p.stones, p.kills, p.x, p.y, p.charId);
}
function gainRewards(p, exp, stones) {
p.exp += exp; p.stones += stones;
let leveled = false;
while (p.exp >= p.level * 100) { p.exp -= p.level * 100; p.level++; leveled = true;}
if (leveled) { p.maxHp = CLASSES[p.class].hp + (p.level - 1) * 15; p.hp = p.maxHp;}
saveCharacter(p);
send(p.ws, { type: 'self', you: selfState(p), leveled});
}
function selfState(p) {
return {...publicPlayer(p), exp: p.exp, expNeed: p.level * 100, stones: p.stones, kills: p.kills};
}

// ---------- HTTP ----------
function sendJson(res, code, obj) {
const body = JSON.stringify(obj);
res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8'});
res.end(body);
}
function readBody(req) {
return new Promise((resolve) => {
let data = '';
req.on('data', (c) => { data += c; if (data.length > 1e5) req.destroy();});
req.on('end', () => { try { resolve(JSON.parse(data || '{}'));} catch { resolve({});}});
});
}
function stats() {
const accounts = db.prepare('SELECT COUNT(*) c FROM accounts').get().c;
const characters = db.prepare('SELECT COUNT(*) c FROM characters').get().c;
return { online: players.size, accounts, characters,
uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
monsters: monsters.size, serverTime: new Date().toISOString()};
}

const server = http.createServer(async (req, res) => {
const url = new URL(req.url, 'http://localhost');
try {
if (req.method === 'POST' && url.pathname === '/api/register') {
if (rateLimited(req)) return sendJson(res, 429, { error: '太頻繁，請稍後再試'});
const { username, password, charName, class: cls} = await readBody(req);
if (!/^[A-Za-z0-9_]{3,20}$/.test(username || '')) return sendJson(res, 400, { error: '帳號需 3-20 字英數字或底線'});
if (!password || password.length < 6) return sendJson(res, 400, { error: '密碼至少 6 字'});
if (!charName || charName.length < 2 || charName.length > 10) return sendJson(res, 400, { error: '角色名需 2-10 字'});
if (!CLASSES[cls]) return sendJson(res, 400, { error: '職業不正確'});
if (db.prepare('SELECT id FROM accounts WHERE username=?').get(username)) return sendJson(res, 409, { error: '帳號已被註冊'});
if (db.prepare('SELECT id FROM characters WHERE name=?').get(charName)) return sendJson(res, 409, { error: '角色名已被使用'});
const acc = db.prepare('INSERT INTO accounts(username,pass_hash,created_at) VALUES(?,?,?)')
.run(username, hashPassword(password), Date.now());
db.prepare('INSERT INTO characters(account_id,name,class,created_at) VALUES(?,?,?,?)')
.run(acc.lastInsertRowid, charName, cls, Date.now());
return sendJson(res, 201, { ok: true});
}
if (req.method === 'POST' && url.pathname === '/api/login') {
if (rateLimited(req)) return sendJson(res, 429, { error: '太頻繁，請稍後再試'});
const { username, password} = await readBody(req);
const acc = db.prepare('SELECT * FROM accounts WHERE username=?').get(username || '');
if (!acc ||!verifyPassword(password || '', acc.pass_hash)) return sendJson(res, 401, { error: '帳號或密碼錯誤'});
const token = crypto.randomBytes(32).toString('hex');
db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
.run(sha256(token), acc.id, Date.now() + 7 * 864e5);
const ch = db.prepare('SELECT name,class,level,stones FROM characters WHERE account_id=?').get(acc.id);
return sendJson(res, 200, { token, character: ch});
}
if (url.pathname === '/api/stats') { if (!gmAllowed(req, url)) return sendJson(res, 403, { error: 'forbidden'}); return sendJson(res, 200, stats()); }
if (url.pathname === '/' || url.pathname === '/index.html') {
res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8'});
return res.end(fs.readFileSync(path.join(__dirname, 'public', 'index.html')));
}
if (url.pathname === '/gm') {
if (!gmAllowed(req, url)) { res.writeHead(403); return res.end('forbidden'); }
res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8'});
return res.end(fs.readFileSync(path.join(__dirname, 'public', 'gm.html')));
}
res.writeHead(404); res.end('not found');
} catch (e) {
console.error(e); sendJson(res, 500, { error: '伺服器錯誤'});
}
});

// ---------- WebSocket（伺服器權威） ----------
const wss = new WebSocketServer({ server, path: '/ws'});
function send(ws, obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));}
function broadcast(obj) { const s = JSON.stringify(obj); for (const p of players.values()) if (p.ws.readyState === 1) p.ws.send(s);}
function systemChat(text) { broadcast({ type: 'chat', from: '', text, system: true});}

wss.on('connection', (ws) => {
let me = null;
ws.on('message', (raw) => {
let msg; try { msg = JSON.parse(raw);} catch { return;}
if (!me) {
if (msg.type!== 'auth' ||!msg.token) return ws.close(4001, 'need auth');
const sess = db.prepare('SELECT * FROM sessions WHERE token_hash=? AND expires_at>?').get(sha256(msg.token), Date.now());
if (!sess) return ws.close(4002, 'bad token');
const ch = db.prepare('SELECT * FROM characters WHERE account_id=?').get(sess.account_id);
if (!ch) return ws.close(4003, 'no character');
const old = players.get(ch.id);
if (old) { saveCharacter(old); old.ws.close(4004, 'replaced');}
const base = CLASSES[ch.class];
me = { charId: ch.id, name: ch.name, class: ch.class, x: ch.x, y: ch.y,
level: ch.level, exp: ch.exp, stones: ch.stones, kills: ch.kills,
maxHp: base.hp + (ch.level - 1) * 15, hp: base.hp + (ch.level - 1) * 15,
vx: 0, vy: 0, lastAttack: 0, lastChat: 0, ws};
players.set(ch.id, me);
send(ws, { type: 'welcome', you: selfState(me), world: WORLD,
players: [...players.values()].map(publicPlayer),
monsters: [...monsters.values()].map(publicMonster), online: players.size});
broadcast({ type: 'join', player: publicPlayer(me), online: players.size});
systemChat(`${me.name}（${CLASSES[me.class].label}・${realmOf(me.level)}）踏入宗門廣場`);
return;
}
// 已登入：只接受「輸入意圖」，數值一律伺服器算
if (msg.type === 'move') {
const dx = Math.max(-1, Math.min(1, Number(msg.dx) || 0));
const dy = Math.max(-1, Math.min(1, Number(msg.dy) || 0));
const len = Math.hypot(dx, dy) || 1;
const sp = CLASSES[me.class].speed;
me.vx = (dx / len) * sp * Math.min(1, Math.hypot(dx, dy));
me.vy = (dy / len) * sp * Math.min(1, Math.hypot(dx, dy));
} else if (msg.type === 'attack') {
const now = Date.now();
if (now - me.lastAttack < 550) return; // 攻速由伺服器管
me.lastAttack = now;
// 伺服器找範圍內最近的怪，前端傳什麼目標都不算數
let target = null, best = 240;
for (const m of monsters.values()) {
const d = Math.hypot(m.x - me.x, m.y - me.y);
if (d < best) { best = d; target = m;}
}
if (!target) { send(ws, { type: 'attack_miss'}); return;}
const dmg = Math.round((CLASSES[me.class].atk + me.level * 2) * (0.85 + Math.random() * 0.4));
target.hp -= dmg;
if (target.boss) bossDamage.set(me.charId, (bossDamage.get(me.charId) || 0) + dmg);
broadcast({ type: 'hit', attacker: me.charId, monster: target.id, dmg, monsterHp: Math.max(0, Math.ceil(target.hp))});
if (target.hp <= 0) killMonster(target, me);
} else if (msg.type === 'chat') {
const now = Date.now();
if (now - me.lastChat < 800) return;
me.lastChat = now;
const text = String(msg.text || '').slice(0, 120).trim();
if (text) broadcast({ type: 'chat', from: me.name, text});
} else if (msg.type === 'ping') {
send(ws, { type: 'pong', t: msg.t});
}
});
ws.on('close', () => {
if (me && players.get(me.charId) === me) {
saveCharacter(me); players.delete(me.charId);
broadcast({ type: 'leave', id: me.charId, online: players.size});
}
});
});

function killMonster(m, killer) {
monsters.delete(m.id);
killer.kills++;
if (m.boss) {
const ranking = [...bossDamage.entries()].sort((a, b) => b[1] - a[1])
.map(([id, dmg]) => ({ name: players.get(id)?.name || '道友', dmg}));
systemChat(`世界妖王「${m.name}」被 ${killer.name} 最後一擊斬殺！`);
broadcast({ type: 'boss_killed', ranking});
// 依傷害占比發獎（伺服器判定）
const total = [...bossDamage.values()].reduce((a, b) => a + b, 0) || 1;
for (const [id, dmg] of bossDamage) {
const p = players.get(id);
if (p) gainRewards(p, Math.round(150 * dmg / total) + 20, Math.round(200 * dmg / total) + 30);
}
bossDamage = new Map();
setTimeout(() => { const b = spawnMonster(true); systemChat(`「${b.name}」再度現身宗門廣場北方！`);}, 30000);
} else {
gainRewards(killer, 25, 15 + Math.floor(Math.random() * 15));
setTimeout(() => spawnMonster(), 4000);
}
broadcast({ type: 'monster_dead', id: m.id, killer: killer.name});
}

// ---------- 遊戲迴圈（10 tick/秒） ----------
let tick = 0;
setInterval(() => {
tick++;
const dt = 0.1;
for (const p of players.values()) {
p.x = Math.max(30, Math.min(WORLD.w - 30, p.x + p.vx * dt));
p.y = Math.max(30, Math.min(WORLD.h - 30, p.y + p.vy * dt));
if (p.hp < p.maxHp) p.hp = Math.min(p.maxHp, p.hp + dt * 2); // 緩慢回血
}
for (const m of monsters.values()) {
let target = null, best = m.boss? 9999: 260;
for (const p of players.values()) {
const d = Math.hypot(p.x - m.x, p.y - m.y);
if (d < best) { best = d; target = p;}
}
if (!target) continue;
if (best > m.r + 34) {
m.x += ((target.x - m.x) / best) * m.speed * dt;
m.y += ((target.y - m.y) / best) * m.speed * dt;
} else if (tick % 10 === 0) { // 每秒咬一口，傷害伺服器算
target.hp -= m.atk;
send(target.ws, { type: 'hurt', dmg: m.atk, hp: Math.max(0, Math.ceil(target.hp))});
if (target.hp <= 0) {
target.hp = target.maxHp; target.x = 600; target.y = 700;
systemChat(`${target.name} 被 ${m.name} 擊倒，在宗門廣場南側重生`);
send(target.ws, { type: 'respawn', x: target.x, y: target.y});
}
}
}
broadcast({ type: 'state', online: players.size,
players: [...players.values()].map(publicPlayer),
monsters: [...monsters.values()].map(publicMonster)});
if (tick % 300 === 0) for (const p of players.values()) saveCharacter(p); // 每 30 秒存檔
}, 100);

server.listen(PORT, () => console.log(`青冥問劍公開版 MVP 啟動： http://localhost:${PORT} （GM 後台 /gm）`));
