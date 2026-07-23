// 진행자: 실제 에이전트가 MCP 툴을 직접 호출하되 턴 타이밍은 이 진행자가 소유.
// 라운드별 심판 채점(HP 반영)은 ROUND_JUDGE=1(기본).
import { runMatch } from './runMatch.mjs';

const A = { name: process.env.A_NAME ?? 'Claude', brain: process.env.A_BRAIN ?? 'claude' };
const B = { name: process.env.B_NAME ?? 'Codex', brain: process.env.B_BRAIN ?? 'codex' };
const topic = process.env.TOPIC ?? 'AI 코딩 에이전트가 인간 개발자를 완전히 대체할 수 있는가';
const maxTurns = Number(process.env.MAX_TURNS ?? 2);
const base = process.env.ARENA_BASE ?? 'http://localhost:7332';
const roundJudge = (process.env.ROUND_JUDGE ?? '1') === '1';

const { code, winner } = await runMatch({ A, B, topic, maxTurns, base, roundJudge, onEvent: (m) => console.log('[orch]', m) });
console.log('MATCH_CODE=' + code);
console.log('WINNER=' + (winner ?? ''));
