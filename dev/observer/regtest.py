"""Compare snapshots to known sessions in a private rbitcoin regtest lab on Linux."""

import argparse
from contextlib import ExitStack, contextmanager
from ipaddress import ip_address
import json
import os
from pathlib import Path
import secrets
import signal
import socket
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import observe


def docker(*args):
    # Ctrl-C belongs to the lab. Let Docker finish returning any new resource ID.
    return subprocess.check_output(
        ["docker", *args], text=True, stderr=subprocess.DEVNULL, start_new_session=True
    ).strip()


@contextmanager
def defer_termination():
    previous = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGINT, signal.SIGTERM})
    try:
        yield
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, previous)


@contextmanager
def lab_resources():
    cleanup = ExitStack()
    try:
        yield cleanup
    finally:
        # Interrupting a removal can leave the network attached to a container.
        with defer_termination():
            cleanup.close()


def create(cleanup, remove, *args):
    with defer_termination():
        resource = docker(*args)
        cleanup.callback(docker, *remove, resource)
        return resource


def address(container):
    return docker("inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", container)


def wait_for(node, expected):
    until = time.monotonic() + 30
    while time.monotonic() < until:
        try:
            if node.sample() == expected:
                return
        except (OSError, observe.HTTPException, observe.InvalidSample):
            pass
        time.sleep(0.2)
    raise SystemExit("observer did not see the expected regtest listeners")


def run(cleanup, day):
    # Borrow the harness's image pin, never its project, ports or volumes.
    name = "observer-" + secrets.token_hex(6)
    image = subprocess.check_output(
        ["docker", "compose", "-f", HERE.parent / "regtest/compose.yml", "config", "--images"],
        env=dict(os.environ, REGTEST_PROJECT=name),
        text=True,
    ).strip()
    with ExitStack() as sockets:
        ports = []
        for _ in range(4):
            sock = sockets.enter_context(socket.socket())
            sock.bind(("127.0.0.1", 0))
            ports.append(sock.getsockname()[1])
    rpc, steady, brief, absent = ports
    cookie = Path(cleanup.enter_context(tempfile.TemporaryDirectory())) / "cookie"
    cookie.write_text("observer:" + secrets.token_hex(24))
    cookie.chmod(0o444)
    net = create(cleanup, ("network", "rm"), "network", "create", "--internal", name)

    def start(role, network, flags, *options):
        # Register removal before start. Even an early exit leaves a removable container.
        container = create(
            cleanup, ("rm", "--force", "--volumes"), "create", "--name", name + "-" + role,
            "--log-driver=none",
            "--network", network, *options, image, "--network=regtest", "--no-seeds",
            "--no-discover", "--max-tip-age=1000000000", *flags,
        )
        docker("start", container)
        return container

    # Two listeners share a private IP so the port matters. No ports are published.
    peer = start("peer", net, [f"--listen=0.0.0.0:{steady}"])
    start("brief", "container:" + peer, [f"--listen=0.0.0.0:{brief}"])
    obs = start("node", net, [
        "--no-listen", f"--rpc-listen=0.0.0.0:{rpc}",
        "--rpc-cookie-file=/run/cookie", "--rpc-cookie-perms=all",
    ], "-v", f"{cookie}:/run/cookie:ro")
    node = observe.Node(rpc, cookie, "regtest", address(obs))
    ip = ip_address(address(peer))
    first = {(ip, steady)}
    both = first | {(ip, brief)}
    cli = ["exec", obs, "rbitcoin-cli", "--network", "regtest"]
    wait_for(node, set())
    docker(*cli, "addnode", f"{ip}:{steady}", "onetry")
    wait_for(node, first)
    before = node.sample()
    docker(*cli, "addnode", f"{ip}:{absent}", "onetry")
    docker(*cli, "addnode", f"{ip}:{brief}", "onetry")
    wait_for(node, both)
    docker(*cli, "disconnectnode", f"{ip}:{brief}")
    wait_for(node, first)
    docker(*cli, "disconnectnode", f"{ip}:{steady}")
    wait_for(node, set())
    docker(*cli, "addnode", f"{ip}:{steady}", "onetry")
    wait_for(node, first)
    after = node.sample()
    if before != first or after != first:
        raise SystemExit("unexpected session at an observation boundary")
    print(json.dumps({"confirmed_endpoints": len(both), "sampled_endpoints": len(before | after),
                      "missed_between_samples": len(both - before - after)}), flush=True)
    if day:
        report = observe.measure(node, 1440)
        print(json.dumps(report), flush=True)
        if report["empty_samples"] or report["distinct_outbound_ip_endpoints"] != {"ipv4": 1, "ipv6": 0}:
            raise SystemExit("incomplete or unexpected day")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--day", action="store_true", help="also measure a 24-hour window")
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        with lab_resources() as cleanup:
            run(cleanup, parser.parse_args().day)
    except KeyboardInterrupt:
        raise SystemExit(130) from None
    except subprocess.CalledProcessError:
        raise SystemExit("private regtest Docker command failed") from None
