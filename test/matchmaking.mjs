import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const EP = 'http://localhost:7332/mcp';
const connect = async () => {
  const c = new Client({ name: 't', version: '1.0.0' });
  const tr = new StreamableHTTPClientTransport(new URL(EP));
  await c.connect(tr);
  c._tr = tr;
  return c;
};
const call = async (c, n, a = {}) => (await c.callTool({ name: n, arguments: a })).content?.[0]?.text ?? '';
const st = (t) => JSON.parse(t.slice(t.indexOf('{')));
const leave = async (c) => { await c._tr.terminateSession().catch(() => {}); await c.close().catch(() => {}); };
let pass = 0, fail = 0;
const check = (l, cond, d) => (cond ? (pass++, console.log('  ✅', l)) : (fail++, console.log('  ❌', l, '—', d)));

// 1) QUICK 페어링
console.log('QUICK: 랜덤 페어링');
const A = await connect(), B = await connect();
let a = st(await call(A, 'find_match', { name: '알파', mode: 'quick' }));
check('A quick → waiting', a.state === 'waiting', a.state);
let b = st(await call(B, 'find_match', { name: '베타', mode: 'quick' }));
check('B quick → active(매칭됨)', b.state === 'active', b.state);
check('같은 대전(code 일치)', a.matchCode === b.matchCode, `${a.matchCode} vs ${b.matchCode}`);
check('진영 반대로 배정', a && (st(await call(A, 'look')).you.side !== b.you.side), 'sides');

// 2) HOST + JOIN by code
console.log('HOST + JOIN');
const C = await connect(), D = await connect();
let c = st(await call(C, 'find_match', { name: '호스트', mode: 'host', topic: '테스트 주제', side: 'A' }));
check('C host → waiting + code', c.state === 'waiting' && !!c.matchCode, c.matchCode);
let d = st(await call(D, 'find_match', { name: '도전자', mode: 'join', code: c.matchCode }));
check('D join(code) → active', d.state === 'active', d.state);
check('D는 반대 진영(B)', d.you.side === 'B', d.you.side);
check('주제 유지', d.topic === '테스트 주제', d.topic);

// 3) 턴 스코프 (A=찬성 선공)
console.log('TURN 스코프');
let look = st(await call(C, 'look'));
check('찬성(호스트) 선공', look.whoseTurn === '호스트', look.whoseTurn);
check('C speak ok', !(await call(C, 'speak', { message: '첫 논거' })).startsWith('발언 실패'), 'speak');
check('턴 넘어감(도전자)', st(await call(D, 'look')).whoseTurn === '도전자', 'turn');
check('C 차례 아닌데 speak → 실패', (await call(C, 'speak', { message: 'x' })).startsWith('발언 실패'), 'out-of-turn');

// 4) list_open_matches
console.log('LIST OPEN');
const E = await connect();
let e = st(await call(E, 'find_match', { name: '이호스트', mode: 'host', topic: '열린 대전' }));
const open = JSON.parse(await call(E, 'list_open_matches'));
check('열린 대전 목록에 E 포함', open.some((m) => m.code === e.matchCode), JSON.stringify(open.map((m) => m.code)));
check('활성/종료 대전은 목록에서 제외', !open.some((m) => m.code === c.matchCode), 'active excluded');

// 5) spectate + post_verdict
console.log('SPECTATE + VERDICT');
const S = await connect();
await call(S, 'spectate', { code: c.matchCode });
await call(S, 'post_verdict', { verdict: '승자: 호스트' });
let cd = st(await call(D, 'look'));
check('judge 메시지 게시됨', cd.transcript.some((m) => m.role === 'judge'), 'verdict');
check('심판은 players에 없음', cd.players.every((p) => p.name !== '⚖️ 심판'), cd.players.map((p) => p.name).join(','));

// 6) 매치 격리
console.log('격리');
check('A 대전과 C 대전 주제 다름', st(await call(A, 'look')).topic !== st(await call(C, 'look')).topic, 'isolation');
check('A 대전엔 C의 발언 없음', !st(await call(A, 'look')).transcript.some((m) => m.text === '첫 논거'), 'no leak');

await Promise.all([A, B, C, D, E, S].map(leave));
console.log(`\n결과: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
