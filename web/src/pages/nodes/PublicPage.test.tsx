import { afterEach, describe, expect, it, test, vi } from "vitest";
import { mount, waitFor } from "../../components/test-utils";
import type { AppConfig } from "../../lib/config";
import { byClient, change, coverage, type Family, type Point, type PublicReport } from "./public";
import NodesPage from "./NodesPage";
import PublicPage from "./PublicPage";

const config = vi.hoisted(() => ({ value: null as AppConfig | null }));
vi.mock(import("../../lib/config"), () => ({
  loadConfig: async () => config.value,
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  config.value = null;
});

const HOUR = 3600;
const interval = 6 * HOUR;
const start = Math.floor(Date.now() / 1000) - HOUR;
const none = {
  unreachable: 0,
  connect_timeout: 0,
  closed: 0,
  silent: 0,
  wrong_network: 0,
  malformed: 0,
  local: 0,
};
const unmeasured = (known: number): Family => ({
  measured: false,
  known,
  tried: 0,
  reached: 0,
  unfinished: 0,
  failed: none,
});
const point = (ago: number, more: Partial<Point> = {}): Point => ({
  started: start - ago * interval,
  seconds: 2400,
  complete: true,
  reached: 900,
  v2: 600,
  ipv4: 900,
  ipv6: null,
  onion: null,
  ...more,
});
/** Two complete rounds over IPv4 alone: IPv6 and Tor known and not dialled. */
const report: PublicReport = {
  interval,
  latest: {
    started: start,
    seconds: 2400,
    complete: true,
    truncated: false,
    reached: 900,
    v2: 600,
    families: {
      ipv4: {
        measured: true,
        known: 4000,
        tried: 4000,
        reached: 900,
        unfinished: 0,
        failed: { ...none, connect_timeout: 2900, unreachable: 190, wrong_network: 10 },
      },
      ipv6: unmeasured(1271),
      onion: unmeasured(106),
    },
    versions: {
      software: {
        "Bitcoin Core 31.1.0": 500,
        "Bitcoin Core 30.3.0": 200,
        "Bitcoin Knots 29.2.0": 150,
        Other: 20,
        "Remaining versions": 30,
      },
      protocol: { "70016": 900 },
    },
    geography: null,
  },
  rounds: [point(1, { reached: 880, ipv4: 880 }), point(0)],
};
const withRounds = (rounds: Point[]): PublicReport => ({ ...report, rounds });

function serve(reply: () => Response) {
  const ask = vi.fn<(url: string) => Promise<Response>>(async () => reply());
  vi.stubGlobal("fetch", ask);
  return ask;
}
/** Text as a test reads it: the digit groups' narrow spaces as plain ones. */
const plain = (node: Element | null | undefined) =>
  (node?.textContent ?? "").replaceAll("\u202F", " ");
const text = (el: Element, selector: string) => plain(el.querySelector(selector));
const texts = (el: Element, selector: string) => Array.from(el.querySelectorAll(selector), plain);

test("shows the latest round's count, and a family nobody dialled as not measured, never as zero", async () => {
  const ask = serve(() => Response.json(report));
  const el = mount(() => <PublicPage />, "/signet/nodes/public");
  await waitFor(() => expect(text(el, ".public__figure")).toBe("900"));
  expect(ask.mock.calls[0]?.[0]).toBe("/signet/app/nodes/public");
  const rows = texts(el, ".public__parts li");
  expect(rows[0]).toContain("IPv4");
  expect(rows[0]).toContain("100.0%");
  expect(rows[1]).toBe("IPv6Not measured, 1 271 known");
  expect(rows[2]).toBe("Tor v3Not measured, 106 known");
  expect(text(el, ".public__count")).toContain("IPv6 and Tor v3 could not be dialled");
  expect(texts(el, ".public__round > div")).toStrictEqual([
    "Known endpoints5 377",
    "Tried4 000",
    "Reached of tried22.5%",
  ]);
  expect(text(el, ".public__stamp")).toContain("Complete round");
  expect(el.querySelector(".nodes__stale")).toBeNull();
  // One measured family leaves nothing to filter the chart by.
  expect(el.querySelector('[aria-label="Address family"]')).toBeNull();
  expect(text(el, ".public__trend")).toContain(
    "IPv6 and Tor v3 were not measured in these rounds.",
  );
});

test("ranks the reported clients over their releases and splits the transports", async () => {
  serve(() => Response.json(report));
  const el = mount(() => <PublicPage />, "/signet/nodes/public");
  await waitFor(() => expect(el.querySelectorAll(".nodes__rank")).toHaveLength(5));
  expect(texts(el, ".nodes__rank")).toStrictEqual([
    "Bitcoin Core70077.8%",
    "Bitcoin Knots15016.7%",
    "Other202.2%",
    "V260066.7%",
    "V130033.3%",
  ]);
  expect(plain(el)).toContain("30 endpoints in smaller version groups are not split by client.");
});

test("says a round without geography has no map, and draws none", async () => {
  serve(() => Response.json(report));
  const el = mount(() => <PublicPage />, "/signet/nodes/public");
  await waitFor(() =>
    expect(text(el, ".public__where")).toContain("before locations were recorded"),
  );
  expect(el.querySelector(".geo__world")).toBeNull();
});

test("maps a round's geography with its largest countries and every country as a table", async () => {
  const geography = {
    edition: "2026-12",
    reached: {
      countries: { US: 500, DE: 300, FI: 60 },
      unknown_country: 40,
      networks: [],
      other_networks: 0,
      unknown_network: 900,
    },
  };
  serve(() => Response.json({ ...report, latest: { ...report.latest, geography } }));
  const el = mount(() => <PublicPage />, "/signet/nodes/public");
  await waitFor(() => expect(el.querySelector(".geo__world")).not.toBeNull());
  expect(text(el, ".public__atlas p")).toContain("860 of 900 IPv4 and IPv6 endpoints placed in 3");
  expect(texts(el, ".public__top li")).toStrictEqual([
    "United States50055.6%",
    "Germany30033.3%",
    "Finland606.7%",
  ]);
  expect(el.querySelectorAll(".public__atlas tbody tr")).toHaveLength(3);
  expect(text(el, ".geo__credits")).toContain("2026-12 edition");
});

describe("the change since the round before", () => {
  const shown = async (rounds: Point[]) => {
    serve(() => Response.json(withRounds(rounds)));
    const el = mount(() => <PublicPage />, "/signet/nodes/public");
    await waitFor(() => expect(text(el, ".public__figure")).toBe("900"));
    return text(el, ".public__count > p");
  };

  it("is shown between two complete rounds over the same families", async () => {
    await expect(shown(report.rounds)).resolves.toMatch(
      /^\+20 \(\+2\.3%\) since the round of .* UTC\.$/,
    );
  });

  it("is not shown when the round before was cut off", async () => {
    const rounds = [point(1, { reached: 300, ipv4: 300, complete: false }), point(0)];
    await expect(shown(rounds)).resolves.toBe("No change shown: the round before was cut off.");
  });

  it("is not shown when the round before measured another family", async () => {
    const rounds = [point(1, { reached: 1400, ipv4: 880, ipv6: 520 }), point(0)];
    await expect(shown(rounds)).resolves.toBe(
      "No change shown: the round before measured other address families.",
    );
  });

  it("is not shown for the first round kept", async () => {
    await expect(shown([point(0)])).resolves.toBe("The first round kept. A change needs two.");
  });
});

test("offers the chart each family some round measured", async () => {
  const rounds = [point(2, { reached: 1400, ipv6: 500 }), point(1), point(0)];
  serve(() => Response.json(withRounds(rounds)));
  const el = mount(() => <PublicPage />, "/signet/nodes/public");
  const filter = () =>
    Array.from(
      el.querySelectorAll<HTMLButtonElement>('[aria-label="Address family"] button'),
      (b) => `${b.textContent}:${b.getAttribute("aria-pressed")}`,
    );
  await waitFor(() => expect(filter()).toStrictEqual(["All:true", "IPv4:false", "IPv6:false"]));
  el.querySelectorAll<HTMLButtonElement>('[aria-label="Address family"] button')[2]?.click();
  await waitFor(() => expect(filter()).toStrictEqual(["All:false", "IPv4:false", "IPv6:true"]));
  expect(text(el, ".public__trend")).toContain("Tor v3 was not measured in these rounds.");
});

test("says a cut-off round's counts are a floor, on both views", async () => {
  const cut = {
    ...report,
    latest: { ...report.latest, complete: false, truncated: true },
    rounds: [point(1), point(0, { complete: false })],
  };
  serve(() => Response.json(cut));
  const el = mount(() => <PublicPage />, "/signet/nodes/public?view=coverage");
  await waitFor(() => expect(text(el, ".public__stamp")).toContain("Round cut off"));
  const warnings = texts(el, ".public__warn");
  expect(warnings[0]).toContain("ran out of time before every endpoint was tried");
  expect(warnings[1]).toContain("heard of more endpoints than one round keeps");
});

test("Coverage counts the round by outcome, family and cause of failure", async () => {
  serve(() => Response.json(report));
  const el = mount(() => <PublicPage />, "/signet/nodes/public?view=coverage");
  await waitFor(() => expect(el.querySelector("tbody")).not.toBeNull());
  expect(texts(el, ".public__parts li")).toStrictEqual([
    "Reached90022.5%",
    "No handshake3 10077.5%",
    "Unfinished00.0%",
  ]);
  expect(text(el, ".public__result")).toContain("4 000 tried of 5 377 endpoints known");
  expect(text(el, ".public__result")).toContain("1 377 known on IPv6 and Tor v3 were not tried");
  const rows = Array.from(el.querySelectorAll("tbody tr"), (tr) =>
    Array.from(tr.querySelectorAll("th, td"), plain),
  );
  expect(rows).toStrictEqual([
    ["IPv4", "4 000", "4 000", "900", "22.5%"],
    ["IPv6", "1 271", "Not measured", "–", "–"],
    ["Tor v3", "106", "Not measured", "–", "–"],
    ["All families", "5 377", "4 000", "900", "22.5%"],
  ]);
  expect(texts(el, ".nodes__rank")).toStrictEqual([
    "Did not open in time2 90093.5%",
    "Refused or no route1906.1%",
    "Another chain or service100.3%",
  ]);
  expect(el.querySelector(".public__warn")).toBeNull();
  // The tabs this page has, and no link to a view that does not exist yet.
  expect(texts(el, ".nodes__views a")).toStrictEqual(["Overview", "Coverage"]);
});

test("marks a report whose newest round is two intervals old", async () => {
  const old = start - 2 * interval - HOUR;
  serve(() =>
    Response.json({
      ...report,
      latest: { ...report.latest, started: old },
      rounds: [{ ...point(0), started: old }],
    }),
  );
  const el = mount(() => <PublicPage />, "/signet/nodes/public");
  await waitFor(() => expect(text(el, ".nodes__stale")).toContain("No newer round has been kept"));
  expect(text(el, ".nodes__stale")).toContain("every 6 h");
});

test("says the observer is off where the server does not run it", async () => {
  serve(() => Response.json({ error: "not found" }, { status: 404 }));
  const el = mount(() => <PublicPage />, "/signet/nodes/public");
  await waitFor(() => expect(el.textContent).toContain("The network observer is off"));
  expect(el.textContent).toContain("does not count the public network on Signet");
  expect(el.querySelector(".nodes__views")).toBeNull();
  expect(el.querySelector(".public__figure")).toBeNull();
});

test("waits for the first round, and shows it when the server has kept one", async () => {
  const ask = vi
    .fn<(url: string) => Promise<Response>>()
    .mockResolvedValueOnce(
      Response.json({ error: "network observations unavailable" }, { status: 503 }),
    )
    .mockImplementation(async () => Response.json(report));
  vi.stubGlobal("fetch", ask);
  const el = mount(() => <PublicPage />, "/signet/nodes/public");
  await waitFor(() => expect(el.textContent).toContain("Waiting for the first round"));
  expect(el.textContent).toContain("up to about an hour on mainnet");
  expect(el.textContent).toContain("checks again every minute");
  expect(ask).toHaveBeenCalledOnce();
  el.querySelector<HTMLButtonElement>(".state .btn")?.click();
  await waitFor(() => expect(text(el, ".public__figure")).toBe("900"));
  expect(el.textContent).not.toContain("Waiting for the first round");
});

test("names a failure and asks again on request", async () => {
  const ask = vi
    .fn<(url: string) => Promise<Response>>()
    .mockResolvedValueOnce(Response.json({ error: "boom" }, { status: 500 }))
    .mockImplementation(async () => Response.json(report));
  vi.stubGlobal("fetch", ask);
  const el = mount(() => <PublicPage />, "/signet/nodes/public");
  await waitFor(() => expect(el.textContent).toContain("Could not load the public network count"));
  el.querySelector<HTMLButtonElement>(".state .btn")?.click();
  await waitFor(() => expect(text(el, ".public__figure")).toBe("900"));
});

test("asks again when the reader returns once the next round is due", async () => {
  const due = start - interval - 60;
  const ask = serve(() =>
    Response.json({
      ...report,
      latest: { ...report.latest, started: due },
      rounds: [{ ...point(0), started: due }],
    }),
  );
  const el = mount(() => <PublicPage />, "/signet/nodes/public");
  await waitFor(() => expect(text(el, ".public__figure")).toBe("900"));
  document.dispatchEvent(new Event("visibilitychange"));
  await waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
});

test("asks nothing while no newer round can exist", async () => {
  const ask = serve(() => Response.json(report));
  const el = mount(() => <PublicPage />, "/signet/nodes/public");
  await waitFor(() => expect(text(el, ".public__figure")).toBe("900"));
  document.dispatchEvent(new Event("visibilitychange"));
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  expect(ask).toHaveBeenCalledOnce();
});

describe("the switch to the local node", () => {
  const served = (lists: Pick<AppConfig, "nodes" | "crawl">): AppConfig => ({
    networks: ["mainnet", "signet"],
    version: "",
    ark: {},
    lightning: [],
    broadcast: false,
    ...lists,
  });
  const links = (el: Element) =>
    Array.from(
      el.querySelectorAll(".nodes__scope a"),
      (a) => `${a.textContent} ${a.getAttribute("href")} ${a.getAttribute("aria-current")}`,
    );

  it("is offered where the network has both pages", async () => {
    config.value = served({ nodes: ["signet"], crawl: ["signet"] });
    serve(() => Response.json(report));
    const el = mount(() => <PublicPage />, "/signet/nodes/public");
    await waitFor(() =>
      expect(links(el)).toStrictEqual([
        "Public network /signet/nodes/public true",
        "Local node /signet/nodes false",
      ]),
    );
  });

  it("is on the local node's pages too, whichever view is open", async () => {
    config.value = served({ nodes: ["signet"], crawl: ["signet"] });
    serve(() => Response.json({ error: "offline" }, { status: 502 }));
    const el = mount(() => <NodesPage />, "/signet/nodes?view=network");
    await waitFor(() =>
      expect(links(el)).toStrictEqual([
        "Public network /signet/nodes/public false",
        "Local node /signet/nodes true",
      ]),
    );
  });

  it("is left out of the local node's pages where nothing counts the network", async () => {
    config.value = served({ nodes: ["signet"], crawl: [] });
    serve(() => Response.json({ error: "not found" }, { status: 404 }));
    const el = mount(() => <NodesPage />, "/signet/nodes");
    await waitFor(() => expect(el.textContent).toContain("observations are off"));
    expect(links(el)).toStrictEqual([]);
  });

  it("is left out where the network has only the count", async () => {
    config.value = served({ nodes: ["mainnet"], crawl: ["signet"] });
    serve(() => Response.json(report));
    const el = mount(() => <PublicPage />, "/signet/nodes/public");
    await waitFor(() => expect(text(el, ".public__figure")).toBe("900"));
    expect(links(el)).toStrictEqual([]);
  });
});

describe("public.ts", () => {
  it("change compares only the round just before the latest", () => {
    expect(change(report)).toStrictEqual({ before: report.rounds[0] });
    const cut = withRounds([point(1), point(0, { complete: false })]);
    expect(change(cut)).toStrictEqual({
      why: "No change shown: this round was cut off, so its count is a floor.",
    });
  });

  it("byClient adds a client's releases and keeps the unranked rest apart", () => {
    expect(
      byClient({
        "Bitcoin Core 31.1.0": 5,
        "Bitcoin Core 29.4": 2,
        "Bitcoin Core": 1,
        "btcd 0.25.0": 3,
        Unknown: 1,
        "Remaining versions": 4,
      }),
    ).toStrictEqual({
      rows: [
        { name: "Bitcoin Core", count: 8 },
        { name: "btcd", count: 3 },
        { name: "Unknown", count: 1 },
      ],
      remaining: 4,
    });
  });

  it("coverage adds the families up and ranks the causes that occurred", () => {
    const tally = coverage(report.latest);
    expect(tally).toMatchObject({ known: 5377, tried: 4000, reached: 900, failed: 3100 });
    expect(tally.causes.map((c) => c.key)).toStrictEqual([
      "connect_timeout",
      "unreachable",
      "wrong_network",
    ]);
    expect(tally.unmeasured.map((f) => f.key)).toStrictEqual(["ipv6", "onion"]);
  });
});
