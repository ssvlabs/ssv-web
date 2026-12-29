import type { Operator as OperatorApiType } from "@/types/api.ts";
import type { Address } from "abitype";
import type { Proof as ProofType } from "@/hooks/use-validate-proofs.ts";
import {
  ContainerType,
  ListCompositeType,
  ByteVectorType,
  UintBigintType,
  UintNumberType,
  ByteListType,
} from "@chainsafe/ssz";
import type { Hex } from "viem";
import {
  getAddress,
  hashMessage,
  isAddress,
  isAddressEqual,
  recoverMessageAddress,
  zeroAddress,
} from "viem";
import {
  REVIEWED_DEPLOYMENTS,
  type ContextResult,
  type DeploymentName,
} from "@/lib/registration/context";
import type { AccountReadResult } from "@/lib/registration/context-account";
import {
  DKG_VERSIONS,
  dkgMount,
  dkgPopImage,
  isDkgPopVersion,
  isFurtherCheckCurrent,
  type FurtherCheckResult,
} from "@/lib/utils/keyshares";
import type { getOSName } from "@/lib/utils/os";
import { isVersionGTE } from "@/lib/utils/version";

export const DEFAULT_AMOUNT = 32000000000;

/**
 * Builds the value placed in the SSZ `WithdrawalCredentials` field of a
 * resign/reshare message. Format depends on the DKG client protocol version:
 *
 * - `< 3.1.0` (pre-Pectra): raw 20-byte address.
 * - `>= 3.1.0`: full 32-byte credentials = `0x01||0x00*11||addr` (regular) or
 *   `0x02||0x00*11||addr` (compounding, EIP-7251).
 *
 * Must match exactly what the DKG client/operators reconstruct, otherwise
 * EOA signature recovery fails on the operator side.
 */
export const toWithdrawalCredentials = (
  address: Address,
  version: string | undefined,
  compounding: boolean,
): `0x${string}` => {
  const isEip7251 = isVersionGTE(version, DKG_VERSIONS.COMPOUNDING_MIN);

  if (!isEip7251) {
    if (compounding) {
      throw new Error(
        `Compounding requires DKG version >= ${DKG_VERSIONS.COMPOUNDING_MIN}, got ${version ?? "unknown"}`,
      );
    }
    return address;
  }

  const prefix = compounding ? "02" : "01";
  const padding = "00".repeat(11);
  const addrNoPrefix = address.slice(2).toLowerCase();
  return `0x${prefix}${padding}${addrNoPrefix}` as `0x${string}`;
};
/**
 * Whether the app offers the DKG resign and reshare flow on a network.
 * Mainnet does not for now: the flow does not complete from the production
 * app today, and it is offered there again in a later release.
 */
export const offersResignAndReshare = (networkId: number | undefined) =>
  networkId !== 1;

const NETWORKS = {
  MAINNET: 1,
  HOODI: 560048,
};
export const FORKS = {
  [NETWORKS.MAINNET]: "0x00000000",
  [NETWORKS.HOODI]: "0x10000910",
};

export enum ReshareSteps {
  Signature = 1,
  Resign = 2,
  Remove = 3,
  Register = 4,
}

export type MessageData = {
  publicKey: string;
  oldOperators: OperatorApiType[];
  newOperators?: OperatorApiType[];
  chainId: string;
  withdrawalCredentials: Address;
  ownerAddress: Address;
  nonce: number;
  amount: number;
};

import { keccak256 } from "ethereum-cryptography/keccak";
import { toHex } from "ethereum-cryptography/utils";

const OperatorType = new ContainerType({
  ID: new UintNumberType(8),
  PubKey: new ByteListType(2048),
});

const ResignType = new ContainerType({
  ValidatorPubKey: new ByteVectorType(48),
  Fork: new ByteVectorType(4),
  WithdrawalCredentials: new ByteListType(32),
  Owner: new ByteVectorType(20),
  Nonce: new UintNumberType(8),
  Amount: new UintNumberType(8),
});

const ReshareType = new ContainerType({
  ValidatorPubKey: new ByteVectorType(48),
  OldOperators: new ListCompositeType(OperatorType, 13),
  NewOperators: new ListCompositeType(OperatorType, 13),
  OldT: new UintNumberType(8),
  NewT: new UintNumberType(8),
  Fork: new ByteVectorType(4),
  WithdrawalCredentials: new ByteListType(32),
  Owner: new ByteVectorType(20),
  Nonce: new UintNumberType(8),
  Amount: new UintNumberType(8),
});

const ProofType = new ContainerType({
  ValidatorPubKey: new ByteVectorType(48),
  EncryptedShare: new ByteListType(512),
  SharePubKey: new ByteVectorType(48),
  Owner: new ByteVectorType(20),
});

const SignedProofType = new ContainerType({
  Proof: ProofType,
  Signature: new ByteVectorType(256),
});

const ResignMessageType = new ContainerType({
  Operators: new ListCompositeType(OperatorType, 13),
  Resign: ResignType,
  Proofs: new ListCompositeType(SignedProofType, 13),
});

const ReshareMessageType = new ContainerType({
  Reshare: ReshareType,
  Proofs: new ListCompositeType(SignedProofType, 13),
});

const parseHexToBuffer = (hex: string) =>
  Buffer.from(hex.startsWith("0x") ? hex.slice(2) : hex, "hex");

const serializedResignMessage = (message: {
  messageData: MessageData;
  proofs: ProofType[];
}) =>
  ResignMessageType.serialize({
    Operators: message.messageData.oldOperators.map((op: OperatorApiType) => ({
      ID: Number(op.id),
      PubKey: Buffer.from(op.public_key),
    })),
    Resign: {
      ValidatorPubKey: parseHexToBuffer(message.messageData.publicKey),
      Fork: parseHexToBuffer(message.messageData.chainId).slice(0, 4),
      WithdrawalCredentials: parseHexToBuffer(
        message.messageData.withdrawalCredentials,
      ),
      Owner: parseHexToBuffer(message.messageData.ownerAddress).slice(0, 20),
      Nonce: Number(message.messageData.nonce),
      Amount: Number(message.messageData.amount),
    },
    Proofs: message.proofs.map((proof: ProofType) => ({
      Proof: {
        ValidatorPubKey: parseHexToBuffer(proof.proof.validator),
        EncryptedShare: parseHexToBuffer(proof.proof.encrypted_share),
        SharePubKey: parseHexToBuffer(proof.proof.share_pub),
        Owner: parseHexToBuffer(proof.proof.owner).slice(0, 20),
      },
      Signature: parseHexToBuffer(proof.signature),
    })),
  });

const serializedReshareMessage = (message: {
  messageData: MessageData;
  proofs: ProofType[];
}) => {
  return ReshareMessageType.serialize({
    Reshare: {
      ValidatorPubKey: parseHexToBuffer(message.messageData.publicKey),
      OldOperators: message.messageData.oldOperators.map(
        (op: OperatorApiType) => ({
          ID: Number(op.id),
          PubKey: Buffer.from(op.public_key),
        }),
      ),
      NewOperators: (message.messageData.newOperators || []).map(
        (op: OperatorApiType) => ({
          ID: Number(op.id),
          PubKey: Buffer.from(op.public_key),
        }),
      ),
      OldT: Number(
        message.messageData.oldOperators.length -
          (message.messageData.oldOperators.length - 1) / 3,
      ),
      NewT: Number(
        (message.messageData.newOperators || []).length -
          ((message.messageData.newOperators || []).length - 1) / 3,
      ),
      Fork: parseHexToBuffer(message.messageData.chainId).slice(0, 4),
      WithdrawalCredentials: parseHexToBuffer(
        message.messageData.withdrawalCredentials,
      ),
      Owner: parseHexToBuffer(message.messageData.ownerAddress).slice(0, 20),
      Nonce: Number(message.messageData.nonce),
      Amount: Number(message.messageData.amount),
    },
    Proofs: message.proofs.map((proof: ProofType) => ({
      Proof: {
        ValidatorPubKey: parseHexToBuffer(proof.proof.validator),
        EncryptedShare: parseHexToBuffer(proof.proof.encrypted_share),
        SharePubKey: parseHexToBuffer(proof.proof.share_pub),
        Owner: parseHexToBuffer(proof.proof.owner).slice(0, 20),
      },
      Signature: parseHexToBuffer(proof.signature),
    })),
  });
};

export const getSignaturePayload = (
  data: {
    messageData: MessageData;
    proofs: ProofType[];
  }[],
) => {
  const serializedMessages: Uint8Array[] = data.map(
    (message: { messageData: MessageData; proofs: ProofType[] }) =>
      message.messageData.newOperators
        ? serializedReshareMessage(message)
        : serializedResignMessage(message),
  );

  const concatenatedBytes = Buffer.concat(
    serializedMessages.map((bytes) => Buffer.from(bytes)),
  );
  const hash = keccak256(concatenatedBytes);

  return toHex(hash);
};

// ---------------------------------------------------------------------------
// Resign and reshare with share proofs (Hoodi, from the proof fork)
// ---------------------------------------------------------------------------
//
// From the fork, the ceremony tool and the operators sign and check a request
// that also names the chain and the registry contract the validator is
// registered with, so a signed request cannot be replayed on another
// deployment. The containers below are the tool's own, field for field: the
// legacy containers above, with the chain ID and the registry at the end of
// the resign and reshare parts, and the nonce and amount as full 64-bit
// values.

const CeremonyResignType = new ContainerType({
  ValidatorPubKey: new ByteVectorType(48),
  Fork: new ByteVectorType(4),
  WithdrawalCredentials: new ByteListType(32),
  Owner: new ByteVectorType(20),
  Nonce: new UintBigintType(8),
  Amount: new UintBigintType(8),
  ChainID: new UintBigintType(8),
  ContractAddress: new ByteVectorType(20),
});

const CeremonyReshareType = new ContainerType({
  ValidatorPubKey: new ByteVectorType(48),
  OldOperators: new ListCompositeType(OperatorType, 13),
  NewOperators: new ListCompositeType(OperatorType, 13),
  OldT: new UintNumberType(8),
  NewT: new UintNumberType(8),
  Fork: new ByteVectorType(4),
  WithdrawalCredentials: new ByteListType(32),
  Owner: new ByteVectorType(20),
  Nonce: new UintBigintType(8),
  Amount: new UintBigintType(8),
  ChainID: new UintBigintType(8),
  ContractAddress: new ByteVectorType(20),
});

const CeremonyResignMessageType = new ContainerType({
  Operators: new ListCompositeType(OperatorType, 13),
  Resign: CeremonyResignType,
  Proofs: new ListCompositeType(SignedProofType, 13),
});

const CeremonyReshareMessageType = new ContainerType({
  Reshare: CeremonyReshareType,
  Proofs: new ListCompositeType(SignedProofType, 13),
});

export type CeremonyKind = "resign" | "reshare";
export type CeremonyNetwork = Exclude<DeploymentName, "mainnet">;

export type CeremonyOperator = {
  id: number;
  public_key: string;
  dkg_address?: string;
};

/** One health result can authorize only one endpoint and key per ID. */
export const ceremonyOperatorUnion = <T extends CeremonyOperator>(
  previous: T[],
  next: T[],
): T[] => {
  const all = new Map<number, T>();
  for (const op of [...previous, ...next]) {
    const seen = all.get(op.id);
    if (
      seen &&
      (seen.dkg_address !== op.dkg_address || seen.public_key !== op.public_key)
    ) {
      return [];
    }
    all.set(op.id, op);
  }
  return [...all.values()].sort((a, b) => a.id - b.id);
};

/** An address alone does not say whether the validator is compounding. */
export const parseCeremonyWithdrawal = (raw: unknown) => {
  if (typeof raw !== "string") return null;
  const match = /^0x(01|02)0{22}([0-9a-fA-F]{40})$/.exec(raw);
  if (!match) return null;
  return {
    address: getAddress(`0x${match[2]}`),
    compounding: match[1] === "02",
  };
};

export type CeremonyValidator = { publicKey: string; proofs: ProofType[] };

export type CeremonyRequestInput = {
  kind: CeremonyKind;
  network: CeremonyNetwork;
  chainId: number;
  registry: Address;
  owner: Address;
  /** The owner's nonce for the first validator; the next ones follow it. */
  nonce: bigint | number;
  withdrawalAddress: Address;
  /** Gwei; 32 ETH when not given. */
  amount?: bigint;
  /** Whether the validator has 0x02 (compounding) withdrawal credentials. */
  compounding?: boolean;
  operators: CeremonyOperator[];
  /** The operators after a reshare; none for a resign. */
  newOperators?: CeremonyOperator[];
  validators: CeremonyValidator[];
};

export type CeremonyRequest = {
  readonly kind: CeremonyKind;
  readonly network: CeremonyNetwork;
  readonly chainId: number;
  readonly registry: Address;
  readonly fork: Hex;
  readonly owner: Address;
  readonly nonce: bigint;
  readonly amount: bigint;
  readonly withdrawalAddress: Address;
  readonly compounding: boolean;
  readonly withdrawalCredentials: Hex;
  /** In ID order, as the tool and the operators require. */
  readonly operators: readonly CeremonyOperator[];
  readonly newOperators: readonly CeremonyOperator[] | null;
  readonly oldThreshold: number;
  readonly newThreshold: number | null;
  readonly validators: readonly CeremonyValidator[];
};

export type CeremonyRequestError = Error & {
  reason:
    | "kind"
    | "chain"
    | "registry"
    | "owner"
    | "nonce"
    | "amount"
    | "withdrawal-address"
    | "operator-count"
    | "operator-id"
    | "duplicate-operator"
    | "operator-key"
    | "same-operators"
    | "validators-count"
    | "validator-key"
    | "proof-count"
    | "proof-validator"
    | "proof-owner"
    | "proof-format"
    | "signature"
    | "operator-address"
    | "message"
    | "dkg-version";
};

const refuseCeremony = (
  reason: CeremonyRequestError["reason"],
  message: string,
): never => {
  throw Object.assign(new Error(message), { reason }) as CeremonyRequestError;
};

const MAX_UINT64 = 2n ** 64n - 1n;
const MIN_AMOUNT = 32_000_000_000n;
const MAX_AMOUNT = 2_048_000_000_000n;
const MAX_CEREMONY_VALIDATORS = 100;
const CEREMONY_THRESHOLDS: Record<number, number> = {
  4: 3,
  7: 5,
  10: 7,
  13: 9,
};
const OPERATOR_KEY_FORMAT = /^[A-Za-z0-9+/]+={0,2}$/;
const OPERATOR_ENDPOINT =
  /^https:\/\/[A-Za-z0-9][A-Za-z0-9.-]*(:[0-9]{1,5})?\/?$/;

const isHexOf = (value: unknown, min: number, max = min) =>
  typeof value === "string" &&
  /^(0x)?([0-9a-fA-F]{2})*$/.test(value) &&
  value.replace(/^0x/, "").length / 2 >= min &&
  value.replace(/^0x/, "").length / 2 <= max;

/** The signing threshold the tool uses for a cluster of `count` operators. */
export const ceremonyThreshold = (count: number) => {
  const threshold = CEREMONY_THRESHOLDS[count];
  if (!Number.isInteger(count) || threshold === undefined) {
    throw new Error("A ceremony takes 4, 7, 10 or 13 operators");
  }
  return threshold;
};

const ceremonyNonce = (nonce: unknown): bigint | null => {
  if (typeof nonce === "bigint") {
    return nonce >= 0n && nonce <= MAX_UINT64 ? nonce : null;
  }
  if (typeof nonce === "number" && Number.isSafeInteger(nonce) && nonce >= 0) {
    return BigInt(nonce);
  }
  return null;
};

const checkCeremonyOperators = (operators: unknown): CeremonyOperator[] => {
  if (
    !Array.isArray(operators) ||
    CEREMONY_THRESHOLDS[operators.length] === undefined
  ) {
    return refuseCeremony("operator-count", "Select 4, 7, 10 or 13 operators");
  }
  const ids = new Set<number>();
  const keys = new Set<string>();
  for (const operator of operators as CeremonyOperator[]) {
    const id = operator?.id;
    if (!Number.isSafeInteger(id) || id <= 0) {
      refuseCeremony("operator-id", "An operator ID is not valid");
    }
    if (ids.has(id)) {
      refuseCeremony("duplicate-operator", "An operator is selected twice");
    }
    ids.add(id);
  }
  for (const { public_key } of operators as CeremonyOperator[]) {
    if (
      typeof public_key !== "string" ||
      !OPERATOR_KEY_FORMAT.test(public_key) ||
      keys.has(public_key)
    ) {
      refuseCeremony("operator-key", "An operator has no usable public key");
    }
    keys.add(public_key);
  }
  return [...(operators as CeremonyOperator[])].sort((a, b) => a.id - b.id);
};

const sameOperators = (
  a: readonly CeremonyOperator[],
  b: readonly CeremonyOperator[],
) =>
  a.length === b.length &&
  a.every((o, i) => o.id === b[i].id && o.public_key === b[i].public_key);

const bare = (hex: string) => hex.replace(/^0x/, "").toLowerCase();

/**
 * The resign or reshare request the owner signs, checked against the tool's
 * rules. It is bound to one deployment (chain and registry), the owner, the
 * full nonce of the first validator, the withdrawal credentials, the amount,
 * the operators and every validator's proofs in the given order. Values the
 * request cannot carry exactly are refused, never rounded.
 */
export const buildCeremonyRequest = (
  input: CeremonyRequestInput,
): CeremonyRequest => {
  const kind = input.kind;
  if (kind !== "resign" && kind !== "reshare") {
    refuseCeremony("kind", "Only resign and reshare are signed here");
  }
  if ((kind === "reshare") !== (input.newOperators !== undefined)) {
    refuseCeremony("kind", "A reshare names new operators; a resign does not");
  }
  const deployment = REVIEWED_DEPLOYMENTS.find((d) => d.name === input.network);
  if (!deployment) {
    return refuseCeremony("registry", "The deployment is not known");
  }
  if (input.chainId !== deployment.chainId) {
    refuseCeremony("chain", "The request is for another chain");
  }
  if (
    typeof input.registry !== "string" ||
    !isAddress(input.registry, { strict: false }) ||
    !isAddressEqual(input.registry, deployment.registry)
  ) {
    refuseCeremony("registry", "The registry is not this deployment's");
  }
  if (
    typeof input.owner !== "string" ||
    !isAddress(input.owner, { strict: false }) ||
    isAddressEqual(input.owner, zeroAddress)
  ) {
    refuseCeremony("owner", "The owner address is not valid");
  }
  const validatorsCount = Array.isArray(input.validators)
    ? input.validators.length
    : 0;
  const nonce = ceremonyNonce(input.nonce);
  if (
    nonce === null ||
    nonce + BigInt(Math.max(validatorsCount - 1, 0)) > MAX_UINT64
  ) {
    return refuseCeremony(
      "nonce",
      "The nonce cannot be carried exactly by the request",
    );
  }
  const amount = input.amount === undefined ? MIN_AMOUNT : input.amount;
  if (
    typeof amount !== "bigint" ||
    amount < MIN_AMOUNT ||
    amount > MAX_AMOUNT
  ) {
    refuseCeremony("amount", "The amount must be 32 to 2048 ETH in gwei");
  }
  if (
    typeof input.withdrawalAddress !== "string" ||
    !isAddress(input.withdrawalAddress, { strict: false }) ||
    (input.compounding !== undefined && typeof input.compounding !== "boolean")
  ) {
    refuseCeremony("withdrawal-address", "The withdrawal address is not valid");
  }
  const compounding = input.compounding === true;
  const operators = checkCeremonyOperators(input.operators);
  let newOperators: CeremonyOperator[] | null = null;
  if (kind === "reshare") {
    newOperators = checkCeremonyOperators(input.newOperators);
    if (sameOperators(operators, newOperators)) {
      refuseCeremony(
        "same-operators",
        "A reshare must move to other operators",
      );
    }
  }
  if (validatorsCount < 1 || validatorsCount > MAX_CEREMONY_VALIDATORS) {
    refuseCeremony(
      "validators-count",
      `A request covers 1 to ${MAX_CEREMONY_VALIDATORS} validators`,
    );
  }
  const owner = getAddress(input.owner);
  const validators = input.validators.map(({ publicKey, proofs }) => {
    if (!isHexOf(publicKey, 48) || !publicKey.startsWith("0x")) {
      refuseCeremony("validator-key", "A validator public key is not valid");
    }
    if (!Array.isArray(proofs) || proofs.length !== operators.length) {
      refuseCeremony(
        "proof-count",
        "Each validator needs one proof from each of its operators",
      );
    }
    for (const p of proofs) {
      if (
        !p ||
        !p.proof ||
        !isHexOf(p.proof.validator, 48) ||
        !isHexOf(p.proof.encrypted_share, 1, 512) ||
        !isHexOf(p.proof.share_pub, 48) ||
        !isHexOf(p.proof.owner, 20) ||
        !isHexOf(p.signature, 256)
      ) {
        refuseCeremony("proof-format", "A proof is not well formed");
      }
      if (bare(p.proof.validator) !== bare(publicKey)) {
        refuseCeremony("proof-validator", "A proof is for another validator");
      }
      if (bare(p.proof.owner) !== bare(owner)) {
        refuseCeremony("proof-owner", "A proof was made for another owner");
      }
    }
    return {
      publicKey: publicKey.toLowerCase() as Hex,
      proofs: proofs.map((p) => structuredClone(p)),
    };
  });
  const withdrawalAddress = getAddress(input.withdrawalAddress);
  return Object.freeze({
    kind,
    network: deployment.name as CeremonyNetwork,
    chainId: deployment.chainId,
    registry: deployment.registry,
    fork: FORKS[deployment.chainId] as Hex,
    owner,
    nonce,
    amount,
    withdrawalAddress,
    compounding,
    withdrawalCredentials:
      `0x${compounding ? "02" : "01"}${"00".repeat(11)}${bare(withdrawalAddress)}` as Hex,
    operators: Object.freeze(operators),
    newOperators: newOperators && Object.freeze(newOperators),
    oldThreshold: ceremonyThreshold(operators.length),
    newThreshold: newOperators && ceremonyThreshold(newOperators.length),
    validators: Object.freeze(validators),
  });
};

const sszOperator = ({ id, public_key }: CeremonyOperator) => ({
  ID: id,
  PubKey: Buffer.from(public_key),
});

const sszProof = (p: ProofType) => ({
  ValidatorPubKey: parseHexToBuffer(p.proof.validator),
  EncryptedShare: parseHexToBuffer(p.proof.encrypted_share),
  SharePubKey: parseHexToBuffer(p.proof.share_pub),
  Owner: parseHexToBuffer(p.proof.owner),
});

/** The SSZ bytes of each validator's message, in the request's order. */
export const ceremonyMessageBytes = (request: CeremonyRequest) =>
  request.validators.map((validator, index) => {
    const common = {
      ValidatorPubKey: parseHexToBuffer(validator.publicKey),
      Fork: parseHexToBuffer(request.fork),
      WithdrawalCredentials: parseHexToBuffer(request.withdrawalCredentials),
      Owner: parseHexToBuffer(request.owner),
      Nonce: request.nonce + BigInt(index),
      Amount: request.amount,
      ChainID: BigInt(request.chainId),
      ContractAddress: parseHexToBuffer(request.registry),
    };
    const proofs = validator.proofs.map((p) => ({
      Proof: sszProof(p),
      Signature: parseHexToBuffer(p.signature),
    }));
    if (request.kind === "resign") {
      return CeremonyResignMessageType.serialize({
        Operators: request.operators.map(sszOperator),
        Resign: common,
        Proofs: proofs,
      });
    }
    const { ValidatorPubKey, ...rest } = common;
    return CeremonyReshareMessageType.serialize({
      Reshare: {
        ValidatorPubKey,
        OldOperators: request.operators.map(sszOperator),
        NewOperators: (request.newOperators ?? []).map(sszOperator),
        OldT: request.oldThreshold,
        NewT: request.newThreshold ?? 0,
        ...rest,
      },
      Proofs: proofs,
    });
  });

/**
 * The text the owner's wallet signs (EIP-191): the hex Keccak-256 of the
 * messages one after another, as the tool computes it.
 */
export const ceremonySigningMessage = (request: CeremonyRequest) =>
  toHex(
    keccak256(
      Buffer.concat(
        ceremonyMessageBytes(request).map((bytes) => Buffer.from(bytes)),
      ),
    ),
  );

const pemBody = (publicKey: string) => {
  const pem = Buffer.from(publicKey, "base64").toString("utf8");
  return Buffer.from(
    pem.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, ""),
    "base64",
  );
};

const verifyProofWith = async (publicKey: string, p: ProofType) => {
  try {
    const key = await globalThis.crypto.subtle.importKey(
      "spki",
      pemBody(publicKey),
      { name: "RSA-PSS", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const modulusBits = (key.algorithm as RsaHashedKeyAlgorithm).modulusLength;
    const root = ProofType.hashTreeRoot(sszProof(p));
    return await globalThis.crypto.subtle.verify(
      // the tool signs with the longest salt the key allows
      { name: "RSA-PSS", saltLength: Math.ceil(modulusBits / 8) - 34 },
      key,
      parseHexToBuffer(p.signature),
      root,
    );
  } catch {
    return false;
  }
};

export type CeremonyProofsCheck =
  | { ok: true }
  | { ok: false; validator: number; operator: number };

/**
 * Whether each validator's proofs are signed by its operators, one each in
 * ID order. The first failure is named by validator index and by operator:
 * the operator whose proof sits in the wrong place when it is one of the
 * request's operators, otherwise the operator whose proof is missing.
 */
export const verifyCeremonyProofs = async (
  request: CeremonyRequest,
): Promise<CeremonyProofsCheck> => {
  for (const [index, validator] of request.validators.entries()) {
    for (const [position, operator] of request.operators.entries()) {
      const proof = validator.proofs[position];
      if (await verifyProofWith(operator.public_key, proof)) continue;
      for (const other of request.operators) {
        if (other.id === operator.id) continue;
        if (await verifyProofWith(other.public_key, proof)) {
          return { ok: false, validator: index, operator: other.id };
        }
      }
      return { ok: false, validator: index, operator: operator.id };
    }
  }
  return { ok: true };
};

/**
 * The longest owner signature a resign or reshare request carries: the
 * ceremony tool refuses to send a request whose signature is longer.
 */
export const CEREMONY_SIGNATURE_MAX_BYTES = 2048;

/** An account's own signature: one ECDSA signature. */
const ACCOUNT_SIGNATURE_BYTES = 65;

/**
 * The length in bytes of `signature` when it is `0x` followed by whole bytes
 * of hex, at least one and at most `CEREMONY_SIGNATURE_MAX_BYTES`; otherwise
 * null.
 */
const signatureBytes = (signature: unknown) => {
  if (
    typeof signature !== "string" ||
    !/^0x([0-9a-fA-F]{2})+$/.test(signature)
  ) {
    return null;
  }
  const bytes = (signature.length - 2) / 2;
  return bytes <= CEREMONY_SIGNATURE_MAX_BYTES ? bytes : null;
};

/**
 * Reads a signature as an owner pastes it: hex in either case, with or
 * without a 0x prefix, surrounding blanks ignored. It takes what the ceremony
 * tool takes (a whole number of bytes, at least one and at most
 * `CEREMONY_SIGNATURE_MAX_BYTES`) and returns it as `0x` and the same digits;
 * anything else is null. Whose signature it is (an account's 65 bytes, or
 * any length a contract wallet accepts) is checked against the chain.
 */
export const parseCeremonySignature = (text: string): Hex | null => {
  if (typeof text !== "string") return null;
  const digits = text.trim().replace(/^0x/i, "");
  const signature = `0x${digits}`;
  return signatureBytes(signature) === null ? null : (signature as Hex);
};

export type CeremonySignatureCheck =
  | { ok: true; signer: "eoa" | "contract" }
  | { ok: false; reason: "malformed" | "wrong-signer" | "unavailable" };

/** What the signature check needs from the chain. */
export type CeremonySignatureChain = {
  getCode: (address: Address) => Promise<Hex | undefined>;
  isValidSignature: (hash: Hex, signature: Hex) => Promise<Hex>;
};

const EIP1271_MAGIC = "0x1626ba7e";

/**
 * Whether `signature` is the owner's signature of exactly `message`, as the
 * operators check it: an account's own 65-byte signature, or, for a contract
 * wallet, the wallet's EIP-1271 answer for the message's EIP-191 hash, for a
 * signature of any length the request can carry (the wallet decides its
 * form).
 */
export const checkCeremonySignature = async (
  {
    message,
    owner,
    signature,
  }: { message: string; owner: Address; signature: Hex },
  chain: CeremonySignatureChain,
): Promise<CeremonySignatureCheck> => {
  const bytes = signatureBytes(signature);
  if (bytes === null) return { ok: false, reason: "malformed" };
  let code: Hex | undefined;
  try {
    code = await chain.getCode(owner);
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  if (!code || code === "0x") {
    if (bytes !== ACCOUNT_SIGNATURE_BYTES) {
      return { ok: false, reason: "malformed" };
    }
    try {
      const signer = await recoverMessageAddress({ message, signature });
      return isAddressEqual(signer, owner)
        ? { ok: true, signer: "eoa" }
        : { ok: false, reason: "wrong-signer" };
    } catch {
      return { ok: false, reason: "malformed" };
    }
  }
  let answer: Hex;
  try {
    answer = await chain.isValidSignature(hashMessage(message), signature);
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  return typeof answer === "string" && answer.toLowerCase() === EIP1271_MAGIC
    ? { ok: true, signer: "contract" }
    : { ok: false, reason: "wrong-signer" };
};

/**
 * The resign or reshare command for a signed request. It is given out only
 * for the request that was signed (the same message), with a well-formed
 * signature for its signer (an account's 65 bytes; a contract wallet's
 * signature of any length the request can carry; an account's unless the
 * signer is given as a contract) and usable endpoints for every operator it
 * names. The signature goes to the tool as the same bytes, in plain hex.
 * It runs the initiator image of `dkgVersion`, the reviewed proof release
 * every operator reported: a v4 operator refuses any other initiator version.
 */
export const ceremonyCommandFor = (
  {
    request,
    message,
    signature,
    signer,
    dkgVersion,
  }: {
    request: CeremonyRequest;
    message: string;
    signature: Hex;
    signer?: "eoa" | "contract";
    dkgVersion: string;
  },
  os: ReturnType<typeof getOSName>,
) => {
  const bytes = signatureBytes(signature);
  if (
    bytes === null ||
    (signer !== "contract" && bytes !== ACCOUNT_SIGNATURE_BYTES)
  ) {
    refuseCeremony("signature", "The signature is not well formed");
  }
  if (ceremonySigningMessage(request) !== message) {
    refuseCeremony("message", "The command is not for the signed request");
  }
  if (!isDkgPopVersion(dkgVersion)) {
    refuseCeremony(
      "dkg-version",
      "The DKG version is not a reviewed proof release",
    );
  }
  const image = dkgPopImage(dkgVersion);
  const all = new Map<number, CeremonyOperator>();
  for (const operator of [
    ...request.operators,
    ...(request.newOperators ?? []),
  ])
    all.set(operator.id, operator);
  const named = [...all.values()].sort((a, b) => a.id - b.id);
  for (const { dkg_address } of named) {
    if (
      typeof dkg_address !== "string" ||
      !OPERATOR_ENDPOINT.test(dkg_address)
    ) {
      refuseCeremony(
        "operator-address",
        "An operator has no usable DKG endpoint",
      );
    }
  }
  const info = JSON.stringify(
    named.map(({ id, public_key, dkg_address }) => ({
      id,
      public_key,
      ip: dkg_address,
    })),
  );
  const ids = (operators: readonly CeremonyOperator[]) =>
    operators.map((o) => o.id).join(",");
  return [
    `docker pull ${image} && docker run --rm -v ${dkgMount(os)("/ssv-dkg/data")} -it "${image}" ${request.kind}`,
    `--operatorIDs ${ids(request.operators)}`,
    ...(request.newOperators
      ? [`--newOperatorIDs ${ids(request.newOperators)}`]
      : []),
    `--withdrawAddress ${request.withdrawalAddress}`,
    `--owner ${request.owner}`,
    `--nonce ${request.nonce.toString()}`,
    `--network ${request.network}`,
    ...(request.compounding ? ["--compounding"] : []),
    "--proofsFilePath ./data/proofs.json",
    `--operatorsInfo ${os === "windows" ? `"${info.replace(/"/g, '\\"')}"` : `'${info}'`}`,
    `--signatures ${signature.slice(2)}`,
    "--outputPath ./data --logLevel info --logFormat json --logLevelFormat capitalColor --logFilePath ./data/debug.log --tlsInsecure",
  ].join(" ");
};

// ----- the signing step -----

/** What the signed request depends on; any change asks for a new signature. */
export type CeremonyInputs = {
  /** Key of the registration context; null when there is none. */
  contextKey: string | null;
  owner: string;
  /** The withdrawal credentials (their type and address). */
  withdrawal: string;
  operators: number[];
  newOperators: number[];
  /** The checked union, including the endpoints used in the command. */
  checkedOperators?: CeremonyOperator[];
  /** Identity of the proofs file's content. */
  proofs: string;
};

export const ceremonyInputsKey = (inputs: CeremonyInputs) =>
  JSON.stringify([
    inputs.contextKey,
    inputs.owner.toLowerCase(),
    inputs.withdrawal.toLowerCase(),
    [...inputs.operators].sort((a, b) => a - b),
    [...inputs.newOperators].sort((a, b) => a - b),
    inputs.proofs,
    inputs.checkedOperators?.map(({ id, dkg_address, public_key }) => [
      id,
      dkg_address,
      public_key,
    ]),
  ]);

type PreparedRequest = {
  id: number;
  inputs: string;
  contextKey: string;
  request: CeremonyRequest;
  message: string;
  /** The withdrawal credentials were entered by hand (Hoodi stage QA only). */
  manual?: true;
};

export type CeremonyStep =
  | { status: "empty" }
  | ({ status: "prepared" } & PreparedRequest)
  | ({ status: "awaiting" } & PreparedRequest)
  | ({
      status: "signed";
      signature: Hex;
      /** Whose signature it is, as the check found: a contract's may have any length. */
      signer?: "eoa" | "contract";
    } & PreparedRequest);

export type CeremonyState = {
  /** Key of the inputs shown now. */
  inputs: string | null;
  step: CeremonyStep;
  nextId: number;
};

export type CeremonyEvent =
  | { type: "inputs"; inputs: string | null }
  | {
      type: "prepare";
      inputs: string;
      contextKey: string;
      request: CeremonyRequest;
      message: string;
      manual?: true;
    }
  | { type: "request"; id: number }
  | {
      type: "signature";
      id: number;
      signature: Hex;
      signer?: "eoa" | "contract";
    }
  | { type: "failed"; id: number }
  | { type: "reset" };

export const initialCeremonyState = (inputs: string | null): CeremonyState => ({
  inputs,
  step: { status: "empty" },
  nextId: 1,
});

/**
 * The signing step: a request is prepared for the inputs shown now, sent to
 * the wallet, and signed. Any change of the inputs discards what was
 * prepared or signed, and a signature counts only for the request still
 * prepared or awaited, for the inputs it was prepared for. Restoring a field
 * does not bring an earlier signature back.
 */
export const ceremonyReducer = (
  state: CeremonyState,
  event: CeremonyEvent,
): CeremonyState => {
  const step = state.step;
  switch (event.type) {
    case "inputs":
      if (event.inputs === state.inputs) return state;
      return { ...state, inputs: event.inputs, step: { status: "empty" } };
    case "prepare":
      if (state.inputs === null || event.inputs !== state.inputs) return state;
      if (step.status === "signed") return state;
      return {
        ...state,
        step: {
          status: "prepared",
          id: state.nextId,
          inputs: event.inputs,
          contextKey: event.contextKey,
          request: event.request,
          message: event.message,
          ...(event.manual ? { manual: true } : {}),
        },
        nextId: state.nextId + 1,
      };
    case "request":
      if (step.status !== "prepared" || step.id !== event.id) return state;
      return { ...state, step: { ...step, status: "awaiting" } };
    case "signature":
      if (
        (step.status !== "prepared" && step.status !== "awaiting") ||
        step.id !== event.id ||
        step.inputs !== state.inputs
      ) {
        return state;
      }
      return {
        ...state,
        step: {
          ...step,
          status: "signed",
          signature: event.signature,
          ...(event.signer ? { signer: event.signer } : {}),
        },
      };
    case "failed":
      if (step.status !== "awaiting" || step.id !== event.id) return state;
      return { ...state, step: { ...step, status: "prepared" } };
    case "reset":
      return { ...state, step: { status: "empty" } };
  }
};

export type CeremonyStepDecision =
  | { action: "go"; text: string }
  | {
      action: "hold";
      reason:
        | "unavailable"
        | "nonce-behind"
        | "not-signed"
        | "inputs-changed"
        | "context-changed"
        | "nonce-changed"
        | "not-ready"
        | "aged"
        | "changed"
        | "not-copied";
    };

/**
 * Whether a copy or a Next of the signed command may take effect now that
 * the checks made for the click are in: the same signed request and inputs,
 * an account read for the same context and nonce, a passed operators' health
 * reply still current when the click takes effect, the command still shown,
 * and for Next, that command copied.
 */
export const decideCeremonyStep = ({
  effect,
  started,
  state,
  inputsNow,
  account,
  health,
  effectAt,
  shownNow,
  copiedNow,
}: {
  effect: "copy" | "next";
  started: { id: number; command: string };
  state: CeremonyState;
  inputsNow: string | null;
  account: AccountReadResult;
  health: FurtherCheckResult | false;
  effectAt: number | undefined;
  shownNow: string | null;
  copiedNow: string | null;
}): CeremonyStepDecision => {
  const hold = (
    reason: Extract<CeremonyStepDecision, { action: "hold" }>["reason"],
  ): CeremonyStepDecision => ({ action: "hold", reason });
  if (!account || !account.ok) {
    // a reply below the highest nonce seen for the account: it is behind
    return hold(
      account?.reason === "nonce-behind" ? "nonce-behind" : "unavailable",
    );
  }
  const step = state.step;
  if (step.status !== "signed" || step.id !== started.id) {
    return hold("not-signed");
  }
  if (inputsNow !== state.inputs || step.inputs !== state.inputs) {
    return hold("inputs-changed");
  }
  if (account.contextKey !== step.contextKey) return hold("context-changed");
  if (
    !Number.isSafeInteger(account.nonce) ||
    BigInt(account.nonce) !== step.request.nonce
  ) {
    return hold("nonce-changed");
  }
  if (typeof health !== "object" || health === null || !health.passed) {
    return hold("not-ready");
  }
  if (!isFurtherCheckCurrent(health, effectAt)) return hold("aged");
  if (shownNow !== started.command) return hold("changed");
  if (effect === "next" && copiedNow !== started.command) {
    return hold("not-copied");
  }
  return { action: "go", text: started.command };
};

/** The browser's clipboard, as a copy of the signed command uses it. */
export type CeremonyClipboard = {
  /**
   * Writes text given later, as one write started by the click, so the
   * browser keeps it a user action while the click's checks are made
   * (a ClipboardItem write); absent when the browser takes text only. It
   * rejects when the text is not given or the browser refuses the write.
   */
  writeLater?: (text: Promise<string>) => Promise<void>;
  writeText: (text: string) => Promise<void>;
};

type CeremonyHold = Extract<CeremonyStepDecision, { action: "hold" }>;

export type CeremonyCopyOutcome =
  /** The command is on the clipboard and everything was current when it got there. */
  | { status: "copied" }
  /** Nothing was written: the click held before the write. */
  | { status: "held"; decision: CeremonyHold }
  /** The browser refused the write. */
  | { status: "refused" }
  /**
   * The write took effect when something the copy acts on was no longer
   * current; the clipboard was cleared again.
   */
  | { status: "withdrawn"; decision: CeremonyHold }
  /** As withdrawn, but the browser refused to clear the clipboard. */
  | { status: "stuck"; decision: CeremonyHold };

/**
 * Copies the signed command for one click. `decided` is the click's
 * decision (made once its checks are in); `atEffect` decides again on what
 * is current at the moment it is called. The browser chooses when a
 * clipboard write takes effect, so the copy counts only if `atEffect` still
 * goes once the write has taken effect, on either path: the ClipboardItem
 * write started by the click (its text given when the decision is in), or a
 * text-only write (decided again before it starts, too). A write that took
 * effect too late is cleared at once, so the command does not stay on the
 * clipboard. `before`, called once the decision is in and goes, resolves
 * when the clears the page asked for until then have taken effect; the
 * command is written only after them, so they cannot remove it.
 */
export const copyCeremonyCommand = async ({
  decided: decision,
  clipboard,
  atEffect,
  before: clearsDone,
}: {
  decided: Promise<CeremonyStepDecision>;
  clipboard: CeremonyClipboard;
  atEffect: () => CeremonyStepDecision;
  before?: () => Promise<unknown>;
}): Promise<CeremonyCopyOutcome> => {
  const decided = decision.then(async (d) => {
    if (d.action === "go" && clearsDone) {
      await clearsDone().catch(() => undefined);
    }
    return d;
  });
  const afterWrite = async (): Promise<CeremonyCopyOutcome> => {
    const now = atEffect();
    if (now.action === "go") return { status: "copied" };
    try {
      await clipboard.writeText("");
      return { status: "withdrawn", decision: now };
    } catch {
      return { status: "stuck", decision: now };
    }
  };
  if (clipboard.writeLater) {
    const text = decided.then((d) => {
      if (d.action !== "go") throw new Error("not copied");
      return d.text;
    });
    text.catch(() => undefined);
    let written = false;
    try {
      await clipboard.writeLater(text);
      written = true;
    } catch {
      // held, refused, or a browser that takes text only: below
    }
    if (written) return afterWrite();
  }
  const d = await decided;
  if (d.action !== "go") return { status: "held", decision: d };
  const before = atEffect();
  if (before.action !== "go") return { status: "held", decision: before };
  try {
    await clipboard.writeText(d.text);
  } catch {
    return { status: "refused" };
  }
  return afterWrite();
};

/**
 * What the page knows of the signed command on the clipboard: the page
 * cannot read the clipboard, only what its own writes did.
 */
export type CeremonyCopyView = {
  /** The command shown as Copied, the one Next may go on with; null when none. */
  copied: string | null;
  /**
   * The clipboard still holds a command the browser wrote after its checks
   * no longer held, and the browser did not let the page clear it.
   */
  stale: boolean;
};

type CeremonyCopyOwnNotice =
  /** Nothing to tell: copied, or nothing happened. */
  | { kind: "none" }
  /** The copy held: it left nothing of the command on the clipboard. */
  | { kind: "hold"; decision: CeremonyHold }
  /** The browser refused the write. */
  | { kind: "refused" }
  /**
   * A clear the owner asked for took effect after a copy did, so the
   * clipboard no longer holds the command shown as Copied.
   */
  | { kind: "cleared" };

export type CeremonyCopyNotice =
  | CeremonyCopyOwnNotice
  /**
   * The clipboard holds a command that must not be run, with a way to remove
   * it; `behind` is what the page tells once it is removed, `clearRefused`
   * that the browser refused a removal the owner asked for.
   */
  | { kind: "stale"; behind: CeremonyCopyOwnNotice; clearRefused: boolean };

/**
 * What the page shows after one copy click's outcome: what it now knows of
 * the clipboard, and its notice; null when the page stays as it is.
 *
 * The latest click is in charge of what the page shows. An older click's
 * write still counts when it changed the clipboard: cleared at once (which
 * also removes what a later click copied meanwhile), left there after its
 * checks no longer held, or copied while the page warns of a stale command
 * (which it then replaced). While the clipboard holds a stale command, the
 * page tells only that, and keeps the reason of the latest hold behind it.
 */
export const ceremonyCopyResult = ({
  view,
  outcome,
  latest,
  command,
}: {
  view: CeremonyCopyView;
  outcome: CeremonyCopyOutcome;
  latest: boolean;
  command: string;
}): { view: CeremonyCopyView; notice: CeremonyCopyNotice } | null => {
  switch (outcome.status) {
    case "copied":
      if (!latest && !view.stale) return null;
      return {
        view: { copied: command, stale: false },
        notice: { kind: "none" },
      };
    case "withdrawn":
      return {
        view: { copied: null, stale: false },
        notice: { kind: "hold", decision: outcome.decision },
      };
    case "stuck":
      return {
        view: { copied: null, stale: true },
        notice: {
          kind: "stale",
          behind: { kind: "hold", decision: outcome.decision },
          clearRefused: false,
        },
      };
    case "held":
    case "refused": {
      if (!latest) return null;
      const own: CeremonyCopyOwnNotice =
        outcome.status === "held"
          ? { kind: "hold", decision: outcome.decision }
          : { kind: "refused" };
      return {
        view: { copied: null, stale: view.stale },
        notice: view.stale
          ? { kind: "stale", behind: own, clearRefused: false }
          : own,
      };
    }
  }
};

/**
 * When a clear the owner asked for to remove a stale command takes effect,
 * judged on what the page shows at that moment (a copy may have taken
 * effect meanwhile). Allowed, the clipboard is empty: no stale command is
 * left, and a command shown as Copied meanwhile no longer counts; the page
 * tells what was behind the warning. Refused, the clipboard is as it was:
 * the warning stays and says so, if a stale command is still there.
 */
export const ceremonyClearResult = ({
  view,
  notice,
  cleared,
}: {
  view: CeremonyCopyView;
  notice: CeremonyCopyNotice;
  cleared: boolean;
}): { view: CeremonyCopyView; notice: CeremonyCopyNotice } => {
  const behind = notice.kind === "stale" ? notice.behind : notice;
  if (cleared && view.copied !== null) {
    return {
      view: { copied: null, stale: false },
      notice: { kind: "cleared" },
    };
  }
  if (cleared) return { view: { ...view, stale: false }, notice: behind };
  if (!view.stale) return { view, notice };
  return { view, notice: { kind: "stale", behind, clearRefused: true } };
};

/**
 * How resign and reshare are signed in a registration context: with the
 * proof request on an active proof deployment, not at all during the hold,
 * and today's way otherwise (mainnet, and Hoodi before the hold).
 */
export const ceremonyKindFor = (
  result: ContextResult,
): "pop" | "hold" | "legacy" | null => {
  if (!result.ok) return null;
  const { context } = result;
  if (context.deployment === "mainnet") return "legacy";
  return context.mode;
};
