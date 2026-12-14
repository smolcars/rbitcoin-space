"""Measure outbound sessions sampled from one local rbitcoin node. See docs/OBSERVATION.md."""

import argparse
import base64
from collections import Counter
from datetime import datetime, timezone
from http.client import HTTPConnection, HTTPException
from ipaddress import ip_address
import json
import os
import resource
import signal
import time

MINUTE = 60
DEADLINE = 10
MAX_BODY = 4 << 20
MAX_ROWS = 1024
MAX_ENDPOINTS = 65536
REQUEST = json.dumps([
    {"jsonrpc": "2.0", "id": i, "method": method, "params": []}
    for i, method in enumerate(("getblockchaininfo", "getpeerinfo"))
]).encode()


class InvalidSample(Exception):
    pass


def endpoints(rows):
    """One snapshot is indivisible. Never count the good prefix of a broken reply."""
    if not isinstance(rows, list) or len(rows) > MAX_ROWS:
        raise InvalidSample
    found = set()
    for row in rows:
        if not isinstance(row, dict) or type(row.get("inbound")) is not bool:
            raise InvalidSample
        version = row.get("version")
        if type(version) is not int or not 0 <= version <= 0xFFFFFFFF:
            raise InvalidSample
        if row["inbound"] or version == 0:
            continue
        network = row.get("network")
        if network in ("onion", "i2p", "cjdns"):
            continue
        addr = row.get("addr")
        if not isinstance(addr, str) or len(addr) > 64 or "%" in addr:
            raise InvalidSample
        host, _, port = addr.rpartition(":")
        if network == "ipv6":
            if not (host.startswith("[") and host.endswith("]")):
                raise InvalidSample
            host = host[1:-1]
        try:
            ip = ip_address(host)
        except ValueError:
            raise InvalidSample from None
        if network != f"ipv{ip.version}" or not port.isascii() or not port.isdecimal():
            raise InvalidSample
        if not 0 < int(port) <= 65535:
            raise InvalidSample
        found.add((ip, int(port)))
    return found


def decode(body, chain):
    replies = json.loads(body)
    if not isinstance(replies, list) or len(replies) != 2:
        raise InvalidSample
    results = {}
    for reply in replies:
        if not isinstance(reply, dict) or reply.get("error") is not None:
            raise InvalidSample
        if type(reply.get("id")) is not int:
            raise InvalidSample
        results[reply["id"]] = reply.get("result")
    status = results.get(0)
    if not isinstance(status, dict) or status.get("chain") != chain:
        raise InvalidSample
    if status.get("initialblockdownload") is not False:
        raise InvalidSample
    return endpoints(results.get(1))


def timeout(*_):
    raise TimeoutError


class Node:
    def __init__(self, port, cookie, chain, host="127.0.0.1"):
        self.host = host
        self.chain = chain
        self.port = port
        self.cookie = cookie
        self.body_bytes = 0

    def sample(self):
        # A socket timeout alone restarts on every read of a trickling response.
        previous = signal.signal(signal.SIGALRM, timeout)
        try:
            signal.alarm(DEADLINE)
            return self._sample()
        finally:
            signal.alarm(0)
            signal.signal(signal.SIGALRM, previous)

    def _sample(self):
        # Reopen the cookie in case the observer node restarted.
        with open(self.cookie, "rb") as file:
            auth = file.read(4097)
        if len(auth) > 4096 or b":" not in auth:
            raise InvalidSample
        headers = {
            "Authorization": "Basic " + base64.b64encode(auth.rstrip(b"\r\n")).decode("ascii"),
            "Content-Type": "application/json",
        }
        conn = HTTPConnection(self.host, self.port, timeout=5)
        try:
            conn.request("POST", "/", REQUEST, headers)
            with conn.getresponse() as response:
                body = response.read(MAX_BODY + 1)
                self.body_bytes += len(body)
                if response.status != 200 or len(body) > MAX_BODY or response.length:
                    raise InvalidSample
        finally:
            conn.close()
        return decode(body, self.chain)


def boottime():
    # Include suspended time so missed minutes cannot disappear from a report.
    return time.clock_gettime(time.CLOCK_BOOTTIME)


def measure(node, minutes, clock=boottime, sleep=time.sleep):
    def wait_until(target):
        # Linux sleep pauses during suspend. Recheck boot time within a second of resume.
        while (remaining := target - clock()) > 0:
            sleep(min(1, remaining))

    started = datetime.now(timezone.utc).isoformat(timespec="seconds")
    start = clock()
    cpu = time.process_time()
    before = node.body_bytes
    seen = set()
    good = failed = skipped = empty = 0
    stopped = False
    try:
        for slot in range(minutes):
            due = start + slot * MINUTE
            wait_until(due)
            requested = clock()
            if requested >= due + MINUTE:
                skipped += 1
                continue
            try:
                current = node.sample()
                # SIGALRM stops during suspend. Boot time also counts that interval.
                if clock() >= min(requested + DEADLINE, due + MINUTE):
                    raise InvalidSample
                if len(seen) + len(current - seen) > MAX_ENDPOINTS:
                    raise InvalidSample
            except (OSError, HTTPException, ValueError, RecursionError, InvalidSample):
                failed += 1
                continue
            seen.update(current)
            good += 1
            empty += not current
        wait_until(start + minutes * MINUTE)
    except KeyboardInterrupt:
        stopped = True

    complete = not stopped and good == minutes
    counts = Counter(ip.version for ip, _ in seen)
    return {
        "chain": node.chain,
        "started_utc": started,
        "elapsed_seconds": round(clock() - start, 3),
        "expected_samples": minutes,
        "valid_samples": good,
        "empty_samples": empty,
        "failed_samples": failed,
        "skipped_samples": skipped,
        "interrupted": stopped,
        "complete": complete,
        "distinct_outbound_ip_endpoints": (
            {"ipv4": counts[4], "ipv6": counts[6]} if complete else None
        ),
        "rpc_body_bytes": node.body_bytes - before,
        "worker_cpu_seconds": round(time.process_time() - cpu, 4),
        "worker_peak_rss_kib": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chain", choices=("main", "regtest"), required=True)
    parser.add_argument("--minutes", type=int, default=1440)
    args = parser.parse_args()
    if not 1 <= args.minutes <= 1440:
        parser.error("choose a window of 1 to 1440 minutes")
    try:
        port = int(os.environ["OBSERVER_RPC_PORT"])
        cookie = os.environ["OBSERVER_RPC_COOKIE"]
        if not 1 <= port <= 65535 or not cookie:
            raise ValueError
    except (KeyError, ValueError):
        parser.error("set OBSERVER_RPC_PORT and OBSERVER_RPC_COOKIE")

    signal.signal(signal.SIGTERM, signal.default_int_handler)
    report = measure(Node(port, cookie, args.chain), args.minutes)
    print(json.dumps(report))
    return 0 if report["complete"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
