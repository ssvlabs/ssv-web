import type { Address, Hex } from "viem";
import {
  getAddress,
  isAddress,
  isAddressEqual,
  sha256,
  stringToBytes,
} from "viem";

/**
 * Registration context: the SSV deployment, signing mode and owner that one
 * validator registration is bound to.
 *
 * Hoodi production and Hoodi stage run on the same chain with the same API
 * label but different registry contracts, and the share proof of possession
 * signs the registry. A build is therefore matched against the reviewed
 * deployments below as a whole (chain, registry, views contract and API); a
 * build that matches none of them cannot register on Hoodi.
 *
 * Mainnet has no proof of possession: its registration signature names only
 * the owner and nonce, so mainnet keeps today's behaviour and is resolved by
 * its chain alone.
 */

export type DeploymentName = "mainnet" | "hoodi" | "hoodi-stage";

/**
 * - `legacy`: shares without proofs, the only layout nodes accept before the fork
 * - `hold`: around the fork, no new wallet request may start
 * - `pop`: shares with proofs, the only layout nodes accept after the fork
 */
export type RegistrationMode = "legacy" | "hold" | "pop";

export type ContextBlockReason =
  | "disconnected"
  | "unknown-network"
  | "wrong-chain"
  | "registry-mismatch"
  | "views-mismatch"
  | "api-mismatch"
  | "no-chain-data"
  | "chain-data-invalid"
  | "chain-data-other-chain"
  | "stalled-head"
  | "context-changed";

/** The fields of a build's network entry that identify its deployment. */
export interface NetworkEntry {
  networkId: number;
  api: string;
  apiVersion: string;
  apiNetwork: string;
  setterContractAddress?: string;
  getterContractAddress?: string;
}

export interface ReviewedDeployment {
  readonly name: DeploymentName;
  readonly chainId: number;
  /** SSVNetwork proxy that registrations are sent to and proofs sign. */
  readonly registry: Address;
  /** SSVNetworkViews proxy paired with the registry. */
  readonly views: Address;
  /** SHA-256 of the API base URL (`<api>/<version>/<network>`). */
  readonly apiDigest: Hex;
  /** Block timestamp from which nodes require proofs; null when never. */
  readonly activationTimestamp: number | null;
}

const SECONDS_PER_EPOCH = 32 * 12;

/**
 * Start of Hoodi epoch 143616 (genesis 1742213400, 12-second slots, 32 slots
 * per epoch): 2026-12-15 19:12:24 UTC. Nodes place a registration by the
 * timestamp of the block it is included in.
 */
export const HOODI_PROOF_ACTIVATION = 1742213400 + 143616 * SECONDS_PER_EPOCH;

/** The hold starts two epochs before activation, by the observed chain head. */
export const HOLD_LEAD_SECONDS = 2 * SECONDS_PER_EPOCH;

/**
 * A chain head older than this, by the host clock, is treated as stalled.
 * The host clock can only block; it never selects a mode.
 */
export const MAX_HEAD_AGE_SECONDS = 120;

/**
 * Reviewed Hoodi deployments, from the deployment workflow and the node
 * configuration. The API is pinned by digest so that the stage endpoint does
 * not appear in the shipped code.
 *
 * These repeat what `.github/workflows/build_deploy.yml` builds each network
 * entry from. A redeployed contract or a moved API has to be changed there
 * and here together, or every flow on that deployment is blocked; the
 * "registration deployment" tests, which CI runs, compare the two.
 */
export const REVIEWED_DEPLOYMENTS: readonly ReviewedDeployment[] =
  Object.freeze([
    Object.freeze({
      name: "hoodi",
      chainId: 560048,
      registry: "0x80b1D93D1b27d0C2f6Bf11F8A29337537De575d2",
      views: "0x1CF2b0faf2137CeEfC308D79b0f5ed5EF8025D64",
      apiDigest:
        "0x465b9a9477dfc40c6caa873682fb090fe859d6e9cfa484fb500540f7a25c5472",
      activationTimestamp: HOODI_PROOF_ACTIVATION,
    }),
    Object.freeze({
      name: "hoodi-stage",
      chainId: 560048,
      registry: "0xA1563c18f5d95E82c5BA0512416722EA8243Ae27",
      views: "0xC3FB0e84883C0634E5B34186880F697a969DF58D",
      apiDigest:
        "0xca9e44f92799414308a64cd6fc3e03a929e4c7322602b1a8ab62d29b3b6e3104",
      activationTimestamp: HOODI_PROOF_ACTIVATION,
    }),
  ] satisfies ReviewedDeployment[]);

const MAINNET_CHAIN_ID = 1;

export type DeploymentResult =
  | { ok: true; deployment: ReviewedDeployment }
  | { ok: false; reason: ContextBlockReason };

/** `<api>/<version>/<network>` with a normalized origin and no trailing slash. */
export const apiBaseOf = (entry: NetworkEntry): string | null => {
  try {
    const url = new URL(entry.api);
    if (url.search || url.hash) return null;
    const path = url.pathname.replace(/\/+$/, "");
    return `${url.protocol}//${url.host}${path}/${entry.apiVersion}/${entry.apiNetwork}`;
  } catch {
    return null;
  }
};

const sameAddress = (value: string | undefined, expected: Address) =>
  value !== undefined &&
  isAddress(value, { strict: false }) &&
  isAddressEqual(value, expected);

export const resolveDeployment = (
  entry: NetworkEntry | undefined,
): DeploymentResult => {
  if (!entry || !Number.isSafeInteger(entry.networkId)) {
    return { ok: false, reason: "unknown-network" };
  }
  if (entry.networkId === MAINNET_CHAIN_ID) {
    return {
      ok: true,
      deployment: {
        name: "mainnet",
        chainId: MAINNET_CHAIN_ID,
        registry: (entry.setterContractAddress &&
        isAddress(entry.setterContractAddress, { strict: false })
          ? getAddress(entry.setterContractAddress)
          : "0x0000000000000000000000000000000000000000") as Address,
        views: (entry.getterContractAddress &&
        isAddress(entry.getterContractAddress, { strict: false })
          ? getAddress(entry.getterContractAddress)
          : "0x0000000000000000000000000000000000000000") as Address,
        apiDigest: "0x",
        activationTimestamp: null,
      },
    };
  }
  const onChain = REVIEWED_DEPLOYMENTS.filter(
    (d) => d.chainId === entry.networkId,
  );
  if (onChain.length === 0) return { ok: false, reason: "unknown-network" };

  const byRegistry = onChain.find((d) =>
    sameAddress(entry.setterContractAddress, d.registry),
  );
  if (!byRegistry) return { ok: false, reason: "registry-mismatch" };
  if (!sameAddress(entry.getterContractAddress, byRegistry.views)) {
    return { ok: false, reason: "views-mismatch" };
  }
  const base = apiBaseOf(entry);
  if (!base || sha256(stringToBytes(base)) !== byRegistry.apiDigest) {
    return { ok: false, reason: "api-mismatch" };
  }
  return { ok: true, deployment: byRegistry };
};

/** Mode for a deployment given the highest observed head and finalized block. */
export const deriveMode = (
  deployment: ReviewedDeployment,
  clock: { headTimestamp: number; finalizedTimestamp: number },
): RegistrationMode => {
  const activation = deployment.activationTimestamp;
  if (activation === null) return "legacy";
  if (clock.finalizedTimestamp >= activation) return "pop";
  if (clock.headTimestamp >= activation - HOLD_LEAD_SECONDS) return "hold";
  return "legacy";
};

export interface ChainObservation {
  /** Chain id reported by the RPC that served the blocks. */
  chainId: number;
  headNumber: bigint;
  headTimestamp: number;
  finalizedNumber: bigint;
  finalizedTimestamp: number;
}

const validObservation = (o: ChainObservation) =>
  Number.isSafeInteger(o.chainId) &&
  typeof o.headNumber === "bigint" &&
  typeof o.finalizedNumber === "bigint" &&
  Number.isSafeInteger(o.headTimestamp) &&
  Number.isSafeInteger(o.finalizedTimestamp) &&
  o.headNumber >= 0n &&
  o.finalizedNumber >= 0n &&
  o.headTimestamp > 0 &&
  o.finalizedTimestamp > 0 &&
  o.finalizedNumber <= o.headNumber &&
  o.finalizedTimestamp <= o.headTimestamp;

/**
 * Combines observations of one chain by keeping the highest head and
 * finalized block seen, so a lagging RPC reply, a late response or a reorg to
 * a lower head cannot move the mode back. An observation of another chain
 * replaces the previous one.
 */
export const mergeObservation = (
  previous: ChainObservation | undefined,
  next: ChainObservation,
): ChainObservation => {
  if (!previous || previous.chainId !== next.chainId) return next;
  const head =
    next.headTimestamp > previous.headTimestamp ||
    (next.headTimestamp === previous.headTimestamp &&
      next.headNumber > previous.headNumber)
      ? next
      : previous;
  const finalized =
    next.finalizedTimestamp > previous.finalizedTimestamp ||
    (next.finalizedTimestamp === previous.finalizedTimestamp &&
      next.finalizedNumber > previous.finalizedNumber)
      ? next
      : previous;
  return {
    chainId: next.chainId,
    headNumber: head.headNumber,
    headTimestamp: head.headTimestamp,
    finalizedNumber: finalized.finalizedNumber,
    finalizedTimestamp: finalized.finalizedTimestamp,
  };
};

export interface ContextInputs {
  /** The build's network entry for the selected chain. */
  entry: NetworkEntry | undefined;
  /** Chain the connected wallet is on. */
  walletChainId: number | undefined;
  /** The connected wallet account, which sends the registration. */
  owner: string | undefined;
  isConnected: boolean;
  /** Highest observed chain state, see `mergeObservation`. */
  observation: ChainObservation | undefined;
  /**
   * The chain data cannot be used: the latest read returned inconsistent
   * data, or a read failed and no earlier observation exists.
   */
  chainReadFailed: boolean;
  /** Host clock in seconds, used only to detect a stalled head. */
  hostNow: number;
}

export interface RegistrationContext {
  /** Identity of the snapshot; any change of its fields changes the key. */
  readonly key: string;
  readonly deployment: DeploymentName;
  readonly chainId: number;
  readonly registry: Address;
  readonly views: Address;
  /** `<api>/<version>/<network>` that account reads go to. */
  readonly apiBase: string;
  readonly apiNetwork: string;
  readonly owner: Address;
  readonly mode: RegistrationMode;
  /** Chain state the mode was derived from; null on mainnet. */
  readonly observation: Readonly<ChainObservation> | null;
}

export type ContextResult =
  | { ok: true; context: RegistrationContext }
  | { ok: false; reason: ContextBlockReason };

const blocked = (reason: ContextBlockReason): ContextResult => ({
  ok: false,
  reason,
});

/**
 * Builds the immutable snapshot every later registration step is bound to,
 * or the reason no registration may start now.
 */
export const createRegistrationContext = (
  inputs: ContextInputs,
): ContextResult => {
  const { entry, owner } = inputs;
  if (!inputs.isConnected || !owner || !isAddress(owner, { strict: false })) {
    return blocked("disconnected");
  }
  const resolved = resolveDeployment(entry);
  if (!resolved.ok) return resolved;
  const { deployment } = resolved;
  if (inputs.walletChainId !== deployment.chainId)
    return blocked("wrong-chain");
  const apiBase = apiBaseOf(entry!);
  if (!apiBase) return blocked("api-mismatch");

  let mode: RegistrationMode = "legacy";
  let observation: Readonly<ChainObservation> | null = null;
  if (deployment.activationTimestamp !== null) {
    const o = inputs.observation;
    if (inputs.chainReadFailed) return blocked("chain-data-invalid");
    if (!o) return blocked("no-chain-data");
    if (!validObservation(o)) return blocked("chain-data-invalid");
    if (o.chainId !== deployment.chainId)
      return blocked("chain-data-other-chain");
    if (
      !Number.isFinite(inputs.hostNow) ||
      inputs.hostNow - o.headTimestamp > MAX_HEAD_AGE_SECONDS
    ) {
      return blocked("stalled-head");
    }
    mode = deriveMode(deployment, o);
    observation = Object.freeze({ ...o });
  }

  const checksummedOwner = getAddress(owner);
  const key = [
    deployment.name,
    deployment.chainId,
    deployment.registry.toLowerCase(),
    deployment.views.toLowerCase(),
    apiBase,
    checksummedOwner.toLowerCase(),
    mode,
  ].join("|");
  return {
    ok: true,
    context: Object.freeze({
      key,
      deployment: deployment.name,
      chainId: deployment.chainId,
      registry: deployment.registry,
      views: deployment.views,
      apiBase,
      apiNetwork: entry!.apiNetwork,
      owner: checksummedOwner,
      mode,
      observation,
    }),
  };
};

/**
 * Checks a snapshot against the current selection before it is used again:
 * the current inputs must produce the same snapshot identity.
 */
export const recheckContext = (
  snapshot: RegistrationContext,
  inputs: ContextInputs,
): ContextResult => {
  const current = createRegistrationContext(inputs);
  if (!current.ok) return current;
  if (current.context.key !== snapshot.key) return blocked("context-changed");
  return { ok: true, context: snapshot };
};

/** No new wallet request may start while registrations are on hold. */
export const canRequestWallet = (context: RegistrationContext) =>
  context.mode !== "hold";

/** Network name for proof creation, only for an active proof deployment. */
export const popSdkNetwork = (
  context: RegistrationContext,
): Exclude<DeploymentName, "mainnet"> | null =>
  context.mode === "pop" && context.deployment !== "mainnet"
    ? context.deployment
    : null;
