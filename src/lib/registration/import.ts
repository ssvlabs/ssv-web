/**
 * Import of keyshares files with proofs, for a Hoodi deployment in proof mode.
 *
 * A file is identified by the digest of its bytes, never by its name, size or
 * time. Every item is checked against the registration context it is read
 * for (deployment, chain, registry, owner) and the cluster's operators before
 * the released SDK verifies its signature, its shares and their proofs for
 * the deployment named by the context. The result owns a frozen copy of the
 * values it keeps: the full logical nonce and the exact shares of each
 * validator, paired.
 *
 * The rest of the import (operator records, the registered state of each
 * validator) is read here too, so that a failed read holds the import
 * instead of being taken as an answer.
 */
import { getAddress, isAddress, sha256, type Address } from "viem";
import { popSdkNetwork, type RegistrationContext } from "./context";
import {
  proofSdkNetworkFor,
  validateProofShares,
  type ProofSdkNetwork,
} from "./sdk";

export type ImportRefusal =
  | "not-proof-mode"
  | "hold"
  | "not-json"
  | "invalid-file"
  | "unknown-version"
  | "legacy-file"
  | "no-validators"
  | "metadata"
  | "encoding"
  | "invalid-nonce"
  | "cross-domain"
  | "owner-mismatch"
  | "operator-mismatch"
  | "operator-key-invalid"
  | "duplicate-operator-key"
  | "duplicate-validator"
  | "mixed-layout"
  | "length"
  | "signature"
  | "reconstruction"
  | "proof"
  | "operators-unavailable"
  | "operator-key-mismatch"
  | "operator-removed"
  | "lookup-failed"
  | "context-changed"
  | "check-failed"
  | "unreadable";

export interface ImportedValidator {
  /** Position of the item in the file. */
  readonly index: number;
  /** Lowercase 0x hex. */
  readonly publicKey: string;
  /** The full logical nonce the shares were signed for. */
  readonly ownerNonce: number;
  readonly operatorIds: readonly number[];
  /** Exactly as in the file. */
  readonly sharesData: string;
}

export interface ImportedFile {
  readonly digest: string;
  readonly contextKey: string;
  readonly deployment: ProofSdkNetwork;
  readonly chainId: number;
  readonly registry: Address;
  readonly owner: Address;
  readonly operatorIds: readonly number[];
  /** The operators' keys as the file gives them, in operator order. */
  readonly operatorKeys: readonly string[];
  readonly validators: readonly ImportedValidator[];
}

export type ReadResult =
  | { ok: true; keyshares: ImportedFile }
  | { ok: false; reason: ImportRefusal; index?: number };

export interface ImportTarget {
  context: RegistrationContext;
  /** The cluster's operators; empty when none are chosen yet. */
  operatorIds: readonly number[];
}

const SIGNATURE_BYTES = 96;
const LEGACY_SHARE_BYTES = 48 + 256;
const PROOF_SHARE_BYTES = 48 + 256 + 96;
const OPERATOR_COUNTS = [4, 7, 10, 13];
const PROOF_FILE_VERSION = "v2.0.0";
const LEGACY_FILE_VERSIONS = ["v1.1.0", "v1.2.0"];

const HEX_BYTES = /^0x(?:[0-9a-fA-F]{2})+$/;
const PUBLIC_KEY = /^0x[0-9a-fA-F]{96}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isSafeNonce = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isOperatorId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const has = (record: Record<string, unknown>, key: string) =>
  Object.prototype.hasOwnProperty.call(record, key);

const deepFreeze = <T>(value: T): T => {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
};

/** The identity of a keyshares file is the SHA-256 of its bytes. */
export const keysharesDigest = (bytes: Uint8Array): string =>
  sha256(bytes, "hex");

// ---------------------------------------------------------------------------
// Operator keys
// ---------------------------------------------------------------------------

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

const base64Bytes = (text: string): Uint8Array | null => {
  const compact = text.replace(/\s+/g, "");
  if (compact.length === 0 || compact.length % 4 !== 0) return null;
  if (!BASE64.test(compact)) return null;
  try {
    const binary = atob(compact);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
};

type Der = { tag: number; start: number; end: number; next: number };

/** One DER element at `at`, or null when it does not fit in `limit`. */
const derAt = (bytes: Uint8Array, at: number, limit: number): Der | null => {
  if (at + 2 > limit) return null;
  const tag = bytes[at];
  let length = bytes[at + 1];
  let start = at + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count === 0 || count > 4 || start + count > limit) return null;
    length = 0;
    for (let i = 0; i < count; i += 1) length = length * 256 + bytes[start + i];
    start += count;
  }
  const end = start + length;
  if (end > limit) return null;
  return { tag, start, end, next: end };
};

const hexOf = (bytes: Uint8Array, start: number, end: number) => {
  let i = start;
  while (i < end - 1 && bytes[i] === 0) i += 1;
  let out = "";
  for (; i < end; i += 1) out += bytes[i].toString(16).padStart(2, "0");
  return out;
};

/** Modulus and exponent of an RSAPublicKey sequence, or null. */
const rsaPublicKey = (bytes: Uint8Array, start: number, end: number) => {
  const seq = derAt(bytes, start, end);
  if (!seq || seq.tag !== 0x30 || seq.end !== end) return null;
  const n = derAt(bytes, seq.start, seq.end);
  if (!n || n.tag !== 0x02 || n.end - n.start < 64) return null;
  const e = derAt(bytes, n.next, seq.end);
  if (!e || e.tag !== 0x02 || e.end !== seq.end || e.end === e.start)
    return null;
  return `${hexOf(bytes, n.start, n.end)}:${hexOf(bytes, e.start, e.end)}`;
};

const RSA_ENCRYPTION_OID = "2a864886f70d010101";

/**
 * The identity of an operator key (base64 of one RSA public key PEM, PKCS#1
 * or SubjectPublicKeyInfo): its modulus and exponent. Null when the value is
 * not exactly one such key.
 */
export const operatorKeyIdentity = (operatorKey: unknown): string | null => {
  if (typeof operatorKey !== "string") return null;
  const pemBytes = base64Bytes(operatorKey);
  if (!pemBytes) return null;
  let pem = "";
  for (const b of pemBytes) {
    if (b > 0x7e || (b < 0x20 && b !== 0x0a && b !== 0x0d && b !== 0x09))
      return null;
    pem += String.fromCharCode(b);
  }
  const blocks = pem.match(/-----BEGIN [^-]*-----/g) ?? [];
  if (blocks.length !== 1) return null;
  const match = pem.match(
    /^\s*-----BEGIN (RSA PUBLIC KEY|PUBLIC KEY)-----([A-Za-z0-9+/=\s]+)-----END \1-----\s*$/,
  );
  if (!match) return null;
  const der = base64Bytes(match[2]);
  if (!der) return null;
  // registered keys label SubjectPublicKeyInfo contents "RSA PUBLIC KEY" too
  return rsaPublicKey(der, 0, der.length) ?? spkiRsaKey(der);
};

const spkiRsaKey = (der: Uint8Array): string | null => {
  const spki = derAt(der, 0, der.length);
  if (!spki || spki.tag !== 0x30 || spki.end !== der.length) return null;
  const algorithm = derAt(der, spki.start, spki.end);
  if (!algorithm || algorithm.tag !== 0x30) return null;
  const oid = derAt(der, algorithm.start, algorithm.end);
  if (!oid || oid.tag !== 0x06) return null;
  if (hexOf(der, oid.start, oid.end) !== RSA_ENCRYPTION_OID) return null;
  const bits = derAt(der, algorithm.next, spki.end);
  if (!bits || bits.tag !== 0x03 || bits.end !== spki.end) return null;
  if (der[bits.start] !== 0) return null;
  return rsaPublicKey(der, bits.start + 1, bits.end);
};

/**
 * The refusal the released SDK gives when asked to create shares for these
 * operator keys: a value that is not exactly one RSA public key PEM, or the
 * same key twice in any encoding. Null when it would accept them.
 */
export const operatorKeyProblem = (
  operatorKeys: readonly unknown[],
): "operator-key-invalid" | "duplicate-operator-key" | null => {
  const identities = operatorKeys.map(operatorKeyIdentity);
  if (identities.some((id) => id === null)) return "operator-key-invalid";
  return new Set(identities).size === identities.length
    ? null
    : "duplicate-operator-key";
};

// ---------------------------------------------------------------------------
// The file
// ---------------------------------------------------------------------------

const stepRefusal: Record<string, ImportRefusal> = {
  context: "metadata",
  length: "length",
  encoding: "encoding",
  signature: "signature",
  reconstruction: "reconstruction",
  proof: "proof",
};

type Item = {
  index: number;
  publicKey: string;
  ownerNonce: number;
  operatorIds: number[];
  operatorKeys: string[];
  sharesData: string;
};

/** The checks of one item that need no cryptography, in a fixed order. */
const checkItem = (
  raw: unknown,
  index: number,
  context: RegistrationContext,
): Item | ImportRefusal => {
  if (!isRecord(raw) || !isRecord(raw.data) || !isRecord(raw.payload))
    return "invalid-file";
  const { data, payload } = raw;

  const sharesData = payload.sharesData;
  if (typeof sharesData !== "string" || !HEX_BYTES.test(sharesData))
    return "encoding";

  const operatorIds = payload.operatorIds;
  if (
    !Array.isArray(operatorIds) ||
    !operatorIds.every(isOperatorId) ||
    operatorIds.some((id, i) => i > 0 && id <= operatorIds[i - 1])
  )
    return "metadata";
  const n = operatorIds.length;
  if (!OPERATOR_COUNTS.includes(n)) return "metadata";

  // the layout follows from the length alone
  const length = (sharesData.length - 2) / 2;
  if (length === SIGNATURE_BYTES + LEGACY_SHARE_BYTES * n)
    return "mixed-layout";
  if (length !== SIGNATURE_BYTES + PROOF_SHARE_BYTES * n) return "length";

  const publicKey = payload.publicKey;
  if (typeof publicKey !== "string" || !PUBLIC_KEY.test(publicKey))
    return "metadata";
  if (
    typeof data.publicKey !== "string" ||
    data.publicKey.toLowerCase() !== publicKey.toLowerCase()
  )
    return "metadata";

  const operators = data.operators;
  if (
    !Array.isArray(operators) ||
    operators.length !== n ||
    !operators.every(
      (o, i) =>
        isRecord(o) &&
        o.id === operatorIds[i] &&
        typeof o.operatorKey === "string",
    )
  )
    return "metadata";

  if (!has(data, "ownerNonce") || !isSafeNonce(data.ownerNonce))
    return "invalid-nonce";
  if (
    typeof data.ownerAddress !== "string" ||
    !isAddress(data.ownerAddress, { strict: false })
  )
    return "metadata";

  // the registration envelope: present, and this deployment's
  if (!has(data, "chainId") || !has(data, "contractAddress")) return "metadata";
  if (
    typeof data.chainId !== "number" ||
    typeof data.contractAddress !== "string" ||
    !isAddress(data.contractAddress, { strict: false })
  )
    return "metadata";
  if (
    data.chainId !== context.chainId ||
    getAddress(data.contractAddress) !== getAddress(context.registry)
  )
    return "cross-domain";
  if (getAddress(data.ownerAddress) !== context.owner) return "owner-mismatch";

  return {
    index,
    publicKey: publicKey.toLowerCase(),
    ownerNonce: data.ownerNonce,
    operatorIds: [...operatorIds],
    operatorKeys: (operators as { operatorKey: string }[]).map(
      (o) => o.operatorKey,
    ),
    sharesData,
  };
};

const sameList = <T>(a: readonly T[], b: readonly T[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** The step a verification failure names, from the SDK's own message. */
const failedStep = (reason: string) =>
  reason.match(/check failed at the (\w+) step/)?.[1] ?? "";

/**
 * Reads a keyshares file with proofs for the context and the cluster's
 * operators. The file's bytes are decoded here, once; later changes to the
 * caller's bytes reach neither the checks nor the result.
 */
export const readProofKeyshares = async (
  bytes: Uint8Array,
  target: ImportTarget,
): Promise<ReadResult> => {
  const { context } = target;
  if (context.mode === "hold") return { ok: false, reason: "hold" };
  let network: ProofSdkNetwork;
  try {
    if (popSdkNetwork(context) === null) throw new Error("not proof mode");
    network = proofSdkNetworkFor(context);
  } catch {
    return { ok: false, reason: "not-proof-mode" };
  }

  const digest = keysharesDigest(bytes);
  let content: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    content = JSON.parse(text);
  } catch {
    return { ok: false, reason: "not-json" };
  }
  if (!isRecord(content)) return { ok: false, reason: "invalid-file" };
  if (typeof content.version !== "string")
    return { ok: false, reason: "invalid-file" };
  if (LEGACY_FILE_VERSIONS.includes(content.version))
    return { ok: false, reason: "legacy-file" };
  if (content.version !== PROOF_FILE_VERSION)
    return { ok: false, reason: "unknown-version" };
  if (!Array.isArray(content.shares))
    return { ok: false, reason: "invalid-file" };
  if (content.shares.length === 0)
    return { ok: false, reason: "no-validators" };

  const items: Item[] = [];
  for (const [index, raw] of content.shares.entries()) {
    const item = checkItem(raw, index, context);
    if (typeof item === "string") return { ok: false, reason: item, index };
    items.push(item);
  }

  const first = items[0];
  for (const item of items) {
    if (
      !sameList(item.operatorIds, first.operatorIds) ||
      !sameList(item.operatorKeys, first.operatorKeys)
    ) {
      return { ok: false, reason: "operator-mismatch", index: item.index };
    }
  }
  if (target.operatorIds.length > 0) {
    const cluster = [...target.operatorIds].sort((a, b) => a - b);
    if (!sameList(cluster, first.operatorIds))
      return { ok: false, reason: "operator-mismatch" };
  }
  const keyProblem = operatorKeyProblem(first.operatorKeys);
  if (keyProblem) return { ok: false, reason: keyProblem };

  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.publicKey))
      return { ok: false, reason: "duplicate-validator", index: item.index };
    seen.add(item.publicKey);
  }

  // signature, shares and proofs, for the deployment the context names
  for (const item of items) {
    const check = await validateProofShares(context, {
      sharesData: item.sharesData as `0x${string}`,
      publicKey: item.publicKey as `0x${string}`,
      operatorIds: item.operatorIds,
      nonce: item.ownerNonce,
    });
    if (!check.ok) {
      return {
        ok: false,
        reason: stepRefusal[failedStep(check.reason)] ?? "proof",
        index: item.index,
      };
    }
  }

  return {
    ok: true,
    keyshares: deepFreeze({
      digest,
      contextKey: context.key,
      deployment: network,
      chainId: context.chainId,
      registry: context.registry,
      owner: context.owner,
      operatorIds: [...first.operatorIds],
      operatorKeys: [...first.operatorKeys],
      validators: items.map((item) => ({
        index: item.index,
        publicKey: item.publicKey,
        ownerNonce: item.ownerNonce,
        operatorIds: [...item.operatorIds],
        sharesData: item.sharesData,
      })),
    }),
  };
};

// ---------------------------------------------------------------------------
// What the page tells
// ---------------------------------------------------------------------------

const REFUSAL_TEXT: Record<ImportRefusal, string> = {
  "not-proof-mode":
    "This network does not take keyshares with proofs yet, so this upload cannot continue here.",
  hold: "Registrations are paused while the network switches to keyshares with proofs. Please try again in a few minutes.",
  "not-json": "This is not a keyshares file, as it could not be read as JSON.",
  "invalid-file":
    "This keyshares file is not in the expected format. Create the keyshares again.",
  "unknown-version":
    "This keyshares file has a version this app does not know. Create the keyshares again with the current tool.",
  "legacy-file":
    "This keyshares file has no proofs, which this network now requires for every registration. Either split your validator keystore again with the current ssv-keys release, or run a DKG resign with your existing validator key, which keeps your existing deposit. Both give you a new keyshares file.",
  "no-validators": "This keyshares file holds no validators.",
  metadata:
    "The details in this keyshares file do not match its shares. The file is altered or damaged; create the keyshares again.",
  encoding:
    "The shares in this keyshares file are not valid encoded data. Create the keyshares again.",
  "invalid-nonce":
    "A registration nonce in this keyshares file is not a valid number.",
  "cross-domain":
    "This keyshares file was made for another deployment: its proofs name a different network or contract. Create the keyshares again for this network.",
  "owner-mismatch":
    "This keyshares file was made for another owner address. Create the keyshares again with your connected address.",
  "operator-mismatch":
    "This keyshares file was made for other operators than the ones of this cluster. Choose the same operators or create the keyshares again.",
  "operator-key-invalid":
    "An operator key in this keyshares file is not a single valid RSA public key. Create the keyshares again with the operators' registered keys.",
  "duplicate-operator-key":
    "Two operators in this keyshares file have the same key. Create the keyshares again with the operators' registered keys.",
  "duplicate-validator":
    "This keyshares file contains the same validator more than once.",
  "mixed-layout":
    "This keyshares file mixes shares with proofs and shares without them. Create the keyshares again.",
  length:
    "The shares of a validator in this keyshares file have the wrong size for its number of operators: the file is truncated or altered. Create the keyshares again.",
  signature:
    "A registration signature in this keyshares file does not match its owner, nonce and validator.",
  reconstruction:
    "The shares in this keyshares file do not belong to the validator they are listed for.",
  proof:
    "A proof in this keyshares file does not verify for this network. The file is altered or was made for another deployment.",
  "operators-unavailable":
    "The operators of this keyshares file could not be checked right now. Please try again.",
  "operator-key-mismatch":
    "An operator's registered key differs from the key in this keyshares file. Create the keyshares again with the operators' current keys.",
  "operator-removed":
    "One of the operators of this keyshares file has been removed. Choose other operators and create the keyshares again.",
  "lookup-failed":
    "Whether each validator is already registered could not be checked, so none are selected. Please try again.",
  "context-changed":
    "The network, account or registration mode changed while the file was checked. It is checked again for the current one.",
  "check-failed":
    "The keyshares file could not be checked, because a part of this app did not load. Please try again, and reload the page if this does not pass.",
  unreadable: "The keyshares file could not be read. Please choose it again.",
};

export const describeImportRefusal = (reason: ImportRefusal): string =>
  REFUSAL_TEXT[reason] ?? REFUSAL_TEXT["invalid-file"];

// ---------------------------------------------------------------------------
// Operators and registered validators
// ---------------------------------------------------------------------------

export type OperatorsReply =
  | { ok: true; operators: unknown }
  | { ok: false; reason: "timeout" | "unavailable" };

export type OperatorsCheck =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "operators-unavailable"
        | "operator-key-mismatch"
        | "operator-removed";
    };

/**
 * The operator records the API serves, checked against the file. They must be
 * exactly the file's operators, each with a key that is the file's key for
 * it, none removed. Anything partial or malformed is a failed read, not an
 * answer.
 */
export const checkImportOperators = (
  keyshares: Pick<ImportedFile, "operatorIds" | "operatorKeys">,
  reply: OperatorsReply,
): OperatorsCheck => {
  const unavailable = { ok: false, reason: "operators-unavailable" } as const;
  if (!reply.ok || !Array.isArray(reply.operators)) return unavailable;
  const byId = new Map<number, Record<string, unknown>>();
  for (const entry of reply.operators as unknown[]) {
    if (!isRecord(entry) || !isOperatorId(entry.id)) return unavailable;
    if (typeof entry.public_key !== "string" || entry.public_key === "")
      return unavailable;
    if (byId.has(entry.id)) return unavailable;
    byId.set(entry.id, entry);
  }
  if (
    byId.size !== keyshares.operatorIds.length ||
    !keyshares.operatorIds.every((id) => byId.has(id))
  )
    return unavailable;
  for (const [i, id] of keyshares.operatorIds.entries()) {
    const served = byId.get(id)!;
    if (served.is_deleted === true)
      return { ok: false, reason: "operator-removed" };
    const servedKey = operatorKeyIdentity(served.public_key);
    if (servedKey === null) return unavailable;
    if (servedKey !== operatorKeyIdentity(keyshares.operatorKeys[i]))
      return { ok: false, reason: "operator-key-mismatch" };
  }
  return { ok: true };
};

export type RegistrationLookup =
  | { ok: true; registered: boolean }
  | {
      ok: false;
      reason: "unavailable" | "malformed" | "mismatch" | "context-changed";
    };

export interface LookupOptions {
  fetch?: typeof fetch;
  isCurrent: () => boolean;
  timeoutMs?: number;
}

const LOOKUP_TIMEOUT_MS = 15_000;

const strip0x = (value: string) => value.replace(/^0x/i, "").toLowerCase();

/** A validator public key: 48 bytes in hex, with or without 0x. */
const WELL_FORMED_KEY = /^(0x)?[0-9a-fA-F]{96}$/;

/**
 * The API's answers for a key it has no validator for. Both have the same
 * shape and differ in status and text.
 *
 * - 404 "validator not found": the API from ssv-api#671 on.
 * - 500 "Failed to fetch validator by public key": the API before it. It
 *   gives the same answer for a malformed key, so it counts only for a
 *   well-formed one.
 *
 * Both are accepted, so the app works on either side of the API's release.
 * The 500 can go once every deployment's API answers 404.
 */
const NOT_REGISTERED_REPLIES: Record<number, string> = {
  404: "validator not found",
  500: "Failed to fetch validator by public key",
};

const sameKeys = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).sort().join() === [...keys].sort().join();

const isNotRegisteredReply = (status: number, text: string) => {
  if (!Object.prototype.hasOwnProperty.call(NOT_REGISTERED_REPLIES, status))
    return false;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return false;
  }
  return (
    isRecord(body) &&
    sameKeys(body, ["statusCode", "message"]) &&
    body.statusCode === status &&
    isRecord(body.message) &&
    sameKeys(body.message, ["status", "message"]) &&
    body.message.status === status &&
    body.message.message === NOT_REGISTERED_REPLIES[status]
  );
};

/**
 * Whether a validator is registered, from the context's API.
 *
 * A 2xx with the validator's record (at the top level, for this key and this
 * network) is "registered", whether or not the record says it was removed.
 * Exactly one of the API's two replies for an unknown key (see
 * NOT_REGISTERED_REPLIES) is "not registered", and only for a well-formed
 * key. Every other status, body (any other 404 included: the route is not
 * served), timeout or network failure is reported as a failure.
 *
 * The API that answers 500 for an unknown key gives that same 500 when its
 * own indexer fails, so there an indexer outage reads as "not registered";
 * the registry then refuses a key that is already registered.
 */
export const readValidatorRegistration = async (
  context: RegistrationContext,
  publicKey: string,
  options: LookupOptions,
): Promise<RegistrationLookup> => {
  if (!options.isCurrent()) return { ok: false, reason: "context-changed" };
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? LOOKUP_TIMEOUT_MS,
  );
  let status: number;
  let text: string;
  try {
    const response = await doFetch(
      `${context.apiBase}/validators/isRegisteredValidator/${publicKey}`,
      {
        method: "GET",
        cache: "no-store",
        credentials: "omit",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      },
    );
    status = response.status;
    text = await response.text();
  } catch {
    return { ok: false, reason: "unavailable" };
  } finally {
    clearTimeout(timer);
  }
  if (!options.isCurrent()) return { ok: false, reason: "context-changed" };
  if (WELL_FORMED_KEY.test(publicKey) && isNotRegisteredReply(status, text))
    return { ok: true, registered: false };
  if (status < 200 || status >= 300)
    return { ok: false, reason: "unavailable" };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (!isRecord(body)) return { ok: false, reason: "malformed" };
  if (typeof body.publicKey !== "string")
    return { ok: false, reason: "malformed" };
  if (strip0x(body.publicKey) !== strip0x(publicKey))
    return { ok: false, reason: "mismatch" };
  if (body.network !== undefined && body.network !== context.apiNetwork)
    return { ok: false, reason: "mismatch" };
  return { ok: true, registered: true };
};

// ---------------------------------------------------------------------------
// The whole import
// ---------------------------------------------------------------------------

export type ImportOutcome =
  | {
      ok: true;
      keyshares: ImportedFile;
      /** By validator public key; every validator has an answer. */
      registered: Readonly<Record<string, boolean>>;
    }
  | { ok: false; reason: ImportRefusal };

export interface ImportServices {
  readOperators: (operatorIds: readonly number[]) => Promise<OperatorsReply>;
  readRegistration: (publicKey: string) => Promise<RegistrationLookup>;
  isCurrent: () => boolean;
}

/** Registered lookups a file's import runs at the same time. */
const LOOKUP_CONCURRENCY = 8;

export const runProofImport = async (
  bytes: Uint8Array,
  target: ImportTarget,
  services: ImportServices,
): Promise<ImportOutcome> => {
  const read = await readProofKeyshares(bytes, target);
  if (!read.ok) return { ok: false, reason: read.reason };
  if (!services.isCurrent()) return { ok: false, reason: "context-changed" };
  const { keyshares } = read;

  let reply: OperatorsReply;
  try {
    reply = await services.readOperators(keyshares.operatorIds);
  } catch {
    reply = { ok: false, reason: "unavailable" };
  }
  if (!services.isCurrent()) return { ok: false, reason: "context-changed" };
  const operators = checkImportOperators(keyshares, reply);
  if (!operators.ok) return { ok: false, reason: operators.reason };

  // The lookups run a few at a time. No new one starts once one has failed
  // or the context has changed, and the outcome is decided only when every
  // started lookup has answered, from all the answers together, so it does
  // not depend on the order they come back in.
  const validators = keyshares.validators;
  const lookups: (RegistrationLookup | undefined)[] = validators.map(
    () => undefined,
  );
  let next = 0;
  let stop = false;
  let stale = false;
  const work = async () => {
    while (!stop && next < validators.length) {
      const i = next;
      next += 1;
      let lookup: RegistrationLookup;
      try {
        lookup = await services.readRegistration(validators[i].publicKey);
      } catch {
        lookup = { ok: false, reason: "unavailable" };
      }
      lookups[i] = lookup;
      if (!services.isCurrent()) stale = true;
      if (!lookup.ok || stale) stop = true;
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(LOOKUP_CONCURRENCY, validators.length) },
      work,
    ),
  );
  if (
    stale ||
    !services.isCurrent() ||
    lookups.some((l) => l && !l.ok && l.reason === "context-changed")
  )
    return { ok: false, reason: "context-changed" };
  const registered: Record<string, boolean> = {};
  for (const [i, v] of validators.entries()) {
    const lookup = lookups[i];
    if (!lookup?.ok) return { ok: false, reason: "lookup-failed" };
    registered[v.publicKey] = lookup.registered;
  }
  return { ok: true, keyshares, registered: Object.freeze(registered) };
};

/** Reads the operator records of a file's operators from the context's API. */
export const readImportOperators = async (
  context: RegistrationContext,
  operatorIds: readonly number[],
  options: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<OperatorsReply> => {
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs ?? LOOKUP_TIMEOUT_MS);
  try {
    const params = new URLSearchParams({
      id: operatorIds.join(","),
      perPage: String(Math.max(operatorIds.length, 1)),
    });
    const response = await doFetch(`${context.apiBase}/operators?${params}`, {
      method: "GET",
      cache: "no-store",
      credentials: "omit",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) return { ok: false, reason: "unavailable" };
    const body: unknown = JSON.parse(await response.text());
    return {
      ok: true,
      operators: isRecord(body) ? body.operators : undefined,
    };
  } catch {
    return { ok: false, reason: timedOut ? "timeout" : "unavailable" };
  } finally {
    clearTimeout(timer);
  }
};

// ---------------------------------------------------------------------------
// Session: the chosen file, its run and the owner's choice
// ---------------------------------------------------------------------------

export type ImportFileState =
  | { status: "none" }
  | { status: "reading"; token: number }
  | { status: "read"; token: number; digest: string; bytes: Uint8Array }
  | { status: "unreadable"; token: number };

export type ImportRunState =
  | { status: "idle" }
  | { status: "running"; runId: number; key: string }
  | { status: "done"; runId: number; key: string; outcome: ImportOutcome };

export interface ImportState {
  file: ImportFileState;
  run: ImportRunState;
  /**
   * An explicit count, for the selection identity it was made for. A count
   * of 0 is an explicit "none": the owner withdrew the selection.
   */
  choice: { key: string; count: number } | null;
  /** A typed count that was not applied, for the selection it was typed for. */
  typedOver?: { key: string; text: string } | null;
}

export type ImportEvent =
  | { type: "file-selected"; token: number }
  | { type: "file-cleared" }
  | { type: "file-read"; token: number; bytes: Uint8Array }
  | { type: "file-unreadable"; token: number }
  | { type: "run-started"; runId: number; key: string }
  | { type: "run-finished"; runId: number; key: string; outcome: ImportOutcome }
  | { type: "choose"; key: string; count: number }
  | { type: "choose-none"; key: string }
  | { type: "refuse-count"; key: string; text: string }
  | { type: "withdraw" };

const IDLE: ImportRunState = { status: "idle" };

export const initialImportState: ImportState = Object.freeze({
  file: { status: "none" },
  run: IDLE,
  choice: null,
}) as ImportState;

/** What a run is for: the file's bytes, the context and the operators. */
export const importRunKey = (
  digest: string,
  contextKey: string,
  operatorIds: readonly number[],
): string =>
  JSON.stringify([digest, contextKey, [...operatorIds].sort((a, b) => a - b)]);

export const importReducer = (
  state: ImportState,
  event: ImportEvent,
): ImportState => {
  switch (event.type) {
    case "file-selected":
      return {
        file: { status: "reading", token: event.token },
        run: IDLE,
        choice: null,
      };
    case "file-cleared":
      return { file: { status: "none" }, run: IDLE, choice: null };
    case "file-read": {
      if (state.file.status !== "reading" || state.file.token !== event.token)
        return state;
      const bytes = new Uint8Array(event.bytes);
      return {
        file: {
          status: "read",
          token: event.token,
          digest: keysharesDigest(bytes),
          bytes,
        },
        run: IDLE,
        choice: null,
      };
    }
    case "file-unreadable":
      if (state.file.status !== "reading" || state.file.token !== event.token)
        return state;
      return {
        file: { status: "unreadable", token: event.token },
        run: IDLE,
        choice: null,
      };
    case "run-started":
      if (state.file.status !== "read") return state;
      return { ...state, run: { status: "running", ...pick(event) } };
    case "run-finished":
      if (
        state.run.status !== "running" ||
        state.run.runId !== event.runId ||
        state.run.key !== event.key
      )
        return state;
      return {
        ...state,
        run: {
          status: "done",
          runId: event.runId,
          key: event.key,
          outcome: event.outcome,
        },
      };
    case "choose":
      if (!Number.isSafeInteger(event.count) || event.count < 1)
        return { ...state, choice: null, typedOver: null };
      return {
        ...state,
        choice: { key: event.key, count: event.count },
        typedOver: null,
      };
    case "choose-none":
      return {
        ...state,
        choice: { key: event.key, count: 0 },
        typedOver: null,
      };
    case "refuse-count":
      return { ...state, typedOver: { key: event.key, text: event.text } };
    case "withdraw":
      return { ...state, choice: null, typedOver: null };
  }
};

const pick = (event: { runId: number; key: string }) => ({
  runId: event.runId,
  key: event.key,
});
