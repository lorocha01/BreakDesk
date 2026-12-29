#!/usr/bin/env bash
# Instala o servidor público do BreakDesk numa VPS (Ubuntu 22.04/24.04 ou Debian 12):
#   - rendezvous: IDs, autenticação, sinalização e histórico (servidor BreakDesk + PostgreSQL)
#   - relay: TURN (coturn) para quando os computadores não conseguem conexão direta
#   - HTTPS automático (Caddy + Let's Encrypt)
#   - porta 443 compartilhada (HAProxy): HTTPS e TURN sobre TLS, para redes que só liberam HTTPS
#
# Uso (na VPS, dentro da pasta do projeto):
#   sudo infra/instalar-servidor.sh                       # sem domínio: usa <ip>.sslip.io
#   sudo infra/instalar-servidor.sh remoto.empresa.com.br   # com domínio próprio
#   sudo infra/instalar-servidor.sh --dados ~/Servidor      # traz o servidor que rodava num PC
#
# --dados recebe a pasta %LOCALAPPDATA%\BreakDesk\Servidor do PC, copiada com o servidor de lá
# fechado. IDs, contas e histórico continuam os mesmos, e o endereço DuckDNS passa para esta VPS.
#
# Com domínio próprio, crie antes os registros DNS "A" do domínio e de turn.<domínio>
# apontando para o IP da VPS (o segundo é o relay TURN/TLS na porta 443).
# Rodar de novo é seguro: mantém as senhas já geradas (.env) e atualiza os contêineres.
set -euo pipefail
INICIO="$PWD"
cd "$(dirname "$0")"

[ "$(id -u)" = 0 ] || { echo "Rode com sudo: sudo $0 $*"; exit 1; }

DADOS="" DOMINIO=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dados) DADOS="${2:-}"; [ -n "$DADOS" ] || { echo "Informe a pasta: --dados ~/Servidor"; exit 1; }; shift 2 ;;
    -*) echo "Opção desconhecida: $1"; exit 1 ;;
    *) DOMINIO="$1"; shift ;;
  esac
done

# Configuração do servidor do PC (JSON gravado por iniciar.mjs, um campo por linha).
do_pc() { sed -n "s/^ *\"$1\": *\"\([^\"]*\)\".*/\1/p" "$DADOS/config.json"; }
if [ -n "$DADOS" ]; then
  DADOS="$(cd "$INICIO" && realpath -m "$DADOS")"
  if [ ! -f "$DADOS/config.json" ] || [ ! -f "$DADOS/db/PG_VERSION" ]; then
    echo "Não encontrei os dados do servidor em $DADOS (faltam config.json ou a pasta db)."
    exit 1
  fi
  PC_JWT="$(do_pc jwtSecret)"; PC_DOMINIO="$(do_pc publicDomain)"; PC_TOKEN="$(do_pc duckdnsToken)"
  [ -n "$PC_JWT" ] || { echo "O config.json do PC está incompleto."; exit 1; }
  DOMINIO="${DOMINIO:-$PC_DOMINIO}"
fi

# VPS de 1 GB: atualizar com tudo rodando (build + contêineres) pode esgotar a memória.
criar_swap() {
  local file=/swapfile mem_kb
  mem_kb="$(awk '/^MemTotal/ {print $2}' /proc/meminfo)"
  [ "$mem_kb" -lt 1572864 ] || return 0
  [ "$(wc -l < /proc/swaps)" -le 1 ] || return 0
  [ ! -e "$file" ] || return 0
  echo "==> Pouca memória: criando 1 GB de swap"
  if dd if=/dev/zero of="$file" bs=1M count=1024 status=none && chmod 600 "$file" \
      && mkswap "$file" >/dev/null && swapon "$file"; then
    grep -q "^$file " /etc/fstab || echo "$file none swap sw 0 0" >> /etc/fstab
  else
    rm -f "$file"
    echo "    Não consegui criar o swap; seguindo sem ele."
  fi
}
criar_swap

echo "==> Verificando Docker"
if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sh
fi
docker compose version >/dev/null 2>&1 || { echo "Docker Compose v2 não encontrado."; exit 1; }

echo "==> Descobrindo o IP público"
PUBLIC_IP="$(curl -fsS4 --max-time 10 https://api.ipify.org || curl -fsS4 --max-time 10 https://ifconfig.me || true)"
[ -n "$PUBLIC_IP" ] || { echo "Não consegui descobrir o IP público desta VPS."; exit 1; }
PRIVATE_IP="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i=1;i<=NF;i++) if ($i=="src") print $(i+1)}')"

EXISTING_DOMAIN="$( [ -f .env ] && sed -n 's/^BREAKDESK_DOMAIN=//p' .env || true )"
DOMAIN="${DOMINIO:-${EXISTING_DOMAIN:-${PUBLIC_IP//./-}.sslip.io}}"

ip_de() { getent ahostsv4 "$1" | awk 'NR==1 {print $1}'; }

# Com os dois servidores no ar, o do PC tomaria o endereço de volta (ele renova o DuckDNS sozinho).
if [ -n "$DADOS" ] && [ "$(ip_de "$DOMAIN")" != "$PUBLIC_IP" ] \
    && curl -fsS --max-time 8 "https://$DOMAIN/healthz" >/dev/null 2>&1; then
  echo "O servidor do PC ainda está ligado (https://$DOMAIN responde de lá)."
  echo "Feche a janela \"Servidor BreakDesk\" no PC, copie a pasta de novo e rode este comando outra vez."
  exit 1
fi

if [ ! -f .env ]; then
  echo "==> Gerando senhas (.env)"
  cat > .env <<ENV
BREAKDESK_DOMAIN=$DOMAIN
POSTGRES_PASSWORD=$(openssl rand -hex 24)
JWT_SECRET=$(openssl rand -base64 48 | tr -d '\n')
TURN_SECRET=$(openssl rand -hex 32)
TURN_EXTERNAL_IP=
CORS_ORIGINS=tauri://localhost,http://tauri.localhost,https://tauri.localhost
LOG_LEVEL=info
ENV
  chmod 600 .env
else
  sed -i "s|^BREAKDESK_DOMAIN=.*|BREAKDESK_DOMAIN=$DOMAIN|" .env
fi

if [ -n "$DADOS" ]; then
  echo "==> Preparando o servidor (a primeira vez leva alguns minutos)"
  docker compose build server
  docker compose stop server >/dev/null 2>&1 || true
  docker compose up -d --wait postgres
  # O que esta VPS tinha (testes, por exemplo) sai do ar, mas fica guardado aqui.
  BACKUP="backup-$(date +%Y%m%d-%H%M%S).sql"
  (umask 077 && docker compose exec -T postgres pg_dump -U breakdesk breakdesk > "$BACKUP")
  echo "==> Trazendo os dados do PC"
  docker compose run --rm --no-deps -T --user root -v "$DADOS/db:/pc:ro" server node dist/move-cli.js /pc
  # Mesma assinatura: os aplicativos continuam conectados com os acessos que já tinham.
  awk -v s="$PC_JWT" '/^JWT_SECRET=/ {print "JWT_SECRET=" s; next} {print}' .env > .env.novo
  chmod 600 .env.novo && mv .env.novo .env

  if [ -n "$PC_TOKEN" ] && [ "$DOMAIN" = "$PC_DOMINIO" ] && [[ "$DOMAIN" == *.duckdns.org ]]; then
    echo "==> Apontando $DOMAIN para esta VPS ($PUBLIC_IP)"
    # Pela entrada padrão: o token não aparece na lista de processos.
    RESPOSTA="$(printf 'url = "https://www.duckdns.org/update?domains=%s&token=%s&ip=%s"\n' \
      "${DOMAIN%.duckdns.org}" "$PC_TOKEN" "$PUBLIC_IP" | curl -fsS --max-time 20 -K - || true)"
    [ "$RESPOSTA" = OK ] || { echo "O DuckDNS recusou a mudança. Aponte $DOMAIN para $PUBLIC_IP em https://www.duckdns.org e rode de novo."; exit 1; }
  fi
  for _ in $(seq 1 36); do [ "$(ip_de "$DOMAIN")" = "$PUBLIC_IP" ] && break; sleep 5; done
fi

# Relay TURN sobre TLS na 443: precisa de um nome próprio (o HAProxy separa pelo SNI).
TURN_HOST="$( sed -n 's/^TURN_TLS_HOST=//p' .env )"
# Mudou de domínio: o nome padrão do relay acompanha (um nome escolhido à mão fica).
[ "$TURN_HOST" != "turn.$EXISTING_DOMAIN" ] || TURN_HOST=""
TURN_HOST="${TURN_HOST:-turn.$DOMAIN}"
grep -q '^TURN_TLS_HOST=' .env && sed -i "s|^TURN_TLS_HOST=.*|TURN_TLS_HOST=$TURN_HOST|" .env || echo "TURN_TLS_HOST=$TURN_HOST" >> .env
sed -i '/^TURN_URLS=/d' .env
TURN_DNS_OK=1
if ! getent ahostsv4 "$TURN_HOST" | awk '{print $1}' | grep -qx "$PUBLIC_IP"; then
  TURN_DNS_OK=""
  # Sem o DNS do nome do relay, os apps recebem só TURN em UDP/TCP 3478.
  echo "TURN_URLS=turn:$DOMAIN:3478?transport=udp,turn:$DOMAIN:3478?transport=tcp" >> .env
fi

# VPS atrás de NAT 1:1 (AWS, GCP, Azure, Oracle): o TURN precisa anunciar o IP público.
if [ -n "$PRIVATE_IP" ] && [ "$PRIVATE_IP" != "$PUBLIC_IP" ]; then
  sed -i "s|^TURN_EXTERNAL_IP=.*|TURN_EXTERNAL_IP=$PUBLIC_IP/$PRIVATE_IP|" .env
fi

if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  echo "==> Liberando portas no firewall (ufw)"
  ufw allow 80/tcp && ufw allow 443/tcp
  ufw allow 3478/tcp && ufw allow 3478/udp
  ufw allow 49160:49200/udp
fi

# Imagens Ubuntu da Oracle Cloud não usam ufw: o iptables já vem com um REJECT no fim do INPUT.
# O HAProxy (443) e o coturn usam a rede do host e ficariam bloqueados.
abrir_iptables() {
  local rules=/etc/iptables/rules.v4 proto ports rule
  command -v iptables >/dev/null 2>&1 || return 0
  iptables -S INPUT | grep -Eq '^-A INPUT -j (REJECT|DROP)' || return 0
  echo "==> Liberando portas no firewall (iptables)"
  while read -r proto ports; do
    rule="INPUT -p $proto -m $proto --dport $ports -j ACCEPT"
    # shellcheck disable=SC2086
    iptables -C $rule 2>/dev/null || iptables -I $rule
    # Persiste só estas regras; "netfilter-persistent save" gravaria também as do Docker.
    if [ -f "$rules" ] && ! grep -qxF -- "-A $rule" "$rules"; then
      sed -i "0,/^-A INPUT -j \\(REJECT\\|DROP\\)/s//-A $rule\\n&/" "$rules"
    fi
  done <<PORTAS
tcp 443
tcp 3478
udp 3478
udp 49160:49200
PORTAS
}
abrir_iptables

echo "==> Subindo os serviços (a primeira vez leva alguns minutos)"
docker compose up -d --build
# Discos pequenos: remove as sobras do build anterior.
docker image prune -f >/dev/null 2>&1 || true

echo "==> Aguardando o HTTPS de https://$DOMAIN"
ok=""
for _ in $(seq 1 60); do
  if curl -fsS --max-time 5 "https://$DOMAIN/healthz" >/dev/null 2>&1; then ok=1; break; fi
  sleep 5
done
if [ -z "$ok" ]; then
  echo
  echo "O servidor subiu, mas https://$DOMAIN ainda não respondeu."
  echo "Confira: o domínio aponta para $PUBLIC_IP? As portas 80 e 443 estão abertas no painel da VPS?"
  echo "Logs: docker compose -f $(pwd)/docker-compose.yml logs caddy server"
  exit 1
fi

# O TURN sobre TLS usa o certificado de $TURN_HOST emitido pelo Caddy: espera ele existir e
# reinicia o coturn para carregá-lo.
TURN_TLS=""
if [ -n "$TURN_DNS_OK" ]; then
  CERT="/data/caddy/certificates/acme-v02.api.letsencrypt.org-directory/$TURN_HOST/$TURN_HOST.crt"
  for _ in $(seq 1 36); do
    docker compose exec -T caddy test -f "$CERT" && break
    sleep 5
  done
  docker compose restart coturn >/dev/null
  sleep 3
  if echo | timeout 10 openssl s_client -connect "$PUBLIC_IP:443" -servername "$TURN_HOST" 2>/dev/null \
      | grep -q "CN *= *$TURN_HOST\|subject=.*$TURN_HOST"; then
    TURN_TLS=1
  fi
fi

cat <<MSG

============================================================
 Servidor público do BreakDesk pronto!

   Endereço:  https://$DOMAIN
   Relay TURN/TLS na 443:  $( [ -n "$TURN_TLS" ] && echo "ativo ($TURN_HOST)" || echo "INATIVO" )

 Portas que precisam estar abertas no painel da VPS (firewall do provedor):
   TCP 80, 443, 3478   e   UDP 3478, 49160-49200
$( [ -z "$TURN_TLS" ] && printf '\n Para ativar o relay na 443 (redes que só liberam HTTPS): crie o registro DNS\n   %s  ->  %s  e rode este script de novo.\n' "$TURN_HOST" "$PUBLIC_IP" )

 Para gerar o instalador do app já configurado com este servidor:
   BREAKDESK_SERVER=https://$DOMAIN installer/windows/build.sh

 Ou, nos apps já instalados: Configurações -> Geral -> Servidor:
   https://$DOMAIN   -> Aplicar
============================================================
MSG
if [ -n "$DADOS" ]; then
  cat <<MSG
 Dados do PC trazidos: os IDs são os mesmos e os aplicativos não precisam mudar nada.
 O que havia nesta VPS ficou em $(pwd)/$BACKUP
 NÃO abra mais o "Servidor BreakDesk" no PC: ele tomaria o endereço de volta.
============================================================
MSG
fi
