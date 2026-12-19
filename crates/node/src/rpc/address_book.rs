//! Reduce getnodeaddresses to distinct IP endpoints as the rows decode.
use std::collections::HashMap;
use std::fmt;
use std::net::{IpAddr, SocketAddr};

use serde::de::{Error as _, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};

use super::{Error, Rpc};

mod geography;
pub use geography::{Distribution, Geography};

const MAX_ROWS: usize = 16_384;
/// The service bit of an address that accepts the encrypted transport (BIP 324).
const P2P_V2: u64 = 1 << 11;

/// Each endpoint, and whether it is advertised as accepting the encrypted transport.
///
/// Deliberately neither serializable nor printable. The addresses leave it one way,
/// [`AddressBook::into_endpoints`], and no caller of that may keep, log or serve one.
pub struct AddressBook(HashMap<SocketAddr, bool>);

impl AddressBook {
    pub fn counts(&self) -> (u32, u32) {
        let ipv4 = self.0.keys().filter(|s| s.is_ipv4()).count();
        (ipv4 as u32, (self.0.len() - ipv4) as u32)
    }

    /// Combine books without exposing their contents to the caller.
    pub fn merge(&mut self, other: Self) {
        for (endpoint, v2) in other.0 {
            *self.0.entry(endpoint).or_default() |= v2;
        }
    }

    pub fn contains(&self, endpoint: &SocketAddr) -> bool {
        self.0.contains_key(endpoint)
    }

    /// The endpoints themselves, each with whether it is advertised as accepting the encrypted
    /// transport, for the network observer to connect to where a chain has no DNS seeds. The
    /// book is spent.
    pub fn into_endpoints(self) -> impl Iterator<Item = (SocketAddr, bool)> {
        self.0.into_iter()
    }
}

impl Rpc {
    /// Ask for one extra row so a truncated book cannot appear complete.
    pub async fn address_book(&self) -> Result<AddressBook, Error> {
        self.call("getnodeaddresses", [MAX_ROWS + 1]).await
    }
}

#[derive(Deserialize)]
struct Entry {
    network: String,
    address: String,
    port: u16,
    /// Only a hint of the transport to try first. Absent, or anything but a number, it says
    /// nothing, and never costs the book its row.
    #[serde(default)]
    services: serde_json::Value,
}

impl<'de> Deserialize<'de> for AddressBook {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Book;
        impl<'de> Visitor<'de> for Book {
            type Value = AddressBook;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("an array of known endpoints")
            }

            fn visit_seq<A: SeqAccess<'de>>(self, mut rows: A) -> Result<AddressBook, A::Error> {
                let mut endpoints = HashMap::new();
                let mut count = 0;
                while let Some(row) = rows.next_element::<Entry>()? {
                    count += 1;
                    if count > MAX_ROWS {
                        return Err(A::Error::custom("address book exceeds row limit"));
                    }
                    if matches!(row.network.as_str(), "onion" | "i2p" | "cjdns") {
                        continue;
                    }
                    if row.port == 0 {
                        return Err(A::Error::custom("invalid IP endpoint port"));
                    }
                    let ip = match (row.network.as_str(), row.address.parse::<IpAddr>()) {
                        ("ipv4", Ok(ip @ IpAddr::V4(_))) | ("ipv6", Ok(ip @ IpAddr::V6(_))) => ip,
                        _ => return Err(A::Error::custom("invalid address book entry")),
                    };
                    *endpoints.entry(SocketAddr::new(ip, row.port)).or_default() |=
                        row.services.as_u64().is_some_and(|s| s & P2P_V2 != 0);
                }
                Ok(AddressBook(endpoints))
            }
        }
        d.deserialize_seq(Book)
    }
}

#[cfg(test)]
mod tests {
    // Only test-owned loopback sockets and constructed JSON.
    #![allow(clippy::unwrap_used)]
    use super::*;
    use serde_json::json;

    #[test]
    fn invalid_or_truncated_books_never_yield_partial_counts() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let valid = json!({"network":"ipv4","address":"192.0.2.1","port":port});
        for bad in [
            json!({"network":"ipv4","address":"::1","port":port}),
            json!({"network":"ipv6","address":"::1","port":0}),
            json!({"network":"ipv4","address":"bad","port":port}),
        ] {
            assert!(serde_json::from_value::<AddressBook>(json!([valid, bad])).is_err());
        }
        let rows = vec![valid; MAX_ROWS + 1];
        assert!(serde_json::from_value::<AddressBook>(rows.into()).is_err());
    }

    #[test]
    fn services_name_the_transport_and_unusable_ones_cost_no_row() {
        let row = |last: u8, services: serde_json::Value| json!({"network":"ipv4","address":format!("192.0.2.{last}"),"port":18353,"services":services});
        let book = serde_json::from_value::<AddressBook>(json!([
            row(1, json!(2057)),
            row(2, json!(9)),
            row(3, json!(null)),
            row(4, json!("0000000000000809")),
            row(5, json!(-1)),
            row(6, json!({"p2p_v2": true})),
            {"network":"ipv4","address":"192.0.2.7","port":18353},
            // The same endpoint heard twice is V2 if either row says so.
            row(8, json!(1)),
            row(8, json!(2048)),
        ]))
        .unwrap();
        assert_eq!(book.counts(), (8, 0));
        let mut v2: Vec<_> = book
            .into_endpoints()
            .filter_map(|(socket, v2)| v2.then_some(socket.to_string()))
            .collect();
        v2.sort();
        assert_eq!(v2, ["192.0.2.1:18353", "192.0.2.8:18353"]);
    }
}
