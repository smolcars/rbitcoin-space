//! How a crawl opens a connection.

use std::future::Future;
use std::io::ErrorKind;
use std::net::SocketAddr;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::{Instant, timeout, timeout_at};

use crate::Failure;
use crate::endpoint::{Endpoint, Family, Host};
use crate::onion;

/// Opens connections for a crawl, and says how many of each family it will hold open at once.
pub trait Dial: Send + Sync + 'static {
    type Stream: AsyncRead + AsyncWrite + Unpin + Send + 'static;

    /// Connections of `family` open at once. Zero means this dialer cannot reach the family: its
    /// endpoints are counted as known and never tried.
    fn slots(&self, family: Family) -> usize;

    /// Opens a connection to `endpoint`, within a time limit of the dialer's own.
    fn dial(
        &self,
        endpoint: Endpoint,
    ) -> impl Future<Output = Result<Self::Stream, Failure>> + Send;
}

/// Plain TCP for IPv4 and IPv6, and a Tor client's SOCKS port for Tor services where there is
/// one. An IP address is never dialled through Tor, and a Tor service never without it.
#[derive(Clone, Copy, Debug)]
pub struct Tcp {
    pub connect: Duration,
    pub ipv4: usize,
    /// Zero on a host with no IPv6 route: IPv6 is then reported as unmeasured, not as failures.
    pub ipv6: usize,
    /// `None` where no Tor client is at hand: Tor services are then known and never tried.
    pub tor: Option<Tor>,
}

/// A Tor client to reach Tor services through.
#[derive(Clone, Copy, Debug)]
pub struct Tor {
    /// The client's SOCKS port. It is the operator's own, never an address a peer gave.
    pub proxy: SocketAddr,
    /// Connections through it at once. Each costs the client circuits to build.
    pub slots: usize,
    /// How long Tor has to reach a service: finding it and meeting it takes several relays'
    /// time, so this is longer than a TCP connection's.
    pub connect: Duration,
}

impl Dial for Tcp {
    type Stream = TcpStream;

    fn slots(&self, family: Family) -> usize {
        match family {
            Family::Ipv4 => self.ipv4,
            Family::Ipv6 => self.ipv6,
            Family::OnionV3 => self.tor.map_or(0, |tor| tor.slots),
        }
    }

    async fn dial(&self, endpoint: Endpoint) -> Result<TcpStream, Failure> {
        let socket = match endpoint.host() {
            Host::OnionV3(key) => {
                let Some(tor) = self.tor else {
                    return Err(Failure::Local);
                };
                return through(tor, &onion::name(&key), endpoint.port()).await;
            }
            Host::V4(_) | Host::V6(_) => endpoint.socket(),
        };
        let Some(socket) = socket else {
            return Err(Failure::Unreachable);
        };
        match timeout(self.connect, TcpStream::connect(socket)).await {
            Ok(Ok(stream)) => {
                // Our messages are a few small writes: none should wait to be batched.
                let _ = stream.set_nodelay(true);
                Ok(stream)
            }
            Ok(Err(error)) => Err(match error.kind() {
                ErrorKind::TimedOut => Failure::ConnectTimeout,
                ErrorKind::ConnectionRefused
                | ErrorKind::ConnectionReset
                | ErrorKind::ConnectionAborted
                | ErrorKind::HostUnreachable
                | ErrorKind::NetworkUnreachable => Failure::Unreachable,
                // Out of sockets or ports, or refused by this host: not the endpoint's doing.
                _ => Failure::Local,
            }),
            Err(_) => Err(Failure::ConnectTimeout),
        }
    }
}

/// SOCKS 5 (RFC 1928), as much of it as asking Tor for a service takes.
const SOCKS: u8 = 5;
const NO_AUTHENTICATION: u8 = 0;
const CONNECT: u8 = 1;
const BY_NAME: u8 = 3;
/// How long the Tor client has to say it is there, when a round asks before using it. A client
/// busy with another round's services answers in seconds, not at once.
const READY: Duration = Duration::from_secs(15);

impl Tor {
    /// Whether a Tor client answers at the proxy's address and will take a request from us. A
    /// round asks before it gives Tor services any slots, so a client that is down leaves the
    /// family unmeasured rather than failed.
    pub async fn ready(&self) -> bool {
        timeout(READY, greet(self.proxy))
            .await
            .is_ok_and(|s| s.is_ok())
    }
}

/// A connection to the Tor client that has agreed to take a request without a password.
async fn greet(proxy: SocketAddr) -> Result<TcpStream, Failure> {
    let mut stream = TcpStream::connect(proxy)
        .await
        .map_err(|_| Failure::Local)?;
    let _ = stream.set_nodelay(true);
    agree(&mut stream).await?;
    Ok(stream)
}

/// Asks the Tor client for a connection to the service called `name`. What comes back is the
/// stream to the service itself: Tor carries the bytes and reads none of them.
async fn through(tor: Tor, name: &str, port: u16) -> Result<TcpStream, Failure> {
    // One limit over both steps. A client too busy to greet us in that time is our own trouble;
    // one that greets us and then finds no service in it is the service's.
    let by = Instant::now() + tor.connect;
    let mut stream = timeout_at(by, greet(tor.proxy))
        .await
        .map_err(|_| Failure::Local)??;
    match timeout_at(by, ask(&mut stream, name, port)).await {
        Ok(Ok(())) => Ok(stream),
        Ok(Err(failure)) => Err(failure),
        Err(_) => Err(Failure::ConnectTimeout),
    }
}

/// The opening of SOCKS: we offer to speak without a password, and the client must agree.
async fn agree<S: AsyncRead + AsyncWrite + Unpin>(stream: &mut S) -> Result<(), Failure> {
    let hello = [SOCKS, 1, NO_AUTHENTICATION];
    stream.write_all(&hello).await.map_err(|_| Failure::Local)?;
    let mut chosen = [0u8; 2];
    stream
        .read_exact(&mut chosen)
        .await
        .map_err(|_| Failure::Local)?;
    if chosen != [SOCKS, NO_AUTHENTICATION] {
        return Err(Failure::Local);
    }
    Ok(())
}

/// The request for `name` and the client's answer, read to its last byte so the stream is left
/// at the service's first.
///
/// A failure of the client (gone, not SOCKS, an answer we cannot read) is ours and is `Local`;
/// only what the client says of the service is counted against the endpoint.
async fn ask<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    name: &str,
    port: u16,
) -> Result<(), Failure> {
    let Ok(length) = u8::try_from(name.len()) else {
        return Err(Failure::Local);
    };
    let mut request = Vec::with_capacity(7 + name.len());
    request.extend_from_slice(&[SOCKS, CONNECT, 0, BY_NAME, length]);
    request.extend_from_slice(name.as_bytes());
    request.extend_from_slice(&port.to_be_bytes());
    stream
        .write_all(&request)
        .await
        .map_err(|_| Failure::Local)?;
    let mut head = [0u8; 4];
    stream
        .read_exact(&mut head)
        .await
        .map_err(|_| Failure::Local)?;
    let [version, reply, _, bound] = head;
    if version != SOCKS {
        return Err(Failure::Local);
    }
    match reply {
        0 => {}
        // Network unreachable, host unreachable, connection refused: Tor found no such service,
        // or the service has nothing on this port. A general failure is Tor's answer to a key
        // that is no service's at all, which peers are free to advertise.
        1 | 3..=5 => return Err(Failure::Unreachable),
        // Tor's own codes for a service (its proposal 304), which Arti always sends: no
        // descriptor, a bad one, a failed introduction or rendezvous, a service that wants a
        // key from its clients, or a name that is no service's.
        0xf0..=0xf6 => return Err(Failure::Unreachable),
        // "TTL expired" is how Tor says it gave up waiting for the service, and its own code
        // for an introduction that timed out.
        6 | 0xf7 => return Err(Failure::ConnectTimeout),
        // A refusal by the client's own rules, or a code SOCKS does not have: the client's
        // trouble, which says nothing of the service.
        _ => return Err(Failure::Local),
    }
    // The address the client bound, which nothing uses.
    let rest = match bound {
        1 => 4 + 2,
        4 => 16 + 2,
        BY_NAME => {
            let mut length = [0u8; 1];
            stream
                .read_exact(&mut length)
                .await
                .map_err(|_| Failure::Local)?;
            usize::from(u8::from_be_bytes(length)) + 2
        }
        _ => return Err(Failure::Local),
    };
    let mut skipped = [0u8; 255 + 2];
    let skipped = skipped.get_mut(..rest).ok_or(Failure::Local)?;
    stream
        .read_exact(skipped)
        .await
        .map_err(|_| Failure::Local)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::indexing_slicing, clippy::panic)]
    use tokio::io::duplex;

    use super::*;

    const NAME: &str = "aaaqeayeaudaocajbifqydiob4ibceqtcqkrmfyydenbwha5dyp3kead.onion";

    /// A Tor client in memory: it agrees to speak, reads one request, checks it names `NAME` on
    /// port 8333, sends `answer`, and then `after` as the service's own first bytes.
    async fn asked(answer: &'static [u8], after: &'static [u8]) -> (Result<(), Failure>, Vec<u8>) {
        let (mut ours, mut client) = duplex(1024);
        let tor = tokio::spawn(async move {
            let mut hello = [0u8; 3];
            client.read_exact(&mut hello).await.unwrap();
            assert_eq!(hello, [5, 1, 0]);
            client.write_all(&[5, 0]).await.unwrap();
            let mut request = vec![0u8; 5 + NAME.len() + 2];
            client.read_exact(&mut request).await.unwrap();
            assert_eq!(&request[..5], [5, 1, 0, 3, 62]);
            assert_eq!(&request[5..67], NAME.as_bytes());
            assert_eq!(&request[67..], 8333u16.to_be_bytes());
            client.write_all(answer).await.unwrap();
            client.write_all(after).await.unwrap();
        });
        agree(&mut ours).await.unwrap();
        let outcome = ask(&mut ours, NAME, 8333).await;
        tor.await.unwrap();
        let mut rest = Vec::new();
        ours.read_to_end(&mut rest).await.unwrap();
        (outcome, rest)
    }

    #[tokio::test]
    async fn a_service_is_asked_for_by_name_and_the_stream_is_left_at_its_first_byte() {
        // The bound address in each of the three forms SOCKS has for it.
        let v4: &[u8] = &[5, 0, 0, 1, 0, 0, 0, 0, 0, 0];
        let v6: &[u8] = &[
            5, 0, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        ];
        let named: &[u8] = &[5, 0, 0, 3, 3, b't', b'o', b'r', 0, 0];
        for answer in [v4, v6, named] {
            assert_eq!(asked(answer, b"hello").await, (Ok(()), b"hello".to_vec()));
        }
    }

    #[tokio::test]
    async fn what_tor_says_of_a_service_is_the_endpoint_s_and_its_own_trouble_is_ours() {
        for (reply, failure) in [
            (1, Failure::Unreachable),
            (2, Failure::Local),
            (3, Failure::Unreachable),
            (4, Failure::Unreachable),
            (5, Failure::Unreachable),
            (6, Failure::ConnectTimeout),
            (7, Failure::Local),
            (8, Failure::Local),
            (0xef, Failure::Local),
            (0xf0, Failure::Unreachable),
            (0xf2, Failure::Unreachable),
            (0xf6, Failure::Unreachable),
            (0xf7, Failure::ConnectTimeout),
            (0xf8, Failure::Local),
        ] {
            let answer: &'static [u8] = Box::leak(Box::new([5, reply, 0, 1, 0, 0, 0, 0, 0, 0]));
            assert_eq!(asked(answer, b"").await.0, Err(failure), "reply {reply}");
        }
    }

    #[tokio::test]
    async fn an_answer_that_is_not_socks_or_stops_short_is_our_own_failure() {
        // Another protocol's answer, an address form SOCKS does not have, and a client that
        // hangs up part way through.
        assert_eq!(asked(b"HTTP/1.1 400", b"").await.0, Err(Failure::Local));
        assert_eq!(asked(&[5, 0, 0, 9, 0, 0], b"").await.0, Err(Failure::Local));
        assert_eq!(asked(&[5, 0, 0, 1, 0, 0], b"").await.0, Err(Failure::Local));
        assert_eq!(asked(&[5], b"").await.0, Err(Failure::Local));
    }

    #[tokio::test]
    async fn a_client_that_wants_a_password_or_is_not_socks_is_not_used() {
        for chosen in [[5, 2], [5, 0xff], [4, 0], *b"HT"] {
            let (mut ours, mut client) = duplex(64);
            let tor = tokio::spawn(async move {
                let mut hello = [0u8; 3];
                client.read_exact(&mut hello).await.unwrap();
                client.write_all(&chosen).await.unwrap();
            });
            assert_eq!(agree(&mut ours).await, Err(Failure::Local));
            tor.await.unwrap();
        }
    }

    #[tokio::test]
    async fn tor_services_have_no_slots_and_are_not_dialled_without_a_tor_client() {
        let tcp = Tcp {
            connect: Duration::from_secs(1),
            ipv4: 8,
            ipv6: 0,
            tor: None,
        };
        assert_eq!(tcp.slots(Family::OnionV3), 0);
        let service = Endpoint::onion_v3([7; 32], 8333).unwrap();
        assert_eq!(tcp.dial(service).await.err(), Some(Failure::Local));
        let tor = Tor {
            proxy: "127.0.0.1:9050".parse().unwrap(),
            slots: 32,
            connect: Duration::from_secs(30),
        };
        assert_eq!(
            Tcp {
                tor: Some(tor),
                ..tcp
            }
            .slots(Family::OnionV3),
            32
        );
    }
}
