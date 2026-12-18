//! BreakDesk patch: TURN over TCP and over TLS (`turn:...?transport=tcp` and `turns:`).
//!
//! Upstream webrtc-ice only gathers relay candidates over UDP (the TCP/TLS branches are a
//! `TODO`). Corporate networks often allow nothing but outbound TCP 443, so the host side of
//! a remote-support session must be able to reach the relay the same way browsers do.
//!
//! The TURN client from the `turn` crate is transport-agnostic: it reads and writes whole
//! STUN messages / ChannelData frames through a [`Conn`]. Over a byte stream those frames are
//! simply concatenated (RFC 8656 §3.1, RFC 5766 §2.1). ChannelData is padded to a multiple of
//! four bytes (the `turn` crate already pads when encoding), so this adapter only has to cut
//! the stream back into frames on read and write each frame whole on send.

use std::any::Any;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadHalf, WriteHalf};
use tokio::net::TcpStream;
use tokio::sync::Mutex;
use util::Conn;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const STUN_HEADER: usize = 20;
const CHANNEL_DATA_HEADER: usize = 4;

trait Stream: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Stream for T {}

/// A connected TCP or TLS stream to a TURN server, presented as a datagram [`Conn`].
pub(crate) struct TurnStreamConn {
    reader: Mutex<ReadHalf<Box<dyn Stream>>>,
    writer: Mutex<WriteHalf<Box<dyn Stream>>>,
    local: SocketAddr,
    remote: SocketAddr,
}

/// Connects to `host:port`, over TLS when `tls` is set. The server certificate is checked
/// against the operating system's trust store, with `host` as the expected name.
pub(crate) async fn dial(host: &str, port: u16, tls: bool) -> std::io::Result<TurnStreamConn> {
    let tcp = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect((host, port)))
        .await
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "TURN connect timeout"))??;
    tcp.set_nodelay(true)?;
    let (local, remote) = (tcp.local_addr()?, tcp.peer_addr()?);
    let stream: Box<dyn Stream> = if tls {
        let connector = tokio_rustls::TlsConnector::from(tls_config()?);
        let name = rustls::pki_types::ServerName::try_from(host.to_string())
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
        let tls = tokio::time::timeout(CONNECT_TIMEOUT, connector.connect(name, tcp))
            .await
            .map_err(|_| {
                std::io::Error::new(std::io::ErrorKind::TimedOut, "TLS handshake timeout")
            })??;
        Box::new(tls)
    } else {
        Box::new(tcp)
    };
    let (r, w) = tokio::io::split(stream);
    Ok(TurnStreamConn {
        reader: Mutex::new(r),
        writer: Mutex::new(w),
        local,
        remote,
    })
}

fn tls_config() -> std::io::Result<Arc<rustls::ClientConfig>> {
    use rustls_platform_verifier::BuilderVerifierExt;
    // `ring` de propósito: `aws-lc-rs` exige CMake/NASM para compilar no Windows. rustls ≥ 0.23.47
    // marca o provedor `ring` como obsoleto por não ter troca de chaves pós-quântica; aqui o túnel
    // só carrega tráfego que já é cifrado de ponta a ponta (DTLS/SRTP) entre host e viewer.
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let cfg = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .and_then(|b| b.with_platform_verifier())
        .map_err(std::io::Error::other)?
        .with_no_client_auth();
    Ok(Arc::new(cfg))
}

/// Total length on the wire of the frame whose first four bytes are `head`.
pub(crate) fn frame_len(head: [u8; 4]) -> Option<usize> {
    let len = u16::from_be_bytes([head[2], head[3]]) as usize;
    match head[0] >> 6 {
        // STUN: 20-byte header + attributes (always a multiple of 4).
        0b00 => Some(STUN_HEADER + len),
        // ChannelData (channel numbers 0x4000..=0x7FFF), padded to 4 bytes over streams.
        0b01 => Some(CHANNEL_DATA_HEADER + len.div_ceil(4) * 4),
        _ => None,
    }
}

fn err(e: std::io::Error) -> util::Error {
    util::Error::from(e)
}

#[async_trait]
impl Conn for TurnStreamConn {
    async fn connect(&self, _addr: SocketAddr) -> util::Result<()> {
        Err(util::Error::Other("already connected".into()))
    }

    async fn recv(&self, buf: &mut [u8]) -> util::Result<usize> {
        Ok(self.recv_from(buf).await?.0)
    }

    async fn recv_from(&self, buf: &mut [u8]) -> util::Result<(usize, SocketAddr)> {
        let mut r = self.reader.lock().await;
        let mut head = [0u8; 4];
        r.read_exact(&mut head).await.map_err(err)?;
        let total =
            frame_len(head).ok_or_else(|| util::Error::Other("invalid TURN frame".into()))?;
        if total > buf.len() || total < 4 {
            return Err(util::Error::Other(format!(
                "TURN frame too large ({total} bytes)"
            )));
        }
        buf[..4].copy_from_slice(&head);
        r.read_exact(&mut buf[4..total]).await.map_err(err)?;
        Ok((total, self.remote))
    }

    async fn send(&self, buf: &[u8]) -> util::Result<usize> {
        self.send_to(buf, self.remote).await
    }

    /// Every frame goes to the TURN server this stream is connected to.
    async fn send_to(&self, buf: &[u8], _target: SocketAddr) -> util::Result<usize> {
        let mut w = self.writer.lock().await;
        w.write_all(buf).await.map_err(err)?;
        w.flush().await.map_err(err)?;
        Ok(buf.len())
    }

    fn local_addr(&self) -> util::Result<SocketAddr> {
        Ok(self.local)
    }

    fn remote_addr(&self) -> Option<SocketAddr> {
        Some(self.remote)
    }

    async fn close(&self) -> util::Result<()> {
        let _ = self.writer.lock().await.shutdown().await;
        Ok(())
    }

    fn as_any(&self) -> &(dyn Any + Send + Sync) {
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_lengths() {
        // STUN Binding request with 8 bytes of attributes.
        assert_eq!(frame_len([0x00, 0x01, 0x00, 0x08]), Some(28));
        // ChannelData 0x4000 with 5 bytes of payload → padded to 8.
        assert_eq!(frame_len([0x40, 0x00, 0x00, 0x05]), Some(12));
        assert_eq!(frame_len([0x7f, 0xff, 0x00, 0x08]), Some(12));
        // Anything else is not TURN.
        assert_eq!(frame_len([0x80, 0x00, 0x00, 0x00]), None);
    }

    #[tokio::test]
    async fn splits_concatenated_frames() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            // A STUN message, then ChannelData with padding, written in one go.
            let mut bytes = vec![0x01, 0x01, 0x00, 0x04];
            bytes.extend_from_slice(&[0x21, 0x12, 0xa4, 0x42]);
            bytes.extend_from_slice(&[7u8; 12]);
            bytes.extend_from_slice(&[0xaa; 4]);
            bytes.extend_from_slice(&[0x40, 0x01, 0x00, 0x03, 1, 2, 3, 0]);
            s.write_all(&bytes).await.unwrap();
            let mut echo = [0u8; 6];
            s.read_exact(&mut echo).await.unwrap();
            echo
        });
        let c = dial("127.0.0.1", addr.port(), false).await.unwrap();
        let mut buf = vec![0u8; 1500];
        let (n, from) = c.recv_from(&mut buf).await.unwrap();
        assert_eq!((n, from), (24, addr));
        let (n, _) = c.recv_from(&mut buf).await.unwrap();
        assert_eq!(&buf[..n], &[0x40, 0x01, 0x00, 0x03, 1, 2, 3, 0]);
        c.send_to(&[9, 8, 7, 6, 5, 4], addr).await.unwrap();
        assert_eq!(server.await.unwrap(), [9, 8, 7, 6, 5, 4]);
    }
}
