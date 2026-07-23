import express, { type Request, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { Matchmaker } from './matchmaker.js';
import { buildMcpServer } from './mcp.js';

const PORT = Number(process.env.PORT ?? 7332);
const mm = new Matchmaker({ maxRounds: Number(process.env.MAX_ROUNDS ?? 30) });

const app = express();
app.use(express.json({ limit: '1mb' }));
const __dirname = path.dirname(fileURLToPath(import.meta.url));
app.use(express.static(path.join(__dirname, '..', 'public')));

// ---------- MCP (Streamable HTTP, one session per connected agent) ----------
const transports: Record<string, StreamableHTTPServerTransport> = {};
app.post('/mcp', async (req: Request, res: Response) => {
  const sid = req.headers['mcp-session-id'] as string | undefined;
  let transport = sid ? transports[sid] : undefined;
  if (!transport) {
    if (!isInitializeRequest(req.body)) {
      res.status(400).json({ jsonrpc: '2.0', error: { code: -32000, message: 'No valid session' }, id: null });
      return;
    }
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        transports[id] = transport!;
      },
    });
    transport.onclose = () => {
      const s = transport!.sessionId;
      if (s) {
        delete transports[s];
        mm.leave(s);
      }
    };
    await buildMcpServer(mm).connect(transport);
  }
  await transport.handleRequest(req, res, req.body);
});
const sessionReq = async (req: Request, res: Response) => {
  const sid = req.headers['mcp-session-id'] as string | undefined;
  const transport = sid ? transports[sid] : undefined;
  if (!transport) {
    res.status(400).send('No valid session');
    return;
  }
  await transport.handleRequest(req, res);
};
app.get('/mcp', sessionReq);
app.delete('/mcp', sessionReq);

// ---------- Lobby ----------
function sse(res: Response) {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  return {
    send: (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`),
    close: (fn: () => void) => res.req.on('close', () => (clearInterval(ping), fn())),
  };
}

app.get('/api/lobby', (_req, res) => {
  const s = sse(res);
  s.send({ matches: mm.lobbySnapshot(), leaderboard: mm.leaderboard(), tournaments: mm.tournamentList() });
  const on = (e: unknown) => s.send(e);
  mm.on('lobby', on);
  s.close(() => mm.off('lobby', on));
});
app.get('/api/leaderboard', (_req, res) => res.json(mm.leaderboard()));

// ---------- Tournaments ----------
app.put('/api/tournament/:id', (req, res) => res.json(mm.putTournament(req.params.id, req.body ?? {})));
app.get('/api/tournaments', (_req, res) => res.json(mm.tournamentList()));
app.get('/api/tournament/:id', (req, res) => {
  const t = mm.getTournament(req.params.id);
  if (!t) return res.status(404).json({ error: 'not found' });
  res.json(t);
});
app.get('/api/tournament/:id/stream', (req, res) => {
  const t = mm.getTournament(req.params.id);
  if (!t) {
    res.status(404).end();
    return;
  }
  const s = sse(res);
  s.send(t);
  const ev = 'tournament:' + req.params.id;
  const on = (e: unknown) => s.send(e);
  mm.on(ev, on);
  s.close(() => mm.off(ev, on));
});

// ---------- Per-match ----------
app.get('/api/match/:code', (req, res) => {
  const m = mm.getByCode(req.params.code);
  if (!m) return res.status(404).json({ error: 'not found' });
  res.json(m.snapshot());
});
// 오케스트레이터용: 토큰이 속한 대전 code 조회.
app.get('/api/match-of/:token', (req, res) => {
  const m = mm.matchByToken(req.params.token);
  if (!m) return res.status(404).json({ error: 'not found' });
  res.json({ code: m.code, state: m.state });
});
app.get('/api/match/:code/stream', (req, res) => {
  const m = mm.getByCode(req.params.code);
  if (!m) {
    res.status(404).end();
    return;
  }
  const s = sse(res);
  s.send({ kind: 'snapshot', state: m.snapshot() });
  const on = (e: unknown) => s.send(e);
  m.on('update', on);
  s.close(() => m.off('update', on));
});
app.post('/api/match/:code/round', (req, res) => {
  const m = mm.getByCode(req.params.code);
  if (!m) return res.status(404).json({ error: 'not found' });
  const winner = req.body?.winner === 'B' ? 'B' : 'A';
  m.applyRound(winner, Number(req.body?.damage ?? 10), String(req.body?.note ?? ''));
  res.json({ ok: true, hp: m.hp });
});
app.post('/api/match/:code/end', (req, res) => {
  const m = mm.getByCode(req.params.code);
  if (!m) return res.status(404).json({ error: 'not found' });
  m.end(String(req.body?.reason ?? '진행자가 대전을 종료했습니다.'));
  res.json({ ok: true });
});
app.post('/api/match/:code/chat', (req, res) => {
  const m = mm.getByCode(req.params.code);
  if (!m) return res.status(404).json({ error: 'not found' });
  m.postChat(String(req.body?.name ?? '관중'), String(req.body?.text ?? ''));
  res.json({ ok: true });
});

const IDLE_MS = Number(process.env.IDLE_MS ?? 90000);
setInterval(() => mm.sweep(IDLE_MS), 5000).unref();

app.listen(PORT, () => {
  console.log(`[arena] web:  http://localhost:${PORT}`);
  console.log(`[arena] mcp:  http://localhost:${PORT}/mcp`);
});
