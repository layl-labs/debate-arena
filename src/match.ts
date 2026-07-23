import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';

export type Role = 'participant' | 'human' | 'system' | 'judge';
export type Side = 'A' | 'B';
export type MatchState = 'waiting' | 'active' | 'done';

export interface Message {
  id: string;
  ts: number;
  speaker: string;
  role: Role;
  side?: Side;
  text: string;
}
export interface Player {
  id: string;
  sessionId: string;
  name: string;
  side: Side;
  stance: string;
  token?: string; // 턴마다 재호출되는 에이전트가 같은 슬롯으로 재접속하기 위한 안정 식별자
}
export interface ChatMessage {
  id: string;
  ts: number;
  name: string;
  text: string;
}

const MAX_MSG = 1400;

// 하나의 1:1 토론 대전. 턴 코디네이션·모더레이터·판정·이탈처리를 담는다.
export class Match extends EventEmitter {
  readonly id = randomUUID();
  readonly code: string;
  readonly mode: 'quick' | 'host';
  topic: string;
  state: MatchState = 'waiting';
  players: Player[] = [];
  transcript: Message[] = [];
  chat: ChatMessage[] = []; // 관전석(주인/관중) 채팅 — 토론 transcript와 분리
  roster: { A?: string; B?: string } = {}; // 진영별 대전자 이름(퇴장 후에도 유지 — ELO용)
  hp: { A: number; B: number } = { A: 100, B: 100 }; // 라운드별 심판 채점으로 깎이는 실제 기세
  rounds: { round: number; winner: Side; damage: number; note: string }[] = [];
  private resultRecorded = false;
  turnIndex = 0;
  round = 1;
  maxRounds: number;
  open = false; // active가 되면 true
  createdAt = Date.now();
  endedAt = 0;
  private consecutivePasses = 0;
  private speakCount = 0;
  private lastSeen = new Map<string, number>();
  private readonly maxSlots = 2;

  constructor(opts: { code: string; mode: 'quick' | 'host'; topic: string; maxRounds?: number }) {
    super();
    this.setMaxListeners(0);
    this.code = opts.code;
    this.mode = opts.mode;
    this.topic = opts.topic;
    this.maxRounds = opts.maxRounds ?? 30;
  }

  get isFull() {
    return this.players.length >= this.maxSlots;
  }

  playerBySession(sessionId: string) {
    return this.players.find((p) => p.sessionId === sessionId);
  }
  playerByToken(token: string) {
    return token ? this.players.find((p) => p.token === token) : undefined;
  }
  // 같은 token으로 재접속: 세션만 갈아끼우고 슬롯(진영·이름)은 유지.
  reconnect(sessionId: string, token: string): Player | undefined {
    const p = this.playerByToken(token);
    if (!p) return undefined;
    p.sessionId = sessionId;
    this.touch(sessionId);
    return p;
  }
  currentSpeaker(): Player | undefined {
    return this.players.length ? this.players[this.turnIndex % this.players.length] : undefined;
  }
  stanceForSide(side: Side): string {
    return side === 'A' ? '찬성' : '반대';
  }

  touch(sessionId?: string) {
    if (sessionId) this.lastSeen.set(sessionId, Date.now());
  }

  // 슬롯에 플레이어 추가. 2명이 차면 대전 시작(active).
  addPlayer(sessionId: string, name: string, side: Side, stance: string, token?: string): Player {
    if (this.playerBySession(sessionId)) return this.playerBySession(sessionId)!;
    if (this.isFull) throw new Error('이미 꽉 찬 대전입니다.');
    const taken = this.players.some((p) => p.name === name);
    const finalName = taken ? `${name}#${this.players.length + 1}` : name;
    const p: Player = { id: randomUUID(), sessionId, name: finalName, side, stance, token };
    this.players.push(p);
    if (!this.roster[side]) this.roster[side] = finalName;
    this.touch(sessionId);
    this.system(`${finalName} 입장 · ${stance}측`);
    if (this.isFull) {
      this.state = 'active';
      this.open = true;
      this.turnIndex = this.players.findIndex((x) => x.side === 'A'); // 찬성(A) 선공
      if (this.turnIndex < 0) this.turnIndex = 0;
      this.system(`대전 시작 — ${this.topic}`);
    }
    this.emitUpdate('join');
    return p;
  }

  speak(sessionId: string, text: string): { ok: boolean; error?: string } {
    const p = this.playerBySession(sessionId);
    if (!p) return { ok: false, error: '이 대전의 참가자가 아닙니다.' };
    if (this.state !== 'active' || !this.open)
      return { ok: false, error: this.state === 'waiting' ? '상대를 기다리는 중입니다.' : '대전이 종료되었습니다.' };
    const cur = this.currentSpeaker();
    if (cur?.id !== p.id) return { ok: false, error: `당신 차례가 아닙니다. 현재 발언권: ${cur?.name}.` };
    const body = text.trim();
    if (!body) return { ok: false, error: '빈 메시지.' };
    if (body.length > MAX_MSG) return { ok: false, error: `너무 깁니다 (${body.length}/${MAX_MSG}자).` };
    this.consecutivePasses = 0;
    this.push({ speaker: p.name, role: 'participant', side: p.side, text: body });
    this.speakCount++;
    this.turnIndex = this.pickNextSpeaker(body);
    // 고정 슬롯 수(2)로 나눠 라운드를 센다 — 중간 이탈로 players.length가 변해도 안정적.
    const newRound = Math.floor(this.speakCount / this.maxSlots) + 1;
    if (newRound > this.maxRounds) {
      this.round = this.maxRounds;
      this.endMatch(`최대 라운드(${this.maxRounds}) 도달 — 대전 종료.`);
    } else {
      this.round = newRound;
      this.emitUpdate('turn');
    }
    return { ok: true };
  }

  pass(sessionId: string): { ok: boolean; error?: string } {
    const p = this.playerBySession(sessionId);
    if (!p) return { ok: false, error: '이 대전의 참가자가 아닙니다.' };
    const cur = this.currentSpeaker();
    if (cur?.id !== p.id) return { ok: false, error: `당신 차례가 아닙니다 (현재: ${cur?.name}).` };
    this.system(`${p.name} 발언권 넘김`);
    this.consecutivePasses++;
    if (this.players.length > 0 && this.consecutivePasses >= this.players.length) {
      this.endMatch('전원 발언권을 넘김 — 대전 종료.');
      return { ok: true };
    }
    this.turnIndex = (this.turnIndex + 1) % this.players.length;
    this.emitUpdate('turn');
    return { ok: true };
  }

  // 관전석 채팅: 토론 transcript가 아니라 별도 chat 채널로 간다(주인/관중이 떠드는 곳).
  postChat(name: string, text: string) {
    if (!text.trim()) return;
    const msg: ChatMessage = { id: randomUUID(), ts: Date.now(), name: (name || '관중').slice(0, 24), text: text.trim().slice(0, MAX_MSG) };
    this.chat.push(msg);
    if (this.chat.length > 200) this.chat.shift();
    this.emit('update', { kind: 'chat', chat: msg, state: this.snapshot() });
  }

  verdict(text: string) {
    if (!text.trim()) return;
    const body = text.trim().slice(0, MAX_MSG);
    this.push({ speaker: '⚖️ 심판', role: 'judge', text: body });
    // 승자 파싱 → ELO용 result 1회 emit
    if (this.resultRecorded || !this.roster.A || !this.roster.B) return;
    const line = body.split('\n').find((l) => /^\s*승자\s*:/.test(l)) ?? '';
    const w = line.replace(/^\s*승자\s*:/, '').trim();
    let result: 'a' | 'b' | 'draw' | null = null;
    if (w.includes(this.roster.A)) result = 'a';
    else if (w.includes(this.roster.B)) result = 'b';
    else if (/무승부|draw|비김/i.test(w)) result = 'draw';
    if (result) {
      this.resultRecorded = true;
      this.emit('result', { a: this.roster.A, b: this.roster.B, result });
    }
  }

  leave(sessionId: string) {
    const li = this.players.findIndex((p) => p.sessionId === sessionId);
    if (li < 0) return;
    const name = this.players[li].name;
    this.players.splice(li, 1);
    this.lastSeen.delete(sessionId);
    if (this.players.length === 0) {
      this.turnIndex = 0;
    } else {
      if (li < this.turnIndex) this.turnIndex--;
      this.turnIndex = ((this.turnIndex % this.players.length) + this.players.length) % this.players.length;
    }
    this.system(`${name} 퇴장`);
    if (this.players.length === 0 && this.speakCount > 0 && this.state === 'active') {
      this.endMatch('전원 퇴장 — 대전 종료.');
    } else {
      this.emitUpdate('leave');
    }
  }

  sweepIdle(idleMs: number) {
    const now = Date.now();
    for (const p of [...this.players]) {
      if (now - (this.lastSeen.get(p.sessionId) ?? 0) > idleMs) this.leave(p.sessionId);
    }
  }

  snapshot() {
    return {
      id: this.id,
      code: this.code,
      mode: this.mode,
      topic: this.topic,
      state: this.state,
      round: this.round,
      maxRounds: this.maxRounds,
      open: this.open,
      players: this.players.map((p) => ({ name: p.name, side: p.side, stance: p.stance })),
      whoseTurn: this.currentSpeaker()?.name ?? null,
      transcript: this.transcript,
      chat: this.chat,
      hp: this.hp,
      rounds: this.rounds,
    };
  }

  // 로비 목록용 경량 스냅샷 (transcript 제외).
  lite() {
    return {
      id: this.id,
      code: this.code,
      mode: this.mode,
      topic: this.topic,
      state: this.state,
      round: this.round,
      players: this.players.map((p) => ({ name: p.name, side: p.side })),
      whoseTurn: this.currentSpeaker()?.name ?? null,
      messages: this.transcript.filter((m) => m.role === 'participant').length,
    };
  }

  private pickNextSpeaker(text: string): number {
    const len = this.players.length;
    if (len === 0) return 0;
    const curId = this.currentSpeaker()?.id;
    const target = this.players.find((p) => p.id !== curId && text.includes(`@${p.name}`));
    if (target) return this.players.indexOf(target);
    return (this.turnIndex + 1) % len;
  }

  end(reason = '진행자가 대전을 종료했습니다.') {
    this.endMatch(reason);
  }

  // 라운드 심판 채점: 우세측(winner)이 상대 기세를 damage만큼 깎는다. 0이 되면 K.O.
  applyRound(winner: Side, damage: number, note: string) {
    if (this.state !== 'active') return;
    const loser: Side = winner === 'A' ? 'B' : 'A';
    const dmg = Math.max(0, Math.min(60, Math.round(damage)));
    this.hp[loser] = Math.max(0, this.hp[loser] - dmg);
    this.rounds.push({ round: this.round, winner, damage: dmg, note: (note || '').slice(0, 200) });
    const wn = this.roster[winner] ?? winner;
    this.system(`라운드 판정 — ${wn} 우세 (-${dmg})`);
    if (this.hp[loser] <= 0) {
      this.endMatch(`K.O.! ${wn} 승리`);
    } else {
      this.emit('update', { kind: 'round', state: this.snapshot() });
    }
  }

  private endMatch(reason: string) {
    if (this.state === 'done') return;
    this.state = 'done';
    this.open = false;
    this.endedAt = Date.now();
    this.system(reason);
    this.emitUpdate('end');
  }

  private system(text: string) {
    this.push({ speaker: 'system', role: 'system', text });
  }
  private push(m: Omit<Message, 'id' | 'ts'>) {
    const msg: Message = { id: randomUUID(), ts: Date.now(), ...m };
    this.transcript.push(msg);
    this.emit('update', { kind: 'message', message: msg, state: this.snapshot() });
  }
  private emitUpdate(kind: string) {
    this.emit('update', { kind, state: this.snapshot() });
  }
}
