import { afterEach, expect, test, vi } from "vitest";
import { mount, waitFor } from "../../components/test-utils";
import NodesPage from "./NodesPage";

afterEach(() => vi.unstubAllGlobals());

const start = Math.floor(Date.now() / 1000) - 600;
const sample = {
  summary: {
    time: start,
    total: 1,
    v2: 1,
    ages: [1, 0, 0, 0, 0, 0],
    clients: { "Bitcoin Core": 1 },
    versions: { "Bitcoin Core 31.0": 1 },
    networks: { IPv6: 1 },
    history: [{ time: start, inbound: 1, outbound: 0 }],
  },
  peers: [
    {
      network: "IPv6",
      transport: "v2",
      inbound: true,
      client: "Bitcoin Core",
      release: "31.0",
      minutes: 2,
    },
  ],
  page: 1,
  pages: 1,
};
test("shows the selected network's sessions, keeps stale data marked and switches breakdowns locally", async () => {
  const ask = vi.fn<(url: string) => Promise<Response>>(async () => Response.json(sample));
  vi.stubGlobal("fetch", ask);
  const el = mount(() => <NodesPage />, "/signet/nodes");
  await waitFor(() => expect(el.querySelector("tbody")?.textContent).toContain("31.0"));
  expect(ask.mock.calls[0]?.[0]).toBe("/signet/app/nodes?page=1");
  expect(el.textContent).toContain("Updates delayed");
  expect(el.querySelector(".nodes__rank")?.textContent).toContain("100.0%");
  el.querySelector<HTMLButtonElement>(".nodes__switch")?.click();
  await waitFor(() =>
    expect(el.querySelector(".nodes__rank")?.textContent).toContain("Bitcoin Core 31.0"),
  );
  expect(ask).toHaveBeenCalledOnce();
});
test("distinguishes a completed empty observation from disabled monitoring", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      ...sample,
      peers: [],
      summary: {
        ...sample.summary,
        total: 0,
        v2: 0,
        ages: [0, 0, 0, 0, 0, 0],
        clients: {},
        versions: {},
        networks: {},
        history: [{ time: start, inbound: 0, outbound: 0 }],
      },
    }),
  );
  const el = mount(() => <NodesPage />, "/nodes");
  await waitFor(() => expect(el.textContent).toContain("No connected peers"));
  expect(el.querySelector(".nodes__rank")).toBeNull();
});
test("explains a disabled network without inventing an empty observation", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ error: "not found" }, { status: 404 }));
  const el = mount(() => <NodesPage />, "/nodes");
  await waitFor(() => expect(el.textContent).toContain("observations are off"));
  expect(el.querySelector(".nodes__total")).toBeNull();
});
