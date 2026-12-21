'use strict';
/** 雙客戶端 E2E：證明真多人同步、聊天、伺服器判定戰鬥、重啟後資料還在。 */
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
    check('A 看得到 B 在線', latestState(A).players.length === 2, `players=${latestState(A).players.length}`);
    check('B 看得到 A 在線', latestState(B).players.length === 2);
    check('線上人數顯示 2', latestState(A).online === 2);

    // 移動同步：A 往右走，B 應看到 A 座標變大
    const beforeX = latestState(B).players.find(p => p.id === A.welcome.you.id).x;
    for (let i = 0; i < 10; i++) { A.ws.send(JSON.stringify({ type: 'move', dx: 1, dy: 0 })); await sleep(100); }
    A.ws.send(JSON.stringify({ type: 'move', dx: 0, dy: 0 }));
    await sleep(300);
    const afterX = latestState(B).players.find(p => p.id === A.welcome.you.id).x;
    check('移動同步（B 看到 A 移動）', afterX > beforeX + 50, `x ${beforeX} -> ${afterX}`);

    // 聊天同步
    A.ws.send(JSON.stringify({ type: 'chat', text: '道友你好，一起打妖王嗎？' }));
    await sleep(400);
    check('全服聊天同步到 B', B.inbox.some(m => m.type === 'chat' && m.text.includes('一起打妖王')));

    // 戰鬥伺服器判定：A 走回中央附近連續攻擊，直到命中（傷害由伺服器算，前端沒送數值）
    let hits = 0, killed = false;
    for (let i = 0; i < 40 && !killed; i++) {
      const st = latestState(A);
      const meP = st.players.find(p => p.id === A.welcome.you.id);
      const near = st.monsters.filter(m => !m.boss).sort((a, b) =>
        Math.hypot(a.x - meP.x, a.y - meP.y) - Math.hypot(b.x - meP.x, b.y - meP.y))[0];
      if (near) {
        const dx = near.x - meP.x, dy = near.y - meP.y, d = Math.hypot(dx, dy) || 1;
        A.ws.send(JSON.stringify({ type: 'move', dx: dx / d, dy: dy / d }));
        if (d < 200) A.ws.send(JSON.stringify({ type: 'attack', dmg: 999999 })); // 假造傷害應被忽略
      }
      await sleep(600);
      hits = A.inbox.filter(m => m.type === 'hit' && m.attacker === A.welcome.you.id).length;
      killed = A.inbox.some(m => m.type === 'monster_dead');
    }
    A.ws.send(JSON.stringify({ type: 'move', dx: 0, dy: 0 }));
    const hitMsgs = A.inbox.filter(m => m.type === 'hit');
    check('攻擊命中且傷害由伺服器判定（非前端假造 999999）',
      hits > 0 && hitMsgs.every(m => m.dmg < 200), `hits=${hits} dmg=${hitMsgs.map(m => m.dmg).join(',')}`);
    check('擊殺妖獸並由伺服器發獎', killed);
    await sleep(300);
    const selfAfter = [...A.inbox].reverse().find(m => m.type === 'self');
    check('獎勵入帳（靈石/擊殺數增加）', !!selfAfter && selfAfter.you.kills >= 1 && selfAfter.you.stones > 100,
      selfAfter ? `stones=${selfAfter.you.stones} kills=${selfAfter.you.kills}` : 'no self msg');
    const stonesBeforeRestart = selfAfter ? selfAfter.you.stones : null;

    const stats = await (await fetch(base + '/api/stats')).json();
    check('GM 數據：線上/帳號/角色', stats.online === 2 && stats.accounts === 2 && stats.characters === 2,
      JSON.stringify(stats));

    A.ws.close(); B.ws.close();
    await sleep(300);
    server.kill('SIGTERM'); await sleep(500);

    // 重啟：帳號與角色（含靈石）還在
    server = await startServer();
    const relogin = await api('/api/login', { username: u1, password: 'secret1' });
    check('重啟後帳號可登入', !!relogin.data.token);
    const A2 = await connect(relogin.data.token);
    check('重啟後角色資料保留', A2.welcome.you.stones === stonesBeforeRestart && A2.welcome.you.kills >= 1,
      `stones=${A2.welcome.you.stones} kills=${A2.welcome.you.kills}`);
    A2.ws.close();
  } finally {
    server.kill('SIGTERM');
    try { fs.unlinkSync(DB); } catch {}
  }
  console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error('E2E error:', e); process.exit(1); });
