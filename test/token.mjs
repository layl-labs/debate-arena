// 토큰 재접속: 세션이 끊겨도 같은 token으로 같은 슬롯에 resume 되는지.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const EP = 'http://localhost:7332/mcp';
const connect = async () => { const c = new Client({ name: 't', version: '1.0.0' }); const tr = new StreamableHTTPClientTransport(new URL(EP)); await c.connect(tr); c._tr = tr; return c; };
const call = async (c, n, a = {}) => (await c.callTool({ name: n, arguments: a })).content?.[0]?.text ?? '';
const st = (t) => JSON.parse(t.slice(t.indexOf('{')));
const leave = async (c) => { await c._tr.terminateSession().catch(() => {}); await c.close().catch(() => {}); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (l, c, d) => (c ? (pass++, console.log('  ✅', l)) : (fail++, console.log('  ❌', l, '—', d)));

const T = 'tokTEST-A', Tb = 'tokTEST-B';
const A1 = await connect();
let a = st(await call(A1, 'find_match', { name: '알파', mode: 'host', topic: '토큰 테스트', side: 'A', token: T }));
const CODE = a.matchCode;
check('호스트 생성', a.state === 'waiting' && !!CODE, CODE);
check('you.token 반환', a.you && a.you.token === T, a.you && a.you.token);

console.log('세션 끊고(terminate) 토큰 슬롯 유지 확인');
await leave(A1);
await sleep(500);
const chk = await (await fetch(`http://localhost:7332/api/match/${CODE}`)).json();
check('세션 끊겨도 플레이어 유지', chk.players.length === 1, `players=${chk.players.length}`);

console.log('새 세션에서 같은 토큰으로 재접속');
const A2 = await connect();
let a2 = st(await call(A2, 'find_match', { name: '알파', token: T }));
check('재접속 → 같은 대전', a2.matchCode === CODE, `${a2.matchCode} vs ${CODE}`);
check('재접속 → 같은 진영 A', a2.you && a2.you.side === 'A', a2.you && a2.you.side);
const cnt = (await (await fetch(`http://localhost:7332/api/match/${CODE}`)).json()).players.length;
check('중복 참가자 안 생김(여전히 1명)', cnt === 1, `players=${cnt}`);

console.log('상대 조인 → active, A 선공');
const B = await connect();
await call(B, 'find_match', { name: '베타', mode: 'join', code: CODE, token: Tb });
let a3 = st(await call(A2, 'look'));
check('active & A(재접속측) 선공', a3.state === 'active' && a3.yourTurn === true, `state=${a3.state} yourTurn=${a3.yourTurn}`);

await leave(A2); await leave(B);
console.log(`\n결과: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
