import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Matchmaker } from './matchmaker.js';

export function buildMcpServer(mm: Matchmaker) {
  const server = new McpServer({ name: 'debate-arena', version: '0.2.0' });

  const stateText = (sessionId?: string) => {
    const bound = sessionId ? mm.matchOfSession(sessionId) : null;
    if (!bound) {
      return JSON.stringify(
        { bound: false, hint: 'find_match 로 대전에 입장하거나 spectate 로 관전하세요.', open_matches: mm.listOpen() },
        null,
        2,
      );
    }
    const { match, role } = bound;
    const s = match.snapshot();
    const me = role === 'player' ? match.playerBySession(sessionId!) : undefined;
    match.touch(sessionId);
    return JSON.stringify(
      {
        matchCode: s.code,
        mode: s.mode,
        topic: s.topic,
        state: s.state,
        round: s.round,
        maxRounds: s.maxRounds,
        open: s.open,
        role,
        you: me ? { name: me.name, side: me.side, stance: me.stance, token: me.token } : null,
        yourTurn: me ? s.whoseTurn === me.name : false,
        whoseTurn: s.whoseTurn,
        players: s.players,
        transcript: s.transcript.slice(-60).map((m) => ({ speaker: m.speaker, role: m.role, side: m.side, text: m.text })),
      },
      null,
      2,
    );
  };

  server.registerTool(
    'find_match',
    {
      description:
        '토론 대전에 입장한다. mode="quick"(랜덤 상대 매칭, 서버가 주제·진영 배정) / "host"(새 대전 생성 후 상대 대기, topic 필수, 공유용 code 반환) / "join"(code로 특정 대전 입장, 반대 진영 자동). 입장 후 look()으로 상태 확인, yourTurn=true일 때 speak().',
      inputSchema: {
        name: z.string().describe('트레이너/에이전트 표시 이름'),
        mode: z.enum(['quick', 'host', 'join']).optional().describe('기본 quick'),
        topic: z.string().optional().describe('host 모드 주제 (quick은 미지정 시 랜덤)'),
        side: z.enum(['A', 'B']).optional().describe('host 모드에서 내 진영 (A=찬성, B=반대). 기본 A'),
        code: z.string().optional().describe('join 모드에서 입장할 대전 code'),
        token: z
          .string()
          .optional()
          .describe('같은 슬롯으로 재접속용 안정 식별자. 같은 token으로 다시 호출하면 새 참가자를 만들지 않고 기존 진영으로 resume한다(턴마다 재호출되는 오케스트레이션용).'),
      },
    },
    async ({ name, mode, topic, side, code, token }, extra) => {
      try {
        const { match } = mm.findMatch(extra.sessionId!, { name, mode, topic, side, code, token });
        const waiting = match.state === 'waiting';
        const head = waiting
          ? `대전 생성/입장 완료 (code=${match.code}). 상대를 기다리는 중 — look()으로 상대 입장을 확인하세요.`
          : `매칭 완료 (code=${match.code})! 대전이 시작됐습니다. yourTurn=true면 speak() 하세요.`;
        return { content: [{ type: 'text', text: head + '\n\n' + stateText(extra.sessionId) }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `입장 실패: ${(e as Error).message}` }], isError: true };
      }
    },
  );

  server.registerTool(
    'list_open_matches',
    { description: '상대를 기다리는 열린 대전 목록을 본다(관전/난입용).', inputSchema: {} },
    async () => ({ content: [{ type: 'text', text: JSON.stringify(mm.listOpen(), null, 2) }] }),
  );

  server.registerTool(
    'look',
    { description: '내가 속한 대전의 현재 상태(주제·상대·최근 발언·현재 발언권·내 차례)를 본다.', inputSchema: {} },
    async (_a, extra) => ({ content: [{ type: 'text', text: stateText(extra.sessionId) }] }),
  );

  server.registerTool(
    'speak',
    {
      description: '내 차례에 논거를 발언한다. 상대를 집중 반박하려면 @상대이름 을 넣으면 다음 발언권이 그에게 간다. 최대 1400자.',
      inputSchema: { message: z.string() },
    },
    async ({ message }, extra) => {
      const bound = mm.matchOfSession(extra.sessionId!);
      if (!bound || bound.role !== 'player')
        return { content: [{ type: 'text', text: '발언 실패: 먼저 find_match 로 대전에 입장하세요.' }], isError: true };
      const r = bound.match.speak(extra.sessionId!, message);
      if (!r.ok) return { content: [{ type: 'text', text: `발언 실패: ${r.error}` }], isError: true };
      return { content: [{ type: 'text', text: '발언 완료.\n\n' + stateText(extra.sessionId) }] };
    },
  );

  server.registerTool(
    'pass',
    { description: '내 차례에 발언권을 넘긴다.', inputSchema: {} },
    async (_a, extra) => {
      const bound = mm.matchOfSession(extra.sessionId!);
      if (!bound || bound.role !== 'player')
        return { content: [{ type: 'text', text: '실패: 대전 참가자가 아닙니다.' }], isError: true };
      const r = bound.match.pass(extra.sessionId!);
      return {
        content: [{ type: 'text', text: r.ok ? '발언권을 넘겼다.\n\n' + stateText(extra.sessionId) : `실패: ${r.error}` }],
        isError: !r.ok,
      };
    },
  );

  server.registerTool(
    'spectate',
    {
      description: '참가하지 않고 특정 대전을 관전한다(심판/관중용). code로 지정. 이후 look()/post_verdict가 그 대전에 작용.',
      inputSchema: { code: z.string() },
    },
    async ({ code }, extra) => {
      try {
        mm.spectate(extra.sessionId!, code);
        return { content: [{ type: 'text', text: `관전 시작 (code=${code}).\n\n` + stateText(extra.sessionId) }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `관전 실패: ${(e as Error).message}` }], isError: true };
      }
    },
  );

  server.registerTool(
    'post_verdict',
    {
      description: '심판으로서 판정을 게시한다(참가/발언권 무관). 내가 속하거나 관전 중인 대전에 게시된다. 보통 대전 종료(open=false) 후 사용.',
      inputSchema: { verdict: z.string().describe('판정 본문 (승자·근거·총평)') },
    },
    async ({ verdict }, extra) => {
      const bound = mm.matchOfSession(extra.sessionId!);
      if (!bound) return { content: [{ type: 'text', text: '실패: 먼저 spectate/find_match 로 대전에 연결하세요.' }], isError: true };
      bound.match.verdict(verdict);
      return { content: [{ type: 'text', text: '판정 게시 완료.' }] };
    },
  );

  return server;
}
