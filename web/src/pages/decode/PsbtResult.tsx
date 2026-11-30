// Client-side PSBT v0 / v2 inspection view for `/decode`: signing status, fee & vsize estimate,
// safety checks, pre-sign privacy review, inputs/outputs with BIP 32/Taproot/MuSig2 metadata,
// optional opt-in prevout lookup, and finalized transaction extraction. Zero requests on mount.
import { useNavigate } from "@solidjs/router";
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { Amount, Sats } from "../../components/Amount";
import { CopyButton } from "../../components/CopyButton";
import { FeeRate } from "../../components/FeeRate";
import { Hash } from "../../components/Hash";
import { More } from "../../components/More";
import { fetchConfig } from "../../lib/config";
import { formatSize, groupDigits, MISSING, truncateMiddle } from "../../lib/format";
import {
  apiBase,
  isNetwork,
  NETWORK_NAMES,
  NETWORKS,
  type Network,
  onNetwork,
  paths,
} from "../../lib/network";
import { checkPrivacy } from "../../lib/privacy";
import { fromHex } from "../timestamp/hashes";
import { bringIntoView, cardId, clearFlash, nextFrame, SHOW } from "../tx/flash";
import { UnsentPrivacy } from "../tx/Privacy";
import { disassemble, isText, opReturnData, printable } from "../tx/script";
import {
  analyzePsbt,
  type Bip32Origin,
  type ParsedPsbt,
  type ProprietaryField,
  type PsbtInputSummary,
  type PsbtRoleStatus,
  type TxOutputData,
  type UnknownField,
} from "./psbt";
import type { AddressNetwork } from "./psbt-address";
import "./Psbt.css";

/** Server's cap on `POST /api/v1/prevouts` (`crates/server/src/transactions.rs`). */
const MAX_PREVOUT_LOOKUP = 100;
/** Initial and incremental card count per column so huge PSBTs stay responsive. */
const PAGE_SIZE = 25;
/** Maximum detail items rendered eagerly inside a `<More>` sublist. */
const MAX_SUBLIST = 50;

/** The address encoding a chain uses: every test network shares one. */
const addressFamily = (n: Network): AddressNetwork =>
  n === "mainnet" ? "mainnet" : n === "regtest" ? "regtest" : "testnet";

const FAMILY_NAME: Record<AddressNetwork, string> = {
  mainnet: "Mainnet",
  testnet: "a test network",
  regtest: "Regtest",
};

const STATUS_LABEL: Record<PsbtRoleStatus, string> = {
  finalized: "Finalized",
  invalid_final: "Invalid final data",
  ready_to_finalize: "Ready to finalize",
  partially_signed: "Partially signed",
  unsigned: "Unsigned",
  needs_utxos: "Missing input amounts",
};

const plural = (n: number, word: string) => `${groupDigits(n)} ${word}${n === 1 ? "" : "s"}`;

function formatLocktime(locktime: number): string {
  if (locktime === 0) return "None";
  if (locktime < 500_000_000) return `Block ${groupDigits(locktime)}`;
  const d = new Date(locktime * 1000);
  return `Time ${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** Returns every served network that shares `wanted`'s address encoding family. */
function parsePrevoutReply(body: unknown): (TxOutputData | null)[] | null {
  if (!Array.isArray(body)) return null;
  const out: (TxOutputData | null)[] = [];
  for (const item of body) {
    if (item === null) {
      out.push(null);
      continue;
    }
    if (typeof item !== "object" || item === null || !("prevout" in item)) return null;
    const p = (item as { prevout: unknown }).prevout;
    if (typeof p !== "object" || p === null) return null;
    const val = (p as { value?: unknown }).value;
    const spk = (p as { scriptpubkey?: unknown }).scriptpubkey;
    if (
      typeof val !== "number" ||
      !Number.isSafeInteger(val) ||
      val < 0 ||
      val > 2_100_000_000_000_000 ||
      typeof spk !== "string"
    ) {
      return null;
    }
    const bytes = fromHex(spk);
    if (!bytes) return null;
    out.push({ value: val, script: bytes, scriptHex: spk.toLowerCase() });
  }
  return out;
}

function inputSigPill(s: PsbtInputSummary | undefined): {
  label: string;
  tone: "ok" | "partial" | "danger" | "idle";
} {
  if (!s) return { label: "Unsigned", tone: "idle" };
  if (s.finalizedInvalid) return { label: "Invalid final data", tone: "danger" };
  if (s.finalized) return { label: "Finalized", tone: "ok" };
  if (s.musig2Tracking && s.sigTarget !== null) {
    return {
      label: `${s.sigCount} of ${s.sigTarget} MuSig2 partial sigs`,
      tone: s.sigCount > 0 ? "partial" : "idle",
    };
  }
  if (s.sigTarget !== null && s.sigTarget > 1) {
    return {
      label: `${s.sigCount} of ${s.sigTarget} sigs`,
      tone: s.signed ? "ok" : s.sigCount > 0 ? "partial" : "idle",
    };
  }
  if (s.signed) return { label: "Signed", tone: "ok" };
  if (s.sigTarget === null && s.presentSigCount > 0) {
    return {
      label: `${plural(s.presentSigCount, "sig")} (threshold unknown)`,
      tone: "partial",
    };
  }
  if (s.presentSigCount > 0) {
    return {
      label: `${plural(s.presentSigCount, "sig")} (unmatched)`,
      tone: "partial",
    };
  }
  return { label: "Unsigned", tone: "idle" };
}

export function PsbtResult(props: { psbt: ParsedPsbt; fileName?: string | undefined }) {
  const navigate = useNavigate();
  // A PSBT names no chain; its keys may hint at one. The chain picked here decides address
  // encoding, prevout lookups and Broadcast alike.
  const [chainChoice, setChainChoice] = createSignal<Network | undefined>();
  const network = (): Network => {
    const hint = props.psbt.inferredNetwork;
    return chainChoice() ?? (hint === "testnet" ? "signet" : (hint ?? "mainnet"));
  };
  const addressNet = (): AddressNetwork => addressFamily(network());
  const hintedElsewhere = () => {
    const hint = props.psbt.inferredNetwork;
    return hint !== null && hint !== addressNet() ? hint : null;
  };

  // Opt-in prevout lookup state (strictly user-initiated; never runs on mount).
  const [fetchedPrevouts, setFetchedPrevouts] = createSignal<Map<number, TxOutputData>>(new Map());
  const [attemptedPrevouts, setAttemptedPrevouts] = createSignal<Set<number>>(new Set());
  const [retryCursor, setRetryCursor] = createSignal(0);
  const [lookupBusy, setLookupBusy] = createSignal(false);
  const [lookupError, setLookupError] = createSignal<string | undefined>();
  const [lookupNote, setLookupNote] = createSignal<string | undefined>();

  // Opt-in broadcast handoff state (strictly user-initiated; never runs on mount).
  const [broadcastNote, setBroadcastNote] = createSignal<string | undefined>();

  // Card pagination so huge PSBTs (thousands of inputs/outputs) stay responsive.
  const [inShown, setInShown] = createSignal(PAGE_SIZE);
  const [outShown, setOutShown] = createSignal(PAGE_SIZE);

  // The privacy check's links to an input or output: show more cards when it is behind "Show
  // more", then bring it into view (flash.ts), as the transaction page's flow does.
  const onShow = (e: Event) => {
    if (!(e instanceof CustomEvent)) return;
    const detail: unknown = e.detail;
    if (typeof detail !== "object" || detail === null) return;
    const { side, index } = detail as { side?: unknown; index?: unknown };
    if ((side !== "in" && side !== "out") || typeof index !== "number") return;
    if (!Number.isSafeInteger(index)) return;
    const shown = side === "in" ? inShown : outShown;
    if (index >= shown()) (side === "in" ? setInShown : setOutShown)(index + 1);
    nextFrame(() => {
      const card = document.getElementById(cardId(side, index));
      if (card) bringIntoView(card);
    });
  };
  document.addEventListener(SHOW, onShow);
  onCleanup(() => {
    document.removeEventListener(SHOW, onShow);
    clearFlash();
  });

  let lookupAbort: AbortController | undefined;
  let broadcastGen = 0;
  onCleanup(() => {
    lookupAbort?.abort();
    broadcastGen++;
  });

  const resetLookupAndBroadcast = () => {
    lookupAbort?.abort();
    broadcastGen++;
    setFetchedPrevouts(new Map<number, TxOutputData>());
    setAttemptedPrevouts(new Set<number>());
    setRetryCursor(0);
    setLookupBusy(false);
    setLookupError(undefined);
    setLookupNote(undefined);
    setBroadcastNote(undefined);
  };

  // Reset per-PSBT state whenever a new PSBT is decoded.
  createEffect(
    () => props.psbt,
    () => {
      setChainChoice(undefined);
      setInShown(PAGE_SIZE);
      setOutShown(PAGE_SIZE);
      resetLookupAndBroadcast();
    },
  );

  // Prevouts found on one chain say nothing about another.
  createEffect(network, () => resetLookupAndBroadcast());

  const analysis = createMemo(() => analyzePsbt(props.psbt, addressNet(), fetchedPrevouts()));
  const privacy = createMemo(() =>
    analysis().canRunPrivacy ? checkPrivacy(analysis().esploraTx) : null,
  );

  // Cancel any in-flight Broadcast handoff if a prevout lookup invalidates the
  // finalized witness.
  createEffect(
    () => analysis().status,
    (status) => {
      if (status !== "finalized") {
        broadcastGen++;
        setBroadcastNote(undefined);
      }
    },
  );

  const missingInputs = createMemo(() =>
    props.psbt.inputs.filter((inp) => inp.utxo === null && !fetchedPrevouts().has(inp.index)),
  );
  const unattemptedMissing = createMemo(() =>
    missingInputs().filter((inp) => !attemptedPrevouts().has(inp.index)),
  );
  const missedInputs = createMemo(() =>
    missingInputs().filter((inp) => attemptedPrevouts().has(inp.index)),
  );

  const runPrevoutBatch = async (
    target: Network,
    batchSource: readonly { index: number; txid: string; vout: number }[],
    ctrl: AbortController,
    isRetry: boolean,
  ) => {
    const start = isRetry && batchSource.length > 0 ? retryCursor() % batchSource.length : 0;
    const batch = batchSource.slice(start, start + MAX_PREVOUT_LOOKUP);
    if (batch.length === 0) return;

    const res = await fetch(`${apiBase(target)}/v1/prevouts`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(batch.map((i) => ({ txid: i.txid, vout: i.vout }))),
      signal: ctrl.signal,
    });
    if (ctrl.signal.aborted) return;
    if (!res.ok) {
      setLookupError(`Lookup failed (HTTP ${res.status}) on ${NETWORK_NAMES[target]}.`);
      return;
    }
    const parsed = parsePrevoutReply(await res.json());
    if (ctrl.signal.aborted) return;
    if (!parsed || parsed.length !== batch.length) {
      setLookupError("The server returned an unexpected prevout response.");
      return;
    }
    const nextFetched = new Map(fetchedPrevouts());
    const nextAttempted = new Set(attemptedPrevouts());
    let found = 0;
    for (let k = 0; k < batch.length; k++) {
      const inp = batch[k];
      const u = parsed[k];
      if (inp) {
        nextAttempted.add(inp.index);
        if (u) {
          nextFetched.set(inp.index, u);
          found++;
        }
      }
    }
    setFetchedPrevouts(nextFetched);
    setAttemptedPrevouts(nextAttempted);
    if (isRetry) {
      // Advance retry cursor past persistent misses so subsequent clicks cycle through later outpoints.
      const remainingMisses = batchSource.length - found;
      const nextPos = start + (batch.length - found);
      setRetryCursor(remainingMisses > 0 && nextPos < remainingMisses ? nextPos : 0);
    }
    const remainingUnchecked = isRetry ? 0 : Math.max(0, batchSource.length - batch.length);
    const moreNote =
      remainingUnchecked > 0 ? ` (${groupDigits(remainingUnchecked)} unchecked remaining)` : "";
    setLookupNote(
      `Found ${plural(found, "input")} of ${groupDigits(batch.length)} on ${NETWORK_NAMES[target]}${moreNote}.`,
    );
  };

  const lookupMissingPrevouts = async (retryMisses: boolean) => {
    lookupAbort?.abort();
    const ctrl = new AbortController();
    lookupAbort = ctrl;
    setLookupBusy(true);
    setLookupError(undefined);
    setLookupNote(undefined);
    try {
      const source = retryMisses ? missedInputs() : unattemptedMissing();
      await runPrevoutBatch(network(), source, ctrl, retryMisses);
    } catch (e) {
      if (ctrl.signal.aborted) return;
      setLookupError(e instanceof Error ? e.message : "Could not reach the server.");
    } finally {
      if (!ctrl.signal.aborted) setLookupBusy(false);
    }
  };

  const openInBroadcast = async () => {
    const psbtRef = props.psbt;
    const fin = analysis().status === "finalized" ? psbtRef.finalizedTx : null;
    if (!fin) return;
    // A lookup still in flight could yet show the witness spends something else.
    if (lookupBusy()) {
      setBroadcastNote("Wait for the input lookup to finish.");
      return;
    }
    const target = network();
    const mine = ++broadcastGen;
    setBroadcastNote(undefined);

    const config = await fetchConfig();
    if (mine !== broadcastGen) return;
    if (
      props.psbt !== psbtRef ||
      network() !== target ||
      lookupBusy() ||
      analysis().status !== "finalized" ||
      !props.psbt.finalizedTx
    )
      return;
    if (!config) {
      setBroadcastNote("Could not read this server's configuration.");
      return;
    }
    if (!config.broadcast) {
      setBroadcastNote("This server has broadcasting disabled; copy the raw hex instead.");
      return;
    }
    if (!config.networks.includes(target)) {
      setBroadcastNote(`This server does not broadcast on ${NETWORK_NAMES[target]}.`);
      return;
    }
    navigate(onNetwork(target, paths.push()), { state: { hex: fin.hex } });
  };

  const signingLine = () => {
    const a = analysis();
    if (a.status === "finalized") return "Finalized";
    if (a.status === "invalid_final") return "Invalid final data";
    return `${groupDigits(a.signedInputs)} of ${groupDigits(props.psbt.inputs.length)} signed`;
  };

  const txMetaSub = () => {
    const parts: string[] = [`v${props.psbt.txVersion}`];
    if (analysis().rbfSignaled) parts.push("RBF");
    if (props.psbt.locktime > 0) parts.push(formatLocktime(props.psbt.locktime));
    return parts.join(" · ");
  };

  const feeMissingReason = () => {
    const a = analysis();
    if (props.psbt.inputs.length === 0) return "No inputs";
    if (a.missingUtxoInputs > 0) return `${plural(a.missingUtxoInputs, "input")} missing amount`;
    if (a.totalsInvalid) return "Invalid totals or duplicate input";
    if (a.totalIn === null) return "Unverified or contradictory UTXO";
    return "Outputs exceed inputs";
  };

  const outputsWithMetaCount = createMemo(
    () => analysis().outputs.filter((o) => o.hasDerivationMetadata).length,
  );

  return (
    <article class="dec-result psbt" aria-label="Decoded PSBT">
      <header class="dec-result__head psbt__head">
        <h2 class="dec-result__kind">PSBT v{props.psbt.psbtVersion}</h2>
        <span class={`psbt-badge psbt-badge--${analysis().status}`}>
          {STATUS_LABEL[analysis().status]}
        </span>
        <label
          class="dec-net psbt__net"
          data-net={network()}
          title={
            props.psbt.inferredNetwork === null
              ? "A PSBT does not name its network: pick the one it belongs to"
              : "Read from the PSBT's keys"
          }
        >
          <span class="visually-hidden">Network</span>
          <span aria-hidden="true">{NETWORK_NAMES[network()]}</span>
          <select
            class="psbt__net-select"
            value={network()}
            onChange={(e) => {
              const next = e.currentTarget.value;
              if (isNetwork(next)) setChainChoice(next);
            }}
          >
            <For each={NETWORKS}>{(n) => <option value={n}>{NETWORK_NAMES[n]}</option>}</For>
          </select>
          <svg class="psbt__net-chevron" viewBox="0 0 10 6" aria-hidden="true">
            <path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.4" />
          </svg>
        </label>
        <Show when={props.fileName}>{(name) => <span class="psbt__file mono">{name()}</span>}</Show>
        <p class="psbt__local-note">
          Decoded locally in your browser. This PSBT was not sent to the server.
        </p>
      </header>

      {/* Summary strip matching TransactionPage / CheckedTx rhythm */}
      <dl class="tx-summary panel psbt__summary" aria-label="PSBT summary">
        <div class="tx-summary__item">
          <dt>{analysis().vsizeEstimated ? "Fee (est.)" : "Fee"}</dt>
          <dd>
            <Show
              when={analysis().fee !== null}
              fallback={
                <>
                  <span class="tx-summary__value">{MISSING}</span>
                  <span class="tx-summary__sub">{feeMissingReason()}</span>
                </>
              }
            >
              <>
                <span class="tx-summary__value">
                  <Show
                    when={analysis().feeRate !== null}
                    fallback={<Sats sats={analysis().fee ?? 0} />}
                  >
                    {analysis().vsizeEstimated ? "~" : ""}
                    <FeeRate rate={analysis().feeRate ?? 0} />
                  </Show>
                </span>
                <span class="tx-summary__sub">
                  <Show
                    when={analysis().feeRate !== null}
                    fallback="Fee rate unavailable (custom spend path)"
                  >
                    <Sats sats={analysis().fee ?? 0} />
                  </Show>
                </span>
              </>
            </Show>
          </dd>
        </div>

        <div class="tx-summary__item">
          <dt>Outputs</dt>
          <dd>
            <span class="tx-summary__value">
              <Show when={analysis().totalOut !== null} fallback={MISSING}>
                <Amount sats={analysis().totalOut ?? 0} />
              </Show>
            </span>
            <span class="tx-summary__sub">
              {plural(props.psbt.outputs.length, "output")}
              <Show when={outputsWithMetaCount() > 0}>
                {` · ${groupDigits(outputsWithMetaCount())} with derivation metadata (unverified)`}
              </Show>
            </span>
          </dd>
        </div>

        <div class="tx-summary__item">
          <dt>{analysis().vsizeEstimated ? "Size (est.)" : "Size"}</dt>
          <dd>
            <span class="tx-summary__value num">
              <Show when={analysis().vsize !== null} fallback={MISSING}>
                {analysis().vsizeEstimated ? "~" : ""}
                {groupDigits(analysis().vsize ?? 0)} vB
              </Show>
            </span>
            <span class="tx-summary__sub">
              <Show
                when={analysis().vsize !== null}
                fallback={`Size estimate unavailable · ${formatSize(props.psbt.rawBytes, "B")} PSBT`}
              >
                {formatSize(props.psbt.rawBytes, "B")} PSBT
              </Show>
            </span>
          </dd>
        </div>

        <div class="tx-summary__item">
          <dt>Signing</dt>
          <dd>
            <span class="tx-summary__value">{signingLine()}</span>
            <span class="tx-summary__sub">{txMetaSub()}</span>
          </dd>
        </div>
      </dl>

      {/* Pre-sign warnings */}
      <Show when={analysis().warnings.length > 0 || hintedElsewhere() !== null}>
        <ul class="psbt__warnings" aria-label="PSBT warnings">
          <Show when={hintedElsewhere()}>
            {(hint) => (
              <li class="psbt-warn psbt-warn--caution">
                <WarnIcon />
                <span>
                  <strong class="psbt-warn__sev">Caution:</strong> its keys are marked for{" "}
                  {FAMILY_NAME[hint()]}, but addresses here are shown for {NETWORK_NAMES[network()]}
                  .
                </span>
              </li>
            )}
          </Show>
          <For each={analysis().warnings}>
            {(w) => (
              <li class={`psbt-warn psbt-warn--${w.severity}`}>
                <WarnIcon />
                <span>
                  <strong class="psbt-warn__sev">
                    {w.severity === "danger" ? "Danger:" : "Caution:"}
                  </strong>{" "}
                  {w.message}
                </span>
              </li>
            )}
          </For>
        </ul>
      </Show>

      {/* Opt-in prevout lookup when inputs omit embedded UTXO amounts */}
      <Show when={analysis().missingUtxoInputs > 0}>
        <div class="panel psbt__optin">
          <p class="psbt__optin-text">
            {plural(analysis().missingUtxoInputs, "input")}{" "}
            {analysis().missingUtxoInputs === 1 ? "lacks" : "lack"} embedded UTXO data, so the fee
            and addresses cannot be verified offline. You can ask this server for those outpoints on{" "}
            <strong>{NETWORK_NAMES[network()]}</strong>.
          </p>
          <div class="psbt__optin-actions">
            <Show when={unattemptedMissing().length > 0}>
              <button
                type="button"
                class="btn psbt__action-btn"
                disabled={lookupBusy()}
                onClick={() => void lookupMissingPrevouts(false)}
              >
                {lookupBusy()
                  ? "Looking up…"
                  : attemptedPrevouts().size > 0
                    ? `Look up next ${groupDigits(Math.min(MAX_PREVOUT_LOOKUP, unattemptedMissing().length))} inputs`
                    : "Look up missing inputs"}
              </button>
            </Show>
            <Show when={missedInputs().length > 0}>
              <button
                type="button"
                class="btn psbt__action-btn"
                disabled={lookupBusy()}
                onClick={() => void lookupMissingPrevouts(true)}
              >
                {lookupBusy()
                  ? "Looking up…"
                  : `Retry ${groupDigits(Math.min(MAX_PREVOUT_LOOKUP, missedInputs().length))} not found`}
              </button>
            </Show>
            <Show when={lookupNote()}>
              {(note) => (
                <span class="psbt__note" role="status">
                  {note()}
                </span>
              )}
            </Show>
            <Show when={lookupError()}>
              {(err) => (
                <span class="psbt__note psbt__note--err" role="alert">
                  {err()}
                </span>
              )}
            </Show>
          </div>
        </div>
      </Show>
      <Show when={analysis().missingUtxoInputs === 0 && lookupNote()}>
        {(note) => (
          <p class="psbt__note" role="status">
            {note()}
          </p>
        )}
      </Show>

      {/* Finalized transaction extraction & broadcast handoff (gated on latest analysis) */}
      <Show when={analysis().status === "finalized" ? props.psbt.finalizedTx : null}>
        {(fin) => (
          <div class="panel psbt__final">
            <div class="psbt__final-top">
              <div class="psbt__final-meta">
                <h3>Finalized transaction</h3>
                <p class="psbt__note">
                  Extracted locally — script signatures are not verified against consensus rules.
                </p>
                <div class="psbt__final-id">
                  <span class="psbt__label">Txid</span>
                  <Hash value={fin().txid} copyLabel="Copy the transaction ID" />
                </div>
              </div>
              <div class="psbt__final-actions">
                <CopyButton value={fin().hex} label="Copy raw hex" />
                <button
                  type="button"
                  class="btn btn--accent psbt__action-btn"
                  onClick={() => void openInBroadcast()}
                >
                  Open in Broadcast
                </button>
              </div>
            </div>
            <Show when={broadcastNote()}>
              {(msg) => (
                <p class="psbt__note psbt__note--err" role="alert">
                  {msg()}
                </p>
              )}
            </Show>
          </div>
        )}
      </Show>

      <div class="psbt__main">
        {/* Inputs & Outputs flow */}
        <div class="psbt__io">
          <section class="psbt__col" aria-labelledby="psbt-in-heading">
            <h3 id="psbt-in-heading" class="psbt__col-title">
              Inputs <span class="num">({groupDigits(props.psbt.inputs.length)})</span>
            </h3>
            <ol class="psbt__list">
              <For each={props.psbt.inputs.slice(0, inShown())}>
                {(inp) => {
                  const sum = () => analysis().inputs[inp.index];
                  const pill = () => inputSigPill(sum());
                  const sourceLabel = () => {
                    const src = sum()?.utxoSource;
                    if (src === "non_witness_utxo") return "Verified (prev tx)";
                    if (src === "witness_utxo") return "Claimed (WITNESS_UTXO)";
                    if (src === "fetched") return "Fetched from node";
                    return null;
                  };
                  return (
                    <li class="panel psbt-card" id={cardId("in", inp.index)} tabindex="-1">
                      <div class="psbt-card__top">
                        <span class="psbt-card__idx num">#{inp.index}</span>
                        <span class="psbt-card__kind">{sum()?.scriptLabel ?? "Unknown"}</span>
                        <span
                          class={[
                            "psbt-pill",
                            {
                              "psbt-pill--ok": pill().tone === "ok",
                              "psbt-pill--partial": pill().tone === "partial",
                              "psbt-pill--danger": pill().tone === "danger",
                            },
                          ]}
                        >
                          {pill().label}
                        </span>
                        <For each={sum()?.dangerousSighashes ?? []}>
                          {(sh) => <span class="psbt-pill psbt-pill--danger">{sh}</span>}
                        </For>
                        <span class="psbt-card__amt">
                          <Show
                            when={sum()?.utxo}
                            fallback={<span class="psbt-card__unknown">Amount unknown</span>}
                          >
                            {(u) => <Amount sats={u().value} />}
                          </Show>
                        </span>
                      </div>

                      <div class="psbt-card__addr">
                        <Show
                          when={sum()?.address}
                          fallback={
                            <span
                              class="mono psbt-card__outpoint"
                              title={`${inp.txid}:${inp.vout}`}
                            >
                              {truncateMiddle(inp.txid, 10, 8)}:{inp.vout}
                            </span>
                          }
                        >
                          {(addr) => (
                            <>
                              <span class="mono psbt-card__addr-text" title={addr()}>
                                {truncateMiddle(addr(), 14, 10)}
                              </span>
                              <CopyButton
                                value={addr()}
                                label={`Copy input ${inp.index} address`}
                              />
                            </>
                          )}
                        </Show>
                      </div>

                      <div class="psbt-card__sub">
                        <span class="mono" title={`${inp.txid}:${inp.vout}`}>
                          {truncateMiddle(inp.txid, 8, 8)}:{inp.vout}
                        </span>
                        <Show when={sum()?.rbf}>
                          <span>RBF</span>
                        </Show>
                        <Show when={sourceLabel()}>{(lbl) => <span>{lbl()}</span>}</Show>
                        <Show when={inp.bip32Derivations.length > 0}>
                          <span class="mono">
                            [{inp.bip32Derivations[0]?.fingerprint}]{" "}
                            {inp.bip32Derivations[0]?.pathText}
                          </span>
                        </Show>
                      </div>

                      <More label={`Details for input #${inp.index}`}>
                        <dl class="psbt-details">
                          <div class="psbt-details__row">
                            <dt>Outpoint</dt>
                            <dd class="mono">
                              <Hash
                                value={`${inp.txid}:${inp.vout}`}
                                copyLabel={`Copy outpoint ${inp.index}`}
                              />
                            </dd>
                          </div>
                          <div class="psbt-details__row">
                            <dt>Sequence</dt>
                            <dd class="mono">0x{inp.sequence.toString(16).padStart(8, "0")}</dd>
                          </div>
                          <Show when={inp.sighashName}>
                            {(name) => (
                              <div class="psbt-details__row">
                                <dt>Sighash type</dt>
                                <dd class="mono">{name()}</dd>
                              </div>
                            )}
                          </Show>
                          <Show when={inp.requiredHeightLocktime !== null}>
                            <div class="psbt-details__row">
                              <dt>Required height</dt>
                              <dd class="num">{groupDigits(inp.requiredHeightLocktime ?? 0)}</dd>
                            </div>
                          </Show>
                          <Show when={inp.requiredTimeLocktime !== null}>
                            <div class="psbt-details__row">
                              <dt>Required time</dt>
                              <dd>{formatLocktime(inp.requiredTimeLocktime ?? 0)}</dd>
                            </div>
                          </Show>
                          <Show when={inp.bip32Derivations.length > 0}>
                            <div class="psbt-details__row">
                              <dt>Derivations</dt>
                              <dd>
                                <DerivationList items={inp.bip32Derivations} />
                              </dd>
                            </div>
                          </Show>
                          <Show when={inp.partialSigs.length > 0}>
                            <div class="psbt-details__row">
                              <dt>Partial sigs</dt>
                              <dd>
                                <ul class="psbt-sublist">
                                  <For each={inp.partialSigs.slice(0, MAX_SUBLIST)}>
                                    {(s) => (
                                      <li class="mono">
                                        {truncateMiddle(s.pubkey, 8, 8)} · {s.sighashName}
                                      </li>
                                    )}
                                  </For>
                                  <Show when={inp.partialSigs.length > MAX_SUBLIST}>
                                    <li class="psbt-sublist__more">
                                      …and {groupDigits(inp.partialSigs.length - MAX_SUBLIST)} more
                                    </li>
                                  </Show>
                                </ul>
                              </dd>
                            </div>
                          </Show>
                          <Show when={inp.tapKeySig}>
                            {(sig) => (
                              <div class="psbt-details__row">
                                <dt>Taproot key sig</dt>
                                <dd class="mono">
                                  {truncateMiddle(sig().sigHex, 10, 8)} · {sig().sighashName}
                                </dd>
                              </div>
                            )}
                          </Show>
                          <Show when={inp.tapScriptSigs.length > 0}>
                            <div class="psbt-details__row">
                              <dt>Taproot script sigs</dt>
                              <dd>
                                <ul class="psbt-sublist">
                                  <For each={inp.tapScriptSigs.slice(0, MAX_SUBLIST)}>
                                    {(s) => (
                                      <li class="mono">
                                        {truncateMiddle(s.xonlyPubkey, 8, 8)} · {s.sighashName}
                                      </li>
                                    )}
                                  </For>
                                  <Show when={inp.tapScriptSigs.length > MAX_SUBLIST}>
                                    <li class="psbt-sublist__more">
                                      …and {groupDigits(inp.tapScriptSigs.length - MAX_SUBLIST)}{" "}
                                      more
                                    </li>
                                  </Show>
                                </ul>
                              </dd>
                            </div>
                          </Show>
                          <Show when={inp.tapInternalKeyHex}>
                            {(k) => (
                              <div class="psbt-details__row">
                                <dt>Tap internal key</dt>
                                <dd class="mono">
                                  <Hash value={k()} copyLabel="Copy Taproot internal key" />
                                </dd>
                              </div>
                            )}
                          </Show>
                          <Show when={inp.tapMerkleRootHex}>
                            {(m) => (
                              <div class="psbt-details__row">
                                <dt>Tap merkle root</dt>
                                <dd class="mono">
                                  <Hash value={m()} copyLabel="Copy Taproot merkle root" />
                                </dd>
                              </div>
                            )}
                          </Show>
                          <Show when={inp.redeemScriptHex}>
                            {(hex) => (
                              <div class="psbt-details__row">
                                <dt>Redeem script</dt>
                                <dd class="mono psbt-asm">{disassemble(hex(), 1024).text}</dd>
                              </div>
                            )}
                          </Show>
                          <Show when={inp.witnessScriptHex}>
                            {(hex) => (
                              <div class="psbt-details__row">
                                <dt>Witness script</dt>
                                <dd class="mono psbt-asm">{disassemble(hex(), 1024).text}</dd>
                              </div>
                            )}
                          </Show>
                          <Show when={inp.tapLeafScripts.length > 0}>
                            <div class="psbt-details__row">
                              <dt>Tap leaf scripts</dt>
                              <dd>
                                <ul class="psbt-sublist">
                                  <For each={inp.tapLeafScripts.slice(0, MAX_SUBLIST)}>
                                    {(leaf) => (
                                      <li class="mono psbt-asm">
                                        v0x{leaf.leafVersion.toString(16)}:{" "}
                                        {disassemble(leaf.scriptHex, 512).text}
                                      </li>
                                    )}
                                  </For>
                                  <Show when={inp.tapLeafScripts.length > MAX_SUBLIST}>
                                    <li class="psbt-sublist__more">
                                      …and {groupDigits(inp.tapLeafScripts.length - MAX_SUBLIST)}{" "}
                                      more
                                    </li>
                                  </Show>
                                </ul>
                              </dd>
                            </div>
                          </Show>
                          <Show
                            when={
                              inp.musig2ParticipantPubkeys.length > 0 ||
                              inp.musig2PubNonces > 0 ||
                              inp.musig2PartialSigs > 0
                            }
                          >
                            <div class="psbt-details__row">
                              <dt>MuSig2</dt>
                              <dd class="num">
                                {plural(inp.musig2ParticipantPubkeys.length, "key set")},{" "}
                                {plural(inp.musig2PubNonces, "nonce")},{" "}
                                {plural(inp.musig2PartialSigs, "partial sig")}
                              </dd>
                            </div>
                          </Show>
                          <Show when={inp.finalScriptSigHex && inp.finalScriptSigHex.length > 0}>
                            <div class="psbt-details__row">
                              <dt>Final scriptSig</dt>
                              <dd class="mono psbt-asm">
                                {disassemble(inp.finalScriptSigHex ?? "", 512).text}
                              </dd>
                            </div>
                          </Show>
                          <Show when={inp.finalScriptWitness && inp.finalScriptWitness.length > 0}>
                            <div class="psbt-details__row">
                              <dt>Final witness</dt>
                              <dd class="num">
                                {plural(inp.finalScriptWitness?.length ?? 0, "stack item")}
                              </dd>
                            </div>
                          </Show>
                          <Show when={inp.preimages.length > 0}>
                            <div class="psbt-details__row">
                              <dt>Preimages</dt>
                              <dd class="num">{plural(inp.preimages.length, "hash preimage")}</dd>
                            </div>
                          </Show>
                          <ExtraFields proprietary={inp.proprietary} unknown={inp.unknown} />
                        </dl>
                      </More>
                    </li>
                  );
                }}
              </For>
            </ol>
            <Show when={props.psbt.inputs.length > inShown()}>
              <button
                type="button"
                class="btn psbt__more-btn"
                onClick={() => setInShown((n) => n + PAGE_SIZE)}
              >
                Show {groupDigits(Math.min(PAGE_SIZE, props.psbt.inputs.length - inShown()))} more
                inputs ({groupDigits(props.psbt.inputs.length - inShown())} remaining)
              </button>
            </Show>
          </section>

          <section class="psbt__col" aria-labelledby="psbt-out-heading">
            <h3 id="psbt-out-heading" class="psbt__col-title">
              Outputs <span class="num">({groupDigits(props.psbt.outputs.length)})</span>
            </h3>
            <ol class="psbt__list">
              <For each={props.psbt.outputs.slice(0, outShown())}>
                {(out) => {
                  const sum = () => analysis().outputs[out.index];
                  const opReturnNote = () => {
                    if (sum()?.scriptKind !== "op_return") return null;
                    const data = opReturnData(out.scriptHex);
                    if (data.length === 0) return "Empty OP_RETURN";
                    return isText(data)
                      ? printable(data, 120).text
                      : `${groupDigits(data.length)} bytes`;
                  };
                  return (
                    <li class="panel psbt-card" id={cardId("out", out.index)} tabindex="-1">
                      <div class="psbt-card__top">
                        <span class="psbt-card__idx num">#{out.index}</span>
                        <span class="psbt-card__kind">{sum()?.scriptLabel ?? "Unknown"}</span>
                        <Show when={sum()?.derivationMismatch}>
                          <span class="psbt-pill psbt-pill--danger">Derivation mismatch</span>
                        </Show>
                        <Show when={sum()?.hasDerivationMetadata && !sum()?.derivationMismatch}>
                          <span
                            class="psbt-pill psbt-pill--meta"
                            title="Supplied in the PSBT; only your signing device can verify ownership"
                          >
                            Derivation metadata (unverified)
                          </span>
                        </Show>
                        <span class="psbt-card__amt">
                          <Amount sats={out.value} />
                        </span>
                      </div>

                      <div class="psbt-card__addr">
                        <Show
                          when={sum()?.address}
                          fallback={
                            <span class="psbt-card__opret">
                              {opReturnNote() ?? truncateMiddle(out.scriptHex, 14, 10)}
                            </span>
                          }
                        >
                          {(addr) => (
                            <>
                              <span class="mono psbt-card__addr-text" title={addr()}>
                                {truncateMiddle(addr(), 14, 10)}
                              </span>
                              <CopyButton
                                value={addr()}
                                label={`Copy output ${out.index} address`}
                              />
                            </>
                          )}
                        </Show>
                      </div>

                      <Show when={out.bip32Derivations.length > 0}>
                        <div class="psbt-card__sub">
                          <span class="mono">
                            [{out.bip32Derivations[0]?.fingerprint}]{" "}
                            {out.bip32Derivations[0]?.pathText}
                          </span>
                          <span>Unverified — confirm change on your signing device</span>
                        </div>
                      </Show>

                      <More label={`Details for output #${out.index}`}>
                        <dl class="psbt-details">
                          <div class="psbt-details__row">
                            <dt>ScriptPubKey</dt>
                            <dd class="mono psbt-asm">{disassemble(out.scriptHex, 1024).text}</dd>
                          </div>
                          <Show when={out.bip32Derivations.length > 0}>
                            <div class="psbt-details__row">
                              <dt>Derivations</dt>
                              <dd>
                                <DerivationList items={out.bip32Derivations} />
                              </dd>
                            </div>
                          </Show>
                          <Show when={out.tapInternalKeyHex}>
                            {(k) => (
                              <div class="psbt-details__row">
                                <dt>Tap internal key</dt>
                                <dd class="mono">
                                  <Hash value={k()} copyLabel="Copy output Taproot internal key" />
                                </dd>
                              </div>
                            )}
                          </Show>
                          <Show when={out.tapTree.length > 0}>
                            <div class="psbt-details__row">
                              <dt>Tap tree</dt>
                              <dd class="num">{plural(out.tapTree.length, "leaf")}</dd>
                            </div>
                          </Show>
                          <Show when={out.redeemScriptHex}>
                            {(hex) => (
                              <div class="psbt-details__row">
                                <dt>Redeem script</dt>
                                <dd class="mono psbt-asm">{disassemble(hex(), 1024).text}</dd>
                              </div>
                            )}
                          </Show>
                          <Show when={out.witnessScriptHex}>
                            {(hex) => (
                              <div class="psbt-details__row">
                                <dt>Witness script</dt>
                                <dd class="mono psbt-asm">{disassemble(hex(), 1024).text}</dd>
                              </div>
                            )}
                          </Show>
                          <ExtraFields proprietary={out.proprietary} unknown={out.unknown} />
                        </dl>
                      </More>
                    </li>
                  );
                }}
              </For>
            </ol>
            <Show when={props.psbt.outputs.length > outShown()}>
              <button
                type="button"
                class="btn psbt__more-btn"
                onClick={() => setOutShown((n) => n + PAGE_SIZE)}
              >
                Show {groupDigits(Math.min(PAGE_SIZE, props.psbt.outputs.length - outShown()))} more
                outputs ({groupDigits(props.psbt.outputs.length - outShown())} remaining)
              </button>
            </Show>
          </section>
        </div>
        {/* Pre-sign privacy check, beside the flow when wide (runs locally once amounts are known) */}
        <Show when={privacy()}>
          {(report) => (
            <aside class="psbt__privacy" aria-label="Privacy check">
              <UnsentPrivacy report={report()} state="unsent" />
              <Show when={analysis().hasClaimedWitnessUtxo}>
                <p class="psbt__note">
                  Amounts come from the PSBT's own WITNESS_UTXO claims; confirm them on your signing
                  device.
                </p>
              </Show>
            </aside>
          )}
        </Show>
      </div>

      {/* Global PSBT metadata */}
      <div class="psbt__global">
        <More label="Global PSBT fields">
          <dl class="psbt-details">
            <div class="psbt-details__row">
              <dt>Unsigned txid</dt>
              <dd class="mono">
                <Hash value={props.psbt.unsignedTxid} copyLabel="Copy unsigned txid" />
              </dd>
            </div>
            <div class="psbt-details__row">
              <dt>Locktime</dt>
              <dd>{formatLocktime(props.psbt.locktime)}</dd>
            </div>
            <Show when={props.psbt.modifiable}>
              {(m) => (
                <div class="psbt-details__row">
                  <dt>Modifiable flags</dt>
                  <dd>
                    {[
                      m().inputsModifiable ? "Inputs modifiable" : null,
                      m().outputsModifiable ? "Outputs modifiable" : null,
                      m().hasSighashSingle ? "Has SIGHASH_SINGLE" : null,
                    ]
                      .filter(Boolean)
                      .join(", ") || "Locked"}
                  </dd>
                </div>
              )}
            </Show>
            <Show when={props.psbt.xpubs.length > 0}>
              <div class="psbt-details__row">
                <dt>Global xpubs</dt>
                <dd>
                  <ul class="psbt-sublist">
                    <For each={props.psbt.xpubs.slice(0, MAX_SUBLIST)}>
                      {(x) => (
                        <li class="mono psbt-xpub">
                          <span>
                            [{x.fingerprint}] {x.pathText}
                          </span>
                          <Hash value={x.xpub} copyLabel="Copy extended public key" />
                        </li>
                      )}
                    </For>
                    <Show when={props.psbt.xpubs.length > MAX_SUBLIST}>
                      <li class="psbt-sublist__more">
                        …and {groupDigits(props.psbt.xpubs.length - MAX_SUBLIST)} more
                      </li>
                    </Show>
                  </ul>
                </dd>
              </div>
            </Show>
            <ExtraFields
              proprietary={props.psbt.globalProprietary}
              unknown={props.psbt.globalUnknown}
            />
          </dl>
        </More>
      </div>
    </article>
  );
}

function WarnIcon() {
  return (
    <svg class="psbt-warn__icon" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M8 2.2 14.2 13.5H1.8L8 2.2Z"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linejoin="round"
      />
      <path
        d="M8 6.4v3.4M8 11.6v.2"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linecap="round"
      />
    </svg>
  );
}

function DerivationList(props: { items: readonly Bip32Origin[] }) {
  return (
    <ul class="psbt-sublist">
      <For each={props.items.slice(0, MAX_SUBLIST)}>
        {(d) => (
          <li class="mono">
            [{d.fingerprint}] {d.pathText} ({truncateMiddle(d.pubkey, 8, 6)})
            <Show when={(d.leafHashes?.length ?? 0) > 0}>
              {" "}
              · {plural(d.leafHashes?.length ?? 0, "leaf")}
            </Show>
          </li>
        )}
      </For>
      <Show when={props.items.length > MAX_SUBLIST}>
        <li class="psbt-sublist__more">
          …and {groupDigits(props.items.length - MAX_SUBLIST)} more
        </li>
      </Show>
    </ul>
  );
}

function ExtraFields(props: {
  proprietary: readonly ProprietaryField[];
  unknown: readonly UnknownField[];
}) {
  return (
    <>
      <Show when={props.proprietary.length > 0}>
        <div class="psbt-details__row">
          <dt>Proprietary</dt>
          <dd>
            <ul class="psbt-sublist">
              <For each={props.proprietary.slice(0, MAX_SUBLIST)}>
                {(p) => (
                  <li class="mono">
                    {p.identifierText ?? p.identifierHex} subtype {p.subtype} (
                    {groupDigits(p.valueBytes)} B)
                  </li>
                )}
              </For>
              <Show when={props.proprietary.length > MAX_SUBLIST}>
                <li class="psbt-sublist__more">
                  …and {groupDigits(props.proprietary.length - MAX_SUBLIST)} more
                </li>
              </Show>
            </ul>
          </dd>
        </div>
      </Show>
      <Show when={props.unknown.length > 0}>
        <div class="psbt-details__row">
          <dt>Unknown keys</dt>
          <dd>
            <ul class="psbt-sublist">
              <For each={props.unknown.slice(0, MAX_SUBLIST)}>
                {(u) => (
                  <li class="mono">
                    0x{u.type.toString(16).padStart(2, "0")} ({groupDigits(u.valueBytes)} B)
                  </li>
                )}
              </For>
              <Show when={props.unknown.length > MAX_SUBLIST}>
                <li class="psbt-sublist__more">
                  …and {groupDigits(props.unknown.length - MAX_SUBLIST)} more
                </li>
              </Show>
            </ul>
          </dd>
        </div>
      </Show>
    </>
  );
}
