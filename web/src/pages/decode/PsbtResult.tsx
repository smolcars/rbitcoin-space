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
import { apiBase, NETWORK_NAMES, type Network, onNetwork, paths } from "../../lib/network";
import { checkPrivacy } from "../../lib/privacy";
import { fromHex } from "../timestamp/hashes";
import { UnsentPrivacy } from "../tx/Privacy";
import { disassemble, isText, opReturnData, printable } from "../tx/script";
import {
  analyzePsbt,
  type Bip32Origin,
  type ParsedPsbt,
  type ProprietaryField,
  type PsbtRoleStatus,
  type TxOutputData,
  type UnknownField,
} from "./psbt";
import type { AddressNetwork } from "./psbt-address";
import "./Psbt.css";

/** Server's cap on `POST /api/v1/prevouts` (`crates/server/src/transactions.rs`). */
const MAX_PREVOUT_LOOKUP = 100;

const ADDRESS_NETWORKS: readonly { id: AddressNetwork; label: string }[] = [
  { id: "mainnet", label: "Mainnet" },
  { id: "testnet", label: "Testnet / Signet" },
  { id: "regtest", label: "Regtest" },
];

const STATUS_LABEL: Record<PsbtRoleStatus, string> = {
  finalized: "Finalized",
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

function matchServerNetwork(
  wanted: AddressNetwork,
  served: readonly Network[],
): Network | undefined {
  if (wanted === "mainnet") return served.includes("mainnet") ? "mainnet" : undefined;
  if (wanted === "regtest") return served.includes("regtest") ? "regtest" : undefined;
  return served.find((n) => n === "signet" || n === "testnet4" || n === "testnet5");
}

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

export function PsbtResult(props: { psbt: ParsedPsbt; fileName?: string | undefined }) {
  const navigate = useNavigate();
  const [netChoice, setNetChoice] = createSignal<AddressNetwork | undefined>();
  const addressNet = (): AddressNetwork => netChoice() ?? props.psbt.inferredNetwork ?? "mainnet";

  // Opt-in prevout lookup state (strictly user-initiated; never runs on mount).
  const [fetchedPrevouts, setFetchedPrevouts] = createSignal<Map<number, TxOutputData>>(new Map());
  const [lookupBusy, setLookupBusy] = createSignal(false);
  const [lookupError, setLookupError] = createSignal<string | undefined>();
  const [lookupNote, setLookupNote] = createSignal<string | undefined>();
  const [broadcastNote, setBroadcastNote] = createSignal<string | undefined>();

  let lookupAbort: AbortController | undefined;
  onCleanup(() => lookupAbort?.abort());

  // Reset per-PSBT state whenever a new PSBT is decoded.
  createEffect(
    () => props.psbt,
    () => {
      lookupAbort?.abort();
      setNetChoice(undefined);
      setFetchedPrevouts(new Map());
      setLookupBusy(false);
      setLookupError(undefined);
      setLookupNote(undefined);
      setBroadcastNote(undefined);
    },
  );

  const selectNetwork = (next: AddressNetwork) => {
    if (next === addressNet()) return;
    lookupAbort?.abort();
    setNetChoice(next);
    setFetchedPrevouts(new Map());
    setLookupBusy(false);
    setLookupError(undefined);
    setLookupNote(undefined);
    setBroadcastNote(undefined);
  };

  const analysis = createMemo(() => analyzePsbt(props.psbt, addressNet(), fetchedPrevouts()));
  const privacy = createMemo(() =>
    analysis().missingUtxoInputs === 0 &&
    props.psbt.inputs.length > 0 &&
    props.psbt.outputs.length > 0
      ? checkPrivacy(analysis().esploraTx)
      : null,
  );

  const lookupMissingPrevouts = async () => {
    lookupAbort?.abort();
    const ctrl = new AbortController();
    lookupAbort = ctrl;
    setLookupBusy(true);
    setLookupError(undefined);
    setLookupNote(undefined);
    try {
      const config = await fetchConfig();
      if (ctrl.signal.aborted) return;
      const target = config ? matchServerNetwork(addressNet(), config.networks) : undefined;
      if (!target) {
        setLookupError(
          `This server does not index ${ADDRESS_NETWORKS.find((n) => n.id === addressNet())?.label ?? addressNet()}. Switch network above if this PSBT belongs to another chain.`,
        );
        return;
      }
      const missing = props.psbt.inputs.filter(
        (inp) => inp.utxo === null && !fetchedPrevouts().has(inp.index),
      );
      const batch = missing.slice(0, MAX_PREVOUT_LOOKUP);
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
      const next = new Map(fetchedPrevouts());
      let found = 0;
      for (let k = 0; k < batch.length; k++) {
        const inp = batch[k];
        const u = parsed[k];
        if (inp && u) {
          next.set(inp.index, u);
          found++;
        }
      }
      setFetchedPrevouts(next);
      const truncatedNote =
        missing.length > batch.length ? ` (first ${MAX_PREVOUT_LOOKUP} checked)` : "";
      setLookupNote(
        `Found ${plural(found, "input")} of ${groupDigits(batch.length)} on ${NETWORK_NAMES[target]}${truncatedNote}.`,
      );
    } catch (e) {
      if (ctrl.signal.aborted) return;
      setLookupError(e instanceof Error ? e.message : "Could not reach the server.");
    } finally {
      if (!ctrl.signal.aborted) setLookupBusy(false);
    }
  };

  const openInBroadcast = async () => {
    const fin = props.psbt.finalizedTx;
    if (!fin) return;
    setBroadcastNote(undefined);
    const config = await fetchConfig();
    if (!config) {
      setBroadcastNote("Could not read this server's configuration.");
      return;
    }
    if (!config.broadcast) {
      setBroadcastNote("This server has broadcasting disabled; copy the raw hex instead.");
      return;
    }
    const target = matchServerNetwork(addressNet(), config.networks) ?? config.networks[0];
    if (!target) {
      setBroadcastNote("No matching network is enabled on this server.");
      return;
    }
    navigate(onNetwork(target, paths.push()), {
      state: JSON.stringify({ hex: fin.hex }),
    });
  };

  const signingLine = () => {
    const a = analysis();
    if (a.status === "finalized") return "Finalized";
    return `${groupDigits(a.signedInputs)} of ${groupDigits(props.psbt.inputs.length)} signed`;
  };

  const txMetaSub = () => {
    const parts: string[] = [`v${props.psbt.txVersion}`];
    if (analysis().rbfSignaled) parts.push("RBF");
    if (props.psbt.locktime > 0) parts.push(formatLocktime(props.psbt.locktime));
    return parts.join(" · ");
  };

  return (
    <article class="dec-result psbt" aria-label="Decoded PSBT">
      <header class="dec-result__head psbt__head">
        <h2 class="dec-result__kind">PSBT v{props.psbt.psbtVersion}</h2>
        <span class={`psbt-badge psbt-badge--${analysis().status}`}>
          {STATUS_LABEL[analysis().status]}
        </span>
        <Show when={props.fileName}>{(name) => <span class="psbt__file mono">{name()}</span>}</Show>
        <div class="psbt__nets" role="group" aria-label="Address network">
          <For each={ADDRESS_NETWORKS}>
            {(n) => (
              <button
                type="button"
                class="btn psbt__net-btn"
                aria-pressed={addressNet() === n.id ? "true" : "false"}
                onClick={() => selectNetwork(n.id)}
              >
                {n.label}
              </button>
            )}
          </For>
        </div>
      </header>

      <p class="psbt__local-note">
        Decoded locally in your browser — this PSBT was not sent to the server.
      </p>

      {/* Summary strip matching TransactionPage / CheckedTx rhythm */}
      <dl class="tx-summary panel psbt__summary" aria-label="PSBT summary">
        <div class="tx-summary__item">
          <dt>{analysis().vsizeEstimated ? "Fee (est.)" : "Fee"}</dt>
          <dd>
            <Show
              when={analysis().fee !== null && analysis().feeRate !== null}
              fallback={
                <>
                  <span class="tx-summary__value">{MISSING}</span>
                  <span class="tx-summary__sub">
                    {analysis().missingUtxoInputs > 0
                      ? `${plural(analysis().missingUtxoInputs, "input")} missing amount`
                      : "Outputs exceed inputs"}
                  </span>
                </>
              }
            >
              <>
                <span class="tx-summary__value">
                  {analysis().vsizeEstimated ? "~" : ""}
                  <FeeRate rate={analysis().feeRate ?? 0} />
                </span>
                <span class="tx-summary__sub">
                  <Sats sats={analysis().fee ?? 0} />
                </span>
              </>
            </Show>
          </dd>
        </div>

        <div class="tx-summary__item">
          <dt>Outputs</dt>
          <dd>
            <span class="tx-summary__value">
              <Amount sats={analysis().totalOut} wrap />
            </span>
            <span class="tx-summary__sub">
              <Show
                when={analysis().hasWalletChangeInfo}
                fallback={plural(props.psbt.outputs.length, "output")}
              >
                <Amount sats={analysis().externalOut} /> external ·{" "}
                <Amount sats={analysis().walletChangeOut} /> wallet
              </Show>
            </span>
          </dd>
        </div>

        <div class="tx-summary__item">
          <dt>{analysis().vsizeEstimated ? "Size (est.)" : "Size"}</dt>
          <dd>
            <span class="tx-summary__value num">
              {analysis().vsizeEstimated ? "~" : ""}
              {formatSize(analysis().vsize)}
            </span>
            <span class="tx-summary__sub num">{groupDigits(props.psbt.rawBytes)} B PSBT</span>
          </dd>
        </div>

        <div class="tx-summary__item">
          <dt>Signing</dt>
          <dd>
            <span class="tx-summary__value num">{signingLine()}</span>
            <span class="tx-summary__sub">{txMetaSub()}</span>
          </dd>
        </div>
      </dl>

      {/* Safety & integrity warnings */}
      <Show when={analysis().warnings.length > 0}>
        <ul class="psbt__warnings" aria-label="PSBT warnings">
          <For each={analysis().warnings}>
            {(w) => (
              <li class={`psbt-warn psbt-warn--${w.severity}`}>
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
                    stroke="currentColor"
                    stroke-width="1.5"
                    stroke-linecap="round"
                  />
                </svg>
                <span>{w.message}</span>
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
            <strong>
              {ADDRESS_NETWORKS.find((n) => n.id === addressNet())?.label ?? addressNet()}
            </strong>
            .
          </p>
          <div class="psbt__optin-actions">
            <button
              type="button"
              class="btn psbt__action-btn"
              disabled={lookupBusy()}
              onClick={() => void lookupMissingPrevouts()}
            >
              {lookupBusy() ? "Looking up…" : "Look up missing inputs"}
            </button>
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

      {/* Finalized transaction extraction & broadcast handoff */}
      <Show when={props.psbt.finalizedTx}>
        {(fin) => (
          <div class="panel psbt__final">
            <div class="psbt__final-top">
              <div class="psbt__final-meta">
                <h3>Finalized transaction</h3>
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
              {(msg) => <p class="psbt__note psbt__note--err">{msg()}</p>}
            </Show>
          </div>
        )}
      </Show>

      {/* Pre-sign privacy analysis (runs 100% locally whenever all prevouts are known) */}
      <Show when={privacy()}>
        {(report) => (
          <div class="psbt__privacy">
            <UnsentPrivacy report={report()} state="unsent" />
          </div>
        )}
      </Show>

      {/* Inputs & Outputs flow */}
      <div class="psbt__io">
        <section class="psbt__col" aria-labelledby="psbt-in-heading">
          <h3 id="psbt-in-heading" class="psbt__col-title">
            Inputs <span class="num">({groupDigits(props.psbt.inputs.length)})</span>
          </h3>
          <ol class="psbt__list">
            <For each={props.psbt.inputs}>
              {(inp) => {
                const sum = () => analysis().inputs[inp.index];
                const sigPill = () => {
                  const s = sum();
                  if (!s) return "Unsigned";
                  if (s.finalized) return "Finalized";
                  if (s.sigTarget !== null && s.sigTarget > 1) {
                    return `${s.sigCount} of ${s.sigTarget} sigs`;
                  }
                  if (s.signed) return "Signed";
                  if (s.sigCount > 0) return plural(s.sigCount, "sig");
                  return "Unsigned";
                };
                return (
                  <li class="panel psbt-card">
                    <div class="psbt-card__top">
                      <span class="psbt-card__idx num">#{inp.index}</span>
                      <span class="psbt-card__kind">{sum()?.scriptLabel ?? "Unknown"}</span>
                      <span
                        class={[
                          "psbt-pill",
                          {
                            "psbt-pill--ok": sum()?.finalized === true || sum()?.signed === true,
                            "psbt-pill--partial":
                              sum()?.signed !== true && (sum()?.sigCount ?? 0) > 0,
                          },
                        ]}
                      >
                        {sigPill()}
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
                          <span class="mono psbt-card__outpoint" title={`${inp.txid}:${inp.vout}`}>
                            {truncateMiddle(inp.txid, 10, 8)}:{inp.vout}
                          </span>
                        }
                      >
                        {(addr) => (
                          <>
                            <span class="mono psbt-card__addr-text" title={addr()}>
                              {truncateMiddle(addr(), 14, 10)}
                            </span>
                            <CopyButton value={addr()} label={`Copy input ${inp.index} address`} />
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
                      <Show when={sum()?.utxoSource === "fetched"}>
                        <span>Fetched from node</span>
                      </Show>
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
                                <For each={inp.partialSigs}>
                                  {(s) => (
                                    <li class="mono">
                                      {truncateMiddle(s.pubkey, 8, 8)} · {s.sighashName}
                                    </li>
                                  )}
                                </For>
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
                                <For each={inp.tapScriptSigs}>
                                  {(s) => (
                                    <li class="mono">
                                      {truncateMiddle(s.xonlyPubkey, 8, 8)} · {s.sighashName}
                                    </li>
                                  )}
                                </For>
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
                                <For each={inp.tapLeafScripts}>
                                  {(leaf) => (
                                    <li class="mono psbt-asm">
                                      v0x{leaf.leafVersion.toString(16)}:{" "}
                                      {disassemble(leaf.scriptHex, 512).text}
                                    </li>
                                  )}
                                </For>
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
        </section>

        <section class="psbt__col" aria-labelledby="psbt-out-heading">
          <h3 id="psbt-out-heading" class="psbt__col-title">
            Outputs <span class="num">({groupDigits(props.psbt.outputs.length)})</span>
          </h3>
          <ol class="psbt__list">
            <For each={props.psbt.outputs}>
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
                  <li class="panel psbt-card">
                    <div class="psbt-card__top">
                      <span class="psbt-card__idx num">#{out.index}</span>
                      <span class="psbt-card__kind">{sum()?.scriptLabel ?? "Unknown"}</span>
                      <Show when={sum()?.isOwnWallet}>
                        <span class="psbt-pill psbt-pill--own">Own wallet</span>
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
                            <CopyButton value={addr()} label={`Copy output ${out.index} address`} />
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
        </section>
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
                    <For each={props.psbt.xpubs}>
                      {(x) => (
                        <li class="mono psbt-xpub">
                          <span>
                            [{x.fingerprint}] {x.pathText}
                          </span>
                          <Hash value={x.xpub} copyLabel="Copy extended public key" />
                        </li>
                      )}
                    </For>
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

function DerivationList(props: { items: readonly Bip32Origin[] }) {
  return (
    <ul class="psbt-sublist">
      <For each={props.items}>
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
              <For each={props.proprietary}>
                {(p) => (
                  <li class="mono">
                    {p.identifierText ?? p.identifierHex} subtype {p.subtype} (
                    {groupDigits(p.valueBytes)} B)
                  </li>
                )}
              </For>
            </ul>
          </dd>
        </div>
      </Show>
      <Show when={props.unknown.length > 0}>
        <div class="psbt-details__row">
          <dt>Unknown keys</dt>
          <dd>
            <ul class="psbt-sublist">
              <For each={props.unknown}>
                {(u) => (
                  <li class="mono">
                    0x{u.type.toString(16).padStart(2, "0")} ({groupDigits(u.valueBytes)} B)
                  </li>
                )}
              </For>
            </ul>
          </dd>
        </div>
      </Show>
    </>
  );
}
