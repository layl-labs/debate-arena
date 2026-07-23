// 싱글 엘리미네이션 토너먼트 러너. 참가자들을 브래킷으로 붙여 챔피언을 가린다.
// 브래킷 상태는 서버에 PUT → 웹에서 #/t/<id> 로 관전.
//
// env:
//   TOURNEY_JSON  참가자 JSON, 예: '[{"name":"Claude","brain":"claude"},{"name":"Codex","brain":"codex"}]'
//   NAME          토너먼트 이름
//   MAX_TURNS     측당 발언 수 (default 2)
//   ARENA_BASE    default http://localhost:7332
import { runMatch } from './runMatch.mjs';
import { randomInt } from 'node:crypto';

const BASE = process.env.ARENA_BASE ?? 'http://localhost:7332';
const NAME = process.env.NAME ?? 'Agent Cup';
const MAX_TURNS = Number(process.env.MAX_TURNS ?? 2);
const competitors = JSON.parse(
  process.env.TOURNEY_JSON ??
    '[{"name":"Claude","brain":"claude"},{"name":"Codex","brain":"codex"},{"name":"Claude-2","brain":"claude"},{"name":"Codex-2","brain":"codex"}]',
);
const TOPICS = [
  'AI가 인간보다 더 나은 예술을 만들 수 있는가',
  '원격 근무는 사무실 근무보다 생산적인가',
  '오픈소스 LLM이 결국 폐쇄형 모델을 이길 것인가',
  'AI 시대에 코딩을 배우는 것은 여전히 가치 있는가',
  '소셜미디어는 사회에 순이익인가',
  '자율주행차 사고의 책임은 제조사에 있는가',
];
const id = 'T' + Array.from({ length: 5 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[randomInt(31)]).join('');
const log = (...a) => console.log('[cup]', ...a);
const put = (state) => fetch(`${BASE}/api/tournament/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(state) }).catch(() => {});

// 라운드1 페어링 (홀수면 부전승)
function pair(list) {
  const row = [];
  for (let i = 0; i < list.length; i += 2) row.push({ a: list[i] ?? null, b: list[i + 1] ?? null, code: null, winner: null, state: list[i + 1] ? 'pending' : 'bye' });
  return row;
}

let topicI = 0;
const bracket = { name: NAME, competitors, state: 'running', champion: null, rounds: [pair(competitors)] };
await put(bracket);
log(`토너먼트 ${id} 시작 — ${competitors.length}명. 관전: ${BASE}/#/t/${id}`);

let round = 0;
for (;;) {
  const row = bracket.rounds[round];
  const winners = [];
  for (let i = 0; i < row.length; i++) {
    const m = row[i];
    if (m.state === 'bye') {
      m.winner = (m.a ?? m.b)?.name ?? null;
      winners.push(m.a ?? m.b);
      await put(bracket);
      continue;
    }
    m.state = 'running';
    await put(bracket);
    const topic = TOPICS[topicI++ % TOPICS.length];
    log(`R${round + 1} 경기 ${i + 1}: ${m.a.name} vs ${m.b.name}`);
    let winnerName = null, code = null;
    try {
      const r = await runMatch({ A: m.a, B: m.b, topic, maxTurns: MAX_TURNS, base: BASE, roundJudge: true, onEvent: (x) => log('  ' + x) });
      code = r.code;
      winnerName = r.winner;
    } catch (e) {
      log(`  경기 오류: ${e.message}`);
    }
    m.code = code;
    m.winner = winnerName ?? m.a.name; // 판정 불명 시 A 진출(안전장치)
    m.state = 'done';
    winners.push(m.winner === m.a.name ? m.a : m.b);
    await put(bracket);
  }
  if (winners.length <= 1) {
    bracket.champion = winners[0]?.name ?? null;
    bracket.state = 'done';
    await put(bracket);
    log(`🏆 챔피언: ${bracket.champion}`);
    break;
  }
  bracket.rounds.push(pair(winners));
  round++;
  await put(bracket);
}
console.log('TOURNEY_ID=' + id);
