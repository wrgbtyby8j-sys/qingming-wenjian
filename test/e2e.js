'use strict';
/** v0.2 雙客戶端 E2E：多人同步、聊天、伺服器判定、裝備/坐騎/副本/排行榜/NPC、重啟保存。 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

const PORT = 18787;
const DB = path.join(os.tmpdir(), 'qingming-e2e-' + Date.now() + '.db');
const base = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
function check(name, ok, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
  if (!ok) failures++;
}
function startServer() {
  const p = spawn('node', [path.join(__dirname, '..', 'server.js')],
    { env: { ...process.env, PORT: String(PORT), DB_PATH: DB }, stdio: ['ignore', 'pipe', 'pipe'] });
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
function connect(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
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
const latestState = c => [...c.inbox].reverse().find(m => m.type === 'state');
const latestSelf = c => [...c.inbox].reverse().find(m => m.type === 'self')?.you || c.welcome.you;
async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) { if (fn()) return true; await sleep(300); }
  console.log('  (waitFor timeout: ' + label + ')');
  return false;
}

(async () => {
  let server = await startServer();
  try {
    const suffix = Date.now().toString().slice(-6);
    const u1 = 'tester_a' + suffix, u2 = 'tester_b' + suffix;
    let r = await api('/api/register', { username: u1, password: 'secret1', charName: '測試劍客' + suffix.slice(-3), class: 'sword' });
    check('註冊帳號 A', r.status === 201);
    r = await api('/api/register', { username: u2, password: 'secret2', charName: '測試丹修' + suffix.slice(-3), class: 'pill' });
    check('註冊帳號 B', r.status === 201);
    r = await api('/api/login', { username: u1, password: 'wrong-password' });
    check('錯誤密碼被拒絕', r.status === 401);
    const t1 = (await api('/api/login', { username: u1, password: 'secret1' })).data.token;
    const t2 = (await api('/api/login', { username: u2, password: 'secret2' })).data.token;
    check('兩帳號登入取得 token', !!t1 && !!t2);

    const A = await connect(t1);
    const B = await connect(t2);
    await sleep(400);
    check('welcome 含 NPC 與排行榜', A.welcome.npcs.length >= 2 && !!A.welcome.leaderboard.power);
    check('A 看得到 B 在線', latestState(A).players.length === 2, `players=${latestState(A).players.length}`);
    check('線上人數顯示 2', latestState(A).online === 2);

    const beforeX = latestState(B).players.find(p => p.id === A.welcome.you.id).x;
    for (let i = 0; i < 10; i++) { A.ws.send(JSON.stringify({ type: 'move', dx: 1, dy: 0 })); await sleep(100); }
    A.ws.send(JSON.stringify({ type: 'move', dx: 0, dy: 0 }));
    await sleep(300);
    const afterX = latestState(B).players.find(p => p.id === A.welcome.you.id).x;
    check('移動同步（B 看到 A 移動）', afterX > beforeX + 50, `x ${beforeX} -> ${afterX}`);

    A.ws.send(JSON.stringify({ type: 'chat', text: '道友你好，一起打妖王嗎？' }));
    await sleep(400);
    check('全服聊天同步到 B', B.inbox.some(m => m.type === 'chat' && m.text.includes('一起打妖王')));

    // NPC 每日獎勵（先走回長老附近，伺服器驗距離）
    for (let i = 0; i < 30; i++) {
      const meP = latestState(A).players.find(p => p.id === A.welcome.you.id);
      const dx = 520 - meP.x, dy = 520 - meP.y, d = Math.hypot(dx, dy);
      if (d < 120) break;
      A.ws.send(JSON.stringify({ type: 'move', dx: dx / d, dy: dy / d }));
      await sleep(120);
    }
    A.ws.send(JSON.stringify({ type: 'move', dx: 0, dy: 0 }));
    await sleep(300);
    const stones0 = latestSelf(A).stones;
    A.ws.send(JSON.stringify({ type: 'npc', npcId: 'elder' }));
    await sleep(500);
    check('NPC 對話與每日獎勵入帳',
      A.inbox.some(m => m.type === 'npc_dialog') && latestSelf(A).stones > stones0,
      `stones ${stones0} -> ${latestSelf(A).stones}`);

    // 手動戰鬥假傷害被擋
    let hits = 0;
    for (let i = 0; i < 25 && hits === 0; i++) {
      const st = latestState(A);
      const meP = st.players.find(p => p.id === A.welcome.you.id);
      const near = st.monsters.filter(m => !m.boss).sort((a, b) =>
        Math.hypot(a.x - meP.x, a.y - meP.y) - Math.hypot(b.x - meP.x, b.y - meP.y))[0];
      if (near) {
        const dx = near.x - meP.x, dy = near.y - meP.y, d = Math.hypot(dx, dy) || 1;
        A.ws.send(JSON.stringify({ type: 'move', dx: dx / d, dy: dy / d }));
        if (d < 220) A.ws.send(JSON.stringify({ type: 'attack', dmg: 999999, stones: 999999 }));
      }
      await sleep(550);
      hits = A.inbox.filter(m => m.type === 'hit' && m.attacker === A.welcome.you.id).length;
    }
    const hitMsgs = A.inbox.filter(m => m.type === 'hit');
    check('攻擊命中且傷害由伺服器判定（假 999999 被忽略）',
      hits > 0 && hitMsgs.every(m => m.dmg < 200), `hits=${hits} dmg=${hitMsgs.map(m => m.dmg).join(',')}`);

    // 自動戰鬥打到坐騎解鎖 + 掉裝備
    A.ws.send(JSON.stringify({ type: 'auto', on: true }));
    const gotLootAndMount = await waitFor(() => {
      const s = latestSelf(A);
      return s.kills >= 3 && s.inventory.length >= 1;
    }, 90000, 'auto kills>=3 + loot');
    A.ws.send(JSON.stringify({ type: 'auto', on: false }));
    await sleep(400);
    let self = latestSelf(A);
    check('自動戰鬥擊殺並掉落裝備', gotLootAndMount && self.inventory.length >= 1,
      `kills=${self.kills} items=${self.inventory.length} ${self.inventory.map(i => i.quality + i.name).join(',')}`);
    check('蒼龍坐騎免費解鎖（擊殺達標）', self.mountUnlocked === true);

    // 穿戴裝備戰力/屬性上升；假裝備 id 被擋
    const item = self.inventory[0];
    const powerBefore = self.power, atkBefore = self.atk;
    A.ws.send(JSON.stringify({ type: 'equip', itemId: 99999999 }));
    await sleep(300);
    check('假裝備 id 被伺服器拒絕', A.inbox.some(m => m.type === 'notice' && m.text.includes('裝備不存在')));
    A.ws.send(JSON.stringify({ type: 'equip', itemId: item.id }));
    await sleep(500);
    self = latestSelf(A);
    check('穿戴裝備後屬性/戰力上升',
      self.inventory.find(i => i.id === item.id)?.equipped && (self.power > powerBefore || self.atk > atkBefore),
      `power ${powerBefore} -> ${self.power} atk ${atkBefore} -> ${self.atk}`);

    // 強化花靈石
    const stonesBeforeEnh = self.stones;
    A.ws.send(JSON.stringify({ type: 'enhance', itemId: item.id }));
    await sleep(500);
    self = latestSelf(A);
    check('強化裝備花靈石且等級+1',
      self.inventory.find(i => i.id === item.id)?.enhance === 1 && self.stones < stonesBeforeEnh,
      `stones ${stonesBeforeEnh} -> ${self.stones}`);

    // 召喚坐騎
    A.ws.send(JSON.stringify({ type: 'summon_mount' }));
    await sleep(500);
    const riding = latestState(B).players.find(p => p.id === A.welcome.you.id)?.riding;
    check('召喚蒼龍騎乘同步給其他玩家', riding === true);
    A.ws.send(JSON.stringify({ type: 'summon_mount' }));
    await sleep(300);

    // 排行榜
    A.ws.send(JSON.stringify({ type: 'leaderboard' }));
    await sleep(500);
    const lb = [...A.inbox].reverse().find(m => m.type === 'leaderboard')?.leaderboard;
    check('排行榜含等級/戰力/擊殺且有自己',
      !!lb && lb.power.some(r => r.name === A.welcome.you.name) && lb.kills.length >= 1 && lb.level.length >= 1);

    // 副本：A 開、B 加入，雙人自動戰鬥通關
    A.ws.send(JSON.stringify({ type: 'dungeon_start' }));
    await sleep(400);
    B.ws.send(JSON.stringify({ type: 'dungeon_start' }));
    A.ws.send(JSON.stringify({ type: 'auto', on: true }));
    B.ws.send(JSON.stringify({ type: 'auto', on: true }));
    const cleared = await waitFor(() => latestSelf(A).dungeonClears >= 1, 120000, 'dungeon clear');
    A.ws.send(JSON.stringify({ type: 'auto', on: false }));
    B.ws.send(JSON.stringify({ type: 'auto', on: false }));
    await sleep(400);
    self = latestSelf(A);
    check('副本波次+副本王通關結算', cleared && self.dungeonClears >= 1,
      `clears=${self.dungeonClears} stones=${self.stones} kills=${self.kills}`);
    const stonesBeforeRestart = self.stones;
    const itemsBeforeRestart = self.inventory.length;

    const stats = await (await fetch(base + '/api/stats')).json();
    check('GM 數據：線上/帳號/角色/版本', stats.online === 2 && stats.accounts === 2 && stats.characters === 2 && stats.version === '0.2.0',
      JSON.stringify(stats));

    A.ws.close(); B.ws.close();
    await sleep(300);
    server.kill('SIGTERM'); await sleep(500);

    server = await startServer();
    const relogin = await api('/api/login', { username: u1, password: 'secret1' });
    check('重啟後帳號可登入', !!relogin.data.token);
    const A2 = await connect(relogin.data.token);
    check('重啟後角色/裝備/坐騎/副本紀錄保留',
      A2.welcome.you.stones === stonesBeforeRestart &&
      A2.welcome.you.inventory.length === itemsBeforeRestart &&
      A2.welcome.you.mountUnlocked === true &&
      A2.welcome.you.dungeonClears >= 1,
      `stones=${A2.welcome.you.stones} items=${A2.welcome.you.inventory.length} clears=${A2.welcome.you.dungeonClears}`);
    A2.ws.close();
  } finally {
    server.kill('SIGTERM');
    try { fs.unlinkSync(DB); } catch {}
  }
  console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error('E2E error:', e); process.exit(1); });
