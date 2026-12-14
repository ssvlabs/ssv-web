/**
 * Proof shares for Hoodi after the share proof of possession activates.
 *
 * The proof SDK is the Hoodi pre-release of the SSV SDK, installed under its
 * own name so that every existing call site keeps the legacy SDK. It refuses
 * mainnet itself; this adapter additionally refuses anything but an active
 * proof deployment that matches a reviewed deployment by name, chain and
 * registry, and binds every result to the registration context it was made
 * for. The SDK is loaded on first use, so mainnet and legacy users never load
 * it.
 */
import { getAddress, isAddress, type Address, type Hex } from "viem";
import {
  REVIEWED_DEPLOYMENTS,
  popSdkNetwork,
  type RegistrationContext,
} from "./context";

export type ProofSdkNetwork = "hoodi" | "hoodi-stage";

export type ProofSharesRefusal =
  | "mainnet"
  | "legacy-mode"
  | "hold"
  | "unreviewed-deployment"
  | "context-changed"
  | "invalid-input"
  | "domain-mismatch"
  | "sdk-failed";

export class ProofSharesError extends Error {
  readonly reason: ProofSharesRefusal;

  constructor(reason: ProofSharesRefusal, detail?: string) {
    super(detail ? `${reason}: ${detail}` : reason);
    this.name = "ProofSharesError";
    this.reason = reason;
  }
}

export interface ProofShareOperator {
  id: number;
  /** Base64 of the operator's RSA public key PEM, as registered. */
  operatorKey: string;
}

export interface ProofSharesInput {
  /** 0x-prefixed 32-byte BLS secret key of the validator. */
  validatorSecretKey: string;
  /** Any order; the payload uses ascending operator IDs. */
  operators: readonly ProofShareOperator[];
  /** The owner's current registration nonce, as read for the context. */
  nonce: number;
}

/** A verified payload and the context it was made for. */
export interface ProofShares {
  readonly contextKey: string;
  readonly deployment: ProofSdkNetwork;
  readonly chainId: number;
  readonly registry: Address;
  readonly owner: Address;
  readonly nonce: number;
  readonly publicKey: Hex;
  readonly operatorIds: readonly number[];
  readonly sharesData: Hex;
}

export type ProofSharesCheck = { ok: true } | { ok: false; reason: string };

const SIGNATURE_LENGTH = 96;
const SHARE_LENGTH = 48 + 256 + 96; // share public key, encrypted key, proof
const OPERATOR_COUNTS = [4, 7, 10, 13];

const loadProofSdk = () => import("ssv-sdk-hoodi/keys");

/**
 * The proof SDK network for a context, or the reason none applies. The name
 * alone is not trusted: chain and registry must equal the reviewed
 * deployment of that name.
 */
export const proofSdkNetworkFor = (
  context: RegistrationContext,
): ProofSdkNetwork => {
  if (context.deployment === "mainnet") throw new ProofSharesError("mainnet");
  if (context.mode === "hold") throw new ProofSharesError("hold");
  const network = popSdkNetwork(context);
  if (network === null) throw new ProofSharesError("legacy-mode");
  const reviewed = REVIEWED_DEPLOYMENTS.find((d) => d.name === network);
  if (
    !reviewed ||
    reviewed.chainId !== context.chainId ||
    !isAddress(context.registry, { strict: false }) ||
    getAddress(context.registry) !== getAddress(reviewed.registry)
  ) {
    throw new ProofSharesError("unreviewed-deployment");
  }
  return network;
};

const isSafeNonce = (nonce: unknown): nonce is number =>
  typeof nonce === "number" && Number.isSafeInteger(nonce) && nonce >= 0;

/**
 * Creates the shares of one validator key for the context's deployment,
 * owner and the given nonce, verified by the SDK before it returns. Rejects
 * with a ProofSharesError; nothing is returned once `isCurrent` reports that
 * the context was replaced.
 */
export const createProofShares = async (
  context: RegistrationContext,
  input: ProofSharesInput,
  options: { isCurrent?: () => boolean } = {},
): Promise<ProofShares> => {
  const isCurrent = options.isCurrent ?? (() => true);
  const network = proofSdkNetworkFor(context);
  if (!isSafeNonce(input.nonce)) {
    throw new ProofSharesError("invalid-input", "nonce");
  }
  if (!isCurrent()) throw new ProofSharesError("context-changed");

  const { createShares } = await loadProofSdk();
  let item: Awaited<ReturnType<typeof createShares>>;
  try {
    item = await createShares({
      validatorSecretKey: input.validatorSecretKey,
      operators: input.operators.map(({ id, operatorKey }) => ({
        id,
        operatorKey,
      })),
      ownerAddress: context.owner,
      nonce: input.nonce,
      network,
    });
  } catch (error) {
    // The SDK's message names the step and never carries key material.
    throw new ProofSharesError(
      "sdk-failed",
      error instanceof Error ? error.message : undefined,
    );
  }
  if (!isCurrent()) throw new ProofSharesError("context-changed");

  const { data, payload } = item;
  if (
    data.chainId !== context.chainId ||
    !data.contractAddress ||
    getAddress(data.contractAddress) !== getAddress(context.registry) ||
    !data.ownerAddress ||
    getAddress(data.ownerAddress) !== context.owner ||
    data.ownerNonce !== input.nonce
  ) {
    throw new ProofSharesError("domain-mismatch");
  }
  return Object.freeze({
    contextKey: context.key,
    deployment: network,
    chainId: context.chainId,
    registry: context.registry,
    owner: context.owner,
    nonce: input.nonce,
    publicKey: payload.publicKey as Hex,
    operatorIds: Object.freeze([...payload.operatorIds]),
    sharesData: payload.sharesData as Hex,
  });
};

/**
 * Checks proof shares against the context's deployment and owner and the
 * given nonce: the proof layout for the operator count, the registration
 * signature and every share proof, in payload order.
 */
export const validateProofShares = async (
  context: RegistrationContext,
  shares: Pick<
    ProofShares,
    "sharesData" | "publicKey" | "operatorIds" | "nonce"
  >,
): Promise<ProofSharesCheck> => {
  let network: ProofSdkNetwork;
  try {
    network = proofSdkNetworkFor(context);
  } catch (error) {
    return { ok: false, reason: (error as ProofSharesError).reason };
  }
  const { sharesData, publicKey, operatorIds, nonce } = shares;
  if (!isSafeNonce(nonce)) return { ok: false, reason: "invalid-input" };
  const count = operatorIds.length;
  if (
    !OPERATOR_COUNTS.includes(count) ||
    typeof sharesData !== "string" ||
    !/^0x[0-9a-fA-F]*$/.test(sharesData) ||
    (sharesData.length - 2) / 2 !== SIGNATURE_LENGTH + SHARE_LENGTH * count
  ) {
    // The legacy layout is valid only before the hold, on the legacy path.
    return { ok: false, reason: "not-proof-layout" };
  }
  const { KeySharesItem } = await loadProofSdk();
  try {
    await new KeySharesItem().validateSingleShares(sharesData, {
      ownerAddress: context.owner,
      ownerNonce: nonce,
      publicKey,
      pop: { operatorIds: [...operatorIds], network },
    });
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : "invalid",
    };
  }
};
