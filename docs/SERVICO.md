# Serviço do BreakDesk para Windows

`BreakDeskService.exe` (crate `service/`) roda como SYSTEM e faz só o que um programa comum não
consegue. Sem ele o aplicativo funciona como antes, com menos recursos.

| O que resolve | Como |
|---|---|
| Aviso de administrador (UAC), tela de bloqueio, Ctrl+Alt+Del | O **auxiliar** captura e digita na área de trabalho protegida |
| Controlar programas abertos como administrador | Todo mouse/teclado remoto passa pelo auxiliar |
| Reiniciar e voltar sozinho | O **atendimento da tela de login** responde com o mesmo ID antes de alguém entrar |
| Atualizar sem o "Sim" do Windows | O serviço confere a assinatura e roda o instalador |
| Tempo de uso, mesmo com o aplicativo fechado | O auxiliar olha o programa da frente; o serviço marca os minutos ligado |

## Um executável, três papéis

- `run`: o serviço (sessão 0). A cada segundo decide o que roda em cada sessão do Windows.
- `helper`: um por sessão com usuário na tela. Atende só o `BreakDesk.exe` daquela sessão.
- `login`: na tela de login, só quando **ninguém** está logado em nenhuma sessão, e só se houver
  senha permanente aceita ou um bilhete de volta válido. Sem arquivos e sem chat: não há usuário, e
  o processo é SYSTEM. Quando alguém entra, encerra (`handover`) e o aplicativo assume.

`install`, `uninstall` e `stop` são usados pelo instalador.

## Reiniciar e voltar

1. Quem acessa pede (`restart`, exige permissão de controle). O host cria um bilhete aleatório de
   256 bits, guarda **só o hash** no serviço, e o Windows avisa o usuário e reinicia em 5 segundos.
2. O bilhete vai para quem pediu pelo canal cifrado (`comeback`). Vale uma vez, por 30 minutos, só
   para o ID que pediu, e dispensa um novo aceite.
3. Quem acessa tenta a cada 8 segundos, por até 20 minutos. Na tela de login recebe outro bilhete,
   que o leva para o aplicativo depois que alguém entra no Windows.

No computador que roda o **servidor**, o reinício remoto fica desligado: o servidor só abre depois
que alguém entra no Windows, então ninguém conseguiria voltar.

## Tempo de uso

Desligado até alguém ligar, nas configurações daquele computador ou de longe com a senha permanente.

- A cada 5 segundos o auxiliar soma o tempo do programa que está na frente. Sem mouse nem teclado por
  5 minutos, ou com a tela bloqueada, conta como parado. Acesso remoto conta como uso.
- Grava só totais por dia: arquivo e nome do programa, segundos por hora, minutos ligado. Nunca título
  de janela, tecla ou imagem.
- Um arquivo por dia em `uso\`, na pasta do SYSTEM, por 90 dias. Mais de 3 minutos sem marcação é
  computador desligado ou em suspensão.
- Não passa pelo servidor: sai do computador só dentro de uma sessão aberta com a senha permanente.
- Enquanto está ligado, o aplicativo mostra um aviso fixo a quem usa o computador, e avisa na hora
  quando é ligado de longe.

### Sites

Outra escolha, também desligada; só liga com o tempo de uso ligado, e desligar o tempo de uso desliga os dois.

- Quando o Chrome, o Edge ou o Firefox está na frente, o auxiliar lê a barra de endereço por UI Automation
  (o caminho dos leitores de tela), sem entrar na página, e guarda só o endereço principal, sem `www.`.
- Com o cursor na barra não lê nada: o que está sendo digitado não é uma página. Texto digitado e largado
  ali também não conta enquanto o título da janela não mudar.
- Janela anônima é reconhecida pelo nome que o navegador dá a ela, em qualquer idioma; nome desconhecido conta como
  anônima. Páginas do próprio navegador, arquivos e nomes de rede sem ponto não são sites.
- O tempo de cada site também continua no programa (`in_sites` diz quanto), para nada contar duas vezes.
- Tem uma thread própria e 2 segundos de paciência: um navegador travado não para o registro.
- Se uma versão nova do navegador mudar a barra, o tempo volta a contar só no programa, e o `servico.log`
  diz `sem barra de endereço`.

### Bloqueio de sites

O serviço escreve a lista nas políticas que o Chrome, o Edge (`URLBlocklist`) e o Firefox (`WebsiteFilter`) já
leem, e quem bloqueia é o navegador. Por isso ele mostra "Gerenciado pela sua organização".

- Um site bloqueado leva junto tudo que há dentro dele (`m.youtube.com`). `com.br` e parecidos são recusados.
- Se a empresa já usa essas listas, os itens dela ficam: o serviço só muda e só apaga os que ele escreveu
  (`sites-bloqueados.json`). Desinstalar libera tudo e não deixa chaves vazias.
- Ao iniciar, o serviço põe de volta o que alguém tiver tirado.
- Vale na hora em um navegador aberto depois da mudança. O Chrome e o Edge que já estavam abertos só releem a
  lista de tempos em tempos (15 minutos, pela documentação); o Firefox, só depois de fechado e aberto.
- Só muda a lista quem abriu a sessão com a senha permanente. No próprio computador ela só aparece.
- Um administrador do Windows consegue desfazer, e um navegador portátil ou de outra marca não obedece.

## Segurança

- Canais (named pipes) recusam acesso pela rede. O serviço só atende o `BreakDesk.exe` da própria
  pasta, onde só administrador grava; o aplicativo só fala com um canal que pertence ao SYSTEM.
- A lista de pedidos é fechada (`ServiceMsg`). Nenhum executa um comando ou abre um arquivo
  escolhido por quem pede.
- A atualização é conferida de novo dentro do serviço com a chave pública compilada nele, e só
  versão mais nova é aceita.
- A chave do computador e os hashes ficam no perfil do SYSTEM
  (`%SystemRoot%\System32\config\systemprofile\AppData\Local\BreakDesk`), que usuários comuns não
  abrem. A desinstalação apaga essa pasta.
- Win+L na tela remota precisa da política `DisableLockWorkstation` do usuário: vale só enquanto o aplicativo
  mantém a conexão aberta, e o valor anterior fica gravado para ser desfeito mesmo após uma queda (`win_l.rs`).
- Ctrl+Alt+Del precisa da política `SoftwareSASGeneration`: o serviço a liga só durante o pedido e
  devolve o valor anterior.
- **Risco que fica:** um programa malicioso já rodando com o mesmo usuário pode adulterar o próprio
  BreakDesk e, por ele, usar o auxiliar. O Windows não separa programas do mesmo usuário.

## Limites

- O bloqueio de mouse e teclado físicos não vale nas telas protegidas.
- Com dois usuários logados ao mesmo tempo (troca rápida), só a sessão que está na tela tem auxiliar.
- Na tela de login de um PC sem senha permanente, só entra quem pediu o reinício.
- Log: `servico.log`, na pasta acima (abrir como administrador).
