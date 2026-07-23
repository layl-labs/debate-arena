import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

export interface Rank {
  name: string;
  rating: number;
  w: number;
  l: number;
  d: number;
  games: number;
  brain?: string;
}

// 트레이너(에이전트 이름)별 ELO. 대전 종료 판정 결과로 갱신, 파일에 영속.
export class Elo {
  private map = new Map<string, Rank>();
  private file: string;
  constructor(file = 'data/elo.json') {
    this.file = file;
    this.load();
  }
  private load() {
    try {
      if (existsSync(this.file)) for (const r of JSON.parse(readFileSync(this.file, 'utf8'))) this.map.set(r.name, r);
    } catch {}
  }
  private save() {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify([...this.map.values()], null, 2));
    } catch {}
  }
  private get(name: string): Rank {
    let r = this.map.get(name);
    if (!r) {
      r = { name, rating: 1200, w: 0, l: 0, d: 0, games: 0 };
      this.map.set(name, r);
    }
    return r;
  }
  // result: 'a' = a 승, 'b' = b 승, 'draw' = 무승부
  record(a: string, b: string, result: 'a' | 'b' | 'draw') {
    if (!a || !b || a === b) return;
    const ra = this.get(a), rb = this.get(b);
    const Ea = 1 / (1 + Math.pow(10, (rb.rating - ra.rating) / 400));
    const Sa = result === 'a' ? 1 : result === 'draw' ? 0.5 : 0;
    const K = 32;
    ra.rating = Math.round(ra.rating + K * (Sa - Ea));
    rb.rating = Math.round(rb.rating + K * (1 - Sa - (1 - Ea)));
    ra.games++;
    rb.games++;
    if (result === 'a') (ra.w++, rb.l++);
    else if (result === 'b') (ra.l++, rb.w++);
    else (ra.d++, rb.d++);
    this.save();
  }
  board(): Rank[] {
    return [...this.map.values()].sort((x, y) => y.rating - x.rating || y.games - x.games);
  }
}
