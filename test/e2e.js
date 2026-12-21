'use strict';
/** v0.6 雙客戶端 E2E：放置修仙+功法全系統、伺服器權威、組隊副本/AI 補位、離線收益、重啟保存、舊帳號遷移。 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const { DatabaseSync } = require('node:sqlite');
const crypto = require('crypto');

const PORT = 18787;
const DB = path.join(os.tmpdir(), 'qingming-e2e-' + Date.now() + '.db');
const base = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0, passes = 0;
function check(name, ok, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
  if (ok) passes++; else failures++;
}
function startServer(port = PORT, dbPath = DB) {
  const p = spawn('node', [path.join(__dirname, '..', 'server.js')],
    { env: { ...process.env, PORT: String(port), DB_PATH: dbPath }, stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise((resolve, reject) => {
    p.stdout.on('data', d => { if (String(d).includes('啟動')) resolve(p); });
    p.stderr.on('data', d => process.stderr.write('[server] ' + d));
    p.on('exit', c => reject(new Error('server exited ' + c)));
    setTimeout(() => reject(new Error('server start timeout')), 8000);
  });
}
async function api(pathname, body) {
  const r = await fetch(base + pathname, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
function connect(token, port = PORT) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const inbox = [];
    ws.on('message', raw => inbox.push(JSON.parse(raw)));
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token })));
    ws.on('error', reject);
    const iv = setInterval(() => {
      const w = inbox.find(m => m.type === 'welcome');
      if (w) { clearInterval(iv); resolve({ ws, inbox, welcome: w }); }
    }, 50);
    setTimeout(() => reject(new Error('welcome timeout')), 5000);
  });
}
const send = (c, obj) => c.ws.send(JSON.stringify(obj));
const latestSelf = c => [...c.inbox].reverse().find(m => m.type === 'self')?.you || c.welcome.you;
const latestState = c => [...c.inbox].reverse().find(m => m.type === 'state');
const latestTeam = c => [...c.inbox].reverse().find(m => m.type === 'team');
async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) { if (fn()) return true; await sleep(250); }
  console.log('  (waitFor timeout: ' + label + ')');
  return false;
}

(async () => {
  const t0 = Date.now();
  let server = await startServer();
  try {
    const suffix = Date.now().toString().slice(-6);
    const u1 = 'tester_a' + suffix, u2 = 'tester_b' + suffix;
    const nameA = '測試劍客' + suffix.slice(-3), nameB = '測試丹修' + suffix.slice(-3);
    let r = await api('/api/register', { username: u1, password: 'secret1', charName: nameA, class: 'sword' });
    check('註冊帳號 A', r.status === 201);
    r = await api('/api/register', { username: u2, password: 'secret2', charName: nameB, class: 'pill' });
    check('註冊帳號 B', r.status === 201);
    r = await api('/api/login', { username: u1, password: 'wrong-password' });
    check('錯誤密碼被拒絕', r.status === 401);
    const loginA = await api('/api/login', { username: u1, password: 'secret1' });
    const loginB = await api('/api/login', { username: u2, password: 'secret2' });
    const t1 = loginA.data.token, t2 = loginB.data.token;
    check('兩帳號登入取得 token 與角色摘要', !!t1 && !!t2 && loginA.data.character.name === nameA);

    const A = await connect(t1);
    const B = await connect(t2);
    send(A, { type: 'stage_auto', on: false });
    send(B, { type: 'stage_auto', on: false });
    await sleep(600);

    const you = A.welcome.you;
    const youFields = ['id', 'name', 'class', 'classLabel', 'level', 'realmName', 'power', 'atk', 'maxHp', 'hp',
      'stones', 'aura', 'cultivation', 'cultivationNeed', 'breakthroughRate', 'pills', 'toxicity', 'toxicityCap',
      'caveLevel', 'caveCost', 'mountUnlocked', 'mountLevel', 'mountFeedCost', 'stage', 'chapter', 'stageName',
      'kills', 'dungeonClears', 'school', 'skills', 'inventory', 'offline', 'daily', 'achievements', 'sect',
      'autoStage', 'speed', 'teamCode', 'techniques', 'mainTech', 'critRate', 'cultBonusPct'];
    check('welcome 欄位完整（you/players/leaderboard/worldBoss/team）',
      youFields.every(f => f in you) && B.welcome.online === 2 && B.welcome.players.length === 2
      && !!A.welcome.leaderboard.stage && !!A.welcome.worldBoss.name && A.welcome.team === null);
    check('新角色初始：煉氣一層、3 顆丹藥、洞府 1 級、第 1 關、突破率 95',
      you.realmName === '煉氣一層' && you.pills === 3 && you.caveLevel === 1 && you.stage === 1
      && you.breakthroughRate === 95 && you.skills.length === 6 && you.offline === null && you.sect === null,
      `realm=${you.realmName} pills=${you.pills} stageName=${you.stageName}`);
    check('功法圖鑑下發：15 本（五品階×三流派）、入門功法已學並主修、暴擊含功法',
      you.techniques.list.length === 15
      && new Set(you.techniques.list.map(t => t.tier)).size === 5
      && new Set(you.techniques.list.map(t => t.school)).size === 3
      && you.mainTech.id === 'sword_fan' && you.techniques.main === 'sword_fan'
      && you.techniques.list.find(t => t.id === 'sword_fan').learned
      && you.school === 'sword' && you.critRate > 15 && you.cultBonusPct > 0,
      `main=${you.mainTech.name} crit=${you.critRate}% cult=+${you.cultBonusPct}%`);
    const battle0 = A.inbox.find(m => m.type === 'battle');
    check('welcome 後收到 battle（第 1 關敵人/元素/血量）',
      !!battle0 && battle0.stage === 1 && ['sword', 'fire', 'thunder'].includes(battle0.enemy.element)
      && battle0.enemy.hp > 0 && battle0.playerMaxHp > 0,
      battle0 ? `${battle0.stageName} ${battle0.enemy.name} ${battle0.enemy.element}` : 'no battle');

    // 放置收益隨時間增加
    const aura0 = latestSelf(A).aura, cult0 = latestSelf(A).cultivation;
    await sleep(2600);
    let self = latestSelf(A);
    check('放置收益：靈氣與修為隨時間增加', self.aura > aura0 && self.cultivation >= cult0,
      `aura ${aura0}->${self.aura} cultivation ${cult0}->${self.cultivation}`);

    // 吐納 + 假數值忽略
    const stonesBeforeCult = self.stones, cultBeforeCult = self.cultivation;
    send(A, { type: 'cultivate', dmg: 999999, stones: 999999, cultivation: 999999 });
    await sleep(600);
    self = latestSelf(A);
    check('cultivate 吐納加修為，假 stones/cultivation 被忽略',
      self.cultivation > cultBeforeCult && self.cultivation < cultBeforeCult + 200 && self.stones === stonesBeforeCult,
      `cultivation ${cultBeforeCult}->${self.cultivation} stones=${self.stones}`);

    // 服丹與丹毒
    const pills0 = self.pills, tox0 = self.toxicity, cultBeforePill = self.cultivation;
    send(A, { type: 'use_pill' });
    await sleep(500);
    self = latestSelf(A);
    check('use_pill 加修為、丹藥-1、丹毒上升',
      self.pills === pills0 - 1 && self.toxicity === tox0 + 2 && self.cultivation > cultBeforePill,
      `pills ${pills0}->${self.pills} toxicity=${self.toxicity}/${self.toxicityCap}`);

    // 突破（失敗扣修為可重試補修為，成功率 95%）
    let breakthroughOk = false;
    for (let attempt = 0; attempt < 8 && latestSelf(A).level < 2; attempt++) {
      let guard = 0;
      while (latestSelf(A).cultivation < latestSelf(A).cultivationNeed && guard++ < 20) {
        send(A, { type: 'cultivate' }); await sleep(400);
        if (latestSelf(A).cultivation < latestSelf(A).cultivationNeed && latestSelf(A).pills > 0 && guard % 4 === 0) {
          send(A, { type: 'use_pill' }); await sleep(400);
        }
      }
      const mark = A.inbox.length;
      send(A, { type: 'breakthrough' });
      await sleep(600);
      const ev = A.inbox.slice(mark).find(m => m.type === 'breakthrough');
      if (ev && ev.success) breakthroughOk = true;
    }
    self = latestSelf(A);
    check('breakthrough 成功升至煉氣二層（事件含 realmName/rate）',
      breakthroughOk && self.level === 2 && self.realmName === '煉氣二層',
      `level=${self.level} realm=${self.realmName}`);

    // 流派由主修功法決定：未習得雷/火系功法時 set_school 被拒、流派不變
    send(A, { type: 'set_school', school: 'thunder' });
    await sleep(400);
    check('set_school 未習得雷系功法被拒（主修決定流派）',
      latestSelf(A).school === 'sword'
      && A.inbox.some(m => m.type === 'notice' && m.text.includes('尚未習得雷系功法')));
    send(A, { type: 'set_school', school: 'sword' });
    await sleep(400);
    self = latestSelf(A);
    check('神通清單含冷卻/解鎖狀態且主修劍系',
      self.school === 'sword' && self.skills.filter(s => s.school === 'sword').every(s => 'cd' in s && 'cdLeft' in s && 'unlocked' in s));

    // 簽到
    const stonesBeforeSign = self.stones, pillsBeforeSign = self.pills;
    send(A, { type: 'sign_in' });
    await sleep(500);
    self = latestSelf(A);
    check('sign_in 簽到獎勵入帳', self.daily.signInClaimed && self.stones === stonesBeforeSign + 100 && self.pills === pillsBeforeSign + 1,
      `stones ${stonesBeforeSign}->${self.stones}`);
    send(A, { type: 'sign_in' });
    await sleep(400);
    check('sign_in 同日不可重複領', latestSelf(A).stones === self.stones);

    // 洞府升級
    const caveBefore = latestSelf(A).caveLevel, stonesBeforeCave = latestSelf(A).stones, caveCost = latestSelf(A).caveCost;
    send(A, { type: 'cave_upgrade' });
    await sleep(500);
    self = latestSelf(A);
    check('cave_upgrade 花靈石升洞府', self.caveLevel === caveBefore + 1 && self.stones === stonesBeforeCave - caveCost,
      `cave ${caveBefore}->${self.caveLevel} stones ${stonesBeforeCave}->${self.stones}`);

    // 宗門加入/捐獻/兌換
    send(A, { type: 'sect_join', sect: '雲嵐宗' });
    await sleep(500);
    self = latestSelf(A);
    check('sect_join 加入宗門', !!self.sect && self.sect.name === '雲嵐宗' && self.sect.level >= 1);
    const stonesBeforeDonate = self.stones;
    send(A, { type: 'sect_donate' }); await sleep(400);
    send(A, { type: 'sect_donate' }); await sleep(500);
    self = latestSelf(A);
    check('sect_donate 花靈石加貢獻', self.sect.contribution === 20 && self.stones === stonesBeforeDonate - 60,
      `contribution=${self.sect.contribution}`);
    const pillsBeforeExchange = self.pills;
    send(A, { type: 'sect_exchange' });
    await sleep(500);
    self = latestSelf(A);
    check('sect_exchange 貢獻兌換丹藥', self.sect.contribution === 0 && self.pills === pillsBeforeExchange + 1);

    // 自動闖關推進、掉落、坐騎解鎖（途中模擬玩家一鍵穿戴/突破/戰敗重開）
    send(A, { type: 'set_speed', speed: 2 });
    await sleep(300);
    check('set_speed 切換 ×2', latestSelf(A).speed === 2);
    const hitMark = A.inbox.length;
    send(A, { type: 'stage_auto', on: true });
    let autoEquipped = false, lastAutoAction = 0;
    const progressed = await waitFor(() => {
      const s = latestSelf(A);
      const now = Date.now();
      if (now - lastAutoAction > 1500) {
        lastAutoAction = now;
        if (!s.autoStage) send(A, { type: 'stage_auto', on: true });
        else if (!autoEquipped && s.inventory.length >= 1) { autoEquipped = true; send(A, { type: 'auto_equip' }); }
        else if (s.cultivation >= s.cultivationNeed && s.level < 6) send(A, { type: 'breakthrough' });
      }
      return s.kills >= 8 && s.inventory.length >= 2 && s.stage >= 5;
    }, 90000, 'auto stage kills>=8 items>=2');
    send(A, { type: 'stage_auto', on: false });
    await sleep(900);
    self = latestSelf(A);
    const playerHits = A.inbox.slice(hitMark).filter(m => m.type === 'hit' && m.from === 'player');
    check('自動闖關推進 stage 並掉落裝備（loot 事件）',
      progressed && self.stage >= 5 && self.inventory.length >= 2 && A.inbox.some(m => m.type === 'loot'),
      `stage=${self.stage} kills=${self.kills} items=${self.inventory.length} level=${self.level}`);
    check('hit 事件含傷害/暴擊/神通/元素，劍克雷 counter 生效',
      playerHits.length > 0 && playerHits.every(m => m.dmg < 1000 && 'crit' in m && 'skill' in m && 'element' in m)
      && playerHits.some(m => m.counter === true) && playerHits.some(m => m.skill),
      `hits=${playerHits.length} skills=${[...new Set(playerHits.map(m => m.skill).filter(Boolean))].join(',')}`);
    check('hit 神通含主修功法神通名與特效色（techSkill/techColor）',
      playerHits.filter(m => m.skill).every(m => m.techSkill && m.techColor)
      && playerHits.some(m => m.techName),
      [...new Set(playerHits.map(m => m.techSkill).filter(Boolean))].join(','));
    check('闖關掉功法碎片（notice 含功法碎片）',
      A.inbox.some(m => m.type === 'notice' && m.text.includes('功法碎片')));
    check('蒼龍坐騎擊殺達標免費解鎖', self.mountUnlocked === true);

    // 掃蕩已通關關卡 + 冷卻防刷
    const stonesBeforeSweep = self.stones;
    send(A, { type: 'sweep' });
    await sleep(500);
    self = latestSelf(A);
    check('sweep 掃蕩給獎勵', self.stones > stonesBeforeSweep, `stones ${stonesBeforeSweep}->${self.stones}`);
    const stonesAfterSweep = self.stones;
    send(A, { type: 'sweep' });
    await sleep(500);
    check('sweep 冷卻中不可重複刷',
      latestSelf(A).stones === stonesAfterSweep
      && A.inbox.some(m => m.type === 'notice' && m.text.includes('掃蕩冷卻')));

    // 裝備分解/穿戴/一鍵穿戴/強化；假裝備 id 拒絕
    const unequipped = latestSelf(A).inventory.find(i => !i.equipped);
    if (unequipped) {
      const st = latestSelf(A).stones;
      send(A, { type: 'decompose', itemId: unequipped.id });
      await sleep(500);
      self = latestSelf(A);
      check('decompose 分解未穿戴裝備換靈石',
        !self.inventory.some(i => i.id === unequipped.id) && self.stones > st,
        `stones ${st}->${self.stones}`);
    } else {
      check('decompose 分解未穿戴裝備換靈石', false, '無未穿戴裝備可分解');
    }
    send(A, { type: 'equip', itemId: 99999999 });
    await sleep(400);
    check('假裝備 id 被伺服器拒絕', A.inbox.some(m => m.type === 'notice' && m.text.includes('裝備不存在')));
    const itemToEquip = latestSelf(A).inventory[0];
    send(A, { type: 'equip', itemId: itemToEquip.id });
    await sleep(500);
    self = latestSelf(A);
    check('equip 穿戴裝備', self.inventory.find(i => i.id === itemToEquip.id)?.equipped === true);
    const powerBeforeAuto = self.power;
    send(A, { type: 'auto_equip' });
    await sleep(500);
    self = latestSelf(A);
    check('auto_equip 一鍵穿戴每部位最強',
      self.inventory.some(i => i.equipped) && self.power >= powerBeforeAuto, `power=${self.power}`);
    const equippedItem = self.inventory.find(i => i.equipped);
    const stonesBeforeEnh = self.stones, enhBefore = equippedItem.enhance;
    send(A, { type: 'enhance', itemId: equippedItem.id });
    await sleep(500);
    self = latestSelf(A);
    check('enhance 強化花靈石等級+1',
      self.inventory.find(i => i.id === equippedItem.id)?.enhance === enhBefore + 1 && self.stones < stonesBeforeEnh,
      `stones ${stonesBeforeEnh}->${self.stones}`);

    // 每日任務/懸賞/成就領取
    self = latestSelf(A);
    check('每日/懸賞進度達標（daily 物件）', self.daily.kills >= self.daily.killGoal && self.daily.bountyDone === true,
      `dailyKills=${self.daily.kills}`);
    let st = self.stones;
    send(A, { type: 'daily_claim' });
    await sleep(500);
    self = latestSelf(A);
    check('daily_claim 每日擊殺獎勵', self.daily.claimed && self.stones === st + 80, `stones ${st}->${self.stones}`);
    st = self.stones;
    const pillsBeforeBounty = self.pills;
    send(A, { type: 'bounty_claim' });
    await sleep(500);
    self = latestSelf(A);
    check('bounty_claim 懸賞獎勵', self.daily.bountyClaimed && self.stones === st + 120 && self.pills === pillsBeforeBounty + 1);
    const ach = self.achievements.find(a => a.id === 'kill1');
    st = self.stones;
    send(A, { type: 'achievement_claim', id: 'kill1' });
    await sleep(500);
    self = latestSelf(A);
    check('achievement_claim 成就獎勵',
      !!ach && self.achievements.find(a => a.id === 'kill1').claimed && self.stones === st + ach.reward,
      `reward=${ach && ach.reward}`);
    send(A, { type: 'achievement_claim', id: 'kill1' });
    await sleep(400);
    check('achievement_claim 不可重複領', latestSelf(A).stones === self.stones);

    // 坐騎餵養
    st = latestSelf(A).stones;
    const feedCost = latestSelf(A).mountFeedCost;
    send(A, { type: 'mount_feed' });
    await sleep(500);
    self = latestSelf(A);
    check('mount_feed 花靈石升坐騎等級', self.mountLevel === 1 && self.stones === st - feedCost,
      `mountLevel=${self.mountLevel} stones ${st}->${self.stones}`);

    // ---- 功法：宗門兌換碎片 -> 合成 -> 輔修/主修切換 -> 升級（假數值忽略） ----
    let techGuard = 0;
    while (techGuard++ < 14) {
      const t = latestSelf(A).techniques.list.find(x => x.id === 'thunder_fan');
      if (t.learned || t.canSynthesize) break;
      if (latestSelf(A).sect.contribution < 10) send(A, { type: 'sect_donate' });
      else send(A, { type: 'sect_exchange', item: 'shard', techId: 'thunder_fan' });
      await sleep(420);
    }
    self = latestSelf(A);
    const thunderFan = self.techniques.list.find(x => x.id === 'thunder_fan');
    check('宗門貢獻兌換指定功法碎片集滿',
      thunderFan.learned || thunderFan.canSynthesize,
      `shards=${thunderFan.shards}/${thunderFan.shardsNeed} contribution=${self.sect.contribution}`);
    send(A, { type: 'tech_synthesize', techId: 'sword_xian', shards: 999, level: 9 });
    await sleep(450);
    check('tech_synthesize 碎片不足被拒（假 shards 忽略）',
      !latestSelf(A).techniques.list.find(x => x.id === 'sword_xian').learned
      && A.inbox.some(m => m.type === 'notice' && m.text.includes('碎片不足')));
    send(A, { type: 'tech_synthesize', techId: 'thunder_fan', shards: 999, level: 9 });
    await sleep(500);
    self = latestSelf(A);
    check('tech_synthesize 合成解鎖一重（假 level 忽略）',
      self.techniques.list.find(x => x.id === 'thunder_fan').level === 1
      && A.inbox.some(m => m.type === 'technique' && m.action === 'synthesize'));
    send(A, { type: 'tech_equip', techId: 'sword_xian', role: 'main' });
    await sleep(450);
    check('tech_equip 未習得功法被拒、主修不變',
      latestSelf(A).techniques.main === 'sword_fan');
    const powerBeforeSub = latestSelf(A).power, atkBeforeSub = latestSelf(A).atk;
    send(A, { type: 'tech_equip', techId: 'thunder_fan', role: 'sub' });
    await sleep(500);
    self = latestSelf(A);
    check('tech_equip 輔修裝備加成生效（atk/戰力上升）',
      self.techniques.subs.includes('thunder_fan') && self.power > powerBeforeSub && self.atk >= atkBeforeSub,
      `power ${powerBeforeSub}->${self.power} atk ${atkBeforeSub}->${self.atk}`);
    send(A, { type: 'tech_equip', techId: 'thunder_fan', role: 'main' });
    await sleep(500);
    self = latestSelf(A);
    check('tech_equip 主修切換決定流派與特效色',
      self.techniques.main === 'thunder_fan' && self.school === 'thunder'
      && self.mainTech.color === '#c084fc' && !self.techniques.subs.includes('thunder_fan'));
    send(A, { type: 'set_school', school: 'sword' });
    await sleep(500);
    self = latestSelf(A);
    check('set_school 切回已學劍系（主修自動切換）',
      self.school === 'sword' && self.techniques.main === 'sword_fan');
    send(A, { type: 'tech_equip', techId: 'thunder_fan', role: 'sub' });
    await sleep(450);
    send(A, { type: 'tech_equip', techId: 'thunder_fan', role: 'none' });
    await sleep(500);
    check('tech_equip 卸下輔修', !latestSelf(A).techniques.subs.includes('thunder_fan'));
    // 升級主修：先把 thunder_fan 掛輔修確保戰力比較穩定，再升 sword_fan
    send(A, { type: 'tech_equip', techId: 'thunder_fan', role: 'sub' });
    await sleep(450);
    self = latestSelf(A);
    const swordFan = self.techniques.list.find(x => x.id === 'sword_fan');
    const expectCost = swordFan.shards >= swordFan.upgradeShards
      ? swordFan.upgradeStonesWithShards : swordFan.upgradeStones;
    const stonesBeforeTechUp = self.stones, powerBeforeTechUp = self.power, atkBeforeTechUp = self.atk;
    send(A, { type: 'tech_upgrade', techId: 'sword_fan', level: 99, stones: 999999, atk: 999999 });
    await sleep(550);
    self = latestSelf(A);
    check('tech_upgrade 升二重扣靈石、atk/戰力上升（假數值忽略）',
      self.techniques.list.find(x => x.id === 'sword_fan').level === 2
      && self.stones === stonesBeforeTechUp - expectCost
      && self.atk > atkBeforeTechUp && self.power > powerBeforeTechUp,
      `stones ${stonesBeforeTechUp}->${self.stones} cost=${expectCost} atk ${atkBeforeTechUp}->${self.atk} power ${powerBeforeTechUp}->${self.power}`);

    // 世界妖王攻擊排行 + 假傷害忽略
    await sleep(1100); // 確保 state 已更新
    const bossBefore = latestState(A).worldBoss;
    st = latestSelf(A).stones;
    send(A, { type: 'boss_attack', dmg: 999999, stones: 999999 });
    await sleep(700);
    const bossAfter = latestState(A).worldBoss;
    const myRank = bossAfter.ranking.find(x => x.name === nameA);
    check('boss_attack 傷害由伺服器判定並進排行（假 999999 被忽略）',
      bossAfter.hp < bossBefore.hp && bossAfter.hp > bossAfter.maxHp - 1000
      && !!myRank && myRank.dmg < 1000 && latestSelf(A).stones === st,
      `bossHp ${bossBefore.hp}->${bossAfter.hp} myDmg=${myRank && myRank.dmg}`);

    // 全服聊天
    send(A, { type: 'chat', text: '道友你好，一起組隊打妖王嗎？' });
    await sleep(500);
    check('全服聊天同步到 B', B.inbox.some(m => m.type === 'chat' && m.text.includes('一起組隊')));

    // 排行榜（含 stage 榜）
    send(A, { type: 'leaderboard' });
    await sleep(500);
    const lb = [...A.inbox].reverse().find(m => m.type === 'leaderboard')?.leaderboard;
    check('排行榜含等級/戰力/擊殺/關卡且有自己',
      !!lb && lb.level.length >= 1 && lb.power.some(x => x.name === nameA)
      && lb.kills.length >= 1 && lb.stage.some(x => x.name === nameA && x.stage >= 5));

    // 組隊：建立/加入/準備/開始/結算
    send(A, { type: 'team_create', dungeon: 'boss' });
    await sleep(500);
    let teamMsg = latestTeam(A);
    const code = teamMsg?.team?.code;
    check('team_create 產生 4 位房間碼', !!code && code.length === 4 && latestSelf(A).teamCode === code, `code=${code}`);
    send(B, { type: 'team_join', code });
    await sleep(500);
    teamMsg = latestTeam(A);
    check('team_join 用房間碼加入（2 位真人）',
      teamMsg.team.members.length === 2 && teamMsg.team.members.every(m => !m.isAI));
    send(B, { type: 'team_ready' });
    await sleep(500);
    teamMsg = latestTeam(A);
    check('team_ready 準備狀態同步', teamMsg.team.members.find(m => m.name === nameB)?.ready === true);
    const clearsBeforeA = latestSelf(A).dungeonClears, clearsBeforeB = latestSelf(B).dungeonClears;
    const resultMarkA = A.inbox.length, resultMarkB = B.inbox.length;
    send(A, { type: 'team_start' });
    const teamDone = await waitFor(() =>
      A.inbox.slice(resultMarkA).some(m => m.type === 'team_result')
      && B.inbox.slice(resultMarkB).some(m => m.type === 'team_result'), 40000, 'team_result');
    const resultA = A.inbox.slice(resultMarkA).find(m => m.type === 'team_result');
    const teamBattles = A.inbox.slice(resultMarkA).filter(m => m.type === 'team_battle');
    check('組隊副本 3 波戰鬥廣播（team_battle）',
      teamBattles.length >= 3 && teamBattles.some(m => m.wave === 3)
      && teamBattles.every(m => m.enemy && m.members.length >= 2),
      `battles=${teamBattles.length} waves=${[...new Set(teamBattles.map(m => m.wave))].join(',')}`);
    check('team_battle hits 事件含每位隊員傷害/暴擊/元素（3D 動畫同步）',
      teamBattles.every(m => Array.isArray(m.hits) && m.hits.length >= 1
        && m.hits.every(h => h.name && h.dmg > 0 && typeof h.crit === 'boolean' && h.element)),
      teamBattles[0] ? JSON.stringify(teamBattles[0].hits) : 'no battle');
    check('組隊副本結算：排行/MVP/獎勵含功法碎片/dungeonClears+1',
      teamDone && !!resultA && resultA.dungeonName === '妖王討伐'
      && Array.isArray(resultA.rewards.shards) && resultA.rewards.shards.length === 1
      && resultA.ranking.filter(x => x.mvp).length === 1 && resultA.rewards.stones > 0
      && latestSelf(A).dungeonClears === clearsBeforeA + 1
      && latestSelf(B).dungeonClears === clearsBeforeB + 1,
      resultA ? `ranking=${resultA.ranking.map(x => x.name + ':' + x.dmg).join(',')}` : 'no result');

    // 單人開打 AI 補位標示
    send(B, { type: 'team_leave' });
    await sleep(500);
    check('team_leave 離隊', latestTeam(B)?.team === null && latestSelf(B).teamCode === null);
    send(B, { type: 'team_create', dungeon: 'mist' });
    await sleep(500);
    const soloMark = B.inbox.length;
    send(B, { type: 'team_start' });
    const aiFilled = await waitFor(() => {
      const t = latestTeam(B)?.team;
      return t && t.started && t.members.length === 3 && t.members.filter(m => m.isAI).length === 2;
    }, 5000, 'AI fill');
    const soloTeam = latestTeam(B)?.team;
    check('單人開打 AI 道友補位至 3 人且明確標示 isAI',
      aiFilled && soloTeam.members.filter(m => m.isAI).every(m => m.name.startsWith('AI道友')),
      soloTeam ? soloTeam.members.map(m => m.name).join(',') : 'no team');
    const soloDone = await waitFor(() =>
      B.inbox.slice(soloMark).some(m => m.type === 'team_result'), 40000, 'solo team_result');
    const soloResult = B.inbox.slice(soloMark).find(m => m.type === 'team_result');
    check('單人+AI 霧隱秘境結算含 AI 排行',
      soloDone && !!soloResult && soloResult.dungeonName === '霧隱秘境'
      && soloResult.ranking.some(x => x.isAI));
    send(B, { type: 'team_leave' });
    send(A, { type: 'team_leave' });
    await sleep(500);

    // 靜態資產路徑穿越防護
    const trav = await fetch(base + '/assets/%2e%2e%2fserver.js');
    const missing = await fetch(base + '/assets/no-such-asset-xyz.png');
    check('GET /assets 防路徑穿越且不存在檔案回 404', trav.status === 404 && missing.status === 404,
      `traversal=${trav.status} missing=${missing.status}`);

    const homeHtml = await (await fetch(base + '/')).text();
    check('首頁含 v0.6 真 3D 空戰引擎與功法頁籤（Three.js/buildHero3D/page-tech/tech_synthesize）',
      homeHtml.includes('battleCanvas') && homeHtml.includes('teamCanvas')
      && homeHtml.includes('v0.6-threejs-procedural-3d') && homeHtml.includes('buildHero3D')
      && homeHtml.includes('buildBeast3D') && homeHtml.includes('three.min.js')
      && homeHtml.includes('BattleFX') && homeHtml.includes('fxOverlay')
      && homeHtml.includes('page-tech') && homeHtml.includes('tech_synthesize')
      && homeHtml.includes('renderTech') && homeHtml.includes('ACESFilmicToneMapping'),
      `bytes=${homeHtml.length}`);
    check('首頁含 3D 載入失敗降級提示（不白屏、其他系統仍可用）',
      homeHtml.includes('3D 空戰引擎載入失敗') && homeHtml.includes('仍可正常使用')
      && homeHtml.includes('prefers-reduced-motion'));

    // 離線收益：斷線後改暫存 DB last_seen 為 2 小時前，重連領取且不可重複
    const stonesBeforeOffline = latestSelf(A).stones;
    A.ws.close();
    await sleep(900);
    let dbUpdated = false;
    for (let i = 0; i < 15 && !dbUpdated; i++) {
      try {
        const tdb = new DatabaseSync(DB);
        tdb.prepare('UPDATE characters SET last_seen=? WHERE name=?').run(Date.now() - 2 * 3600 * 1000, nameA);
        tdb.close();
        dbUpdated = true;
      } catch { await sleep(300); }
    }
    check('測試前置：暫存 DB last_seen 改為 2 小時前', dbUpdated);
    const A2 = await connect(t1);
    send(A2, { type: 'stage_auto', on: false });
    await sleep(500);
    const offline = A2.welcome.you.offline;
    check('重連產生離線收益待領（約 2 小時）',
      !!offline && offline.seconds >= 7000 && offline.cultivation > 0 && offline.stones > 0,
      offline ? JSON.stringify(offline) : 'offline=null');
    const stonesBeforeClaim = latestSelf(A2).stones;
    send(A2, { type: 'claim_offline' });
    await sleep(600);
    let self2 = latestSelf(A2);
    check('claim_offline 入帳且待領清除',
      self2.offline === null && self2.stones === stonesBeforeClaim + offline.stones,
      `stones ${stonesBeforeClaim}->${self2.stones} (beforeOffline=${stonesBeforeOffline})`);
    send(A2, { type: 'claim_offline' });
    await sleep(600);
    check('claim_offline 不可重複領', latestSelf(A2).stones === self2.stones);

    // GM stats 版本
    const stats = await (await fetch(base + '/api/stats')).json();
    check('GM 數據：線上/帳號/角色/版本 0.6.0',
      stats.online === 2 && stats.accounts === 2 && stats.characters === 2 && stats.version === '0.6.0',
      JSON.stringify({ online: stats.online, version: stats.version }));

    // 重啟保存
    self2 = latestSelf(A2);
    const snapshot = { stones: self2.stones, items: self2.inventory.length, level: self2.level,
      stage: self2.stage, clears: self2.dungeonClears, mountLevel: self2.mountLevel,
      caveLevel: self2.caveLevel, sect: self2.sect?.name, school: self2.school,
      mainTech: self2.techniques.main,
      mainTechLevel: self2.techniques.list.find(t => t.id === self2.techniques.main)?.level,
      learnedTechs: self2.techniques.list.filter(t => t.learned).length };
    A2.ws.close(); B.ws.close();
    await sleep(400);
    server.kill('SIGTERM'); await sleep(600);

    server = await startServer();
    const relogin = await api('/api/login', { username: u1, password: 'secret1' });
    check('重啟後帳號可登入', !!relogin.data.token);
    const A3 = await connect(relogin.data.token);
    const you3 = A3.welcome.you;
    check('重啟後角色/裝備/境界/關卡/副本/坐騎/洞府/宗門/功法保留',
      you3.stones === snapshot.stones && you3.inventory.length === snapshot.items
      && you3.level === snapshot.level && you3.stage === snapshot.stage
      && you3.dungeonClears === snapshot.clears && you3.mountLevel === snapshot.mountLevel
      && you3.caveLevel === snapshot.caveLevel && you3.sect?.name === snapshot.sect
      && you3.school === snapshot.school && you3.techniques.main === snapshot.mainTech
      && you3.techniques.list.find(t => t.id === snapshot.mainTech)?.level === snapshot.mainTechLevel
      && you3.techniques.list.filter(t => t.learned).length === snapshot.learnedTechs,
      JSON.stringify(snapshot));
    A3.ws.close();

    // 舊帳號遷移：v0.5 舊 schema DB（無 techniques 表、無 main_tech 欄）-> 補入門功法主修
    const OLD_DB = path.join(os.tmpdir(), 'qingming-e2e-old-' + Date.now() + '.db');
    const oldDb = new DatabaseSync(OLD_DB);
    oldDb.exec(`CREATE TABLE accounts(id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL,
      pass_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE characters(id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER UNIQUE NOT NULL, name TEXT UNIQUE NOT NULL, class TEXT NOT NULL,
      level INTEGER NOT NULL DEFAULT 1, exp INTEGER NOT NULL DEFAULT 0,
      stones INTEGER NOT NULL DEFAULT 100, kills INTEGER NOT NULL DEFAULT 0,
      x REAL NOT NULL DEFAULT 600, y REAL NOT NULL DEFAULT 450,
      school TEXT NOT NULL DEFAULT 'sword', created_at INTEGER NOT NULL);`);
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = salt + ':' + crypto.scryptSync('oldpass1', salt, 64).toString('hex');
    const oldAcc = oldDb.prepare('INSERT INTO accounts(username,pass_hash,created_at) VALUES(?,?,?)')
      .run('oldtimer' + suffix, hash, Date.now());
    oldDb.prepare('INSERT INTO characters(account_id,name,class,level,exp,stones,kills,school,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(oldAcc.lastInsertRowid, '舊版道友' + suffix.slice(-3), 'pill', 7, 350, 500, 20, 'fire', Date.now());
    oldDb.close();
    const oldServer = await startServer(PORT + 1, OLD_DB);
    try {
      const oldLogin = await fetch(`http://127.0.0.1:${PORT + 1}/api/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'oldtimer' + suffix, password: 'oldpass1' }) })
        .then(r => r.json());
      const OLD = await connect(oldLogin.token, PORT + 1);
      send(OLD, { type: 'stage_auto', on: false });
      await sleep(400);
      const oldYou = OLD.welcome.you;
      check('舊帳號遷移：補凡階入門功法已學並主修、流派一致、舊進度保留',
        oldYou.mainTech.id === 'fire_fan' && oldYou.techniques.main === 'fire_fan'
        && oldYou.techniques.list.find(t => t.id === 'fire_fan').learned
        && oldYou.school === 'fire' && oldYou.level === 7 && oldYou.stones === 500
        && oldYou.techniques.list.length === 15,
        `main=${oldYou.mainTech.name} level=${oldYou.level} realm=${oldYou.realmName}`);
      OLD.ws.close();
    } finally {
      oldServer.kill('SIGTERM');
      await sleep(300);
      for (const suf of ['', '-wal', '-shm', '-journal']) {
        try { fs.unlinkSync(OLD_DB + suf); } catch {}
      }
    }
  } finally {
    server.kill('SIGTERM');
    await sleep(300);
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try { fs.unlinkSync(DB + suffix); } catch {}
    }
  }
  console.log(`\n${passes} PASS, ${failures} FAIL, 耗時 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log(failures === 0 ? 'ALL TESTS PASSED' : `${failures} TEST(S) FAILED`);
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error('E2E error:', e); process.exit(1); });
