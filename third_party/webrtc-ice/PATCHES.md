# webrtc-ice 0.17.2 — cópia com patch do BreakDesk

Origem: crate `webrtc-ice` 0.17.2 (https://github.com/webrtc-rs/webrtc, licença MIT OU Apache-2.0,
textos em `LICENSE-MIT` e `LICENSE-APACHE`). Usada pelo workspace via `[patch.crates-io]`.

Alterações:
- `src/agent/turn_stream.rs` (novo): adaptador que transporta TURN sobre TCP e TLS
  (enquadramento de STUN/ChannelData conforme RFC 8656 §3.1); TLS com rustls e verificação do
  certificado pelo repositório de certificados do sistema (`rustls-platform-verifier`).
- `src/agent/agent_gather.rs`: candidatos relay para `turn:…?transport=tcp` e `turns:` (no
  original, só TURN/UDP; os demais casos estavam marcados como TODO).
- `Cargo.toml`: dependências `rustls`, `tokio-rustls`, `rustls-platform-verifier`; sem o exemplo
  `ping_pong` (a pasta `examples/` e o `Cargo.lock` do pacote não foram copiados).
- `src/agent/agent_gather.rs`: tempo de retransmissão (RTO) de 3 s para TURN sobre TCP/TLS (o
  transporte já é confiável; no UDP fica o padrão).

O TLS do túnel usa o provedor `ring` do rustls (ver o comentário em `tls_config`).

Testado de ponta a ponta em `e2e/run-restricted.sh` (relay só por `turns:` na 443).

Ao atualizar o `webrtc`, refazer o patch sobre a versão nova do `webrtc-ice` ou removê-lo se o
upstream passar a suportar TURN/TCP e TURN/TLS.
