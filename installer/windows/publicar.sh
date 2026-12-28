#!/usr/bin/env bash
# Assina os instaladores de release/ e publica a versão no GitHub Releases. Os aplicativos
# instalados consultam releases/latest/download/latest.json e se atualizam sozinhos.
#   TAURI_SIGNING_PRIVATE_KEY=... GH_REPO=dono/repo installer/windows/publicar.sh "Notas da versão"
# A chave privada nunca entra no repositório: sem ela ninguém consegue publicar uma atualização
# que os aplicativos aceitem. Se for perdida, será preciso reinstalar todos os PCs à mão.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
VERSION="$(node -p "require('$ROOT/desktop/package.json').version")"
REPO="${GH_REPO:-${GITHUB_REPOSITORY:?defina GH_REPO}}"
TAG="v$VERSION"
NOTES="${1:-BreakDesk $VERSION}"
APP="BreakDesk-Setup-$VERSION.exe"; SERVER="BreakDesk-Setup-SERVIDOR-$VERSION.exe"
: "${TAURI_SIGNING_PRIVATE_KEY:?defina TAURI_SIGNING_PRIVATE_KEY}"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}"

# A versão pode ter sido criada pelo site do GitHub, ainda sem os arquivos.
ID="$(gh api "repos/$REPO/releases/tags/$TAG" --jq .id 2>/dev/null)" || ID=""
if [ -n "$ID" ] && gh api "repos/$REPO/releases/$ID/assets" --jq '.[].name' | grep -qx latest.json; then
  echo "A versão $TAG já foi publicada."; exit 0
fi
cd "$ROOT/release"
(cd "$ROOT/desktop" && npx tauri signer sign "$ROOT/release/$APP" >/dev/null)
VERSION="$VERSION" NOTES="$NOTES" APP="$APP" REPO="$REPO" node -e '
  const { VERSION, NOTES, APP, REPO } = process.env, fs = require("fs");
  const p = { signature: fs.readFileSync(APP + ".sig", "utf8").trim(), url: `https://github.com/${REPO}/releases/download/v${VERSION}/${APP}` };
  fs.writeFileSync("latest.json", JSON.stringify({ version: VERSION, notes: NOTES, pub_date: new Date().toISOString(), platforms: { "windows-x86_64": p } }, null, 2));'

# Rascunho primeiro: só vira "latest" com todos os arquivos no lugar (latest.json por último).
[ -n "$ID" ] || ID="$(gh api "repos/$REPO/releases" -f tag_name="$TAG" -f target_commitish="$(git -C "$ROOT" rev-parse HEAD)" -f name="BreakDesk $VERSION" -f body="$NOTES" -F draft=true --jq .id)"
for f in "$APP" "$SERVER" latest.json; do
  type=application/octet-stream; [ "$f" = latest.json ] && type=application/json
  gh api -X POST "https://uploads.github.com/repos/$REPO/releases/$ID/assets?name=$f" -H "Content-Type: $type" --input "$f" --jq '"  enviado: \(.name) (\(.size) bytes)"'
done
gh api -X PATCH "repos/$REPO/releases/$ID" -F draft=false -f make_latest=true --jq '"Publicado: \(.html_url)"'
