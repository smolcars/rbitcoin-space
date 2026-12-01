//! Keeps one network's difficulty-adjustment answer current. The tip comes from the Electrum
//! events the hub already follows; on each new tip (a block, a reorg, a reconnect) the first
//! blocks of this period and the last are read from Esplora, two small requests, and the result
//! is held in memory. Requests only read it (SECURITY.md rule 8). The arithmetic is
//! `engine::difficulty`; what the answer means is `docs/API.md`. Beside it the period's block
//! timestamps, for the home page's bars: one Electrum read of the period's headers after a
//! restart or a reorg, and none for a block that extends the last tip.

use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use bitcoin::params::{self, Params};
use bitcoin::{BlockHash, CompactTarget};
use engine::difficulty::{Block, INTERVAL, Period, TESTNET5, chain_times, period_start};
use logging::events::{DifficultyComputed, DifficultyRefreshFailed, DifficultyRetried};
use node::electrum::{self, Tip};
use node::esplora::{Error, Esplora};
use tokio::sync::broadcast::error::{RecvError, TryRecvError};
use tokio::sync::{broadcast, watch};

use crate::NetworkContext;
use crate::config::Network;

/// After a failed refresh, the first retry; doubled on each failure up to [`RETRY_MAX`].
const RETRY_MIN: Duration = Duration::from_secs(1);
const RETRY_MAX: Duration = Duration::from_secs(60);

/// The latest answer, as of one tip.
#[derive(Debug, Clone, Copy)]
pub struct Answer {
    pub period: Period,
    /// The tip it was computed at.
    pub tip: BlockHash,
    pub computed: SystemTime,
}

/// The timestamps of the current period's blocks, as of one tip.
#[derive(Debug, Clone)]
pub struct Times {
    /// Height of the period's first block.
    pub start: u32,
    /// From the block before the period's first, or from the first when the period is the
    /// chain's first, to the tip.
    pub times: Arc<[u32]>,
    pub tip: BlockHash,
    pub tip_height: u32,
    pub computed: SystemTime,
}

impl Times {
    /// Whether `times` starts at the block before the period's first.
    pub fn before(&self) -> bool {
        self.start > 0
    }
}

/// One network's answer, written by [`run`] and read by request handlers.
#[derive(Debug)]
pub struct Difficulty {
    answer: watch::Sender<Option<Answer>>,
    times: watch::Sender<Option<Times>>,
}

impl Default for Difficulty {
    fn default() -> Self {
        Self {
            answer: watch::Sender::new(None),
            times: watch::Sender::new(None),
        }
    }
}

impl Difficulty {
    /// `None` until the first tip has been read.
    pub fn current(&self) -> Option<Answer> {
        *self.answer.borrow()
    }

    /// The period's block timestamps, as of the same tip as [`Difficulty::current`].
    pub fn times(&self) -> Option<Times> {
        self.times.borrow().clone()
    }
}

#[cfg(test)]
impl Difficulty {
    pub(crate) fn set(&self, a: Answer) {
        self.answer.send_replace(Some(a));
    }
}

/// Recomputes `ctx.difficulty` on every new tip until `events` ends. Bursts of blocks (catching
/// up after a restart) are coalesced into one refresh at the newest tip; a failed refresh keeps
/// the last answer and is retried with backoff.
pub async fn run(ctx: Arc<NetworkContext>, mut events: broadcast::Receiver<electrum::Event>) {
    let network = ctx.config.network;
    let mut failures = 0u32;
    let mut retries = 0u32;
    loop {
        let retry = match refresh(&ctx).await {
            Ok(()) => {
                failures = 0;
                retries = 0;
                None
            }
            // Expected during a burst of blocks: try again soon, or at the next tip, quietly.
            Err((height, "tip_moved")) => {
                retries = retries.saturating_add(1);
                if retries.is_power_of_two() {
                    logging::emit(&DifficultyRetried {
                        network: network.name(),
                        height,
                        retries,
                    });
                }
                Some(RETRY_MIN)
            }
            Err((height, error)) => {
                failures = failures.saturating_add(1);
                if failures.is_power_of_two() {
                    logging::emit(&DifficultyRefreshFailed {
                        network: network.name(),
                        height,
                        error,
                        failures,
                    });
                }
                Some(
                    RETRY_MIN
                        .saturating_mul(1 << (failures - 1).min(6))
                        .min(RETRY_MAX),
                )
            }
        };
        let event = match retry {
            None => Some(events.recv().await),
            Some(after) => tokio::time::timeout(after, events.recv()).await.ok(),
        };
        if matches!(event, Some(Err(RecvError::Closed))) {
            return;
        }
        loop {
            match events.try_recv() {
                Err(TryRecvError::Closed) => return,
                Err(TryRecvError::Empty) => break,
                Ok(_) | Err(TryRecvError::Lagged(_)) => {}
            }
        }
    }
}

/// Recomputes the answer, then the period's timestamps, for whichever is not as of the tip.
/// `Err` carries the tip's height and why.
async fn refresh(ctx: &NetworkContext) -> Result<(), (u32, &'static str)> {
    // Before the first connection there is nothing to compute; the first tip arrives as an event.
    let Some(tip) = ctx.electrum.tip() else {
        return Ok(());
    };
    if ctx.difficulty.current().is_none_or(|a| a.tip != tip.hash) {
        answer(ctx, &tip).await?;
    }
    // After the answer, so a failed read here never holds the answer back.
    if ctx.difficulty.times().is_none_or(|t| t.tip != tip.hash) {
        let start = period_start(tip.height);
        let times = period_times(ctx, start, &tip)
            .await
            .map_err(|e| (tip.height, e))?;
        ctx.difficulty.times.send_replace(Some(Times {
            start,
            times,
            tip: tip.hash,
            tip_height: tip.height,
            computed: SystemTime::now(),
        }));
    }
    Ok(())
}

/// Computes the answer at `tip`.
async fn answer(ctx: &NetworkContext, tip: &Tip) -> Result<(), (u32, &'static str)> {
    let started = Instant::now();
    let failed = |e| (tip.height, e);
    let start = period_start(tip.height);
    let first = if start == tip.height {
        Block {
            height: start,
            time: tip.header.time.into(),
            bits: tip.header.bits,
        }
    } else {
        fetch(&ctx.esplora, start, tip.hash).await.map_err(failed)?
    };
    let previous = match start.checked_sub(INTERVAL) {
        Some(height) => Some(
            fetch(&ctx.esplora, height, tip.hash)
                .await
                .map_err(failed)?,
        ),
        None => None,
    };
    let network = ctx.config.network;
    let period = Period::new(
        params(network),
        tip.height,
        tip.header.time.into(),
        first,
        previous,
    )
    .map_err(|e| failed(e.label()))?;
    let computed = SystemTime::now();
    ctx.difficulty.answer.send_replace(Some(Answer {
        period,
        tip: tip.hash,
        computed,
    }));
    let estimate = period.estimate(unix_ms(computed));
    logging::emit(&DifficultyComputed {
        network: network.name(),
        height: tip.height,
        next_retarget_height: estimate.next_retarget_height,
        difficulty_change: estimate.difficulty_change,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
    });
    Ok(())
}

/// The timestamps [`Times`] holds, for the period starting at `start` up to `tip`. A block that
/// extends the last tip in the same period adds its own; anything else reads the headers from
/// Electrum in one call (at most 2016: the tip's own comes with the tip).
async fn period_times(
    ctx: &NetworkContext,
    start: u32,
    tip: &Tip,
) -> Result<Arc<[u32]>, &'static str> {
    if let Some(last) = ctx.difficulty.times()
        && last.start == start
        && last.tip == tip.header.prev_blockhash
    {
        return Ok(last
            .times
            .iter()
            .copied()
            .chain([tip.header.time])
            .collect());
    }
    let from = start.saturating_sub(1);
    let count = tip.height.checked_sub(from).ok_or("wrong_height")?;
    let headers = if count == 0 {
        Vec::new()
    } else {
        ctx.electrum
            .block_headers(from, count)
            .await
            .map_err(|e| match e {
                electrum::Error::Timeout => "timeout",
                electrum::Error::Disconnected => "disconnected",
                electrum::Error::Protocol(_) => "decode",
                _ => "unavailable",
            })?
    };
    if headers.len() != count as usize {
        return Err("wrong_height");
    }
    // Headers from another branch than the tip's: the chain moved since the tip was taken.
    chain_times(&headers, &tip.header)
        .map(Arc::from)
        .ok_or("tip_moved")
}

/// The block at `height` on the chain whose tip is `tip`. A read stamped with another tip (a
/// block or reorg since the tip was taken) is refused, so blocks from two chains never mix.
async fn fetch(esplora: &Esplora, height: u32, tip: BlockHash) -> Result<Block, &'static str> {
    let read = esplora.blocks(Some(height)).await.map_err(|e| match e {
        Error::Timeout => "timeout",
        Error::ResponseTooBig => "response_too_big",
        Error::Decode(_) => "decode",
        Error::NotFound => "not_found",
        _ => "unavailable",
    })?;
    if read.tip.is_some_and(|t| t.hash != tip) {
        return Err("tip_moved");
    }
    let blocks = read.value;
    // Newest first, starting at `height`; a tip below it (a reorg in between) answers lower.
    let block = blocks
        .first()
        .filter(|b| b.height == height)
        .ok_or("wrong_height")?;
    Ok(Block {
        height,
        time: block.timestamp,
        bits: CompactTarget::from_consensus(block.bits),
    })
}

/// The network as rust-bitcoin names it, for address forms. It has no Testnet 5, which uses
/// testnet4's, as rbitcoin does.
pub(crate) fn chain(network: Network) -> bitcoin::Network {
    match network {
        Network::Mainnet => bitcoin::Network::Bitcoin,
        Network::Signet => bitcoin::Network::Signet,
        Network::Testnet4 | Network::Testnet5 => bitcoin::Network::Testnet4,
        Network::Regtest => bitcoin::Network::Regtest,
    }
}

/// The network's proof-of-work rules.
fn params(network: Network) -> &'static Params {
    match network {
        Network::Mainnet => &params::MAINNET,
        Network::Signet => &params::SIGNET,
        Network::Testnet4 => &params::TESTNET4,
        Network::Testnet5 => &TESTNET5,
        Network::Regtest => &params::REGTEST,
    }
}

/// Unix milliseconds; 0 for a clock before 1970.
pub fn unix_ms(t: SystemTime) -> u64 {
    t.duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}
