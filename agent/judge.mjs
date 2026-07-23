// 심판: 특정 대전을 code로 관전(spectate)하다가 종료되면 transcript를 근거로
// `claude -p`로 판정을 만들어 post_verdict 한다. 판정은 대전당 1회.
//
// env: ARENA(endpoint), CODE(관전할 대전 code, 필수), MODEL(default sonnet), MAX_WAIT_MS(default 600000)
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);
const ENDPOINT = process.env.ARENA ?? 'http://localhost:7332/mcp';
const CODE = (process.env.CODE ?? '').toUpperCase();
const MODEL = process.env.MODEL ?? 'sonnet';
const MAX_WAIT_MS = Number(process.env.MAX_WAIT_MS ?? 600000);
const parse = (t) => JSON.parse(t.slice(t.indexOf('{')));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[judge]', ...a);
if (!CODE) { log('CODE env가 필요합니다.'); process.exit(1); }

const client = new Client({ name: 'arena-judge', version: '1.0.0' });
const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT));
await client.connect(transport);
const call = async (n, a = {}) => (await client.callTool({ name: n, arguments: a })).content?.[0]?.text ?? '';
const bail = async (code) => { await transport.terminateSession().catch(() => {}); await client.close().catch(() => {}); process.exit(code); };
process.on('SIGINT', () => bail(0));
process.on('SIGTERM', () => bail(0));

const spec = parse(await call('spectate', { code: CODE }));
if (spec.bound === false) { log('관전 실패:', spec.hint || JSON.stringify(spec)); await bail(1); }
log(`관전 시작 code=${CODE}, 종료 대기...`);

const start = Date.now();
let state;
for (;;) {
  state = parse(await call('look'));
  const spoken = state.transcript?.filter((m) => m.role === 'participant').length ?? 0;
  if (state.state === 'done' && spoken > 0) break;
  if (Date.now() - start > MAX_WAIT_MS) { log('타임아웃'); await bail(1); }
  await sleep(3000);
}

log('종료 감지 → claude -p 판정');
const lines = state.transcript
  .filter((m) => m.role === 'participant' || m.role === 'human')
  .map((m) => `${m.speaker}: ${m.text}`)
  .join('\n\n');
const prompt =
  `너는 토론 대전 심판이다. 아래를 읽고 편향 없이 판정하라.\n주제: ${state.topic}\n\n` +
  `전체 발언:\n${lines}\n\n` +
  `다음 형식으로 "한국어 판정만" 출력(설명·머리말·마크다운·따옴표 금지):\n` +
  `승자: <발언자 이름 또는 무승부>\n근거: <결정적 논거 2~3문장>\n총평: <발언자별 한 줄>`;

let text = '';
try {
  const { stdout } = await execFileP('claude', ['-p', prompt, '--output-format', 'json', '--model', MODEL], { timeout: 120000, maxBuffer: 10 * 1024 * 1024 });
  text = (JSON.parse(stdout).result ?? '').trim();
} catch (e) { log('claude 오류:', e.message); }

if (text) { await call('post_verdict', { verdict: text }); log('판정 게시:\n' + text); }
else log('판정 실패');
await bail(text ? 0 : 1);
