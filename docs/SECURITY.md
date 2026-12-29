# BreakDesk — Modelo de segurança

## Princípios

1. **Consentimento explícito.** Nenhuma tela é transmitida e nenhuma entrada é aceita sem
   autorização de quem controla o computador acessado, de uma destas formas (configurável em
   Configurações → Segurança → "Como aceitar conexões"):
   - **senha temporária** que o usuário vê na tela e repassa ao técnico — gerada pelo CSPRNG do
     sistema (alfabeto sem caracteres ambíguos, 6–12 caracteres), mantida **só na memória**,
     renovada ao fim de cada sessão em que foi usada e após bloqueio por tentativas;
   - **aceite na tela** (botões Aceitar/Recusar com as permissões da sessão);
   - **senha permanente** para acesso sem ninguém na frente do computador — precisa ser
     **definida manualmente** pelo responsável, é guardada apenas como hash Argon2id em
     `secrets.json` e pode ser desligada ("Senhas aceitas") ou removida a qualquer momento.
   O acesso pode ainda ser restrito a uma lista de IDs autorizados.
2. **Visibilidade permanente.** Enquanto houver sessão, o computador acessado mostra uma
   janela indicadora sempre visível (ID/nome de quem acessa, tempo, chat e botão **Encerrar**)
   e o ícone da bandeja muda. Não existe modo oculto.
3. **Encerramento imediato.** O botão Encerrar (janela indicadora, bandeja ou app) derruba a
   PeerConnection localmente — não depende do servidor.
4. **Permissões por sessão.** Controle de mouse/teclado, arquivos e chat são concedidos no
   aceite e podem ser revogados durante a sessão.

## Criptografia (somente bibliotecas/protocolos consolidados)

| Camada | Mecanismo |
|---|---|
| App ↔ servidor | HTTPS/WSS (TLS 1.2+/1.3 via Caddy + Let's Encrypt) |
| Mídia e dados entre computadores | WebRTC: DTLS-SRTP (vídeo) e SCTP sobre DTLS (controle, arquivos, chat) — ponta a ponta, inclusive via TURN (o relay só vê pacotes cifrados) |
| Identidade de dispositivo | Ed25519 (ed25519-dalek no Rust, @noble/ed25519 no web viewer). Chave privada nunca sai do dispositivo |
| Anti-MITM do servidor de sinalização | SDP (que contém a impressão digital DTLS) é **assinado** com a chave Ed25519 do dispositivo; o par verifica e faz *pinning* TOFU por ID. Troca de chave de um ID conhecido gera alerta e a conexão é recusada até o usuário confiar de novo |
| Senhas | Argon2id (contas no servidor; senha permanente de acesso só no host). Senha temporária só em memória; comparação em tempo constante |
| Tokens | JWT HS256 de curta duração (dispositivo 12 h, usuário 7 d) |
| TURN | Credenciais efêmeras (TURN REST API, HMAC com segredo compartilhado com o coturn) |
| TURN sobre TLS (porta 443) | Host (Rust) verifica o certificado do relay pelo repositório do sistema (`rustls-platform-verifier`), incluindo o nome; navegador/WebView pelo próprio verificador. O HAProxy só lê o SNI e não decifra nada |
| IP real atrás do proxy | HAProxy → Caddy com cabeçalho PROXY v2, aceito só de `127.0.0.1`/redes privadas; o servidor confia em `X-Forwarded-For` apenas com `TRUST_PROXY=true` |

## Proteções contra abuso

- Rate limit: registro (20/h por IP), pedidos de conexão (10/min por dispositivo, 60/min por IP, 3 pendentes
  por host), login (5 falhas em 15 min por e-mail+IP e 20 por IP), consulta de dispositivos (60/min por
  IP), mensagens de sinalização (50/s por dispositivo) e eventos de auditoria (60/min, 2 KB cada).
- Senhas de acesso: 5 tentativas erradas por ID de origem → bloqueio de 15 min no host e nova
  senha temporária; a senha trafega apenas pelo canal WebRTC cifrado (o servidor nunca a vê).
  Sessão que aguarda senha expira em 180 s. Somadas todas as origens, 20 erros em 15 min pausam a senha para
  IDs que nunca acertaram (registrar um ID novo é grátis); quem já entrou e o aceite na tela seguem valendo.
- Senha permanente: no mínimo 8 caracteres, com letras e números ou símbolos, e fora das mais óbvias.
- Contas no servidor: a 1ª conta vira administradora e **só pode ser criada no próprio computador do
  servidor**; no PC servidor, a janela lista os administradores ao abrir. O cadastro aberto fica **desligado** por
  padrão (`ALLOW_SELF_REGISTER`). Papéis e conta ativa são conferidos no banco a cada requisição,
  então desativar um técnico corta o acesso na hora. Não é possível remover o último administrador.
- Pedidos pendentes expiram em 60 s; nenhum vídeo é enviado e nenhuma entrada é aceita antes
  da autorização.
- Transferência de arquivos: caminhos recebidos são sanitizados (sem `..`, sem caminhos absolutos),
  gravados apenas na pasta escolhida; nomes duplicados recebem sufixo. Arquivos recebidos são marcados como
  vindos de fora (`Zone.Identifier`): o SmartScreen e o modo protegido do Office valem para eles.
- **Pastas do próprio BreakDesk** (chave do dispositivo, hash da senha, logs, banco e token do servidor)
  não são listadas, lidas nem gravadas pela transferência de arquivos, por nenhum nome ou atalho.
- Cópia de arquivos daqui para fora: aviso na tela e registro na auditoria local já no início
  (`file_requested`), não só quando termina.
- coturn configurado com `denied-peer-ip` para faixas privadas (evita uso do relay para atacar a
  rede interna do servidor), sem multicast e sem CLI.
- `breakdesk-relay` (PC como servidor): liga só duas alocações dele mesmo,
  por dentro. Não alcança a rede interna nem terceiros na internet, então não serve para atacar alguém com o
  IP desta casa. Limites: 200 alocações, 12 por dispositivo e 100
  requisições de controle por segundo. Recebe só o `TURN_SECRET`, por variável de ambiente.
- Portas no roteador (`upnp.mjs`): só com o acesso pela internet ligado, o servidor pede por UPnP as portas
  HTTPS (TCP) e do relay (UDP) para este PC, com validade de 2 h renovada enquanto ele roda. Só conversa
  com aparelhos da rede local. `"upnp": false` no `config.json` desliga.
- **Sempre usar relay** (`forceRelay` no app, `--force-relay` no agente): o computador nunca expõe
  candidatos diretos (IP local ou público) ao outro lado; todo o tráfego passa pelo TURN, ainda
  cifrado de ponta a ponta.
- Bloqueio do mouse e do teclado físicos (Windows): exige a permissão de controle e só descarta
  eventos físicos. Quem está no computador vê o aviso na janela indicadora e sempre pode destravar com
  **Ctrl+Alt+L**; depois disso, quem acessa não consegue bloquear de novo naquela sessão. O bloqueio
  também cai ao encerrar a sessão, perder a conexão, retirar a permissão ou fechar o aplicativo, e o
  Ctrl+Alt+Del nunca é bloqueado. Cada bloqueio e desbloqueio vai para a auditoria local. Limite: o
  Windows não aplica o bloqueio enquanto a janela ativa é de um programa executado como administrador.
- Reinício remoto, telas protegidas e atualização pelo serviço do Windows: ver `SERVICO.md`. O reinício
  exige a permissão de controle, avisa na tela e vai para a auditoria local.
- Teclado na tela remota (Windows): com a tela remota em foco, o teclado inteiro vai para o outro computador,
  inclusive Win+R e Alt+Tab. Win+L só deixa de bloquear este computador por uma política do Windows
  (`DisableLockWorkstation`), que o serviço liga nesse momento e desfaz ao sair da tela remota, depois de 45 s sem
  uso (o bloqueio automático continua valendo), se o aplicativo fechar ou cair e na próxima vez que o serviço
  abrir. Quem já tinha a política definida continua com ela. Ctrl+Alt+Del sempre fica neste computador.
- Resolução do monitor remoto: exige a permissão de controle, não é gravada no Windows e volta à do
  usuário no fim da sessão. Cada troca vai para a auditoria local.
- Métricas de qualidade só são aceitas do viewer da própria sessão ativa e com intervalo mínimo
  (4 s); valores fora de faixa são recusados pela validação do servidor.

## Privacidade

- O histórico que um dispositivo consulta no servidor não mostra o IP do outro lado; só quem foi procurado
  vê o IP de quem pediu acesso. No aceite por senha, os candidatos diretos do WebRTC ainda revelam o IP ao outro
  lado antes da senha; "Sempre usar relay" evita isso.
- Auditoria e histórico do servidor são apagados depois de 190 dias (`RETENTION_DAYS`, 0 desliga).
- **Tempo de uso** (desligado por padrão): fica só no próprio computador, por 90 dias, e nunca vai para o
  servidor. Só uma sessão aberta com a senha permanente lê, liga ou desliga; tudo isso entra na auditoria
  local. Guarda programas e horários, nunca tela, teclas ou títulos de janela. Os sites são uma
  escolha à parte: só o endereço principal, sem janelas anônimas nem texto digitado (ver `SERVICO.md`). Quem usa o computador
  vê um aviso enquanto o registro está ligado: não existe modo escondido.
- O texto do chat e os nomes de arquivos não vão para os logs. Os nomes ficam só na auditoria local.

## Limites conhecidos

- **Quem recebe permissão de controlar o mouse e o teclado pode tudo o que a pessoa logada pode**, inclusive
  abrir pastas e enviar arquivos por outros programas. As pastas protegidas valem para a transferência.
- Qualquer pessoa com o endereço do servidor pode registrar um dispositivo e pedir acesso. O que protege o
  computador é a senha ou o aceite.
- Na rede local, o aplicativo fala com o PC servidor por HTTP. A sessão em si continua cifrada de ponta a ponta.
- O instalador não tem certificado de assinatura de código; as atualizações são assinadas (minisign).
- Trocar a senha de uma conta do servidor não derruba os tokens já emitidos (até 7 dias); desativar a conta, sim.
- Dependências: `cargo audit` e `npm audit`; exceções justificadas em `.cargo/audit.toml`.

## Auditoria

- Servidor: tabela `audit_log` (registro de dispositivo, autenticação, login/falha, pedidos,
  aceite/recusa, fim de sessão com duração e motivo, eventos relatados pelos clientes).
- Servidor (administração): criação/alteração de unidades, usuários (sem registrar senhas) e dispositivos.
- Host: arquivo local JSONL com pedidos recebidos, aceites (na tela ou por senha, com o tipo de
  senha), recusas, falhas de senha, renovação da senha temporária, definição/remoção da senha
  permanente, mudanças nas regras de acesso, transferências de arquivos e encerramentos —
  visível em Histórico → Auditoria local. A senha em si nunca é registrada.

## Notas legais / operacionais

- **OpenH264 compilado a partir do código-fonte** não é coberto pela licença de patentes
  MPEG LA paga pela Cisco (que cobre apenas os binários oficiais baixados da Cisco). Para
  distribuição comercial, baixe o binário oficial em tempo de execução ou use o codificador
  H.264 do Windows (Media Foundation), cujas royalties são cobertas pela licença do Windows.
  Desde a Fase 2 o host no Windows já usa o Media Foundation por padrão; o OpenH264 só entra
  quando não há nenhum MFT H.264 utilizável (ex.: Windows N sem o Media Feature Pack) ou com
  `BREAKDESK_ENCODER=openh264`. O painel de estatísticas mostra qual codificador está em uso.
- Use o BreakDesk apenas em computadores próprios ou com autorização do proprietário.
