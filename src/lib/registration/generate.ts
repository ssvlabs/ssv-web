import { getAddress, isAddress, type Address, type Hex } from "viem";
import type { Operator as KeysharesOperator } from "@/types/keyshares";
import type { ContextResult, RegistrationContext } from "./context";
import {
  createProofShares,
  ProofSharesError,
  validateProofShares,
  type ProofShares,
  type ProofSharesInput,
} from "./sdk";

/**
 * Browser share generation: splitting a validator key into the shares a
 * registration carries, for the registration it will be sent in.
 *
 * Mainnet keeps the existing path unchanged: the legacy builder, the owner
 * and the nonce read by the page, no binding. On Hoodi the shares are bound
 * to a registration context snapshot and the nonce read for it: the legacy
 * builder before the hold, nothing during the hold, and one proof of
 * possession per operator from activation on. Bound shares are checked
 * against the snapshot before they are returned.
 *
 * Errors carry a reason only: never the secret key, the password or a
 * message from the SDK, which may echo its input.
 */

export type ShareGenerationRefusal =
  | "hold"
  | "not-ready"
  | "account-behind"
  | "context-changed"
  | "invalid-operators"
  | "missing-operator-key"
  | "invalid-nonce"
  | "key-mismatch"
  | "operator-mismatch"
  | "proof-count"
  | "layout-mismatch"
  | "proof-invalid"
  | "domain-mismatch"
  | "generation-failed";

export class ShareGenerationError extends Error {
  readonly reason: ShareGenerationRefusal;

  constructor(reason: ShareGenerationRefusal) {
    super(`key shares not generated (${reason})`);
    this.name = "ShareGenerationError";
    this.reason = reason;
  }
}

export type KeystoreReadRefusal = "wrong-password" | "invalid-keystore";

/** A keystore that could not be opened; the SDK's own error is dropped. */
export class KeystoreReadError extends Error {
  readonly reason: KeystoreReadRefusal;

  constructor(reason: KeystoreReadRefusal) {
    super(
      reason === "wrong-password"
        ? "Invalid keystore password"
        : "Invalid keystore file",
    );
    this.name = "KeystoreReadError";
    this.reason = reason;
  }
}

/** The shares as the registration payload carries them. */
export interface SharePayload<Bytes extends string = string> {
  publicKey: Bytes;
  operatorIds: number[];
  sharesData: Bytes;
}

/** What bound shares were made for, kept with them through the wizard. */
export interface ShareBinding {
  readonly context: RegistrationContext;
  readonly mode: "legacy" | "pop";
  /** The owner's full registration nonce, as read for the context. */
  readonly nonce: number;
  readonly publicKey: string;
  readonly operatorIds: readonly number[];
  readonly sharesData: string;
}

export interface GeneratedShares<Bytes extends string = string> {
  payload: SharePayload<Bytes>;
  /** Null on the mainnet path, which is not bound to a context. */
  binding: ShareBinding | null;
}

export type GenerationTarget =
  | { kind: "unbound"; owner: Address; nonce: number }
  | { kind: "bound"; context: RegistrationContext; nonce: number };

/** The existing builder's input. */
export interface LegacyShareInput {
  account: Address;
  nonce: number;
  privateKey: string;
  operators: KeysharesOperator[];
}

export type LegacyShareBuilder = (
  input: LegacyShareInput,
) => Promise<SharePayload>;

export type ProofShareBuilder = (
  context: RegistrationContext,
  input: ProofSharesInput,
  options?: { isCurrent?: () => boolean },
) => Promise<ProofShares>;

export interface GenerateSharesRequest {
  target: GenerationTarget;
  /** 0x-prefixed BLS secret key, from the keystore. */
  validatorSecretKey: string;
  /** The public key derived from the secret key. */
  publicKey: string;
  /** The public key the keystore file states, when it states one. */
  declaredPublicKey?: string;
  operators: readonly KeysharesOperator[];
  /** False once the selection the generation was started for changed. */
  isCurrent: () => boolean;
  buildLegacy: LegacyShareBuilder;
  createProof?: ProofShareBuilder;
}

const SIGNATURE_BYTES = 96;
const LEGACY_SHARE_BYTES = 48 + 256;
const PROOF_SHARE_BYTES = 48 + 256 + 96;
const OPERATOR_COUNTS = [4, 7, 10, 13];
/** The node reads the owner nonce modulo 2^16. */
const NODE_NONCE_MODULUS = 65536;

/** Mainnet keeps the existing, unbound path; every other chain is bound. */
export const usesUnboundPath = (networkId: number | undefined) =>
  networkId === 1;

export type BoundTargetResult =
  | { ok: true; target: Extract<GenerationTarget, { kind: "bound" }> }
  | { ok: false; reason: "blocked"; detail: string }
  | { ok: false; reason: "hold" | "not-ready" };

/**
 * The target for a Hoodi registration: the current snapshot and the nonce
 * read for exactly that snapshot, or why none is available.
 */
export const boundTargetFor = ({
  result,
  ready,
}: {
  result: ContextResult;
  ready: {
    context: RegistrationContext;
    nonce: number;
    exists: boolean;
  } | null;
}): BoundTargetResult => {
  if (!result.ok)
    return { ok: false, reason: "blocked", detail: result.reason };
  if (result.context.mode === "hold") return { ok: false, reason: "hold" };
  if (!ready || ready.context.key !== result.context.key) {
    return { ok: false, reason: "not-ready" };
  }
  return {
    ok: true,
    target: { kind: "bound", context: ready.context, nonce: ready.nonce },
  };
};

const isSafeNonce = (nonce: unknown): nonce is number =>
  typeof nonce === "number" && Number.isSafeInteger(nonce) && nonce >= 0;

const normalizeKey = (key: unknown) =>
  typeof key === "string" ? key.trim().toLowerCase().replace(/^0x/, "") : "";

const sameKey = (a: unknown, b: unknown) => {
  const x = normalizeKey(a);
  return x.length > 0 && x === normalizeKey(b);
};

const sameAddress = (a: unknown, b: unknown) =>
  typeof a === "string" &&
  typeof b === "string" &&
  isAddress(a, { strict: false }) &&
  isAddress(b, { strict: false }) &&
  getAddress(a) === getAddress(b);

const sameIds = (a: readonly number[], b: readonly number[]) =>
  a.length === b.length && a.every((id, i) => id === b[i]);

const byteLength = (hex: unknown) =>
  typeof hex === "string" && /^0x([0-9a-fA-F]{2})*$/.test(hex)
    ? (hex.length - 2) / 2
    : -1;

/** The keystore's stated public key, or undefined when it states none. */
export const declaredPublicKeyOf = (keystoreText: string) => {
  try {
    const pubkey = (JSON.parse(keystoreText) as { pubkey?: unknown }).pubkey;
    return typeof pubkey === "string" && pubkey.trim() ? pubkey : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The operators in ascending ID order, each with its own key, or a refusal:
 * a supported cluster size, unique positive IDs and a key for every one.
 */
const checkedOperators = (
  operators: readonly KeysharesOperator[],
): KeysharesOperator[] => {
  if (
    !Array.isArray(operators) ||
    !OPERATOR_COUNTS.includes(operators.length)
  ) {
    throw new ShareGenerationError("invalid-operators");
  }
  const ids = new Set<number>();
  for (const operator of operators) {
    const id = (operator as { id?: unknown } | null)?.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      throw new ShareGenerationError("invalid-operators");
    }
    if (ids.has(id)) throw new ShareGenerationError("invalid-operators");
    ids.add(id);
  }
  for (const operator of operators) {
    const key = (operator as { operatorKey?: unknown }).operatorKey;
    if (typeof key !== "string" || !key.trim()) {
      throw new ShareGenerationError("missing-operator-key");
    }
  }
  return [...operators]
    .sort((a, b) => a.id - b.id)
    .map(({ id, operatorKey }) => ({ id, operatorKey }));
};

/** Any failure of a builder becomes a reason; its message is not kept. */
const builderFailure = (error: unknown): ShareGenerationError => {
  if (error instanceof ShareGenerationError) return error;
  if (error instanceof ProofSharesError) {
    if (error.reason === "hold") return new ShareGenerationError("hold");
    if (error.reason === "context-changed") {
      return new ShareGenerationError("context-changed");
    }
    if (error.reason === "domain-mismatch") {
      return new ShareGenerationError("domain-mismatch");
    }
  }
  return new ShareGenerationError("generation-failed");
};

const run = async <T>(build: () => Promise<T>): Promise<T> => {
  try {
    return await build();
  } catch (error) {
    throw builderFailure(error);
  }
};

/**
 * Splits a validator key into registration shares for the target. Resolves
 * only with shares made and checked for the target while it is current.
 */
export const generateShares = async (
  request: GenerateSharesRequest,
): Promise<GeneratedShares<Hex>> => {
  const { target, isCurrent } = request;
  if (!isCurrent()) throw new ShareGenerationError("context-changed");

  if (target.kind === "unbound") {
    // the existing path, exactly as before
    if (!isSafeNonce(target.nonce)) {
      throw new ShareGenerationError("invalid-nonce");
    }
    const payload = await run(() =>
      request.buildLegacy({
        account: target.owner,
        nonce: target.nonce,
        privateKey: request.validatorSecretKey,
        operators: request.operators as KeysharesOperator[],
      }),
    );
    if (!isCurrent()) throw new ShareGenerationError("context-changed");
    // the builder's hex strings, returned as they are
    return { payload: payload as SharePayload<Hex>, binding: null };
  }

  const { context, nonce } = target;
  if (context.mode === "hold") throw new ShareGenerationError("hold");
  if (!isSafeNonce(nonce)) throw new ShareGenerationError("invalid-nonce");
  if (
    request.declaredPublicKey !== undefined &&
    request.declaredPublicKey.trim() !== "" &&
    !sameKey(request.declaredPublicKey, request.publicKey)
  ) {
    throw new ShareGenerationError("key-mismatch");
  }
  const operators = checkedOperators(request.operators);
  const operatorIds = operators.map((o) => o.id);

  if (context.mode === "legacy") {
    const payload = await run(() =>
      request.buildLegacy({
        account: context.owner,
        nonce,
        privateKey: request.validatorSecretKey,
        operators,
      }),
    );
    if (!isCurrent()) throw new ShareGenerationError("context-changed");
    if (!sameKey(payload.publicKey, request.publicKey)) {
      throw new ShareGenerationError("key-mismatch");
    }
    if (!sameIds(payload.operatorIds, operatorIds)) {
      throw new ShareGenerationError("operator-mismatch");
    }
    if (
      byteLength(payload.sharesData) !==
      SIGNATURE_BYTES + LEGACY_SHARE_BYTES * operators.length
    ) {
      throw new ShareGenerationError("layout-mismatch");
    }
    return {
      payload: payload as SharePayload<Hex>,
      binding: Object.freeze({
        context,
        mode: "legacy",
        nonce,
        publicKey: payload.publicKey,
        operatorIds: Object.freeze([...payload.operatorIds]),
        sharesData: payload.sharesData,
      }),
    };
  }

  const createProof = request.createProof ?? createProofShares;
  const shares = await run(() =>
    createProof(
      context,
      { validatorSecretKey: request.validatorSecretKey, operators, nonce },
      { isCurrent },
    ),
  );
  if (!isCurrent()) throw new ShareGenerationError("context-changed");
  if (
    shares.contextKey !== context.key ||
    shares.deployment !== context.deployment ||
    shares.chainId !== context.chainId ||
    !sameAddress(shares.registry, context.registry) ||
    !sameAddress(shares.owner, context.owner) ||
    shares.nonce !== nonce
  ) {
    throw new ShareGenerationError("domain-mismatch");
  }
  if (!sameKey(shares.publicKey, request.publicKey)) {
    throw new ShareGenerationError("key-mismatch");
  }
  if (!sameIds(shares.operatorIds, operatorIds)) {
    throw new ShareGenerationError("operator-mismatch");
  }
  if (
    byteLength(shares.sharesData) !==
    SIGNATURE_BYTES + PROOF_SHARE_BYTES * operators.length
  ) {
    throw new ShareGenerationError("proof-count");
  }
  const check = await run(() =>
    validateProofShares(context, {
      sharesData: shares.sharesData,
      publicKey: shares.publicKey,
      operatorIds: shares.operatorIds,
      nonce: nonce % NODE_NONCE_MODULUS,
    }),
  );
  if (!check.ok) throw new ShareGenerationError("proof-invalid");
  if (!isCurrent()) throw new ShareGenerationError("context-changed");

  const payload: SharePayload<Hex> = {
    publicKey: shares.publicKey,
    operatorIds: [...shares.operatorIds],
    sharesData: shares.sharesData,
  };
  return {
    payload,
    binding: Object.freeze({
      context,
      mode: "pop",
      nonce,
      publicKey: payload.publicKey,
      operatorIds: Object.freeze([...payload.operatorIds]),
      sharesData: payload.sharesData,
    }),
  };
};

/** True when the payload is the one the binding was made with. */
export const bindingMatches = (binding: ShareBinding, payload: SharePayload) =>
  binding.publicKey === payload.publicKey &&
  binding.sharesData === payload.sharesData &&
  sameIds(binding.operatorIds, payload.operatorIds);

const MESSAGES: Record<ShareGenerationRefusal, string> = {
  hold: "Validator registration is paused while the network switches to the new key share format. Please try again in a few minutes.",
  "not-ready":
    "Your account or this network's latest data has not been read yet. Please try again in a moment.",
  "account-behind":
    "The account data we read is behind: its nonce is lower than one already seen for your account, so no key shares were generated. Try again in a minute.",
  "context-changed":
    "Your wallet account or network changed while the key shares were being generated. Please generate them again.",
  "invalid-operators":
    "The selected operators cannot be used to split this key. Please select the operators again.",
  "missing-operator-key":
    "One of the selected operators has no public key. Please select a different operator.",
  "invalid-nonce":
    "Your account's registration count could not be read. Please try again.",
  "key-mismatch":
    "The keystore's public key does not match the key it contains.",
  "operator-mismatch":
    "The generated key shares do not match the selected operators. Please try again.",
  "proof-count": "The generated key shares are incomplete. Please try again.",
  "layout-mismatch":
    "The generated key shares have an unexpected format. Please try again.",
  "proof-invalid":
    "The generated key shares could not be verified. Please try again.",
  "domain-mismatch":
    "The generated key shares were made for a different account or network. Please try again.",
  "generation-failed": "Key shares could not be generated. Please try again.",
};

/** A message for the person generating shares; never the error's own text. */
export const describeGenerationError = (error: unknown): string => {
  if (error instanceof KeystoreReadError) return error.message;
  if (error instanceof ShareGenerationError) return MESSAGES[error.reason];
  return MESSAGES["generation-failed"];
};
