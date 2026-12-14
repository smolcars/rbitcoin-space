//! Observations of the configured node's connections. Only counts reach disk.
mod daily;

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{RawQuery, State};
use axum::http::{StatusCode, header};
use engine::history::{MINUTE, unix_now};
use engine::peers::{self, Count};
use engine::store::{self, Gate};
use logging::events::{PeerSampleFailed, PeerSampleRecovered};
use node::rpc::{Error as RpcError, model::PeerInfo};
use serde::Serialize;

use crate::{NetworkContext, error::ApiError};

const PAGE: usize = 25;
const MAX_SESSIONS: usize = 1024;
const DEADLINE: u64 = 10;

#[derive(Default)]
pub(super) struct Snapshots(Mutex<Vec<Bytes>>);

pub(super) async fn route(
    State(ctx): State<Arc<NetworkContext>>,
    RawQuery(query): RawQuery,
) -> Result<([(header::HeaderName, &'static str); 2], Bytes), ApiError> {
    if !ctx.config.nodes {
        return Err(ApiError::NOT_FOUND);
    }
    let page = query
        .as_deref()
        .unwrap_or("page=1")
        .strip_prefix("page=")
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or(ApiError::bad_request("invalid page"))?;
    let index = usize::from(page)
        .checked_sub(1)
        .ok_or(ApiError::bad_request("invalid page"))?;
    let pages = ctx.nodes.0.lock().unwrap_or_else(PoisonError::into_inner);
    if pages.is_empty() {
        return Err(ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "peer observations unavailable",
        ));
    }
    // A refresh can shrink the directory while a reader is on its last page.
    let body = pages
        .get(index)
        .or_else(|| pages.last())
        .ok_or(ApiError::INTERNAL)?;
    Ok((
        [
            (header::CONTENT_TYPE, "application/json"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        body.clone(),
    ))
}

#[derive(Serialize)]
struct Peer {
    network: &'static str,
    transport: &'static str,
    inbound: bool,
    client: &'static str,
    release: Option<String>,
    minutes: u64,
}

// User agents can contain contact details, comments and arbitrary markup.
fn software(agent: &str) -> (&'static str, Option<String>) {
    let Some((name, rest)) = agent.strip_prefix('/').and_then(|s| s.split_once(':')) else {
        return ("Unknown", None);
    };
    // btcd can advertise its wire library before the client.
    let (name, rest) = if name == "btcwire"
        && let Some((_, next)) = rest.split_once('/')
        && let Some(version) = next.strip_prefix("btcd:")
    {
        ("btcd", version)
    } else {
        (name, rest)
    };
    let client = match name {
        "Satoshi" if rest.contains("/Knots:") => "Bitcoin Knots",
        "Satoshi" => "Bitcoin Core",
        "Knots" => "Bitcoin Knots",
        "rbitcoin" => "rbitcoin",
        "btcd" => "btcd",
        _ => return ("Other", None),
    };
    let version = rest.split(['/', '(', '-']).next().unwrap_or_default();
    let valid = version.len() <= 11
        && version.split('.').count() <= 3
        && version.split('.').all(|part| {
            !part.is_empty() && part.len() <= 3 && part.bytes().all(|b| b.is_ascii_digit())
        });
    (client, valid.then(|| version.to_owned()))
}

fn session(p: PeerInfo, now: u64) -> Peer {
    let (client, release) = software(&p.subver);
    Peer {
        network: match p.network.as_str() {
            "ipv4" => "IPv4",
            "ipv6" => "IPv6",
            "onion" => "Tor",
            "i2p" => "I2P",
            "cjdns" => "CJDNS",
            _ => "Other",
        },
        transport: match p.transport_protocol_type.as_str() {
            "v1" => "v1",
            "v2" => "v2",
            _ => "Unknown",
        },
        client,
        release,
        inbound: p.inbound,
        minutes: now.saturating_sub(p.conntime) / MINUTE,
    }
}

#[derive(Serialize)]
struct Summary {
    time: u64,
    total: usize,
    clients: BTreeMap<&'static str, usize>,
    versions: BTreeMap<String, usize>,
    networks: BTreeMap<&'static str, usize>,
    v2: usize,
    ages: [usize; 6],
    history: Vec<Count>,
    #[serde(skip_serializing_if = "Option::is_none")]
    observation: Option<daily::Report>,
}

#[derive(Serialize)]
struct Answer<'a> {
    summary: &'a Summary,
    page: usize,
    pages: usize,
    peers: &'a [Peer],
}

fn encode(
    time: u64,
    peers: &[Peer],
    history: Vec<Count>,
    observation: Option<daily::Report>,
) -> Result<Vec<Bytes>, serde_json::Error> {
    let mut summary = Summary {
        time,
        total: peers.len(),
        clients: BTreeMap::new(),
        versions: BTreeMap::new(),
        networks: BTreeMap::new(),
        v2: 0,
        ages: [0; 6],
        history,
        observation,
    };
    let mut versions = BTreeMap::new();
    for p in peers {
        let label = match &p.release {
            Some(v) => format!("{} {v}", p.client),
            None => p.client.to_owned(),
        };
        *versions.entry(label).or_insert(0usize) += 1;
        *summary.clients.entry(p.client).or_default() += 1;
        *summary.networks.entry(p.network).or_default() += 1;
        let band = [5, 30, 120, 720, 1440].partition_point(|&limit| p.minutes >= limit);
        if let Some(count) = summary.ages.get_mut(band) {
            *count += 1;
        }
        summary.v2 += usize::from(p.transport == "v2");
    }
    // Keep the overview bounded even if every session claims a different release.
    let mut ranked: Vec<_> = versions.into_iter().collect();
    ranked.sort_by_key(|(_, count)| std::cmp::Reverse(*count));
    for (i, (label, count)) in ranked.into_iter().enumerate() {
        let key = if i < 6 {
            label
        } else {
            "Remaining versions".to_owned()
        };
        *summary.versions.entry(key).or_default() += count;
    }
    let pages = peers.len().div_ceil(PAGE).max(1);
    (0..pages)
        .map(|index| {
            let peers = peers.get(index * PAGE..).unwrap_or_default();
            let peers = peers.get(..PAGE).unwrap_or(peers);
            serde_json::to_vec(&Answer {
                summary: &summary,
                page: index + 1,
                pages,
                peers,
            })
            .map(Bytes::from)
        })
        .collect()
}

async fn sample(
    ctx: &NetworkContext,
    store: &store::Store,
    window: &mut Option<daily::Window>,
) -> Result<Vec<Bytes>, &'static str> {
    let generation = store.generation();
    if store.gate() != Gate::Open {
        return Err("held");
    }
    let rpc_error = |error| match error {
        RpcError::Busy => "rpc_busy",
        RpcError::Timeout => "rpc_timeout",
        RpcError::Decode(_) => "rpc_decode",
        RpcError::ResponseTooBig => "rpc_response_too_big",
        RpcError::Auth => "rpc_auth",
        RpcError::Rpc { .. } => "rpc_error",
        _ => "rpc_unavailable",
    };
    let (rows, time, completed) = if let Some(day) = window {
        let started = unix_now();
        let status = ctx.rpc.blockchain_info().await.map_err(rpc_error)?;
        if status.chain != ctx.config.network.rpc_chain() || status.initialblockdownload {
            return Err("peer_syncing");
        }
        let samples = ctx.rpc.peer_samples().await.map_err(rpc_error)?;
        if samples.len() > MAX_SESSIONS {
            return Err("too_many_sessions");
        }
        let time = unix_now();
        if time / MINUTE != started / MINUTE || time < started || time - started >= DEADLINE {
            return Err("peer_late");
        }
        let completed = day.add(generation, time, &samples)?;
        (
            samples.into_iter().map(|row| row.peer).collect(),
            time,
            completed,
        )
    } else {
        let rows = ctx.rpc.peer_info().await.map_err(rpc_error)?;
        if rows.len() > MAX_SESSIONS {
            return Err("too_many_sessions");
        }
        (rows, unix_now(), None)
    };
    let mut peers: Vec<_> = rows
        .into_iter()
        .filter(|p| p.version != 0)
        .map(|p| session(p, time))
        .collect();
    peers.sort_by_key(|p| std::cmp::Reverse(p.minutes));
    let inbound = peers.iter().filter(|p| p.inbound).count();
    let point = Count {
        time: i64::try_from(time).map_err(|_| "clock")?,
        inbound: inbound as i64,
        outbound: (peers.len() - inbound) as i64,
    };
    let history = save(store, generation, point, window.is_some(), completed).await?;
    let observation = window.as_ref().map(|day| day.report(history.days));
    encode(time, &peers, history.counts, observation).map_err(|_| "encode")
}

async fn save(
    store: &store::Store,
    generation: u64,
    point: Count,
    daily: bool,
    completed: Option<peers::Day>,
) -> Result<peers::History, &'static str> {
    let write = peers::observe(store, generation, point, daily, completed);
    // A store hold can otherwise keep yesterday's addresses in memory indefinitely.
    let result = if daily {
        tokio::time::timeout(Duration::from_secs(DEADLINE), write)
            .await
            .map_err(|_| "peer_late")?
    } else {
        write.await
    };
    result.map_err(|e| e.label())
}

pub(super) async fn run(ctx: Arc<NetworkContext>) {
    let Some(table) = &ctx.blocks else { return };
    let network = ctx.config.network.name();
    let mut failures = 0u32;
    let mut window = ctx.config.node_history.then(daily::Window::default);
    loop {
        if let Some(day) = &mut window {
            day.expire(table.store.generation(), unix_now());
        }
        if table.store.gate() != Gate::Open {
            tokio::time::sleep(Duration::from_secs(2)).await;
            continue;
        }
        match sample(&ctx, &table.store, &mut window).await {
            Ok(pages) => {
                *ctx.nodes.0.lock().unwrap_or_else(PoisonError::into_inner) = pages;
                if failures > 0 {
                    logging::emit(&PeerSampleRecovered { network, failures });
                    failures = 0;
                }
            }
            Err(error) => {
                failures = failures.saturating_add(1);
                if failures.is_power_of_two() {
                    logging::emit(&PeerSampleFailed {
                        network,
                        error,
                        failures,
                    });
                }
            }
        }
        // Sleeping a full minute after every RPC would eventually skip a UTC slot.
        let delay = if window.is_some() {
            MINUTE - unix_now() % MINUTE
        } else {
            MINUTE
        };
        tokio::time::sleep(Duration::from_secs(delay)).await;
    }
}

#[cfg(test)]
mod tests {
    // These fixtures and their expected shapes are local to the tests.
    #![allow(clippy::unwrap_used, clippy::indexing_slicing)]
    use super::*;
    use serde_json::{Value, json};

    #[tokio::test(start_paused = true)]
    async fn a_store_hold_cannot_block_daily_expiration() {
        let dir = std::env::temp_dir().join(format!("peer-hold-{}", std::process::id()));
        let store = store::Store::open(&dir, "regtest", store::Options::default()).unwrap();
        let generation = store.generation();
        store.set_gate(Gate::Held);
        let point = Count {
            time: 0,
            inbound: 0,
            outbound: 0,
        };
        let result = tokio::time::timeout(
            Duration::from_secs(MINUTE),
            save(&store, generation, point, true, None),
        )
        .await;
        store.close().await;
        std::fs::remove_dir_all(dir).unwrap();
        assert!(matches!(result, Ok(Err("peer_late"))));
    }

    #[test]
    fn only_known_labels_and_numeric_releases_reach_the_directory() {
        let row = json!({"inbound": true, "version":70016, "addr":"private", "subver":"/Satoshi:29.1.0(private)/Knots:20260101/",
            "network":"onion","transport_protocol_type":"v2","conntime":150});
        let peers: Vec<_> = (0..26)
            .map(|_| session(serde_json::from_value(row.clone()).unwrap(), 300))
            .collect();
        let pages = encode(300, &peers, vec![], None).unwrap();
        let last: Value = serde_json::from_slice(pages.last().unwrap()).unwrap();
        assert_eq!(last["summary"]["clients"]["Bitcoin Knots"], 26);
        assert_eq!(last["summary"]["networks"]["Tor"], 26);
        assert_eq!(last["summary"]["versions"]["Bitcoin Knots 29.1.0"], 26);
        assert_eq!(last["pages"], 2);
        assert_eq!(last["summary"]["ages"], json!([26, 0, 0, 0, 0, 0]));
        assert_eq!(
            last["peers"],
            json!([{"inbound":true,"client":"Bitcoin Knots","release":"29.1.0","network":"Tor","minutes":2,"transport":"v2"}])
        );
        assert_eq!(software("/Satoshi:<script>/"), ("Bitcoin Core", None));
        assert_eq!(software("/private:1.0/"), ("Other", None));
        assert_eq!(
            software("/btcwire:0.5.0/btcd:0.24.2/"),
            ("btcd", Some("0.24.2".into()))
        );
        assert_eq!(software("/btcwire:0.5.0/private:1.0/"), ("Other", None));
        assert_eq!(encode(300, &[], vec![], None).unwrap().len(), 1);
    }
}
