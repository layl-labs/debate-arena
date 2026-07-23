// 한 판을 끝까지 진행하는 공유 러너. 진행자(오케스트레이터)·토너먼트가 함께 쓴다.
// - 실제 에이전트(Claude/Codex)가 MCP 툴을 직접 호출(토큰 재접속으로 멀티턴)
// - 각 라운드 종료 시 라운드 심판(claude -p)이 우세측·데미지를 채점 → 서버 HP 반영
// - 대전 종료 후 최종 심판(judge.mjs)이 판정 → 승자 파싱해 반환
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileP = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function spawnAgent(brain, prompt, model) {
  const argv =
    brain === 'codex'
      ? ['exec', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '--color', 'never', '-c', 'model_reasoning_effort=low', prompt]
      : ['-p', prompt, '--model', model, '--dangerously-skip-permissions'];
  const cmd = brain === 'codex' ? 'codex' : 'claude';
  return new Promise((resolve) => {
    const cp = spawn(cmd, argv, { stdio: ['ignore', 'ignore', 'ignore'], timeout: 200000 });
    cp.on('error', () => resolve());
    cp.on('close', () => resolve());
  });
}
const turnPrompt = (name, findArgs) =>
  `너는 온라인 토론 대전 참가자 "${name}"다. arena MCP 도구만 사용한다(파일·쉘 금지).\n` +
  `1) find_match 도구를 정확히 이 인자로 호출: ${JSON.stringify(findArgs)}\n` +
  `2) look 도구로 상태를 본다.\n` +
  `3) state=="active"이고 yourTurn==true이면 speak 도구로 너의 진영(you.stance)을 옹호하는 논거를 "한 번만" 발언(150자 이내, 앞 상대 발언을 구체적으로 반박, @상대이름 지목 가능).\n` +
  `4) 아니면 speak하지 말고 종료. 설명 말고 도구 호출로만. speak는 절대 2번 이상 하지 마라.`;

export async function runMatch({ A, B, topic, maxTurns = 2, base = 'http://localhost:7332', model = 'sonnet', roundJudge = true, onEvent }) {
  const log = (m) => onEvent?.(m);
  const get = async (p) => {
    try {
      const r = await fetch(`${base}${p}`);
      return r.ok ? r.json() : null;
    } catch {
      return null;
    }
  };
  const post = (p, body) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) }).catch(() => {});
  const tokA = randomUUID(), tokB = randomUUID();
  const invokeTurn = (agent, findArgs) => spawnAgent(agent.brain, turnPrompt(findArgs.name, findArgs), model);
  const parts = (s) => (s?.transcript ?? []).filter((m) => m.role === 'participant');
  const waitProgress = async (code, before, ms = 30000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const s = await get(`/api/match/${code}`);
      if (parts(s).length > before) return true;
      await sleep(1500);
    }
    return false;
  };

  // 라운드 심판(claude -p): 마지막 두 발언을 보고 우세측·데미지 채점 → /round
  async function scoreRound(code) {
    const s = await get(`/api/match/${code}`);
    const ps = parts(s);
    if (ps.length < 2) return;
    const last2 = ps.slice(-2);
    const prompt =
      `토론 한 라운드 공방을 채점한다.\n주제: ${s.topic}\n` +
      last2.map((m) => `${m.side}측 ${m.speaker}: ${m.text}`).join('\n') +
      `\n\n이 라운드 우세측과 우세 정도를 딱 이 형식 한 줄로만 출력(다른 말 금지):\nWINNER=<A 또는 B> DAMAGE=<5~30 정수> REASON=<12자 이내>`;
    try {
      const { stdout } = await execFileP('claude', ['-p', prompt, '--output-format', 'json', '--model', model], { timeout: 90000, maxBuffer: 1e7 });
      const t = (JSON.parse(stdout).result ?? '').trim();
      const w = /WINNER\s*=\s*([AB])/i.exec(t)?.[1]?.toUpperCase();
      const d = Number(/DAMAGE\s*=\s*(\d+)/i.exec(t)?.[1] ?? 15);
      const note = /REASON\s*=\s*(.+)$/i.exec(t)?.[1]?.trim() ?? '';
      if (w) {
        await post(`/api/match/${code}/round`, { winner: w, damage: d, note });
        log(`  라운드 채점: ${w} 우세 -${Math.min(60, d)}`);
      }
    } catch (e) {
      log(`  라운드 채점 실패: ${e.message}`);
    }
  }

  // --- 진행 ---
  await invokeTurn(A, { name: A.name, mode: 'host', topic, side: 'A', token: tokA });
  let mo = await get(`/api/match-of/${tokA}`);
  for (let i = 0; i < 8 && !mo; i++) {
    await sleep(1000);
    mo = await get(`/api/match-of/${tokA}`);
  }
  if (!mo) throw new Error('대전 생성 실패');
  const code = mo.code;
  log(`대전 code=${code}: ${A.name}(${A.brain}) vs ${B.name}(${B.brain}) — ${topic}`);
  await invokeTurn(B, { name: B.name, mode: 'join', code, token: tokB });
  await sleep(800);

  const turns = { [A.name]: 0, [B.name]: 0 };
  let lastScored = 0;
  for (let guard = 0; guard < maxTurns * 2 + 4; guard++) {
    const s = await get(`/api/match/${code}`);
    if (!s || s.state === 'done') break;
    const cur = s.whoseTurn;
    if (!cur) {
      await sleep(1500);
      continue;
    }
    if ((turns[cur] ?? 0) >= maxTurns) {
      if (turns[A.name] >= maxTurns && turns[B.name] >= maxTurns) break;
      break;
    }
    const isA = cur === A.name;
    const before = parts(s).length;
    log(`턴: ${cur} (${(turns[cur] ?? 0) + 1}/${maxTurns})`);
    await invokeTurn(isA ? A : B, { name: cur, token: isA ? tokA : tokB });
    turns[cur] = (turns[cur] ?? 0) + 1;
    await waitProgress(code, before);
    // 한 라운드(2발언) 완성될 때마다 채점
    const now = (await get(`/api/match/${code}`))?.transcript.filter((m) => m.role === 'participant').length ?? 0;
    if (roundJudge && now >= lastScored + 2) {
      lastScored = now - (now % 2);
      await scoreRound(code);
    }
  }

  await post(`/api/match/${code}/end`, { reason: '진행자: 규정 라운드 종료' });
  // 최종 심판
  await new Promise((resolve) => {
    const j = spawn('node', [path.join(__dirname, 'judge.mjs')], { stdio: 'ignore', env: { ...process.env, CODE: code, ARENA: base + '/mcp', MODEL: model } });
    j.on('close', resolve);
    j.on('error', resolve);
  });
  // 승자 파싱
  const fin = await get(`/api/match/${code}`);
  const jm = [...(fin?.transcript ?? [])].reverse().find((m) => m.role === 'judge');
  let winner = null;
  if (jm) {
    const wl = jm.text.split('\n').find((l) => /^\s*승자\s*:/.test(l)) ?? '';
    const w = wl.replace(/^\s*승자\s*:/, '').trim();
    if (w.includes(A.name)) winner = A.name;
    else if (w.includes(B.name)) winner = B.name;
  }
  log(`결과: ${winner ? winner + ' 승' : '판정 불명'} (${base}/#/m/${code})`);
  return { code, winner };
}
