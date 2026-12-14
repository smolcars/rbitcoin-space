"""Run with python3 -I dev/observer/test_observe.py."""

import json
from pathlib import Path
import signal
import socket
import sys
import unittest
from unittest.mock import mock_open, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import observe
import regtest


def session(**kw):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    return dict({"inbound": False, "version": 1, "network": "ipv4", "addr": f"127.0.0.1:{port}"}, **kw)


def batch(rows, chain="regtest", syncing=False):
    status = {"chain": chain, "initialblockdownload": syncing}
    return json.dumps([{"id": 1, "result": rows}, {"id": 0, "result": status}])


class Reply(unittest.TestCase):
    def test_only_negotiated_outbound_ip_sessions(self):
        one = session()
        rows = [one, one, session(version=0), session(inbound=True)]
        rows.extend(session(network=n) for n in ("onion", "i2p", "cjdns"))
        self.assertEqual(observe.decode(batch(rows), "regtest"), observe.endpoints([one]))

    def test_ipv6_canonical_identity(self):
        port = session()["addr"].split(":")[-1]
        rows = [session(network="ipv6", addr=f"[{ip}]:{port}") for ip in ("::1", "0:0:0:0:0:0:0:1")]
        self.assertEqual(len(observe.endpoints(rows)), 1)

    def test_invalid_sample_never_yields_a_partial_count(self):
        one = session()
        for bad in (None, [], session(inbound=0), session(version=True), session(network="ipv6"),
                    session(addr="unknown"), session(addr="[::1]:0"), session(network="other")):
            with self.assertRaises(observe.InvalidSample):
                observe.endpoints([one, bad])
        for body in (batch([one] * (observe.MAX_ROWS + 1)), batch([], syncing=True),
                     batch([], chain="main"), '[{"id":1},{"id":1}]', '[{"error":"private"},{}]'):
            with self.assertRaises(observe.InvalidSample):
                observe.decode(body, "regtest")

    def test_rpc_checks_framing_body_limit_and_cookie_rotation(self):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            node = observe.Node(sock.getsockname()[1], "cookie", "regtest")
        body = batch([]).encode()
        with patch.object(observe, "HTTPConnection") as http:
            client = http.return_value
            reply = client.getresponse.return_value.__enter__.return_value
            reply.status = 200
            reply.read.return_value = body
            with patch("builtins.open", mock_open(read_data=b"test:one")):
                reply.length = 1
                with self.assertRaises(observe.InvalidSample):
                    node.sample()
                first = client.request.call_args.args[3]["Authorization"]
                reply.length = 0
                with patch.object(observe, "MAX_BODY", len(body) - 1):
                    with self.assertRaises(observe.InvalidSample):
                        node.sample()
                reply.read.assert_called_with(len(body))
            with patch("builtins.open", mock_open(read_data=b"test:two")):
                self.assertEqual(node.sample(), set())
                self.assertNotEqual(first, client.request.call_args.args[3]["Authorization"])
            self.assertEqual(node.body_bytes, 3 * len(body))
            self.assertEqual(client.close.call_count, 3)


class Window(unittest.TestCase):
    def setUp(self):
        self.now = 0
        self.chain = "regtest"
        self.body_bytes = 0

    def sleep(self, seconds):
        self.now += seconds

    def sample(self):
        current = next(self.replies)
        if isinstance(current, BaseException):
            raise current
        return observe.endpoints(current)

    def measure(self, replies):
        self.replies = iter(replies)
        return observe.measure(self, len(replies), lambda: self.now, self.sleep)

    def test_reconnects_and_worker_restart(self):
        one = session(subver="private")
        report = self.measure([[one], [], [one]])
        self.assertEqual(report["distinct_outbound_ip_endpoints"], {"ipv4": 1, "ipv6": 0})
        self.assertEqual(report["empty_samples"], 1)
        self.assertNotIn("private", json.dumps(report))
        self.assertNotIn(one["addr"], json.dumps(report))
        self.assertEqual(self.measure([[]])["distinct_outbound_ip_endpoints"]["ipv4"], 0)

    def test_day(self):
        report = self.measure([[session()]] * 1440)
        self.assertTrue(report["complete"])
        self.assertEqual(report["valid_samples"], 1440)
        self.assertEqual(report["elapsed_seconds"], 86400)

    def test_gaps_and_interruptions_are_not_zero(self):
        report = self.measure([[], TimeoutError("private"), [], KeyboardInterrupt(), []])
        self.assertTrue(report["interrupted"])
        self.assertEqual(report["valid_samples"], 2)
        self.assertEqual(report["failed_samples"], 1)
        self.assertIsNone(report["distinct_outbound_ip_endpoints"])
        self.assertNotIn("private", json.dumps(report))

    def test_suspend_during_request_within_one_slot(self):
        def suspended():
            self.now += 42
            return set()

        self.sample = suspended
        report = self.measure([[]])
        self.assertEqual(report["failed_samples"], 1)
        self.assertIsNone(report["distinct_outbound_ip_endpoints"])

    def test_reply_after_the_slot_is_missing(self):
        def late():
            self.now += 2
            return set()

        self.sleep = lambda seconds: setattr(self, "now", max(119, self.now + seconds))
        self.sample = late
        report = self.measure([[], []])
        self.assertEqual(report["failed_samples"], 1)
        self.assertIsNone(report["distinct_outbound_ip_endpoints"])

    def test_no_burst_after_suspend(self):
        self.sleep = lambda seconds: setattr(self, "now", max(185, self.now + seconds))
        report = self.measure([[], [], [], []])
        self.assertEqual(report["skipped_samples"], 2)
        self.assertEqual(report["valid_samples"], 2)
        self.assertFalse(report["complete"])

    def test_wait_accounts_for_suspend_between_polls_and_at_end(self):
        for duration, expected in ((35, [0, 60, 120]), (65, [0, 75, 120])):
            with self.subTest(duration=duration):
                self.now = 0
                calls = []

                def sleep(seconds):
                    end = self.now + seconds
                    if self.now < 10 <= end:
                        end += duration
                    if self.now < 130 <= end:
                        end += 3600
                    self.now = end

                def sample():
                    calls.append(self.now)
                    return set()

                self.sleep = sleep
                self.sample = sample
                report = self.measure([[], [], []])
                self.assertEqual(calls, expected)
                self.assertEqual(report["elapsed_seconds"], 3730)
                self.assertTrue(report["complete"])

    def test_capacity_includes_the_whole_window(self):
        with patch.object(observe, "MAX_ENDPOINTS", 1):
            one = session()
            other = session(network="ipv6", addr=f"[::1]:{one['addr'].split(':')[-1]}")
            report = self.measure([[one], [one], [other]])
        self.assertEqual(report["failed_samples"], 1)
        self.assertIsNone(report["distinct_outbound_ip_endpoints"])


class Lab(unittest.TestCase):
    def test_interruption_during_creation_cleans_up_by_id(self):
        for stage in (("network", "create"), ("create",), ("start",)):
            calls = []

            def docker(*args):
                if args[:len(stage)] == stage:
                    signal.raise_signal(signal.SIGINT)
                calls.append(args)
                return args[0] + "-id"

            with self.subTest(stage=stage), patch.object(regtest, "docker", docker):
                with patch.object(regtest.subprocess, "check_output", return_value="image"):
                    with self.assertRaises(KeyboardInterrupt), regtest.lab_resources() as cleanup:
                        regtest.run(cleanup, False)
                self.assertEqual(calls[-1], ("network", "rm", "network-id"))
                if stage != ("network", "create"):
                    self.assertEqual(calls[-2], ("rm", "--force", "--volumes", "create-id"))

    def test_interruption_during_removal_waits_for_all_cleanup(self):
        removed = []

        def docker(*args):
            if args[0] == "rm":
                signal.raise_signal(signal.SIGINT)
            if "rm" in args:
                removed.append(args[-1])
            return args[-1]

        with patch.object(regtest, "docker", docker), self.assertRaises(KeyboardInterrupt):
            with regtest.lab_resources() as cleanup:
                regtest.create(cleanup, ("network", "rm"), "network", "create", "net")
                regtest.create(cleanup, ("rm",), "create", "peer")
        self.assertEqual(removed, ["peer", "net"])


if __name__ == "__main__":
    unittest.main()
