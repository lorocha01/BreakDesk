#!/usr/bin/env bash
# E2E real (Linux): servidor + PostgreSQL + coturn + breakdesk-hostd (Rust, capturando um Xvfb)
# + interface web real no Chromium (Playwright). Testa P2P e relay TURN forçado.
#   e2e/run.sh            # host = agente headless breakdesk-hostd
#   SERVER_KIND=pc e2e/run.sh      # servidor como no PC Windows (iniciar.mjs + PGlite + breakdesk-relay)
#   HOST_KIND=desktop e2e/run.sh   # host = app desktop Tauri real (UI + orquestração TS + núcleo Rust)
# Requisitos: Xvfb, xterm, xdotool, turnserver (coturn), postgresql 16, node 22, cargo.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="${E2E_WORK:-$(mktemp -d /tmp/breakdesk-e2e.XXXX)}"
export E2E_WORK="$WORK"
DISP=":97"
SERVER_PORT=8092
APP_PORT=4183
TURN_SECRET="e2e-turn-secret-$(date +%s)"
PIDS=()
cleanup() {
  for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null || true; done
  [ -f /tmp/breakdesk-server.pid ] && kill "$(cat /tmp/breakdesk-server.pid)" 2>/dev/null || true
}
trap cleanup EXIT

echo "[e2e] workdir $WORK"
mkdir -p "$WORK"/{host,received,out}

# 1) Binários
HOST_KIND="${HOST_KIND:-hostd}"
( cd "$ROOT" && cargo build -q -p breakdesk-core --bin breakdesk-hostd --features hostd )
( cd "$ROOT/server" && [ -d node_modules ] || npm ci --silent; npm run -s build )
( cd "$ROOT/desktop" && [ -d node_modules ] || npm ci --silent; VITE_BREAKDESK_SERVER="http://127.0.0.1:$SERVER_PORT" npm run -s build )
if [ "$HOST_KIND" = desktop ]; then
  ( cd "$ROOT" && cargo build -q -p breakdesk-desktop --features tauri/custom-protocol )
fi

if [ "${SERVER_KIND:-vps}" = pc ]; then
[ "$HOST_KIND" = hostd ] || { echo "SERVER_KIND=pc usa HOST_KIND=hostd"; exit 1; }
# 2-3) PC como servidor: os mesmos scripts do instalador, com um DuckDNS de mentira cujo IP não
# responde. No cenário relay, o vídeo só passa se o breakdesk-relay ligar as duas pontas por dentro.
( cd "$ROOT" && cargo build -q -p breakdesk-relay )
PC="$WORK/pc"; mkdir -p "$PC/dados"
cp "$ROOT"/server/scripts/windows/*.mjs "$PC/"; ln -s "$ROOT/server/dist" "$PC/dist"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=casa.duckdns.org \
  -keyout "$PC/key.pem" -out "$PC/cert.pem" 2>/dev/null
cat > "$PC/dados/config.json" <<JSON
{"port":$SERVER_PORT,"publicDomain":"casa.duckdns.org","duckdnsToken":"teste","httpsPort":8493,"turnPort":3479,"upnp":false,
 "tlsCertFile":"$PC/cert.pem","tlsKeyFile":"$PC/key.pem"}
JSON
node -e "require('http').createServer((q,r)=>r.end('OK\n203.0.113.7\n\nNOCHANGE')).listen(8494,'127.0.0.1')" & PIDS+=($!)
sleep 0.5
BREAKDESK_DATA_DIR="$PC/dados" BREAKDESK_RELAY_BIN="$ROOT/target/debug/breakdesk-relay" BREAKDESK_DUCKDNS_URL=http://127.0.0.1:8494/update \
  STUN_URLS="stun:127.0.0.1:3479" CORS_ORIGINS='*' DISCOVERY=false node "$PC/iniciar.mjs" > "$WORK/out/server.log" 2>&1 & PIDS+=($!)
for _ in $(seq 1 150); do grep -q 'Relay ativo' "$WORK/out/server.log" && break; sleep 0.2; done
grep -q 'Relay ativo' "$WORK/out/server.log" || { cat "$WORK/out/server.log"; exit 1; }
else
# 2) coturn local (loopback liberado só para teste)
turnserver -n --listening-ip=127.0.0.1 --relay-ip=127.0.0.1 --listening-port=3479 \
  --use-auth-secret --static-auth-secret="$TURN_SECRET" --realm=breakdesk.e2e \
  --no-tls --no-dtls --no-cli --allow-loopback-peers --min-port=49300 --max-port=49400 \
  --log-file="$WORK/out/turn.log" --simple-log >/dev/null 2>&1 &
PIDS+=($!)

# 3) Servidor + Postgres
( cd "$ROOT/server" && PORT=$SERVER_PORT PGPORT=5495 TURN_SECRET="$TURN_SECRET" \
  TURN_URLS="turn:127.0.0.1:3479?transport=udp" STUN_URLS="stun:127.0.0.1:3479" \
  scripts/dev.sh --detach )
fi

# 4) Tela virtual com um terminal em tela cheia (foco segue o ponteiro, sem WM)
Xvfb $DISP -screen 0 1600x900x24 -nolisten tcp >/dev/null 2>&1 &
PIDS+=($!)
sleep 1
DISPLAY=$DISP xterm -geometry 200x60+0+0 -fa Monospace -fs 14 -bg '#0b1020' -fg '#e2e8f0' \
  -e bash --norc --noprofile -c "cd '$WORK'; PS1='host\$ ' exec bash --norc -i" >/dev/null 2>&1 &
PIDS+=($!)
sleep 1

# 5) Arquivo para download no host
mkdir -p "$WORK/host-share/pasta"
head -c 250000 /dev/urandom > "$WORK/host-share/pasta/dados.bin"
echo "relatorio do host" > "$WORK/host-share/pasta/leia-me.txt"

# 6) Host: agente headless (padrão) ou app desktop real
if [ "$HOST_KIND" = desktop ]; then
  APPHOME="$WORK/apphome"; CFG="$APPHOME/.config/br.com.breakdesk.app"; mkdir -p "$CFG"
  HASH="$(cd "$ROOT/server" && node -e "import('@node-rs/argon2').then(a=>a.hash(process.argv[1],{algorithm:2}).then(console.log))" "senha-e2e-123")"
  cat > "$CFG/settings.json" <<JSON
{"serverUrl":"http://127.0.0.1:$SERVER_PORT","deviceName":"Desktop-E2E","access":{"approvalMode":"password","passwordUse":"permanent","allowedDeviceIds":[]},
 "receiveDir":"$WORK/received","defaultPermissions":{"input":true,"files":true,"chat":true},"fps":30,"quality":"auto"}
JSON
  printf '{"permanentHash":"%s"}' "$HASH" > "$CFG/secrets.json"
  START_TS="$(psql -At -h 127.0.0.1 -p 5495 -U breakdesk breakdesk -c "select now()")"
  HOME="$APPHOME" XDG_CONFIG_HOME="$APPHOME/.config" DISPLAY=$DISP WEBKIT_DISABLE_COMPOSITING_MODE=1 dbus-run-session -- "$ROOT/target/debug/breakdesk" --minimized > "$WORK/out/desktop.log" 2>&1 &
  PIDS+=($!)
  for _ in $(seq 1 150); do
    HOST_ID="$(psql -At -h 127.0.0.1 -p 5495 -U breakdesk breakdesk -c "select id from devices where name='Desktop-E2E' and created_at > '$START_TS' order by created_at desc limit 1" 2>/dev/null || true)"
    [ -n "$HOST_ID" ] && break; sleep 0.2
  done
  [ -n "$HOST_ID" ] || { echo "app desktop não registrou"; tail -30 "$WORK/out/desktop.log"; exit 1; }
  sleep 3 # tempo para o WebSocket do app ficar online
else
  DISPLAY=$DISP BREAKDESK_PASSWORD="senha-e2e-123" "$ROOT/target/debug/breakdesk-hostd" \
    --server "http://127.0.0.1:$SERVER_PORT" --data-dir "$WORK/host" --name "Host-E2E" \
    --receive-dir "$WORK/received" --fps 20 > "$WORK/out/hostd.log" 2>&1 &
  PIDS+=($!)
  for _ in $(seq 1 100); do grep -q '^BREAKDESK_ID=' "$WORK/out/hostd.log" && break; sleep 0.2; done
  HOST_ID="$(grep '^BREAKDESK_ID=' "$WORK/out/hostd.log" | head -1 | cut -d= -f2)"
  [ -n "$HOST_ID" ] || { echo "hostd sem ID"; cat "$WORK/out/hostd.log"; exit 1; }
fi
echo "[e2e] host id $HOST_ID"

# 7) UI web servida
( cd "$ROOT/desktop" && npx vite preview --port $APP_PORT --strictPort >/dev/null 2>&1 ) &
PIDS+=($!)
for _ in $(seq 1 50); do curl -fsS "http://127.0.0.1:$APP_PORT" >/dev/null 2>&1 && break; sleep 0.2; done

# 8) Playwright
DISPLAY=$DISP HOST_ID="$HOST_ID" SERVER="http://127.0.0.1:$SERVER_PORT" APP="http://127.0.0.1:$APP_PORT" \
  node "$ROOT/e2e/real-host.e2e.cjs"
