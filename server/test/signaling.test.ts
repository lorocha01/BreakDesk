import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, newDevice, sleep, startServer, WsClient, type TestDevice, type TestServer } from './helpers.js';

let srv: TestServer;
const clients: WsClient[] = [];
const PERMS = { input: true, files: false, chat: true };

beforeAll(async () => {
  srv = await startServer({ pendingTimeoutMs: 400, peerGraceMs: 400, metricsMinIntervalMs: 250 });
});
afterAll(async () => {
  clients.forEach((c) => c.close());
  await srv.close();
});

async function online(d: TestDevice): Promise<WsClient> {
  const c = await WsClient.open(srv.wsBase, d.token);
  clients.push(c);
  const w = await c.next('welcome');
  expect(w.deviceId).toBe(d.deviceId);
  await c.next('active_sessions');
  return c;
}

async function pair() {
  const viewer = await newDevice(srv.base, 'Viewer PC');
  const host = await newDevice(srv.base, 'Host PC');
  return { viewer, host, vws: await online(viewer), hws: await online(host) };
}

async function request(vws: WsClient, hws: WsClient, hostId: string) {
  const reqId = `r${Math.random()}`;
  vws.send({ type: 'connect', reqId, targetId: hostId, viewerName: 'Suporte TI' });
  const pending = await vws.next('connect_pending', (m) => m.reqId === reqId);
  const incoming = await hws.next('incoming', (m) => m.sessionId === pending.sessionId);
  return { pending, incoming, sessionId: pending.sessionId as string };
}

describe('fluxo completo de sessão', () => {
  it('connect → incoming → accept → started → signal ↔ → end → histórico + auditoria', async () => {
    const { viewer, host, vws, hws } = await pair();
    const { pending, incoming, sessionId } = await request(vws, hws, host.deviceId);
    expect(pending.target).toEqual({ deviceId: host.deviceId, name: 'Host PC', os: 'Windows 11', fingerprint: host.fingerprint });
    expect(incoming.mode).toBeUndefined();
    expect(incoming).toMatchObject({
      viewer: { deviceId: viewer.deviceId, name: 'Suporte TI', fingerprint: viewer.fingerprint, publicKey: viewer.publicKey },
    });

    hws.send({ type: 'accept', sessionId, permissions: PERMS });
    const sv = await vws.next('session_started');
    const sh = await hws.next('session_started');
    expect(sv).toMatchObject({ sessionId, role: 'viewer', mode: 'attended', permissions: PERMS, peer: { deviceId: host.deviceId, publicKey: host.publicKey } });
    expect(sh).toMatchObject({ sessionId, role: 'host', permissions: PERMS, peer: { deviceId: viewer.deviceId } });
    expect(sv.iceServers.find((s: any) => s.username).username).toMatch(new RegExp(`:${viewer.deviceId}$`));
    expect(sh.iceServers.find((s: any) => s.username).username).toMatch(new RegExp(`:${host.deviceId}$`));

    vws.send({ type: 'signal', sessionId, data: { kind: 'ready' } });
    expect(await hws.next('signal')).toEqual({ type: 'signal', sessionId, from: viewer.deviceId, data: { kind: 'ready' } });
    hws.send({ type: 'signal', sessionId, data: { kind: 'offer', sdp: 'v=0...', sig: 'abc' } });
    expect((await vws.next('signal')).data).toEqual({ kind: 'offer', sdp: 'v=0...', sig: 'abc' });
    vws.send({ type: 'signal', sessionId, data: { kind: 'ice', candidate: { candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 } } });
    expect((await hws.next('signal')).data.kind).toBe('ice');

    await sleep(1100);
    vws.send({ type: 'end', sessionId });
    expect(await hws.next('session_ended')).toEqual({ type: 'session_ended', sessionId, reason: 'peer_ended' });
    expect((await vws.next('session_ended')).sessionId).toBe(sessionId);

    await sleep(100);
    const hist = await api(srv.base, 'GET', '/api/v1/sessions', undefined, host.token);
    const row = hist.body.sessions.find((s: any) => s.id === sessionId);
    expect(row).toMatchObject({ viewerId: viewer.deviceId, hostId: host.deviceId, role: 'host', status: 'ended', mode: 'attended', viewerName: 'Suporte TI', hostName: 'Host PC' });
    expect(row.durationSec).toBeGreaterThanOrEqual(1);
    expect(row.acceptedAt).toBeTruthy();
    expect(row.endedAt).toBeTruthy();
    const vh = await api(srv.base, 'GET', '/api/v1/sessions?limit=5', undefined, viewer.token);
    expect(vh.body.sessions[0]).toMatchObject({ id: sessionId, role: 'viewer' });

    const audit = await api(srv.base, 'GET', '/api/v1/audit', undefined, host.token);
    const events = audit.body.events.filter((e: any) => e.sessionId === sessionId).map((e: any) => e.event);
    expect(events).toEqual(expect.arrayContaining(['connect_request', 'session_accepted', 'session_ended']));
  });

  it('quem fica sabe se o outro lado encerrou ou se o aplicativo de lá fechou', async () => {
    for (const [reason, told] of [['user', 'peer_ended'], ['ended', 'peer_lost']]) {
      const { host, vws, hws } = await pair();
      const { sessionId } = await request(vws, hws, host.deviceId);
      hws.send({ type: 'accept', sessionId, permissions: PERMS });
      await vws.next('session_started');
      hws.send({ type: 'end', sessionId, reason });
      expect((await vws.next('session_ended')).reason).toBe(told);
    }
  });

  it('sinal antes do aceite é proibido e terceiros não acessam a sessão', async () => {
    const { host, vws, hws } = await pair();
    const { sessionId } = await request(vws, hws, host.deviceId);
    vws.send({ type: 'signal', sessionId, data: { kind: 'ready' } });
    expect((await vws.next('error')).code).toBe('FORBIDDEN');
    const intruder = await online(await newDevice(srv.base));
    intruder.send({ type: 'accept', sessionId, permissions: PERMS });
    expect(await intruder.next('error')).toMatchObject({ code: 'NOT_FOUND', sessionId });
    vws.send({ type: 'accept', sessionId, permissions: PERMS }); // viewer não pode aceitar
    expect((await vws.next('error')).code).toBe('NOT_FOUND');
    vws.send({ type: 'cancel', sessionId });
  });

  it('cliente pode registrar evento de auditoria', async () => {
    const { host, vws, hws } = await pair();
    const { sessionId } = await request(vws, hws, host.deviceId);
    hws.send({ type: 'accept', sessionId, permissions: PERMS });
    await hws.next('session_started');
    hws.send({ type: 'audit', sessionId, event: 'auth_failed', detail: { attempts: 1 } });
    await sleep(150);
    const a = await api(srv.base, 'GET', '/api/v1/audit', undefined, host.token);
    expect(a.body.events.find((e: any) => e.event === 'client.auth_failed')).toMatchObject({ sessionId, detail: { attempts: 1 } });
    hws.send({ type: 'end', sessionId });
  });
});

describe('métricas de qualidade da sessão', () => {
  it('viewer informa rota/latência/perda; servidor agrega e expõe no histórico', async () => {
    const { host, vws, hws } = await pair();
    const { sessionId } = await request(vws, hws, host.deviceId);
    // Antes do aceite: ignorado.
    vws.send({ type: 'metrics', sessionId, metrics: { route: 'p2p', rttMs: 999 } });
    hws.send({ type: 'accept', sessionId, permissions: PERMS });
    await vws.next('session_started');
    await hws.next('session_started');
    // Só o viewer informa.
    hws.send({ type: 'metrics', sessionId, metrics: { route: 'p2p', rttMs: 1 } });
    expect((await hws.next('error')).code).toBe('NOT_FOUND');
    // Dado inválido é recusado.
    vws.send({ type: 'metrics', sessionId, metrics: { route: 'satellite' } });
    expect((await vws.next('error')).code).toBe('BAD_REQUEST');

    vws.send({ type: 'metrics', sessionId, metrics: { route: 'p2p', rttMs: 20, lossPct: 0, jitterMs: 2, bytesReceived: 1000 } });
    vws.send({ type: 'metrics', sessionId, metrics: { route: 'p2p', rttMs: 500 } }); // rajada: descartada
    await sleep(300);
    vws.send({ type: 'metrics', sessionId, metrics: { route: 'relay', relayProtocol: 'tls', rttMs: 40, lossPct: 2, jitterMs: 4, bytesReceived: 5000 } });
    await sleep(300);
    vws.send({ type: 'metrics', sessionId, metrics: { route: 'relay', relayProtocol: null, rttMs: null, bytesReceived: 4000 } });
    await sleep(100);
    vws.send({ type: 'end', sessionId });
    await hws.next('session_ended');

    const expected = { route: 'relay', relayProtocol: 'tls', rttAvgMs: 30, rttMaxMs: 40, lossAvgPct: 1, jitterAvgMs: 3, bytesReceived: 5000, samples: 3 };
    const hist = await api(srv.base, 'GET', '/api/v1/sessions?limit=5', undefined, host.token);
    expect(hist.body.sessions.find((x: any) => x.id === sessionId).metrics).toEqual(expected);
  });
});

describe('recusa, cancelamento e expiração', () => {
  it('reject', async () => {
    const { host, vws, hws } = await pair();
    const { sessionId } = await request(vws, hws, host.deviceId);
    hws.send({ type: 'reject', sessionId, reason: 'user' });
    expect(await vws.next('session_ended')).toEqual({ type: 'session_ended', sessionId, reason: 'rejected' });
    await sleep(100);
    const h = await api(srv.base, 'GET', '/api/v1/sessions', undefined, host.token);
    expect(h.body.sessions[0]).toMatchObject({ id: sessionId, status: 'rejected', endReason: 'user', durationSec: 0 });
  });

  it('cancel', async () => {
    const { host, vws, hws } = await pair();
    const { sessionId } = await request(vws, hws, host.deviceId);
    vws.send({ type: 'cancel', sessionId });
    expect(await hws.next('session_ended')).toEqual({ type: 'session_ended', sessionId, reason: 'cancelled' });
    hws.send({ type: 'accept', sessionId, permissions: PERMS });
    expect((await hws.next('error')).code).toBe('NOT_FOUND');
  });

  it('timeout de pendência', async () => {
    const { host, vws, hws } = await pair();
    const { sessionId } = await request(vws, hws, host.deviceId);
    expect((await vws.next('session_ended')).reason).toBe('timeout');
    expect((await hws.next('session_ended')).reason).toBe('timeout');
    await sleep(100);
    const h = await api(srv.base, 'GET', '/api/v1/sessions', undefined, host.token);
    expect(h.body.sessions.find((s: any) => s.id === sessionId).status).toBe('timeout');
  });
});

describe('erros de conexão e limites', () => {
  it('alvo offline, inexistente e o próprio ID', async () => {
    const viewer = await newDevice(srv.base);
    const offline = await newDevice(srv.base);
    const vws = await online(viewer);
    vws.send({ type: 'connect', reqId: 1, targetId: offline.deviceId, mode: 'attended' });
    expect(await vws.next('error')).toMatchObject({ reqId: 1, code: 'TARGET_OFFLINE' });
    vws.send({ type: 'connect', reqId: 2, targetId: '100000001', mode: 'attended' });
    expect(await vws.next('error')).toMatchObject({ reqId: 2, code: 'NOT_FOUND' });
    vws.send({ type: 'connect', reqId: 3, targetId: viewer.deviceId, mode: 'attended' });
    expect(await vws.next('error')).toMatchObject({ reqId: 3, code: 'SELF' });
    vws.send({ type: 'connect', reqId: 4, targetId: 'abc', mode: 'attended' });
    expect(await vws.next('error')).toMatchObject({ reqId: 4, code: 'BAD_REQUEST' });
  });

  it('limite de 10 conexões por minuto', async () => {
    const viewer = await newDevice(srv.base);
    const offline = await newDevice(srv.base);
    const vws = await online(viewer);
    const codes: string[] = [];
    for (let i = 0; i < 11; i++) {
      vws.send({ type: 'connect', reqId: i, targetId: offline.deviceId, mode: 'attended' });
      codes.push((await vws.next('error', (m) => m.reqId === i)).code);
    }
    expect(codes.slice(0, 10).every((c) => c === 'TARGET_OFFLINE')).toBe(true);
    expect(codes[10]).toBe('RATE_LIMITED');
  });

  it('máximo de 3 solicitações pendentes por host', async () => {
    const host = await newDevice(srv.base);
    const hws = await online(host);
    const viewers = await Promise.all([0, 1, 2, 3].map(() => newDevice(srv.base)));
    const results: string[] = [];
    for (const v of viewers) {
      const vws = await online(v);
      vws.send({ type: 'connect', reqId: 'x', targetId: host.deviceId });
      const m = await Promise.race([vws.next('connect_pending'), vws.next('error')]);
      results.push(m.type === 'error' ? m.code : m.type);
    }
    expect(results).toEqual(['connect_pending', 'connect_pending', 'connect_pending', 'BUSY']);
    expect((await hws.next('incoming')).viewer.deviceId).toBe(viewers[0]!.deviceId);
  });

  it('o host define o modo no aceite (senha) e ele vai para sessões, histórico e auditoria', async () => {
    const { viewer, host, vws, hws } = await pair();
    // Clientes antigos ainda enviam `mode` no connect: aceito e ignorado.
    vws.send({ type: 'connect', reqId: 'legacy', targetId: host.deviceId, mode: 'unattended' });
    const { sessionId } = await vws.next('connect_pending');
    await hws.next('incoming', (m) => m.sessionId === sessionId);
    hws.send({ type: 'accept', sessionId, permissions: PERMS, mode: 'password' });
    expect(await vws.next('session_started')).toMatchObject({ sessionId, mode: 'password' });
    expect(await hws.next('session_started')).toMatchObject({ sessionId, mode: 'password' });
    hws.send({ type: 'end', sessionId });
    await vws.next('session_ended');
    const hist = await api(srv.base, 'GET', '/api/v1/sessions?limit=5', undefined, viewer.token);
    expect(hist.body.sessions.find((x: any) => x.id === sessionId)).toMatchObject({ mode: 'password', status: 'ended' });
    const audit = await api(srv.base, 'GET', '/api/v1/audit?limit=20', undefined, host.token);
    expect(audit.body.events.find((e: any) => e.event === 'session_accepted' && e.sessionId === sessionId).detail.mode).toBe('password');
  });

  it('modo inválido no aceite é recusado', async () => {
    const { host, vws, hws } = await pair();
    const { sessionId } = await request(vws, hws, host.deviceId);
    hws.send({ type: 'accept', sessionId, permissions: PERMS, mode: 'unattended' });
    expect((await hws.next('error')).code).toBe('BAD_REQUEST');
  });
});

describe('ciclo de vida do WebSocket', () => {
  it('token inválido fecha com 4401', async () => {
    const c = await WsClient.open(srv.wsBase, 'nao-e-um-token');
    expect(await c.closed()).toBe(4401);
  });

  it('nova conexão do mesmo dispositivo substitui a anterior (4001)', async () => {
    const d = await newDevice(srv.base);
    const first = await online(d);
    await online(d);
    expect(await first.closed()).toBe(4001);
  });

  it('queda do par: peer_status e retomada dentro da carência', async () => {
    const { viewer, host, vws, hws } = await pair();
    const { sessionId } = await request(vws, hws, host.deviceId);
    hws.send({ type: 'accept', sessionId, permissions: PERMS });
    await vws.next('session_started');
    await hws.next('session_started');

    vws.close();
    expect(await hws.next('peer_status')).toEqual({ type: 'peer_status', sessionId, online: false });
    const back = await WsClient.open(srv.wsBase, viewer.token);
    clients.push(back);
    await back.next('welcome');
    const active = await back.next('active_sessions');
    expect(active.sessions).toHaveLength(1);
    expect(active.sessions[0]).toMatchObject({ sessionId, role: 'viewer', resumed: true, peer: { deviceId: host.deviceId } });
    expect(await hws.next('peer_status')).toEqual({ type: 'peer_status', sessionId, online: true });
    await sleep(600); // além da carência: sessão continua viva
    back.send({ type: 'signal', sessionId, data: { kind: 'restart_request' } });
    expect((await hws.next('signal')).data.kind).toBe('restart_request');
    back.send({ type: 'end', sessionId });
    await hws.next('session_ended');
  });

  it('queda do par além da carência encerra com peer_lost', async () => {
    const { host, vws, hws } = await pair();
    const { sessionId } = await request(vws, hws, host.deviceId);
    hws.send({ type: 'accept', sessionId, permissions: PERMS });
    await vws.next('session_started');
    hws.close();
    expect((await vws.next('peer_status')).online).toBe(false);
    expect(await vws.next('session_ended', () => true, 3000)).toEqual({ type: 'session_ended', sessionId, reason: 'peer_lost' });
    await sleep(100);
    const h = await api(srv.base, 'GET', '/api/v1/sessions', undefined, host.token);
    expect(h.body.sessions[0]).toMatchObject({ id: sessionId, status: 'ended', endReason: 'peer_lost' });
  });

  it('viewer offline durante pendência cancela a solicitação', async () => {
    const { host, vws, hws } = await pair();
    const { sessionId } = await request(vws, hws, host.deviceId);
    vws.close();
    expect(await hws.next('session_ended')).toEqual({ type: 'session_ended', sessionId, reason: 'cancelled' });
  });

  it('ping/pong e JSON inválido', async () => {
    const c = await online(await newDevice(srv.base));
    c.send({ type: 'ping', ts: 123 });
    const p = await c.next('pong');
    expect(p.ts).toBe(123);
    expect(typeof p.serverTime).toBe('number');
    c.ws.send('{oops');
    expect((await c.next('error')).code).toBe('BAD_REQUEST');
  });
});

describe('limite de tamanho de mensagem', () => {
  it('mensagem acima de 64 KiB derruba o socket (1009)', async () => {
    const c = await online(await newDevice(srv.base));
    c.send({ type: 'ping', pad: 'x'.repeat(70 * 1024) });
    expect(await c.closed()).toBe(1009);
  });
});

describe('relay local (PC como servidor)', () => {
  it('session_started entrega o endereço interno do relay a quem está na rede', async () => {
    const s = await startServer({ turnLocalPort: 3478 });
    const open: WsClient[] = [];
    try {
      const viewer = await newDevice(s.base);
      const host = await newDevice(s.base);
      const vws = await WsClient.open(s.wsBase, viewer.token);
      const hws = await WsClient.open(s.wsBase, host.token);
      open.push(vws, hws);
      const { sessionId } = await request(vws, hws, host.deviceId);
      hws.send({ type: 'accept', sessionId, permissions: PERMS });
      for (const c of open) {
        const m = await c.next('session_started');
        expect(m.iceServers.find((x: any) => x.username).urls).toEqual(['turn:127.0.0.1:3478?transport=udp']);
      }
    } finally {
      open.forEach((c) => c.close());
      await s.close();
    }
  });
});

describe('robustez contra abuso', () => {
  /** Pedido de upgrade cru: `fetch` e `ws` não deixam mandar endereços malformados. */
  const raw = (path: string) =>
    new Promise<string>((resolve, reject) => {
      const { hostname, port } = new URL(srv.base);
      const s = net.connect(Number(port), hostname, () => s.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`));
      let out = '';
      s.on('data', (d) => (out += d)).on('close', () => resolve(out)).on('error', reject);
    });

  it('endereço malformado no upgrade não derruba o servidor', async () => {
    for (const path of ['//', '//[', '/ws/../x', 'http://']) expect(await raw(path)).toContain('404');
    expect((await api(srv.base, 'GET', '/healthz')).status).toBe(200);
  });

  it('desconecta quem inunda o servidor de mensagens, sem afetar os outros', async () => {
    const s = await startServer({ messagesPerSecond: 5 });
    try {
      const [bad, good] = [await newDevice(s.base), await newDevice(s.base)];
      const [b, g] = [await WsClient.open(s.wsBase, bad.token), await WsClient.open(s.wsBase, good.token)];
      const closed = new Promise<number>((r) => b.ws.on('close', r));
      for (let i = 0; i < 80; i++) b.send({ type: 'ping', ts: i });
      expect(await closed).toBe(4429);
      g.send({ type: 'ping', ts: 7 });
      expect((await g.next('pong')).ts).toBe(7);
      g.close();
    } finally {
      await s.close();
    }
  });

  it('auditoria enviada pelos dispositivos tem limite de quantidade e de tamanho', async () => {
    const s = await startServer({ auditPerMinute: 3 });
    try {
      const d = await newDevice(s.base);
      const c = await WsClient.open(s.wsBase, d.token);
      c.send({ type: 'audit', event: 'grande', detail: { x: 'a'.repeat(5000) } });
      for (let i = 0; i < 5; i++) c.send({ type: 'audit', event: 'repetido', detail: { i } });
      c.send({ type: 'ping', ts: 1 });
      await c.next('pong');
      const { events } = (await api(s.base, 'GET', '/api/v1/audit', undefined, d.token)).body;
      expect(events.find((e: any) => e.event === 'client.grande').detail).toEqual({ truncated: true });
      expect(events.filter((e: any) => e.event === 'client.repetido')).toHaveLength(2);
      c.close();
    } finally {
      await s.close();
    }
  });

  it('quem pede acesso não descobre o IP do computador; quem é procurado vê quem tentou', async () => {
    const { viewer, host, vws, hws } = await pair();
    const { sessionId } = await request(vws, hws, host.deviceId);
    hws.send({ type: 'reject', sessionId });
    await vws.next('session_ended', (m) => m.sessionId === sessionId);
    await sleep(100);
    const seen = async (d: TestDevice) =>
      Object.fromEntries((await api(srv.base, 'GET', '/api/v1/audit', undefined, d.token)).body.events.filter((e: any) => e.sessionId === sessionId).map((e: any) => [e.event, e.ip]));
    expect(await seen(viewer)).toEqual({ connect_request: '127.0.0.1', session_rejected: null });
    expect(await seen(host)).toEqual({ connect_request: '127.0.0.1', session_rejected: '127.0.0.1' });
  });
});
