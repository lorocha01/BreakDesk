// Relay TURN (breakdesk-relay) do servidor num PC: usado quando os computadores não conseguem
// conexão direta (4G, CGNAT, redes corporativas). Mantém o processo no ar e o reinicia
// quando o IP público muda. O relay encerra sozinho se este processo parar (stdin fechado).
import { spawn } from 'node:child_process';
import { isIPv4 } from 'node:net';

const MIN_DELAY_MS = 2000;
const MAX_DELAY_MS = 60_000;

export function startRelay({ bin, secret, realm, port, log = console.log }) {
  let child = null;
  let publicIp = '';
  let delay = MIN_DELAY_MS;
  let ipChanged = false;

  const run = () => {
    const startedAt = Date.now();
    // Ambiente mínimo: o relay não precisa conhecer os outros segredos do servidor.
    const env = {
      SystemRoot: process.env.SystemRoot ?? '',
      TURN_SECRET: secret,
      BREAKDESK_RELAY_PUBLIC_IP: publicIp,
      BREAKDESK_RELAY_REALM: realm,
      BREAKDESK_RELAY_LISTEN: `0.0.0.0:${port}`,
      BREAKDESK_RELAY_PARENT: '1',
    };
    let lastError = '';
    let done = false;
    child = spawn(bin, [], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    child.stdin.on('error', () => {});
    child.stdout.on('data', (d) => {
      if (String(d).includes('READY')) log(`Relay ativo na porta ${port} (UDP) com o IP ${publicIp}.`);
    });
    child.stderr.on('data', (d) => (lastError = String(d).trim() || lastError));
    const ended = (reason) => {
      if (done) return;
      done = true;
      child = null;
      if (Date.now() - startedAt > MAX_DELAY_MS) delay = MIN_DELAY_MS;
      const wait = ipChanged ? 0 : delay;
      if (!ipChanged) {
        log(`Relay parou (${lastError || reason}). Nova tentativa em ${Math.round(wait / 1000)} s.`);
        delay = Math.min(delay * 2, MAX_DELAY_MS);
      }
      ipChanged = false;
      setTimeout(run, wait);
    };
    child.on('error', (e) => ended(e.message));
    child.on('exit', (code, signal) => ended(`código ${code ?? signal}`));
  };

  let started = false;
  return {
    /** Chamado a cada consulta do IP público; só age quando ele muda. */
    setPublicIp(ip) {
      if (!isIPv4(ip ?? '') || ip === publicIp) return;
      publicIp = ip;
      if (!started) {
        started = true;
        run();
      } else if (child) {
        ipChanged = true;
        child.kill();
      }
    },
  };
}
