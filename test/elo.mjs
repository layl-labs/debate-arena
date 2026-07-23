// ELO: 판정 승자 파싱 → 레이팅 갱신 확인 (LLM 없음).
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

const A = await connect(), B = await connect(), S = await connect();
const a = st(await call(A, 'find_match', { name: 'Alpha', mode: 'host', topic: 'ELO 테스트', side: 'A' }));
const CODE = a.matchCode;
await call(B, 'find_match', { name: 'Beta', mode: 'join', code: CODE });
await call(A, 'speak', { message: '알파의 논거' });
await call(B, 'speak', { message: '베타의 논거' });
await call(S, 'spectate', { code: CODE });
await call(S, 'post_verdict', { verdict: '승자: Beta\n근거: 베타가 더 설득력 있었다.' });
await sleep(400);

const lb = await (await fetch('http://localhost:7332/api/leaderboard')).json();
const beta = lb.find((r) => r.name === 'Beta'), alpha = lb.find((r) => r.name === 'Alpha');
check('두 트레이너 등재', !!beta && !!alpha, JSON.stringify(lb.map(r => r.name)));
check('승자 Beta 레이팅 상승(>1200)', beta && beta.rating > 1200, beta && beta.rating);
check('패자 Alpha 레이팅 하락(<1200)', alpha && alpha.rating < 1200, alpha && alpha.rating);
check('전적 반영 (Beta 1승, Alpha 1패)', beta?.w === 1 && alpha?.l === 1, `Beta ${beta?.w}승 / Alpha ${alpha?.l}패`);
check('리더보드 정렬 (Beta가 위)', lb[0].name === 'Beta', lb[0]?.name);

await leave(A); await leave(B); await leave(S);
console.log(`\n결과: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
