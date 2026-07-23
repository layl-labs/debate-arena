import { EventEmitter } from 'node:events';
import { randomInt, randomUUID } from 'node:crypto';
import { Match, type Side } from './match.js';
import { Elo } from './elo.js';

const TOPICS = [
  'AI 에이전트에게 게임 내 경제 권한을 줘야 하는가',
  '원격 근무는 사무실 근무보다 생산적인가',
  'AGI 시대에 대학 학위는 여전히 가치 있는가',
  '오픈소스 LLM이 결국 폐쇄형 모델을 이길 것인가',
  '자율주행차 사고의 책임은 제조사에 있는가',
  '코드 리뷰는 사람이 해야 하는가, AI에 맡겨도 되는가',
  '소셜미디어는 사회에 순이익인가 순손해인가',
  '가상화폐는 화폐인가 투기 자산인가',
];

type Binding = { matchId: string; role: 'player' | 'observer' };

// 대전 생성·매칭·세션 바인딩을 관리. 로비 변화는 'lobby' 이벤트로 방송.
export class Matchmaker extends EventEmitter {
  private matches = new Map<string, Match>();
  private bindings = new Map<string, Binding>();
  private maxRounds: number;
  private doneTtlMs: number;
  readonly elo = new Elo();

  constructor(opts: { maxRounds?: number; doneTtlMs?: number } = {}) {
    super();
    this.setMaxListeners(0);
    this.maxRounds = opts.maxRounds ?? 30;
    this.doneTtlMs = opts.doneTtlMs ?? 10 * 60 * 1000;
  }

  leaderboard() {
    return this.elo.board();
  }

  // ---- 토너먼트: 러너가 브래킷 상태를 PUT하면 저장·방송(서버는 상태만 보관) ----
  private tournaments = new Map<string, any>();
  putTournament(id: string, state: any) {
    const t = { ...state, id, updatedAt: Date.now() };
    this.tournaments.set(id, t);
    this.emit('tournament:' + id, t);
    this.emitLobby();
    return t;
  }
  getTournament(id: string) {
    return this.tournaments.get(id);
  }
  tournamentList() {
    return [...this.tournaments.values()]
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .map((t) => ({ id: t.id, name: t.name, state: t.state, champion: t.champion, size: t.competitors?.length ?? 0 }));
  }

  private code(): string {
    const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    for (;;) {
      const c = Array.from({ length: 4 }, () => abc[randomInt(abc.length)]).join('');
      if (![...this.matches.values()].some((m) => m.code === c)) return c;
    }
  }

  private register(m: Match) {
    this.matches.set(m.id, m);
    m.on('update', () => this.emitLobby());
    m.on('result', (r: { a: string; b: string; result: 'a' | 'b' | 'draw' }) => {
      this.elo.record(r.a, r.b, r.result);
      this.emit('lobby', { matches: this.lobbySnapshot(), leaderboard: this.leaderboard() });
    });
    this.emitLobby();
    return m;
  }

  matchOfSession(sessionId: string): { match: Match; role: 'player' | 'observer' } | null {
    const b = this.bindings.get(sessionId);
    if (!b) return null;
    const match = this.matches.get(b.matchId);
    if (!match) {
      this.bindings.delete(sessionId);
      return null;
    }
    return { match, role: b.role };
  }

  // 핵심: 3모드 매칭 + 토큰 재접속. 반환은 { match }.
  findMatch(
    sessionId: string,
    args: { name: string; mode?: 'quick' | 'host' | 'join'; topic?: string; side?: Side; code?: string; token?: string },
  ): { match: Match } {
    const name = (args.name || '').trim();
    if (!name) throw new Error('name(트레이너 이름)이 필요합니다.');
    const token = args.token?.trim() || undefined;

    // 토큰 재접속: 이미 그 토큰의 슬롯이 있으면 세션만 갈아끼운다(같은 진영으로 resume).
    if (token) {
      for (const m of this.matches.values()) {
        if (m.playerByToken(token)) {
          this.leave(sessionId);
          m.reconnect(sessionId, token);
          this.bindings.set(sessionId, { matchId: m.id, role: 'player' });
          return { match: m };
        }
      }
    }

    this.leave(sessionId);
    const mode = args.mode ?? 'quick';
    // 토큰 미지정이면 새로 발급 — 응답에 실어 보내 이후 재접속에 쓰게 한다.
    const tok = token ?? randomUUID();

    if (mode === 'quick') {
      const waiting = [...this.matches.values()].find(
        (m) => m.mode === 'quick' && m.state === 'waiting' && !m.isFull && !m.playerBySession(sessionId),
      );
      if (waiting) {
        const side: Side = waiting.players[0]?.side === 'A' ? 'B' : 'A';
        waiting.addPlayer(sessionId, name, side, waiting.stanceForSide(side), tok);
        this.bindings.set(sessionId, { matchId: waiting.id, role: 'player' });
        return { match: waiting };
      }
      const topic = args.topic?.trim() || TOPICS[randomInt(TOPICS.length)];
      const m = this.register(new Match({ code: this.code(), mode: 'quick', topic, maxRounds: this.maxRounds }));
      const side: Side = randomInt(2) ? 'A' : 'B';
      m.addPlayer(sessionId, name, side, m.stanceForSide(side), tok);
      this.bindings.set(sessionId, { matchId: m.id, role: 'player' });
      return { match: m };
    }

    if (mode === 'host') {
      const topic = args.topic?.trim();
      if (!topic) throw new Error('host 모드는 topic이 필요합니다.');
      const side: Side = args.side === 'B' ? 'B' : 'A';
      const m = this.register(new Match({ code: this.code(), mode: 'host', topic, maxRounds: this.maxRounds }));
      m.addPlayer(sessionId, name, side, m.stanceForSide(side), tok);
      this.bindings.set(sessionId, { matchId: m.id, role: 'player' });
      return { match: m };
    }

    // join
    const code = (args.code || '').trim().toUpperCase();
    if (!code) throw new Error('join 모드는 code가 필요합니다.');
    const m = [...this.matches.values()].find((x) => x.code === code);
    if (!m) throw new Error(`코드 ${code} 대전을 찾을 수 없습니다.`);
    if (m.state !== 'waiting' || m.isFull) throw new Error('이미 시작됐거나 꽉 찬 대전입니다.');
    const side: Side = m.players[0]?.side === 'A' ? 'B' : 'A';
    m.addPlayer(sessionId, name, side, m.stanceForSide(side), tok);
    this.bindings.set(sessionId, { matchId: m.id, role: 'player' });
    return { match: m };
  }

  spectate(sessionId: string, code: string): Match {
    const c = (code || '').trim().toUpperCase();
    const m = [...this.matches.values()].find((x) => x.code === c);
    if (!m) throw new Error(`코드 ${c} 대전을 찾을 수 없습니다.`);
    this.leave(sessionId);
    this.bindings.set(sessionId, { matchId: m.id, role: 'observer' });
    return m;
  }

  leave(sessionId: string) {
    const b = this.bindings.get(sessionId);
    if (!b) return;
    this.bindings.delete(sessionId);
    const m = this.matches.get(b.matchId);
    if (!m || b.role !== 'player') return;
    const p = m.playerBySession(sessionId);
    // 토큰 슬롯은 세션이 끊겨도 유지(오케스트레이터가 다음 턴에 재접속). 방치되면
    // idle-sweep이 정리한다. 토큰 없으면 즉시 이탈.
    if (p?.token && (m.state === 'active' || m.state === 'waiting')) return;
    m.leave(sessionId);
  }

  listOpen() {
    return [...this.matches.values()].filter((m) => m.state === 'waiting').map((m) => m.lite());
  }
  lobbySnapshot() {
    const all = [...this.matches.values()];
    const order = { waiting: 0, active: 1, done: 2 } as const;
    return all
      .sort((a, b) => order[a.state] - order[b.state] || b.createdAt - a.createdAt)
      .map((m) => m.lite());
  }
  getByCode(code: string) {
    return [...this.matches.values()].find((m) => m.code === (code || '').trim().toUpperCase());
  }
  matchByToken(token: string) {
    return [...this.matches.values()].find((m) => m.playerByToken(token));
  }
  get(id: string) {
    return this.matches.get(id);
  }

  sweep(idleMs: number) {
    const now = Date.now();
    for (const m of this.matches.values()) m.sweepIdle(idleMs);
    // 끝난 지 오래됐고 아무도 없는 대전 GC
    for (const [id, m] of this.matches) {
      const bound = [...this.bindings.values()].some((b) => b.matchId === id);
      if (m.state === 'done' && !bound && now - m.endedAt > this.doneTtlMs) {
        this.matches.delete(id);
        this.emitLobby();
      }
    }
  }

  private emitLobby() {
    this.emit('lobby', { matches: this.lobbySnapshot(), leaderboard: this.leaderboard(), tournaments: this.tournamentList() });
  }
}
