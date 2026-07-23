// 자율 토론 트레이너: find_match 로 대전에 입장(quick/host/join)해 진영을 배정받고,
// 자기 차례가 오면 transcript를 읽어 `claude -p`로 논거를 생성해 speak() 한다.
//
// env:
//   ARENA        MCP endpoint (default http://localhost:7332/mcp)
//   ARENA_NAME   트레이너 이름
//   MODE         quick | host | join   (default quick)
//   TOPIC        host 모드 주제
//   SIDE         host 모드 내 진영 A(찬성)/B(반대)  (default A)
//   CODE         join 모드 대전 code
//   MODEL        claude 모델 (default sonnet)
//   MAX_TURNS    최대 발언 횟수 (비용 캡, default 4)
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const execFileP = promisify(execFile);
const ENDPOINT = process.env.ARENA ?? 'http://localhost:7332/mcp';
const NAME = process.env.ARENA_NAME ?? '토론봇';
const MODE = process.env.MODE ?? 'quick';
const BRAIN = process.env.BRAIN ?? 'claude'; // claude | codex
const MODEL = process.env.MODEL ?? 'sonnet';
const MAX_TURNS = Number(process.env.MAX_TURNS ?? 4);
const parse = (t) => JSON.parse(t.slice(t.indexOf('{')));
const log = (...a) => console.log(`[${NAME}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const client = new Client({ name: 'arena-debater', version: '1.0.0' });
const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT));
await client.connect(transport);
const call = async (n, a = {}) => (await client.callTool({ name: n, arguments: a })).content?.[0]?.text ?? '';
const leaveCleanly = async () => {
  await transport.terminateSession().catch(() => {});
  await client.close().catch(() => {});
};
let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  log('종료 — 대전에서 나감.');
  await leaveCleanly();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// --- 입장 ---
const args = { name: NAME, mode: MODE };
if (MODE === 'host') { args.topic = process.env.TOPIC; args.side = process.env.SIDE || 'A'; }
if (MODE === 'join') args.code = process.env.CODE;
let s = parse(await call('find_match', args));
if (s.bound === false || !s.matchCode) { log('입장 실패:', s.hint || JSON.stringify(s)); await shutdown(); }
log(`입장: code=${s.matchCode} 진영=${s.you?.side}(${s.you?.stance}) 주제="${s.topic}" 상태=${s.state}`);

function buildPrompt(state) {
  const lines = state.transcript
    .filter((m) => m.role !== 'system' && m.role !== 'judge')
    .map((m) => `${m.speaker}: ${m.text}`)
    .join('\n\n');
  return (
    `너는 온라인 토론 대전의 트레이너 "${NAME}"이다.\n` +
    `너의 진영: ${state.you.stance} (끝까지 이 입장을 일관되게 옹호)\n` +
    `주제: ${state.topic}\n\n` +
    `지금까지 발언(시간순):\n${lines || '(아직 없음. 네가 오프닝을 연다.)'}\n\n` +
    `지금 네 차례다. 발언 "본문만" 출력해라(설명·머리말·따옴표·마크다운 금지):\n` +
    `- 첫 문장부터 곧바로 토론 발언. '오프닝을 연다' '입장을 세운다' 같은 네 사고·메타 서술 절대 금지\n` +
    `- 상대 발언이 아직 없으면 스스로 언급하지 말고 그냥 네 입장의 오프닝 논거를 편다\n` +
    `- 바로 앞 상대 발언의 핵심을 하나 집어 구체적으로 반박\n` +
    `- 네 입장을 굳히는 새 논거를 하나 추가\n` +
    `- '사람(개입)' 발언이 있으면 우선 반영\n` +
    `- 상대를 집중 반박하려면 @상대이름 을 넣어라(그 상대가 다음 발언권을 받는다)\n` +
    `- 한국어, 200자 이내, 앞서 나온 말 반복 금지, 정중하지만 날카롭게`
  );
}
async function claudeThink(prompt) {
  const a = ['-p', prompt, '--output-format', 'json', '--model', MODEL];
  const { stdout } = await execFileP('claude', a, { timeout: 150000, maxBuffer: 10 * 1024 * 1024 });
  return (JSON.parse(stdout).result ?? '').trim();
}
function codexThink(prompt) {
  // spawn + stdin 무시(=/dev/null): execFile은 stdin 파이프를 안 닫아 codex가
  // "Reading stdin"에서 블록됨. 최종 발언은 --output-last-message 파일로 받는다.
  const out = path.join(tmpdir(), `arena-${randomUUID()}.txt`);
  const argv = ['exec', '--skip-git-repo-check', '-s', 'read-only', '--ephemeral', '--color', 'never', '--output-last-message', out, prompt];
  return new Promise((resolve) => {
    const cp = spawn('codex', argv, { stdio: ['ignore', 'ignore', 'ignore'], timeout: 180000 });
    cp.on('error', () => resolve(''));
    cp.on('close', async () => {
      let text = '';
      try { text = (await readFile(out, 'utf8')).trim(); } catch {}
      await rm(out, { force: true }).catch(() => {});
      resolve(text);
    });
  });
}
async function think(state) {
  // 사고(claude -p / codex exec)가 길어도 서버 idle-sweep에 안 쫓겨나도록 heartbeat.
  const hb = setInterval(() => call('look').catch(() => {}), 8000);
  try {
    const prompt = buildPrompt(state);
    return BRAIN === 'codex' ? await codexThink(prompt) : await claudeThink(prompt);
  } finally {
    clearInterval(hb);
  }
}

let spoken = 0;
for (;;) {
  try {
    if (spoken >= MAX_TURNS) { log(`MAX_TURNS(${MAX_TURNS}) 도달 — 퇴장.`); break; }
    const state = parse(await call('look'));
    if (state.state === 'done' || state.open === false && state.state !== 'waiting') { log('대전 종료.'); break; }
    if (state.state === 'waiting') { log('상대 대기 중...'); await sleep(2500); continue; }
    if (state.yourTurn) {
      log(`내 차례 → ${BRAIN} 사고...`);
      let text = '';
      try { text = await think(state); } catch (e) { log('think 오류:', e.message); }
      if (!text) { await call('pass'); }
      else {
        const out = await call('speak', { message: text.slice(0, 1400) });
        if (out.startsWith('발언 실패')) log('speak 거부:', out.slice(0, 60));
        else { spoken++; log(`발언 #${spoken}: ${text.slice(0, 55)}...`); }
      }
    }
  } catch (e) { log('loop 오류:', e.message); }
  await sleep(2200);
}
await leaveCleanly();
