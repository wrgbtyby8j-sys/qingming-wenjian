'use strict';
/**
 * 《青冥問劍》公開版 v0.5 — 伺服器（原創內容，完全免費、無儲值、無付費抽卡）
 * 放置修仙 + 真人組隊：前端只送意圖，放置收益/吐納/突破/自動闖關/神通/
 * 裝備/洞府/坐騎/每日/成就/宗門/組隊副本/世界妖王/離線收益全部伺服器權威判定，
 * 前端假數值一律忽略。node:sqlite 保存帳號角色裝備，舊 DB 自動 migration。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
// 首頁內嵌美術資產（base64），啟動時預壓 gzip 降低載入量
const INDEX_HTML = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
const INDEX_GZ = zlib.gzipSync(INDEX_HTML, { level: 9 });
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
  // v0.3 放置修仙新欄位
  ['aura', 'REAL NOT NULL DEFAULT 0'],
  ['cultivation', 'REAL NOT NULL DEFAULT 0'],
  ['pills', 'INTEGER NOT NULL DEFAULT 3'],
  ['toxicity', 'INTEGER NOT NULL DEFAULT 0'],
  ['cave_level', 'INTEGER NOT NULL DEFAULT 1'],
  ['mount_level', 'INTEGER NOT NULL DEFAULT 0'],
  ['stage', 'INTEGER NOT NULL DEFAULT 1'],
  ['school', "TEXT NOT NULL DEFAULT 'sword'"],
  ['sect', "TEXT NOT NULL DEFAULT ''"],
  ['contribution', 'INTEGER NOT NULL DEFAULT 0'],
  ['last_seen', 'INTEGER NOT NULL DEFAULT 0'],
  ['sign_in_date', "TEXT NOT NULL DEFAULT ''"],
  ['bounty_date', "TEXT NOT NULL DEFAULT ''"],
  ['bounty_claimed', 'INTEGER NOT NULL DEFAULT 0'],
  ['daily_dungeon', 'INTEGER NOT NULL DEFAULT 0'],
  ['achievements_claimed', "TEXT NOT NULL DEFAULT '[]'"],
  ['offline_seconds', 'INTEGER NOT NULL DEFAULT 0'],
  ['offline_cultivation', 'INTEGER NOT NULL DEFAULT 0'],
  ['offline_stones', 'INTEGER NOT NULL DEFAULT 0'],
  ['auto_stage', 'INTEGER NOT NULL DEFAULT 1'],
  ['speed', 'INTEGER NOT NULL DEFAULT 1'],
]) if (!charCols.includes(col)) db.exec(`ALTER TABLE characters ADD COLUMN ${col} ${ddl}`);

// ---------- 靜態定義（全部原創） ----------
const CLASSES = {
  sword: { label: '劍修', hp: 140, atk: 22, school: 'sword' },
  body: { label: '體修', hp: 220, atk: 16, school: 'thunder' },
  pill: { label: '丹修', hp: 130, atk: 19, school: 'fire' },
};
const REALMS = ['煉氣', '築基', '金丹', '元嬰', '化神', '合體', '大乘', '渡劫'];
const CN_NUM = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
const MAX_LEVEL = 80; // 渡劫十層
const realmIdxOf = l => Math.min(REALMS.length - 1, Math.floor((l - 1) / 10));
const realmNameOf = l => REALMS[realmIdxOf(l)] + CN_NUM[((l - 1) % 10)] + '層';
const cultivationNeedOf = l => Math.round(50 * Math.pow(1.32, l - 1) + (l - 1) * 15);
const breakthroughRateOf = l => Math.max(35, 95 - realmIdxOf(l) * 7 - ((l - 1) % 10));
const MOUNT_KILLS_NEED = 3;
const TOXICITY_CAP = 10, PILL_TOXICITY = 2;
const DAILY_KILL_GOAL = 5, BOUNTY_KILL_GOAL = 8;
const CHAPTERS = ['青冥山道', '霧隱林', '寒潭澤', '赤焰嶺', '雷鳴谷', '聽雨澗', '玄霧原', '蒼龍脊', '月隱峰', '渡劫台'];
const chapterOf = s => Math.ceil(s / 10);
const stageNameOf = s => `${CHAPTERS[(chapterOf(s) - 1) % CHAPTERS.length]}・第${s}關`;
const ENEMY_KINDS = [
  { kind: 'boar', name: '赤鬃野豬精' }, { kind: 'wolf', name: '青嵐狼妖' },
  { kind: 'snake', name: '寒潭水妖' }, { kind: 'bear', name: '霧隱山魈' },
  { kind: 'fox', name: '赤尾狐妖' }, { kind: 'bird', name: '玄羽妖禽' },
  { kind: 'turtle', name: '玄甲龜妖' }, { kind: 'dragon', name: '青鱗蛟' },
];
const ELEMENTS = ['sword', 'fire', 'thunder'];
const COUNTERS = { fire: 'sword', sword: 'thunder', thunder: 'fire' }; // 火克劍、劍克雷、雷克火
const SKILLS = {
  sword: [
    { id: 'sword1', name: '青冥劍訣', school: 'sword', cd: 6, mult: 1.9, unlock: 1, desc: '劍氣縱橫，單體造成 190% 傷害；劍系克雷系' },
    { id: 'sword2', name: '萬劍歸宗', school: 'sword', cd: 14, mult: 3.4, unlock: 5, desc: '萬劍齊發清場，造成 340% 傷害；劍系克雷系' },
  ],
  fire: [
    { id: 'fire1', name: '流火訣', school: 'fire', cd: 6, mult: 1.9, unlock: 1, desc: '流火焚身，單體造成 190% 傷害；火系克劍系' },
    { id: 'fire2', name: '焚天印', school: 'fire', cd: 14, mult: 3.4, unlock: 5, desc: '火印鎮壓全場，造成 340% 傷害；火系克劍系' },
  ],
  thunder: [
    { id: 'thunder1', name: '驚雷引', school: 'thunder', cd: 6, mult: 1.9, unlock: 1, desc: '引雷劈敵，單體造成 190% 傷害；雷系克火系' },
    { id: 'thunder2', name: '九霄雷獄', school: 'thunder', cd: 14, mult: 3.4, unlock: 5, desc: '雷獄籠罩全場，造成 340% 傷害；雷系克火系' },
  ],
};
const ALL_SKILLS = [...SKILLS.sword, ...SKILLS.fire, ...SKILLS.thunder];
const SECTS = [
  { id: 'yunlan', name: '雲嵐宗', desc: '劍氣凌雲，講究吐納根基' },
  { id: 'tingyu', name: '聽雨閣', desc: '丹道與陣法並重，性子溫和' },
  { id: 'xuanhuo', name: '玄火門', desc: '雷火雙修，性烈如火' },
];
const DUNGEONS = {
  boss: { name: '妖王討伐', waves: ['噬月妖獸', '赤焰妖將', '噬月妖王・分身'] },
  mist: { name: '霧隱秘境', waves: ['霧隱小妖', '玄霧妖將', '玄霧蛟'] },
};
const AI_NAMES = ['AI道友・青嵐', 'AI道友・聽雨', 'AI道友・玄霆', 'AI道友・雲舒'];
const ACHIEVEMENTS = [
  { id: 'kill1', name: '初試身手', desc: '累計擊殺 1 隻妖獸', goal: 1, reward: 30, progress: p => p.kills },
  { id: 'kill10', name: '斬妖十隻', desc: '累計擊殺 10 隻妖獸', goal: 10, reward: 100, progress: p => p.kills },
  { id: 'kill50', name: '妖獸剋星', desc: '累計擊殺 50 隻妖獸', goal: 50, reward: 300, progress: p => p.kills },
  { id: 'stage5', name: '闖關五重', desc: '通關 5 個關卡', goal: 5, reward: 120, progress: p => p.stage - 1 },
  { id: 'stage10', name: '初入霧隱', desc: '通關 10 個關卡', goal: 10, reward: 250, progress: p => p.stage - 1 },
  { id: 'level5', name: '煉氣五層', desc: '修為達到煉氣五層', goal: 5, reward: 150, progress: p => p.level },
  { id: 'level11', name: '築基達成', desc: '突破至築基一層', goal: 11, reward: 400, progress: p => p.level },
  { id: 'dungeon1', name: '副本初通', desc: '組隊副本通關 1 次', goal: 1, reward: 120, progress: p => p.dungeonClears },
  { id: 'dungeon5', name: '秘境常客', desc: '組隊副本通關 5 次', goal: 5, reward: 400, progress: p => p.dungeonClears },
  { id: 'mount1', name: '蒼龍相伴', desc: '免費解鎖蒼龍坐騎', goal: 1, reward: 100, progress: p => (p.mountUnlocked ? 1 : 0) },
  { id: 'cave3', name: '洞府小成', desc: '洞府升至 3 級', goal: 3, reward: 150, progress: p => p.caveLevel },
];
const SLOTS = { weapon: '武器', armor: '仙袍', boots: '雲靴', amulet: '玉佩' };
const ITEM_NAMES = {
  weapon: ['青冥劍', '聽雨劍', '破雲刃', '寒星劍'],
  armor: ['流雲仙袍', '青嵐法衣', '月白道袍', '玄紋戰衣'],
  boots: ['踏雲靴', '疾風履', '凌波靴', '追月靴'],
  amulet: ['溫玉佩', '靈犀墜', '守心玉', '聚靈佩'],
};
const QUALITIES = [
  { name: '凡品', mult: 1, weight: 55, decompose: 10 }, { name: '良品', mult: 1.5, weight: 28, decompose: 25 },
  { name: '靈品', mult: 2.2, weight: 12, decompose: 50 }, { name: '仙品', mult: 3.2, weight: 5, decompose: 100 },
];
const caveCostOf = lv => Math.round(60 * Math.pow(1.7, lv - 1));
const mountFeedCostOf = lv => 50 * (lv + 1);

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
const clampInt = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.floor(Number(v) || 0)));

// ---------- 熱資料 ----------
const players = new Map(); // charId -> player
const teams = new Map();   // code -> team
let worldBoss = null, bossKills = 0, bossDamage = new Map(); // charId -> {name,dmg}
function spawnWorldBoss() {
  const maxHp = Math.round(5000 * (1 + bossKills * 0.5));
  worldBoss = { name: '噬月妖王', hp: maxHp, maxHp };
  bossDamage = new Map();
}
spawnWorldBoss();
function worldBossState() {
  return { name: worldBoss.name, hp: Math.max(0, Math.ceil(worldBoss.hp)), maxHp: worldBoss.maxHp,
    ranking: [...bossDamage.values()].sort((a, b) => b.dmg - a.dmg).slice(0, 10)
      .map(r => ({ name: r.name, dmg: Math.round(r.dmg) })) };
}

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
  p.atk = base.atk + (p.level - 1) * 3 + bonus.atk + p.mountLevel * 4;
  const newMax = base.hp + (p.level - 1) * 18 + bonus.hp;
  if (!keepHp || p.hp === undefined) p.hp = newMax;
  else p.hp = Math.min(newMax, p.hp + Math.max(0, newMax - (p.maxHp || newMax)));
  p.maxHp = newMax;
  p.power = Math.round(p.level * 120 + p.atk * 12 + p.maxHp + p.kills * 5 + p.stage * 20
    + p.mountLevel * 150 + (p.mountUnlocked ? 300 : 0) + p.caveLevel * 50);
  return p;
}
function sectLevelOf(name) {
  if (!name) return 1;
  const row = db.prepare('SELECT COALESCE(SUM(contribution),0) total, COUNT(*) members FROM characters WHERE sect=?').get(name);
  return { level: 1 + Math.floor(row.total / 300), members: row.members, total: row.total };
}
function sectList() {
  return SECTS.map(s => ({ ...s, level: sectLevelOf(s.name).level, members: sectLevelOf(s.name).members }));
}
function bountyDoneOf(p) { return p.dailyKills >= BOUNTY_KILL_GOAL || p.dailyDungeon >= 1; }
function selfState(p) {
  const now = Date.now();
  return {
    id: p.charId, name: p.name, class: p.class, classLabel: CLASSES[p.class].label,
    level: p.level, realmName: realmNameOf(p.level), power: p.power,
    atk: p.atk, maxHp: p.maxHp, hp: Math.ceil(p.hp),
    stones: Math.floor(p.stones), aura: Math.floor(p.aura),
    cultivation: Math.floor(p.cultivation), cultivationNeed: cultivationNeedOf(p.level),
    breakthroughRate: breakthroughRateOf(p.level),
    pills: p.pills, toxicity: p.toxicity, toxicityCap: TOXICITY_CAP,
    caveLevel: p.caveLevel, caveCost: caveCostOf(p.caveLevel),
    mountUnlocked: !!p.mountUnlocked, mountLevel: p.mountLevel, mountFeedCost: mountFeedCostOf(p.mountLevel),
    stage: p.stage, chapter: chapterOf(p.stage), stageName: stageNameOf(p.stage),
    kills: p.kills, dungeonClears: p.dungeonClears, school: p.school,
    skills: ALL_SKILLS.map(s => ({ id: s.id, name: s.name, school: s.school, cd: s.cd,
      cdLeft: Math.max(0, Math.ceil(((p.skillReadyAt[s.id] || 0) - now) / 1000)),
      desc: s.desc, unlocked: p.level >= s.unlock })),
    inventory: inventoryOf(p.charId),
    offline: p.offlinePending && (p.offlinePending.cultivation > 0 || p.offlinePending.stones > 0)
      ? { ...p.offlinePending } : null,
    daily: { kills: p.dailyKills, killGoal: DAILY_KILL_GOAL, claimed: !!p.dailyClaimed,
      signInClaimed: p.signInDate === today(), bountyDone: bountyDoneOf(p), bountyClaimed: !!p.bountyClaimed },
    achievements: ACHIEVEMENTS.map(a => ({ id: a.id, name: a.name, desc: a.desc,
      progress: Math.min(a.progress(p), a.goal), goal: a.goal,
      claimed: p.achievementsClaimed.includes(a.id), reward: a.reward })),
    sect: p.sect ? { name: p.sect, contribution: p.contribution, level: sectLevelOf(p.sect).level } : null,
    autoStage: !!p.autoStage, speed: p.speed, teamCode: p.teamCode || null,
  };
}
function publicPlayer(p) {
  return { id: p.charId, name: p.name, realmName: realmNameOf(p.level), power: p.power, stage: p.stage };
}
function saveCharacter(p) {
  recalc(p);
  db.prepare(`UPDATE characters SET level=?,exp=?,stones=?,kills=?,power=?,mount_unlocked=?,
    daily_date=?,daily_kills=?,daily_claimed=?,quest_rewarded=?,dungeon_clears=?,
    aura=?,cultivation=?,pills=?,toxicity=?,cave_level=?,mount_level=?,stage=?,school=?,
    sect=?,contribution=?,last_seen=?,sign_in_date=?,bounty_date=?,bounty_claimed=?,
    daily_dungeon=?,achievements_claimed=?,offline_seconds=?,offline_cultivation=?,offline_stones=?,
    auto_stage=?,speed=? WHERE id=?`)
    .run(p.level, Math.floor(p.cultivation), Math.floor(p.stones), p.kills, p.power, p.mountUnlocked ? 1 : 0,
      p.dailyDate, p.dailyKills, p.dailyClaimed ? 1 : 0, p.questRewarded ? 1 : 0, p.dungeonClears,
      p.aura, p.cultivation, p.pills, p.toxicity, p.caveLevel, p.mountLevel, p.stage, p.school,
      p.sect || '', p.contribution, Date.now(), p.signInDate, p.bountyDate, p.bountyClaimed ? 1 : 0,
      p.dailyDungeon, JSON.stringify(p.achievementsClaimed),
      p.offlinePending ? p.offlinePending.seconds : 0,
      p.offlinePending ? p.offlinePending.cultivation : 0,
      p.offlinePending ? p.offlinePending.stones : 0,
      p.autoStage ? 1 : 0, p.speed, p.charId);
}
function send(ws, obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function broadcast(obj) { const s = JSON.stringify(obj); for (const p of players.values()) if (p.ws.readyState === 1) p.ws.send(s); }
function pushSelf(p) { send(p.ws, { type: 'self', you: selfState(p) }); }
function notice(p, text) { send(p.ws, { type: 'notice', text }); }
function systemChat(text) { broadcast({ type: 'chat', from: '', text, system: true }); }
function ensureDaily(p) {
  const t = today();
  if (p.dailyDate !== t) {
    p.dailyDate = t; p.dailyKills = 0; p.dailyClaimed = false; p.questRewarded = false;
    p.dailyDungeon = 0; p.toxicity = 0; // 丹毒跨日重置
  }
  if (p.bountyDate !== t) { p.bountyDate = t; p.bountyClaimed = false; }
}
function leaderboard() {
  const rows = db.prepare('SELECT name,level,power,kills,stage FROM characters ORDER BY power DESC LIMIT 50').all()
    .map(r => ({ name: r.name, level: r.level, realmName: realmNameOf(r.level), power: r.power, kills: r.kills, stage: r.stage }));
  const by = k => [...rows].sort((a, b) => b[k] - a[k]).slice(0, 10);
  return { level: by('level'), power: by('power'), kills: by('kills'), stage: by('stage') };
}
function stateMsg() {
  return { type: 'state', online: players.size,
    players: [...players.values()].map(publicPlayer), worldBoss: worldBossState() };
}

// ---------- 裝備掉落（伺服器擲） ----------
function rollItem(p) {
  const slot = Object.keys(SLOTS)[Math.floor(Math.random() * 4)];
  let q = null, roll = Math.random() * 100;
  for (const cand of QUALITIES) { if ((roll -= cand.weight) <= 0) { q = cand; break; } }
  q = q || QUALITIES[0];
  const name = ITEM_NAMES[slot][Math.floor(Math.random() * ITEM_NAMES[slot].length)];
  const scale = 1 + p.stage * 0.12;
  const atk = slot === 'weapon' || slot === 'amulet'
    ? Math.round((5 + p.level) * q.mult * scale) : Math.round(1 * q.mult * scale);
  const hp = slot === 'armor' || slot === 'boots'
    ? Math.round((16 + p.level * 2) * q.mult * scale) : Math.round(5 * q.mult * scale);
  const info = db.prepare('INSERT INTO items(char_id,slot,name,quality,atk,hp,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(p.charId, slot, name, q.name, atk, hp, Date.now());
  const item = { id: Number(info.lastInsertRowid), slot, name, quality: q.name, atk, hp, enhance: 0, equipped: false };
  send(p.ws, { type: 'loot', item });
  notice(p, `獲得${q.name}裝備「${name}」！開背包穿戴或一鍵穿戴`);
  return item;
}

// ---------- 自動闖關 ----------
function spawnEnemy(p) {
  const s = p.stage, isBossStage = s % 10 === 0;
  const kindDef = ENEMY_KINDS[(s - 1) % ENEMY_KINDS.length];
  const hp = Math.round((45 + s * 20 + Math.pow(s, 1.4) * 5) * (isBossStage ? 2.2 : 1));
  p.enemy = {
    name: isBossStage ? `${CHAPTERS[(chapterOf(s) - 1) % CHAPTERS.length]}守關妖王` : kindDef.name,
    kind: isBossStage ? 'demon' : kindDef.kind,
    element: ELEMENTS[(s - 1) % 3],
    hp, maxHp: hp,
    atk: Math.round((2.5 + s * 0.9) * (isBossStage ? 1.4 : 1)),
  };
  return p.enemy;
}
function battleMsg(p) {
  return { type: 'battle', stage: p.stage, chapter: chapterOf(p.stage), stageName: stageNameOf(p.stage),
    enemy: { name: p.enemy.name, kind: p.enemy.kind, element: p.enemy.element,
      hp: Math.max(0, Math.ceil(p.enemy.hp)), maxHp: p.enemy.maxHp },
    playerHp: Math.ceil(p.hp), playerMaxHp: p.maxHp, auto: !!p.autoStage, speed: p.speed };
}
function onKillCredit(p) {
  p.kills++; p.dailyKills++;
  if (!p.mountUnlocked && p.kills >= MOUNT_KILLS_NEED) {
    p.mountUnlocked = true;
    notice(p, '蒼龍坐騎免費解鎖！花靈石餵養可提升攻擊與戰力');
    systemChat(`${p.name} 解鎖傳說坐騎「蒼龍」！`);
  }
}
function stageKill(p) {
  const clearedStage = p.stage;
  onKillCredit(p);
  const stonesGain = 10 + clearedStage * 2 + Math.floor(Math.random() * 6);
  const cultGain = 8 + clearedStage * 2;
  p.stones += stonesGain; p.cultivation += cultGain; p.aura += 5;
  p.hp = Math.min(p.maxHp, p.hp + p.maxHp * 0.35);
  p.stage++;
  if (clearedStage === 1 || Math.random() < 0.4) rollItem(p);
  if (Math.random() < 0.2) { p.pills++; notice(p, '掉落聚靈丹 ×1，服丹可加修為（注意丹毒）'); }
  notice(p, `通關${stageNameOf(clearedStage)}！靈石 +${stonesGain}、修為 +${cultGain}，進入第 ${p.stage} 關`);
  spawnEnemy(p);
  send(p.ws, battleMsg(p));
  saveCharacter(p); pushSelf(p);
}
function battleAction(p) {
  const now = Date.now(), enemy = p.enemy;
  // 神通自動施放（當前系、已解鎖、冷卻完成；大招優先）
  const ready = SKILLS[p.school]
    .filter(s => p.level >= s.unlock && (p.skillReadyAt[s.id] || 0) <= now)
    .sort((a, b) => b.mult - a.mult)[0];
  const crit = Math.random() < 0.15;
  const counter = COUNTERS[p.school] === enemy.element;
  let dmg, skillName = null;
  if (ready) {
    skillName = ready.name;
    p.skillReadyAt[ready.id] = now + (ready.cd * 1000) / p.speed;
    dmg = p.atk * ready.mult * (0.9 + Math.random() * 0.2);
  } else {
    dmg = p.atk * (0.85 + Math.random() * 0.4);
  }
  dmg = Math.max(1, Math.round(dmg * (crit ? 1.6 : 1) * (counter ? 1.3 : 1)));
  enemy.hp -= dmg;
  send(p.ws, { type: 'hit', from: 'player', dmg, crit, skill: skillName, element: p.school,
    counter, enemyHp: Math.max(0, Math.ceil(enemy.hp)), playerHp: Math.ceil(p.hp) });
  if (enemy.hp <= 0) { stageKill(p); return; }
  // 敵人反擊
  const eCrit = Math.random() < 0.1;
  const eCounter = COUNTERS[enemy.element] === p.school;
  const eDmg = Math.max(1, Math.round(enemy.atk * (0.85 + Math.random() * 0.4)
    * (eCrit ? 1.5 : 1) * (eCounter ? 1.3 : 1)));
  p.hp -= eDmg;
  send(p.ws, { type: 'hit', from: 'enemy', dmg: eDmg, crit: eCrit, skill: null, element: enemy.element,
    counter: eCounter, enemyHp: Math.max(0, Math.ceil(enemy.hp)), playerHp: Math.max(0, Math.ceil(p.hp)) });
  if (p.hp <= 0) {
    p.hp = p.maxHp; p.autoStage = false;
    spawnEnemy(p); // 停在該關，敵人回滿
    send(p.ws, battleMsg(p));
    notice(p, `不敵${enemy.name}，已回滿血停在第 ${p.stage} 關。先穿戴/強化裝備、突破境界或升級洞府，再開啟自動闖關`);
    saveCharacter(p); pushSelf(p);
  }
}

// ---------- 組隊副本 ----------
function teamState(team) {
  return { code: team.code, dungeon: team.dungeon, leaderId: team.leaderId, started: team.started,
    members: team.members.map(m => ({ id: m.id, name: m.name, realmName: m.realmName,
      power: m.power, ready: !!m.ready, isAI: !!m.isAI })) };
}
function sendTeam(team) {
  const msg = { type: 'team', team: teamState(team) };
  for (const m of team.members) if (!m.isAI) { const p = players.get(m.id); if (p) send(p.ws, msg); }
}
function leaveTeam(p, silent = false) {
  if (!p.teamCode) return;
  const team = teams.get(p.teamCode);
  p.teamCode = null;
  if (!team) return;
  team.members = team.members.filter(m => m.isAI || m.id !== p.charId);
  const humans = team.members.filter(m => !m.isAI);
  if (humans.length === 0) { teams.delete(team.code); return; }
  if (team.leaderId === p.charId) {
    team.leaderId = humans[0].id;
    humans[0].ready = true;
  }
  if (!silent) { send(p.ws, { type: 'team', team: null }); pushSelf(p); }
  sendTeam(team);
}
function startTeamBattle(team) {
  const humans = team.members.filter(m => !m.isAI);
  const avgAtk = humans.reduce((a, m) => a + (players.get(m.id)?.atk || 20), 0) / Math.max(1, humans.length);
  const avgPower = Math.round(humans.reduce((a, m) => a + m.power, 0) / Math.max(1, humans.length));
  const leader = players.get(team.leaderId);
  let aiSeq = 0;
  while (team.members.length < 3) {
    team.members.push({ id: -1 - aiSeq, name: AI_NAMES[aiSeq % AI_NAMES.length],
      realmName: leader ? realmNameOf(leader.level) : '煉氣一層', power: avgPower,
      ready: true, isAI: true, atk: Math.round(avgAtk), school: leader ? leader.school : 'sword', dmg: 0 });
    aiSeq++;
  }
  for (const m of team.members) {
    m.dmg = 0;
    if (!m.isAI) { const p = players.get(m.id); m.atk = p ? p.atk : 20; m.school = p ? p.school : 'sword'; }
  }
  team.started = true;
  team.wave = 1;
  team.avgAtk = avgAtk;
  spawnTeamEnemy(team);
  sendTeam(team);
  systemChat(`${humans.map(m => m.name).join('、')} 進入「${DUNGEONS[team.dungeon].name}」組隊挑戰！`);
}
function spawnTeamEnemy(team) {
  const mult = [3, 4, 6][team.wave - 1]; // 約 3/4/6 個 tick 打完一波
  const hp = Math.round(team.avgAtk * mult * team.members.length / 3 * 3);
  team.enemy = { name: DUNGEONS[team.dungeon].waves[team.wave - 1], hp, maxHp: hp,
    element: ELEMENTS[(team.wave - 1) % 3] };
}
function teamBattleTick(team) {
  const enemy = team.enemy;
  const hits = [];
  for (const m of team.members) {
    if (enemy.hp <= 0) break;
    const crit = Math.random() < 0.15;
    const counter = COUNTERS[m.school] === enemy.element;
    const dmg = Math.max(1, Math.round(m.atk * (0.85 + Math.random() * 0.4)
      * (crit ? 1.6 : 1) * (counter ? 1.3 : 1)));
    m.dmg += dmg; enemy.hp -= dmg;
    hits.push({ name: m.name, isAI: !!m.isAI, dmg, crit, counter, element: m.school });
  }
  const battle = { type: 'team_battle', dungeonName: DUNGEONS[team.dungeon].name, wave: team.wave,
    enemy: { name: enemy.name, hp: Math.max(0, Math.ceil(enemy.hp)), maxHp: enemy.maxHp, element: enemy.element },
    hits,
    members: team.members.map(m => ({ name: m.name, isAI: !!m.isAI, dmg: Math.round(m.dmg) })) };
  for (const m of team.members) if (!m.isAI) { const p = players.get(m.id); if (p) send(p.ws, battle); }
  if (enemy.hp > 0) return;
  if (team.wave < 3) { team.wave++; spawnTeamEnemy(team); return; }
  finishTeamBattle(team);
}
function finishTeamBattle(team) {
  const totalDmg = team.members.reduce((a, m) => a + m.dmg, 0) || 1;
  const ranking = [...team.members].sort((a, b) => b.dmg - a.dmg)
    .map((m, i) => ({ name: m.name, isAI: !!m.isAI, dmg: Math.round(m.dmg), mvp: i === 0 }));
  const dungeonName = DUNGEONS[team.dungeon].name;
  for (const m of team.members) {
    if (m.isAI) continue;
    const p = players.get(m.id);
    if (!p) continue;
    const share = m.dmg / totalDmg;
    const rewards = { stones: Math.round(80 + 120 * share), cultivation: Math.round(60 + 80 * share) };
    p.stones += rewards.stones; p.cultivation += rewards.cultivation;
    p.dungeonClears++; p.dailyDungeon++;
    if (Math.random() < 0.5) { p.pills++; }
    send(p.ws, { type: 'team_result', dungeonName, ranking, rewards });
    notice(p, `「${dungeonName}」通關！靈石 +${rewards.stones}、修為 +${rewards.cultivation}（累計通關 ${p.dungeonClears} 次）`);
    saveCharacter(p); pushSelf(p);
  }
  systemChat(`「${dungeonName}」通關！MVP：${ranking[0].name}`);
  // 結算後保留隊伍可再開，AI 補位移除、準備重置（隊長自動準備）
  team.members = team.members.filter(m => !m.isAI);
  team.started = false; team.wave = 0; team.enemy = null;
  for (const m of team.members) m.ready = m.id === team.leaderId;
  if (team.members.length === 0) teams.delete(team.code); else sendTeam(team);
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
    monsters: players.size, teams: teams.size,
    worldBoss: worldBossState(), version: '0.5.0', serverTime: new Date().toISOString() };
}
const ASSET_TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.webp': 'image/webp', '.svg': 'image/svg+xml' };
const ASSETS_DIR = path.join(__dirname, 'public', 'assets');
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
      db.prepare('INSERT INTO characters(account_id,name,class,school,last_seen,created_at) VALUES(?,?,?,?,?,?)')
        .run(acc.lastInsertRowid, charName, cls, CLASSES[cls].school, Date.now(), Date.now());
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
      const ch = db.prepare('SELECT name,class,level,stones,stage FROM characters WHERE account_id=?').get(acc.id);
      return sendJson(res, 200, { token, character: { ...ch, realmName: realmNameOf(ch.level) } });
    }
    if (url.pathname === '/api/stats') {
      if (!gmAllowed(req, url)) return sendJson(res, 403, { error: 'forbidden' });
      return sendJson(res, 200, stats());
    }
    if (req.method === 'GET' && url.pathname.startsWith('/assets/')) {
      let name;
      try { name = path.basename(decodeURIComponent(url.pathname.slice('/assets/'.length))); }
      catch { res.writeHead(400); return res.end('bad request'); }
      const type = ASSET_TYPES[path.extname(name).toLowerCase()];
      const filePath = path.resolve(ASSETS_DIR, name);
      if (!type || !filePath.startsWith(ASSETS_DIR + path.sep)) { res.writeHead(404); return res.end('not found'); }
      return fs.readFile(filePath, (err, data) => {
        if (err) { res.writeHead(404); return res.end('not found'); }
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400' });
        res.end(data);
      });
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      if ((req.headers['accept-encoding'] || '').includes('gzip')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'gzip', 'Cache-Control': 'no-cache' });
        return res.end(INDEX_GZ);
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(INDEX_HTML);
    }
    if (url.pathname === '/gm') {
      if (!gmAllowed(req, url)) { res.writeHead(403); return res.end('forbidden'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(path.join(__dirname, 'public', 'gm.html')));
    }
    res.writeHead(404); res.end('not found');
  } catch (e) { console.error(e); sendJson(res, 500, { error: '伺服器錯誤' }); }
});

// ---------- WebSocket（伺服器權威：只收意圖，假數值忽略） ----------
const wss = new WebSocketServer({ server, path: '/ws' });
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
      if (old) { leaveTeam(old, true); saveCharacter(old); players.delete(ch.id); old.ws.close(4004, 'replaced'); }
      let achievementsClaimed = [];
      try { achievementsClaimed = JSON.parse(ch.achievements_claimed || '[]'); } catch {}
      me = { charId: ch.id, name: ch.name, class: ch.class,
        level: ch.level, stones: ch.stones, kills: ch.kills,
        aura: ch.aura || 0,
        cultivation: (ch.cultivation || 0) > 0 ? ch.cultivation : (ch.exp || 0), // 舊版 exp 承接為修為
        pills: ch.pills ?? 3, toxicity: ch.toxicity || 0,
        caveLevel: ch.cave_level || 1, mountLevel: ch.mount_level || 0,
        mountUnlocked: !!ch.mount_unlocked || ch.kills >= MOUNT_KILLS_NEED,
        stage: ch.stage || 1, school: ELEMENTS.includes(ch.school) ? ch.school : CLASSES[ch.class].school,
        sect: ch.sect || '', contribution: ch.contribution || 0,
        dailyDate: ch.daily_date || '', dailyKills: ch.daily_kills || 0,
        dailyClaimed: !!ch.daily_claimed, questRewarded: !!ch.quest_rewarded,
        signInDate: ch.sign_in_date || '', bountyDate: ch.bounty_date || '',
        bountyClaimed: !!ch.bounty_claimed, dailyDungeon: ch.daily_dungeon || 0,
        dungeonClears: ch.dungeon_clears || 0, achievementsClaimed,
        autoStage: ch.auto_stage !== 0, speed: ch.speed === 2 ? 2 : 1,
        offlinePending: (ch.offline_cultivation > 0 || ch.offline_stones > 0)
          ? { seconds: ch.offline_seconds || 0, cultivation: ch.offline_cultivation, stones: ch.offline_stones } : null,
        skillReadyAt: {}, battleCounter: 0, teamCode: null,
        lastCultivate: 0, lastBossAttack: 0, lastSweep: 0, lastChat: 0, ws };
      ensureDaily(me);
      // 離線收益：只用伺服器時間，離線秒數上限 12 小時，>60 秒才產生待領
      if (ch.last_seen > 0) {
        const offlineSec = Math.min(12 * 3600, Math.floor((Date.now() - ch.last_seen) / 1000));
        if (offlineSec > 60) {
          const minutes = offlineSec / 60;
          const cult = Math.floor(minutes * (1.5 + realmIdxOf(me.level)) * (1 + (me.caveLevel - 1) * 0.3));
          const stones = Math.floor(minutes * 0.8 * (1 + (me.caveLevel - 1) * 0.2));
          const prev = me.offlinePending || { seconds: 0, cultivation: 0, stones: 0 };
          me.offlinePending = { seconds: prev.seconds + offlineSec,
            cultivation: prev.cultivation + cult, stones: prev.stones + stones };
        }
      }
      recalc(me, false);
      spawnEnemy(me);
      players.set(ch.id, me);
      saveCharacter(me); // 更新 last_seen，避免重複計算離線
      send(ws, { type: 'welcome', you: selfState(me), online: players.size,
        players: [...players.values()].map(publicPlayer),
        leaderboard: leaderboard(), worldBoss: worldBossState(), team: null, sects: sectList() });
      send(ws, battleMsg(me));
      broadcast(stateMsg());
      systemChat(`${me.name}（${realmNameOf(me.level)}）回到青冥山門修煉`);
      if (me.offlinePending) notice(me, `離線修煉收益待領：修為 +${me.offlinePending.cultivation}、靈石 +${me.offlinePending.stones}，點領取入帳`);
      return;
    }
    ensureDaily(me);
    const now = Date.now();
    switch (msg.type) {
      case 'cultivate': { // 點擊吐納：伺服器冷卻 300ms，靈氣轉修為
        if (now - me.lastCultivate < 300) return;
        me.lastCultivate = now;
        const auraUse = Math.min(me.aura, 20);
        me.aura -= auraUse;
        me.cultivation += 8 + me.level * 1.5 + auraUse * 0.8;
        pushSelf(me);
        break;
      }
      case 'use_pill': {
        if (me.pills <= 0) return notice(me, '聚靈丹不足：闖關掉落、懸賞或宗門兌換可取得');
        if (me.toxicity + PILL_TOXICITY > TOXICITY_CAP)
          return notice(me, `丹毒已達上限（${me.toxicity}/${TOXICITY_CAP}），等丹毒衰減或明日再服丹`);
        me.pills--; me.toxicity += PILL_TOXICITY;
        const gain = 60 + me.level * 10;
        me.cultivation += gain;
        notice(me, `服下聚靈丹，修為 +${gain}，丹毒 ${me.toxicity}/${TOXICITY_CAP}`);
        saveCharacter(me); pushSelf(me);
        break;
      }
      case 'breakthrough': {
        if (me.level >= MAX_LEVEL) return notice(me, '已至渡劫十層圓滿');
        const need = cultivationNeedOf(me.level), rate = breakthroughRateOf(me.level);
        if (me.cultivation < need)
          return notice(me, `修為不足（${Math.floor(me.cultivation)}/${need}），吐納、服丹或闖關累積修為`);
        const prevRealm = realmIdxOf(me.level);
        const success = Math.random() * 100 < rate;
        if (success) {
          me.cultivation -= need; me.level++;
          recalc(me, false);
          notice(me, `突破成功！${realmNameOf(me.level)}，屬性提升`);
          if (realmIdxOf(me.level) > prevRealm)
            systemChat(`${me.name} 突破至${REALMS[realmIdxOf(me.level)]}期，天地靈氣為之一振！`);
        } else {
          const lost = Math.round(need * 0.3);
          me.cultivation = Math.max(0, me.cultivation - lost);
          notice(me, `突破失敗，修為損失 ${lost}，穩住根基再試`);
        }
        send(ws, { type: 'breakthrough', success, realmName: realmNameOf(me.level), rate });
        saveCharacter(me); pushSelf(me);
        break;
      }
      case 'cave_upgrade': {
        const cost = caveCostOf(me.caveLevel);
        if (me.stones < cost) return notice(me, `靈石不足，洞府升級需要 ${cost}`);
        me.stones -= cost; me.caveLevel++;
        notice(me, `洞府升至 ${me.caveLevel} 級，放置收益提升`);
        saveCharacter(me); pushSelf(me);
        break;
      }
      case 'mount_feed': {
        if (!me.mountUnlocked)
          return notice(me, `蒼龍坐騎需累計擊殺 ${MOUNT_KILLS_NEED} 隻妖獸免費解鎖（目前 ${me.kills}）`);
        const cost = mountFeedCostOf(me.mountLevel);
        if (me.stones < cost) return notice(me, `靈石不足，餵養蒼龍需要 ${cost}`);
        me.stones -= cost; me.mountLevel++;
        recalc(me);
        notice(me, `蒼龍餵養至 ${me.mountLevel} 級，攻擊與戰力提升`);
        saveCharacter(me); pushSelf(me);
        break;
      }
      case 'set_school': { // 三系免費切換、無損重置冷卻
        if (!ELEMENTS.includes(msg.school)) return notice(me, '神通系別不正確');
        me.school = msg.school; me.skillReadyAt = {};
        const label = { sword: '劍系', fire: '火系', thunder: '雷系' }[me.school];
        notice(me, `已切換${label}神通（克制：火克劍、劍克雷、雷克火）`);
        saveCharacter(me); pushSelf(me);
        break;
      }
      case 'equip': {
        const item = db.prepare('SELECT * FROM items WHERE id=? AND char_id=?').get(Number(msg.itemId) || -1, me.charId);
        if (!item) return notice(me, '裝備不存在');
        db.prepare('UPDATE items SET equipped=0 WHERE char_id=? AND slot=?').run(me.charId, item.slot);
        db.prepare('UPDATE items SET equipped=1 WHERE id=?').run(item.id);
        recalc(me); saveCharacter(me); notice(me, `已穿戴「${item.name}」戰力 ${me.power}`); pushSelf(me);
        break;
      }
      case 'enhance': {
        const item = db.prepare('SELECT * FROM items WHERE id=? AND char_id=?').get(Number(msg.itemId) || -1, me.charId);
        if (!item) return notice(me, '裝備不存在');
        const cost = 20 + item.enhance * 15;
        if (me.stones < cost) return notice(me, `靈石不足，強化需要 ${cost}`);
        me.stones -= cost;
        db.prepare('UPDATE items SET enhance=enhance+1 WHERE id=?').run(item.id);
        recalc(me); saveCharacter(me);
        notice(me, `「${item.name}」強化至 +${item.enhance + 1}，花費 ${cost} 靈石`); pushSelf(me);
        break;
      }
      case 'auto_equip': { // 一鍵穿戴每部位最強
        const items = inventoryOf(me.charId);
        if (items.length === 0) return notice(me, '背包沒有裝備，先闖關掉落');
        for (const slot of Object.keys(SLOTS)) {
          const best = items.filter(i => i.slot === slot)
            .sort((a, b) => (b.atk * 3 + b.hp + b.enhance * 10) - (a.atk * 3 + a.hp + a.enhance * 10))[0];
          if (!best) continue;
          db.prepare('UPDATE items SET equipped=0 WHERE char_id=? AND slot=?').run(me.charId, slot);
          db.prepare('UPDATE items SET equipped=1 WHERE id=?').run(best.id);
        }
        recalc(me); saveCharacter(me); notice(me, `已一鍵穿戴最強裝備，戰力 ${me.power}`); pushSelf(me);
        break;
      }
      case 'decompose': {
        const item = db.prepare('SELECT * FROM items WHERE id=? AND char_id=?').get(Number(msg.itemId) || -1, me.charId);
        if (!item) return notice(me, '裝備不存在');
        if (item.equipped) return notice(me, '穿戴中的裝備不能分解，先換下再分解');
        const q = QUALITIES.find(x => x.name === item.quality) || QUALITIES[0];
        const gain = q.decompose + item.enhance * 5;
        db.prepare('DELETE FROM items WHERE id=?').run(item.id);
        me.stones += gain;
        notice(me, `分解「${item.name}」獲得 ${gain} 靈石`);
        saveCharacter(me); pushSelf(me);
        break;
      }
      case 'stage_auto': {
        me.autoStage = !!msg.on;
        notice(me, me.autoStage ? '自動闖關開啟' : '自動闖關暫停');
        send(ws, battleMsg(me));
        saveCharacter(me); pushSelf(me);
        break;
      }
      case 'set_speed': {
        me.speed = msg.speed === 2 ? 2 : 1;
        notice(me, me.speed === 2 ? '闖關加速 ×2' : '闖關速度 ×1');
        send(ws, battleMsg(me));
        saveCharacter(me); pushSelf(me);
        break;
      }
      case 'sweep': { // 掃蕩已通關關卡，60 秒冷卻防刷
        if (me.stage <= 3) return notice(me, '通關超過 3 關後才能掃蕩');
        if (now - me.lastSweep < 60000)
          return notice(me, `掃蕩冷卻中，還需 ${Math.ceil((60000 - (now - me.lastSweep)) / 1000)} 秒`);
        me.lastSweep = now;
        const stonesGain = (me.stage - 1) * 6, cultGain = (me.stage - 1) * 4;
        me.stones += stonesGain; me.cultivation += cultGain;
        notice(me, `掃蕩已通關關卡：靈石 +${stonesGain}、修為 +${cultGain}`);
        saveCharacter(me); pushSelf(me);
        break;
      }
      case 'claim_offline': {
        if (!me.offlinePending) return notice(me, '目前沒有離線收益可領');
        const { cultivation, stones } = me.offlinePending;
        me.cultivation += cultivation; me.stones += stones;
        me.offlinePending = null;
        notice(me, `離線收益入帳：修為 +${cultivation}、靈石 +${stones}`);
        saveCharacter(me); pushSelf(me);
        break;
      }
      case 'sign_in': {
        if (me.signInDate === today()) return notice(me, '今日已簽到，明日再來');
        me.signInDate = today();
        me.stones += 100; me.pills++;
        notice(me, '簽到成功：靈石 +100、聚靈丹 +1');
        saveCharacter(me); pushSelf(me);
        break;
      }
      case 'daily_claim': {
        if (me.dailyClaimed) return notice(me, '每日擊殺獎勵今日已領');
        if (me.dailyKills < DAILY_KILL_GOAL)
          return notice(me, `每日任務未完成：擊殺 ${me.dailyKills}/${DAILY_KILL_GOAL}`);
        me.dailyClaimed = true; me.stones += 80;
        notice(me, '每日擊殺任務完成：靈石 +80');
        saveCharacter(me); pushSelf(me);
        break;
      }
      case 'bounty_claim': {
        if (me.bountyClaimed) return notice(me, '今日懸賞已領');
        if (!bountyDoneOf(me))
          return notice(me, `懸賞未完成：今日擊殺 ${BOUNTY_KILL_GOAL} 隻妖獸或組隊副本通關 1 次（擊殺 ${me.dailyKills}/${BOUNTY_KILL_GOAL}）`);
        me.bountyClaimed = true; me.stones += 120; me.pills++;
        notice(me, '懸賞完成：靈石 +120、聚靈丹 +1');
        saveCharacter(me); pushSelf(me);
        break;
      }
      case 'achievement_claim': {
        const a = ACHIEVEMENTS.find(x => x.id === msg.id);
        if (!a) return notice(me, '成就不存在');
        if (me.achievementsClaimed.includes(a.id)) return notice(me, '此成就獎勵已領取');
        if (a.progress(me) < a.goal) return notice(me, `成就「${a.name}」尚未達成（${Math.min(a.progress(me), a.goal)}/${a.goal}）`);
        me.achievementsClaimed.push(a.id);
        me.stones += a.reward;
        notice(me, `成就「${a.name}」達成：靈石 +${a.reward}`);
        saveCharacter(me); pushSelf(me);
        break;
      }
      case 'sect_join': {
        const wanted = String(msg.sect || '').trim();
        const preset = SECTS.find(s => s.id === wanted || s.name === wanted);
        const name = preset ? preset.name : wanted.replace(/[<>"'&]/g, '').slice(0, 12);
        if (!name || name.length < 2) return notice(me, '宗門名稱不正確');
        if (me.sect === name) return notice(me, `你已是「${name}」弟子`);
        me.sect = name;
        notice(me, `已加入宗門「${name}」，捐獻靈石可累積貢獻兌換聚靈丹`);
        systemChat(`${me.name} 加入宗門「${name}」`);
        saveCharacter(me); pushSelf(me);
        break;
      }
      case 'sect_donate': {
        if (!me.sect) return notice(me, '先加入宗門才能捐獻');
        if (me.stones < 30) return notice(me, '靈石不足，捐獻需要 30 靈石');
        me.stones -= 30; me.contribution += 10;
        notice(me, `捐獻 30 靈石，宗門貢獻 +10（目前 ${me.contribution}）`);
        saveCharacter(me); pushSelf(me);
        break;
      }
      case 'sect_exchange': {
        if (!me.sect) return notice(me, '先加入宗門才能兌換');
        if (me.contribution < 20) return notice(me, `貢獻不足，兌換聚靈丹需要 20 貢獻（目前 ${me.contribution}）`);
        me.contribution -= 20; me.pills++;
        notice(me, '以 20 貢獻兌換聚靈丹 ×1');
        saveCharacter(me); pushSelf(me);
        break;
      }
      case 'team_create': {
        const dungeon = DUNGEONS[msg.dungeon] ? msg.dungeon : 'boss';
        leaveTeam(me, true);
        let code;
        do {
          code = Array.from({ length: 4 }, () => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 31)]).join('');
        } while (teams.has(code));
        const team = { code, dungeon, leaderId: me.charId, started: false, wave: 0, enemy: null, avgAtk: me.atk,
          members: [{ id: me.charId, name: me.name, realmName: realmNameOf(me.level),
            power: me.power, ready: true, isAI: false, atk: me.atk, school: me.school, dmg: 0 }] };
        teams.set(code, team);
        me.teamCode = code;
        notice(me, `已建立「${DUNGEONS[dungeon].name}」隊伍，房間碼 ${code}，分享給道友加入（單人也可直接開始，AI 道友補位）`);
        sendTeam(team); pushSelf(me);
        break;
      }
      case 'team_join': {
        const code = String(msg.code || '').trim().toUpperCase();
        const team = teams.get(code);
        if (!team) return notice(me, '房間碼不存在，請確認後再試');
        if (team.started) return notice(me, '該隊伍副本進行中，無法加入');
        if (team.members.some(m => !m.isAI && m.id === me.charId)) return notice(me, '你已在此隊伍中');
        if (team.members.filter(m => !m.isAI).length >= 4) return notice(me, '隊伍已滿（上限 4 位真人）');
        leaveTeam(me, true);
        team.members.push({ id: me.charId, name: me.name, realmName: realmNameOf(me.level),
          power: me.power, ready: false, isAI: false, atk: me.atk, school: me.school, dmg: 0 });
        me.teamCode = code;
        notice(me, `已加入「${DUNGEONS[team.dungeon].name}」隊伍，按準備後等隊長開始`);
        sendTeam(team); pushSelf(me);
        break;
      }
      case 'team_leave': {
        if (!me.teamCode) return notice(me, '目前不在隊伍中');
        leaveTeam(me);
        notice(me, '已離開隊伍');
        break;
      }
      case 'team_ready': {
        const team = teams.get(me.teamCode || '');
        if (!team) return notice(me, '目前不在隊伍中');
        const member = team.members.find(m => !m.isAI && m.id === me.charId);
        if (!member) return;
        member.ready = !member.ready;
        sendTeam(team);
        break;
      }
      case 'team_start': {
        const team = teams.get(me.teamCode || '');
        if (!team) return notice(me, '先建立或加入隊伍');
        if (team.leaderId !== me.charId) return notice(me, '只有隊長可以開始副本');
        if (team.started) return notice(me, '副本進行中');
        const unready = team.members.filter(m => !m.isAI && m.id !== me.charId && !m.ready);
        if (unready.length) return notice(me, `隊員尚未準備：${unready.map(m => m.name).join('、')}`);
        startTeamBattle(team);
        break;
      }
      case 'boss_attack': { // 世界妖王：伺服器冷卻與傷害，假 dmg 忽略
        if (worldBoss.hp <= 0) return notice(me, '世界妖王尚未現身，等牠重生再戰');
        if (now - me.lastBossAttack < 800) return;
        me.lastBossAttack = now;
        const crit = Math.random() < 0.15;
        const dmg = Math.max(1, Math.round(me.atk * 1.2 * (0.85 + Math.random() * 0.4) * (crit ? 1.6 : 1)));
        worldBoss.hp -= dmg;
        const rec = bossDamage.get(me.charId) || { name: me.name, dmg: 0 };
        rec.dmg += dmg; bossDamage.set(me.charId, rec);
        broadcast(stateMsg());
        if (worldBoss.hp <= 0) {
          const total = [...bossDamage.values()].reduce((a, r) => a + r.dmg, 0) || 1;
          systemChat(`世界妖王「${worldBoss.name}」被眾道友合力斬殺！最後一擊：${me.name}`);
          for (const [id, r] of bossDamage) {
            const p = players.get(id);
            if (!p) continue;
            const share = r.dmg / total;
            const stonesGain = Math.round(300 * share) + 30;
            const cultGain = Math.round(200 * share) + 20;
            p.stones += stonesGain; p.cultivation += cultGain;
            notice(p, `妖王討伐獎勵（貢獻 ${Math.round(share * 100)}%）：靈石 +${stonesGain}、修為 +${cultGain}`);
            saveCharacter(p); pushSelf(p);
          }
          bossKills++;
          setTimeout(() => { spawnWorldBoss(); systemChat(`「${worldBoss.name}」再度現身，眾道友速來討伐！`); broadcast(stateMsg()); }, 30000);
        }
        break;
      }
      case 'leaderboard': {
        saveCharacter(me);
        send(ws, { type: 'leaderboard', leaderboard: leaderboard() });
        break;
      }
      case 'chat': {
        if (now - me.lastChat < 800) return;
        me.lastChat = now;
        const text = String(msg.text || '').slice(0, 120).trim();
        if (text) broadcast({ type: 'chat', from: me.name, text });
        break;
      }
      case 'ping': send(ws, { type: 'pong', t: msg.t }); break;
      default: break; // 未知意圖忽略
    }
  });
  ws.on('close', () => {
    if (me && players.get(me.charId) === me) {
      leaveTeam(me, true);
      saveCharacter(me); // 更新 last_seen 供離線收益計算
      players.delete(me.charId);
      broadcast(stateMsg());
    }
  });
});

// ---------- 遊戲迴圈 ----------
// 闖關 tick：約 700ms 一次行動，speed=2 間隔減半
setInterval(() => {
  for (const p of players.values()) {
    if (!p.autoStage) continue;
    const team = p.teamCode ? teams.get(p.teamCode) : null;
    if (team && team.started) continue; // 組隊副本中暫停闖關
    p.battleCounter++;
    if (p.speed !== 2 && p.battleCounter % 2 !== 0) continue;
    battleAction(p);
  }
}, 350);
// 組隊副本 tick
setInterval(() => {
  for (const team of [...teams.values()]) if (team.started && team.enemy) teamBattleTick(team);
}, 500);
// 每秒：放置收益、丹毒衰減、狀態廣播、self 同步；每 10 秒存檔
let secondTick = 0;
setInterval(() => {
  secondTick++;
  for (const p of players.values()) {
    ensureDaily(p);
    const realmIdx = realmIdxOf(p.level);
    p.aura += (2 + realmIdx * 1.5) * (1 + (p.caveLevel - 1) * 0.4);
    p.cultivation += (0.6 + realmIdx * 0.5) * (1 + (p.caveLevel - 1) * 0.3);
    if (p.hp < p.maxHp) p.hp = Math.min(p.maxHp, p.hp + p.maxHp * 0.015);
    if (secondTick % 60 === 0 && p.toxicity > 0) p.toxicity--; // 丹毒隨時間衰減
    pushSelf(p);
  }
  broadcast(stateMsg());
  if (secondTick % 10 === 0) for (const p of players.values()) saveCharacter(p);
}, 1000);

server.listen(PORT, () => console.log(`青冥問劍公開版 v0.5 啟動： http://localhost:${PORT} （GM 後台 /gm）`));
