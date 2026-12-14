# Measuring Bitcoin peer coverage

The [connected peers page](API.md#bitcoin-nodes) counts sessions on the explorer's node. This experiment asks a different question. How many distinct IPv4 and IPv6 endpoints appeared in outbound sessions on one dedicated observer during a window?

**A successful window is a sample.** It cannot establish the size of the Bitcoin network, the number of machines, or the availability of any particular endpoint. Keep it separate from the public page. A single short session in the private experiment below was enough to demonstrate the gap.

## Run the worker

Use Linux and Python 3.10 or later. Start a separate [rbitcoin](RBITCOIN.md) with its own data directory, an IPv4 loopback RPC listener (`127.0.0.1`) and a readable cookie. Set `OBSERVER_RPC_PORT` to the port and `OBSERVER_RPC_COOKIE` to the cookie file path. Keep the cookie private. The observer has no inbound HTTP interface and no credentials for the explorer.

```sh
python3 -I dev/observer/observe.py --chain main --minutes 2
python3 -I dev/observer/observe.py --chain main > window.json
```

Running the command enables observation for one window. It defaults to 1,440 minutes and accepts 1 through 1,440. Run a separate command for each window. Choose `--chain regtest` for a local experiment. The worker never reads the explorer's environment file, chooses peers or opens connections to them. It queries the configured node on loopback once at the start of each minute using one read-only batch of `getblockchaininfo` and `getpeerinfo`. No page view can trigger work.

- Only outbound IP sessions with nonzero protocol version qualify. The address and port are the remote socket reported by rbitcoin. Inbound sessions have a source port that need not be a listener. Tor, I2P and CJDNS are outside this experiment. The sample includes private IPs, so even a mainnet count makes no claim of public reachability.
- Canonical IP and port pairs live in memory for this window only. Multiple samples and reconnects count once. Two ports on one IP count twice. No endpoint, session ID, cookie, user agent or node error text goes in the report. A restart starts a fresh window.
- A call has a 10-second deadline and a 4 MiB body limit. Reject the whole sample if it has more than 1,024 rows, violates the expected schema, or would take the window over 65,536 distinct endpoints. The worker also rejects the wrong chain and any sample with `initialblockdownload` set. On rbitcoin this flag indicates inhibited relay. During catch-up we saw a connected download peer in the private node's log while its live session table was empty.
- The window starts at the recorded UTC time. Scheduling uses Linux boot time, including time spent suspended. Missed minutes stay missing. An interrupted run (Ctrl-C or SIGTERM) emits an incomplete report. A killed process can leave no report at all.

## Read the result

One JSON object goes to standard output at the end. Zero exit status means a complete sampling schedule. `valid_samples` includes `empty_samples`. A failed read or a late reply increments `failed_samples`. A missed slot increments `skipped_samples`. Any gap or interruption makes `complete` false, sets `distinct_outbound_ip_endpoints` to null and returns nonzero. Only a complete window can report zero.

`worker_cpu_seconds` measures the process during the window and `worker_peak_rss_kib` is its lifetime high-water mark. `rpc_body_bytes` counts response bodies read, excluding HTTP headers and the node's P2P traffic. The worker writes no database. Measure the saved report with `wc -c window.json`. These costs exclude the separate node and its chain data.

## Reproduce the coverage experiment

Use a local Linux Docker Engine with a directly reachable bridge and Compose v2.23 or later. The [lab](../dev/observer/regtest.py) reuses the [regtest image pin](../dev/regtest/compose.yml). It creates a private internal Docker network, three disposable nodes and a temporary cookie. It publishes no ports. Only the lab controls connections on its own regtest node.

```sh
python3 -I dev/observer/test_observe.py
python3 -I dev/observer/regtest.py
python3 -I dev/observer/regtest.py --day > observation.jsonl
```

A control read checks the actual listening IP and port after each change. The first and last snapshots see the same listener across a disconnect and reconnect. A second port on the same IP connects and disconnects entirely between them. A third port has no listener. The control reads confirm two endpoints. The two snapshots together see one and miss one. The fraction depends on the scripted sequence and cannot be extrapolated to mainnet.

The optional day run then samples the remaining listener for 24 hours. Its second output line is the worker's report. The lab fails if any sample is missing or empty or if the window counts anything other than one IPv4 endpoint. The lab's process high-water mark includes setup. The tests also run a 1,440-slot window with a simulated clock.

## Decision for a public report

Keep the label “sampled outbound endpoints” and the coverage window together. Even a full day of successful polls misses connections between polls. A complete account of this observer's sessions would need a reliable session event stream, with gap detection across restarts. Its peer selection would still bias the sample. Do not publish a network-wide total from this source.
