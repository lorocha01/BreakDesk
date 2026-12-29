#!/usr/bin/env bash
# Gera o instalador Windows (BreakDesk-Setup-<versão>.exe) a partir do Linux.
# Requisitos: rustup target x86_64-pc-windows-gnu, mingw-w64, nsis (makensis), node 22, curl, unzip.
#   installer/windows/build.sh            # compila tudo e gera o instalador em release/
#   SKIP_APP_BUILD=1 installer/windows/build.sh   # reaproveita o BreakDesk.exe já compilado
#   BREAKDESK_SERVER=https://remoto.empresa.com.br installer/windows/build.sh
#                                   # app já sai usando o servidor público (rendezvous) da internet
#   BREAKDESK_DUCKDNS_SUB=minhaempresa installer/windows/build.sh
#                                   # servidor já vem com minhaempresa.duckdns.org (o token não vai junto)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HERE="$ROOT/installer/windows"
STAGE="$HERE/staging"
VERSION="$(node -p "require('$ROOT/desktop/package.json').version")"
NODE_VER="v22.11.0"
MINGW_RT="/usr/lib/gcc/x86_64-w64-mingw32/$(ls /usr/lib/gcc/x86_64-w64-mingw32 | grep -- '-win32$' | sort -V | tail -1)"

rm -rf "$STAGE" && mkdir -p "$STAGE/app" "$STAGE/server"

echo "[1/4] Aplicativo"
if [ -z "${SKIP_APP_BUILD:-}" ]; then
  (cd "$ROOT/desktop" && VITE_BREAKDESK_SERVER="${BREAKDESK_SERVER:-}" npm run -s build)
  echo "    servidor padrão do app: ${BREAKDESK_SERVER:-rede local (descoberta automática)}"
  (cd "$ROOT" && CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc \
    cargo build --release --target x86_64-pc-windows-gnu -p breakdesk-desktop --features tauri/custom-protocol)
fi
(cd "$ROOT" && CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc \
  cargo build --release --target x86_64-pc-windows-gnu -p breakdesk-relay -p breakdesk-service)
REL="$ROOT/target/x86_64-pc-windows-gnu/release"
cp "$REL/breakdesk.exe" "$STAGE/app/BreakDesk.exe"
cp "$REL/BreakDeskService.exe" "$REL/WebView2Loader.dll" "$STAGE/app/"
cp "$MINGW_RT/libstdc++-6.dll" "$MINGW_RT/libgcc_s_seh-1.dll" "$STAGE/app/"
cp "$ROOT/desktop/src-tauri/icons/icon.ico" "$STAGE/breakdesk.ico"

echo "[2/4] Servidor (Node portátil + banco embutido)"
(cd "$ROOT/server" && npm run -s build)
cp -r "$ROOT/server/dist" "$ROOT/server/migrations" "$ROOT/server/package.json" "$ROOT/server/package-lock.json" "$STAGE/server/"
W="$ROOT/server/scripts/windows"
cp "$REL/breakdesk-relay.exe" "$STAGE/server/"
cp "$W/iniciar.mjs" "$W/internet.mjs" "$W/relay.mjs" "$W/upnp.mjs" "$W/configurar-internet.mjs" "$W/Iniciar servidor BreakDesk.bat" "$W/Configurar acesso pela internet.bat" "$STAGE/server/"
# Endereço do servidor pronto para usar: o servidor só pergunta o token na primeira vez.
[ -z "${BREAKDESK_DUCKDNS_SUB:-}" ] || printf '{"duckdns":"%s"}\n' "$BREAKDESK_DUCKDNS_SUB" > "$STAGE/server/endereco.json"
(cd "$STAGE/server" && npm ci --omit=dev --os=win32 --cpu=x64 --silent && rm -f package-lock.json)
CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/breakdesk-installer"; mkdir -p "$CACHE"
[ -f "$CACHE/node-$NODE_VER.exe" ] || {
  curl -sSfLo "$CACHE/node.zip" "https://nodejs.org/dist/$NODE_VER/node-$NODE_VER-win-x64.zip"
  unzip -qjo "$CACHE/node.zip" "node-$NODE_VER-win-x64/node.exe" -d "$CACHE" && mv "$CACHE/node.exe" "$CACHE/node-$NODE_VER.exe"
  rm -f "$CACHE/node.zip"
}
mkdir -p "$STAGE/server/node" && cp "$CACHE/node-$NODE_VER.exe" "$STAGE/server/node/node.exe"

echo "[3/4] WebView2 (instalado só se faltar)"
[ -f "$CACHE/MicrosoftEdgeWebview2Setup.exe" ] || \
  curl -sSfLo "$CACHE/MicrosoftEdgeWebview2Setup.exe" "https://go.microsoft.com/fwlink/p/?LinkId=2124703"
cp "$CACHE/MicrosoftEdgeWebview2Setup.exe" "$STAGE/"

echo "[4/4] makensis"
mkdir -p "$ROOT/release"
(cd "$HERE" && makensis -V2 -DVERSION="$VERSION" breakdesk.nsi) & p1=$!
(cd "$HERE" && makensis -V2 -DVERSION="$VERSION" -DSERVER_DEFAULT breakdesk.nsi) & p2=$!
wait $p1; wait $p2
mv "$HERE/BreakDesk-Setup-$VERSION.exe" "$HERE/BreakDesk-Setup-SERVIDOR-$VERSION.exe" "$ROOT/release/"
rm -rf "$STAGE"
ls -la "$ROOT/release/"BreakDesk-Setup*"$VERSION.exe"
