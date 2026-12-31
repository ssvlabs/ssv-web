import { sortNumbers } from "@/lib/utils/number";
import { getOperatorIds, sortOperators } from "@/lib/utils/operator";
import type { Operator } from "@/types/api";
import type { KeySharesItem } from "@ssv-labs/ssv-sdk/keys";
import type { Address } from "viem";
import { isAddress, parseGwei } from "viem";
import { getChainName } from "@/lib/utils/wagmi";
import { getChainId } from "@wagmi/core";
import { config } from "@/wagmi/config";
import { getOSName, isWindows } from "@/lib/utils/os";
import { links } from "@/config/links";
import type {
  ContextBlockReason,
  ContextResult,
  RegistrationContext,
} from "@/lib/registration/context";
import type { AccountState } from "@/lib/registration/context-session";
import type {
  AccountReadOptions,
  AccountReadResult,
} from "@/lib/registration/context-account";
import clsx from "clsx";
import {
  isVersionGTE,
  isVersionLTE,
  normalizeVersion,
} from "@/lib/utils/version";
export enum KeysharesValidationErrors {
  OPERATOR_NOT_EXIST_ID,
  OPERATOR_NOT_MATCHING_ID,
  VALIDATOR_EXIST_ID,
  ERROR_RESPONSE_ID,
  InvalidFileType,
  DifferentCluster,
  DuplicatedValidatorKeys,
  InconsistentOperatorPublicKeys,
  InconsistentOperators,
}

export const DKG_VERSIONS = {
  OLD: "2.1.0",
  // Image tag the ceremony command tells the initiator to pull. Kept in step
  // with MIN_VERSION_FOR_ADDRESS so the initiator never runs an older client
  // than the operators it is talking to.
  NEW: "3.1.1",
  // TEMPORARY: an operator's DKG endpoint is only usable once its node runs at
  // least this version. Below it the address must not reach the user or be
  // embedded in a ceremony command. Remove once every operator has upgraded.
  MIN_VERSION_FOR_ADDRESS: "3.1.1",
  COMPOUNDING_MIN: "3.1.0",
  // The Hoodi pre-release that makes one share proof per operator: the first
  // entry of DKG_POP_VERSIONS, and the version the texts name.
  HOODI_POP: "4.0.0-hoodi.0",
};

/**
 * The reviewed ssv-dkg releases that make share proofs, oldest first. A proof
 * ceremony (init, resign, reshare) needs every operator on the same one of
 * these, and its command runs the initiator image of that same version: a v4
 * operator refuses an initiator of any other version.
 *
 * Add a release here only after checking that the commands this app builds
 * and the keyshares it reads are the ones that release expects.
 */
export const DKG_POP_VERSIONS: readonly string[] = Object.freeze([
  DKG_VERSIONS.HOODI_POP,
]);

/** Whether the version is one of the reviewed proof releases. */
export const isDkgPopVersion = (version: unknown): version is string =>
  typeof version === "string" && DKG_POP_VERSIONS.includes(version);

/** The initiator image of a reviewed proof release. */
export const dkgPopImage = (version: string) => {
  if (!isDkgPopVersion(version)) {
    refuse("dkg-version", "The DKG version is not a reviewed proof release");
  }
  return `ssvlabs/ssv-dkg:v${version}`;
};

export const SSV_KEYS_VERSIONS = {
  // The ssv-keys pre-release for Hoodi registrations with share proofs.
  HOODI_POP: "3.0.0-hoodi.0",
};

export const MIN_EFFECTIVE_BALANCE_GWEI = parseGwei("32");
export const MAX_EFFECTIVE_BALANCE_GWEI = parseGwei("2048");

// Both routes gate all endpoints before mounting the ceremony UI.
export const supportsCompounding = isVersionGTE(
  DKG_VERSIONS.NEW,
  DKG_VERSIONS.COMPOUNDING_MIN,
);

export class KeysharesValidationError extends Error {
  constructor(public code: KeysharesValidationErrors) {
    super();
  }
}

export const isKeysharesError = (
  error: unknown,
): error is KeysharesValidationError => {
  return error instanceof KeysharesValidationError;
};

export const validateConsistentOperatorIds = (keyshares: KeySharesItem[]) => {
  const operatorIds = sortNumbers(keyshares[0].payload.operatorIds);

  keyshares.every(({ payload, data }) => {
    const payloadOperatorIds = sortNumbers(payload.operatorIds).toString();
    const dataOperatorIds = getOperatorIds(data.operators ?? []).toString();

    const valid =
      payloadOperatorIds === dataOperatorIds &&
      dataOperatorIds === operatorIds.toString();

    if (!valid) {
      throw new KeysharesValidationError(
        KeysharesValidationErrors.InconsistentOperators,
      );
    }
    return true;
  });

  return operatorIds;
};

export const validateConsistentOperatorPublicKeys = (
  keyshares: KeySharesItem[],
  operators: Operator[],
) => {
  const operatorsMap = new Map(operators.map((o) => [o.id, o.public_key]));
  const valid = keyshares.every(({ data }) =>
    data.operators?.every(
      (operator: { id: number; operatorKey: string }) =>
        operatorsMap.get(operator.id) === operator.operatorKey,
    ),
  );

  if (!valid) {
    throw new KeysharesValidationError(
      KeysharesValidationErrors.InconsistentOperatorPublicKeys,
    );
  }

  return valid;
};

export const ensureValidatorsUniqueness = (keyshares: KeySharesItem[]) => {
  const set = new Set(keyshares.map(({ data }) => data.publicKey));
  if (set.size !== keyshares.length) {
    throw new KeysharesValidationError(
      KeysharesValidationErrors.DuplicatedValidatorKeys,
    );
  }
  return true;
};

const cmd = isWindows ? "ssv-keys.exe" : "./ssv-keys-mac";

export const getOperatorsData = (
  operators: Operator[],
  os: ReturnType<typeof getOSName>,
) => {
  const jsonOperatorInfo = JSON.stringify(
    sortOperators(operators).map(({ id, public_key, dkg_address }) => ({
      id,
      public_key,
      ip: dkg_address,
    })),
  );

  return os === "windows"
    ? `"${jsonOperatorInfo.replace(/"/g, '\\"')}"`
    : `'${jsonOperatorInfo}'`;
};

type GenerateSSVKeysCMDParams = {
  operators: Operator[];
  nonce: number;
  account: Address;
};

export const generateSSVKeysCMD = ({
  operators,
  nonce,
  account,
}: GenerateSSVKeysCMDParams) => {
  const sortedOperators = sortOperators(operators);
  const operatorIds = sortedOperators.map((op) => op.id).join(",");
  const operatorPublicKeys = sortedOperators
    .map((op) => op.public_key)
    .join(",");

  return clsx([
    cmd,
    `--operator-keys=${operatorPublicKeys}`,
    `--operator-ids=${operatorIds}`,
    `--owner-address=${account}`,
    `--owner-nonce=${nonce}`,
  ]);
};

/** The longest command line Windows Command Prompt (cmd.exe) accepts. */
export const CMD_MAX_COMMAND_LENGTH = 8191;

/** Whether the command for the selected system is too long for cmd.exe. */
export const exceedsCmdLimit = (
  command: string | null | undefined,
  os: string,
): boolean =>
  os === "windows" &&
  typeof command === "string" &&
  command.length > CMD_MAX_COMMAND_LENGTH;

/**
 * The `docker run -v` argument that mounts the folder the command is run in,
 * quoted so that a folder with a space stays one argument. On Windows (`cmd`)
 * the quotes go around the whole argument: a quote right after `%cd%` would
 * be read as escaped by the backslash that ends a drive root (`C:\`).
 */
export const dkgMount =
  (os: ReturnType<typeof getOSName>) => (containerPath: string) =>
    os === "windows" ? `"%cd%:${containerPath}"` : `"$(pwd)":${containerPath}`;

type GenerateSSVKeysDockerCMDParams = {
  operators: Operator[];
  /** The ceremony client's own network name; by default from the chain. */
  network?: string;
  nonce: number;
  account: Address;
  withdrawalAddress: Address;
  chainId?: number;
  validatorsCount?: number;
  os?: ReturnType<typeof getOSName>;
  newOperators?: Operator[];
  signatures?: string;
  isReshare?: boolean;
  proofsString?: string;
  version?: string;
  compounding?: boolean;
  effectiveBalanceGwei?: bigint | string;
};

export const generateSSVKeysDockerCMD = ({
  operators,
  nonce,
  account,
  withdrawalAddress,
  chainId = getChainId(config),
  network,
  validatorsCount = 1,
  os = getOSName(),
  version = DKG_VERSIONS.NEW,
  newOperators,
  isReshare,
  signatures,
  proofsString,
  compounding = false,
  effectiveBalanceGwei = 0n,
}: GenerateSSVKeysDockerCMDParams) => {
  const ver = normalizeVersion(version);

  const chainName =
    network ??
    (chainId === 1 ? "mainnet" : getChainName(chainId)?.toLowerCase());
  const sortedOperators = sortOperators(operators);
  const operatorIds = sortedOperators.map((op) => op.id).join(",");
  const mount = dkgMount(os);

  const compoundingFlags = clsx([
    "--compounding",
    [`--amount ${effectiveBalanceGwei}`],
  ]);

  if (signatures) {
    const newOperatorIds = sortOperators(newOperators || [])
      .map((op) => op.id)
      .join(",");

    const operatorsInfo = newOperators
      ? getOperatorsData([...operators, ...newOperators], os)
      : getOperatorsData(operators, os);

    return clsx([
      `docker pull ssvlabs/ssv-dkg:v${ver} &&`,
      `docker run --rm -v ${mount("/ssv-dkg/data")}`,
      `-it "ssvlabs/ssv-dkg:v${ver}"`,
      isReshare ? "reshare" : "resign",
      `--withdrawAddress ${withdrawalAddress}`,
      `--owner ${account}`,
      `--nonce ${nonce}`,
      `--network ${chainName}`,
      `--operatorIDs ${operatorIds}`,
      `--operatorsInfo ${operatorsInfo}`,
      {
        [`--newOperatorIDs ${newOperatorIds}`]: newOperatorIds,
        [`--proofsString '${proofsString}'`]: proofsString,
        "--proofsFilePath ./data/proofs.json": !proofsString,
        [compoundingFlags]: compounding,
      },
      `--signatures ${signatures.slice(2)}`,
      "--outputPath ./data",
      "--logLevel info",
      "--logFormat json",
      "--logLevelFormat capitalColor",
      "--logFilePath ./data/debug.log",
      "--tlsInsecure",
    ]);
  }

  const isOldVersion = isVersionLTE(ver, DKG_VERSIONS.OLD);

  return clsx([
    `docker pull ssvlabs/ssv-dkg:v${ver} &&`,
    `docker run --rm -v ${mount(isOldVersion ? "/data" : "/ssv-dkg/data")}`,
    `-it "ssvlabs/ssv-dkg:v${ver}" init`,
    `--owner ${account}`,
    `--nonce ${nonce}`,
    `--withdrawAddress ${withdrawalAddress}`,
    `--operatorIDs ${operatorIds}`,
    `--operatorsInfo ${getOperatorsData(sortedOperators, os)}`,
    `--network ${chainName}`,
    `--validators ${validatorsCount}`,
    {
      [compoundingFlags]: compounding,
      "--logFilePath /data/debug.log --outputPath /data": isOldVersion,
      "--logFilePath ./data/debug.log --outputPath ./data --tlsInsecure":
        !isOldVersion,
    },
  ]);
};

// ---------------------------------------------------------------------------
// Offline commands for the registration context
// ---------------------------------------------------------------------------

/**
 * What an offline command is made for: the registration context's owner,
 * deployment and full nonce. `pop` is a Hoodi registration with share
 * proofs (the pre-release tools, the deployment's own network name);
 * `legacy` keeps today's commands (mainnet, and Hoodi before the pause).
 */
export type OfflineCommandTarget = {
  kind: "pop" | "legacy";
  network: "hoodi" | "hoodi-stage" | null;
  contextKey: string;
  chainId: number;
  owner: Address;
  nonce: number;
};

export type OfflineCommandBlock =
  | { ok: false; reason: ContextBlockReason }
  | { ok: false; reason: "hold" }
  | { ok: false; reason: "nonce-loading" }
  | {
      ok: false;
      reason: "nonce-unavailable";
      cause: Extract<AccountState, { status: "failed" }>["reason"];
    }
  | { ok: false; reason: "nonce-invalid" };

export type OfflineCommandTargetResult =
  | { ok: true; target: OfflineCommandTarget }
  | OfflineCommandBlock;

const isNonce = (nonce: unknown): nonce is number =>
  typeof nonce === "number" && Number.isSafeInteger(nonce) && nonce >= 0;

/**
 * The target for the context and the account read made for it. There is no
 * command without a read for this very context: no nonce is assumed, and an
 * owner the deployment has no account for has the nonce 0 it observed.
 */
export const resolveOfflineCommandTarget = ({
  result,
  account,
}: {
  result: ContextResult;
  account: AccountState;
}): OfflineCommandTargetResult => {
  if (!result.ok) return { ok: false, reason: result.reason };
  const context = result.context;
  if (context.mode === "hold") return { ok: false, reason: "hold" };
  if (account.status === "failed" && account.contextKey === context.key) {
    return { ok: false, reason: "nonce-unavailable", cause: account.reason };
  }
  if (account.status !== "ready" || account.contextKey !== context.key) {
    return { ok: false, reason: "nonce-loading" };
  }
  if (!isNonce(account.nonce)) return { ok: false, reason: "nonce-invalid" };
  const pop = context.mode === "pop" && context.deployment !== "mainnet";
  return {
    ok: true,
    target: {
      kind: pop ? "pop" : "legacy",
      network: pop ? (context.deployment as "hoodi" | "hoodi-stage") : null,
      contextKey: context.key,
      chainId: context.chainId,
      owner: context.owner,
      nonce: account.nonce,
    },
  };
};

export type OfflineCommandError = Error & {
  reason:
    | "nonce"
    | "owner"
    | "operator-count"
    | "operator-id"
    | "duplicate-operator"
    | "operator-key"
    | "operator-address"
    | "effective-balance"
    | "withdrawal-address"
    | "validators-count"
    | "dkg-version";
};

const refuse = (
  reason: OfflineCommandError["reason"],
  message: string,
): never => {
  throw Object.assign(new Error(message), { reason }) as OfflineCommandError;
};

/** Cluster sizes the tools split a key for. */
const CLUSTER_SIZES = [4, 7, 10, 13];
/** Validators one ceremony makes (the client's own bounds). */
const MAX_CEREMONY_VALIDATORS = 100;

// Operator keys are base64 (they go into an unquoted argument); endpoints are
// plain https origins (they go into a quoted JSON argument).
const OPERATOR_KEY = /^[A-Za-z0-9+/]+={0,2}$/;
const OPERATOR_ADDRESS =
  /^https:\/\/[A-Za-z0-9][A-Za-z0-9.-]*(:[0-9]{1,5})?\/?$/;

const checkProofTarget = (target: OfflineCommandTarget) => {
  if (!isNonce(target.nonce)) refuse("nonce", "The account nonce is not valid");
  if (!isAddress(target.owner))
    refuse("owner", "The owner address is not valid");
};

const checkProofOperators = (operators: Operator[]) => {
  if (!CLUSTER_SIZES.includes(operators.length)) {
    refuse("operator-count", "Select 4, 7, 10 or 13 operators");
  }
  const ids = new Set<number>();
  const keys = new Set<string>();
  for (const { id } of operators) {
    if (!Number.isSafeInteger(id) || id <= 0) {
      refuse("operator-id", "An operator ID is not valid");
    }
    if (ids.has(id))
      refuse("duplicate-operator", "An operator is selected twice");
    ids.add(id);
  }
  for (const { public_key } of operators) {
    if (
      typeof public_key !== "string" ||
      !OPERATOR_KEY.test(public_key) ||
      keys.has(public_key)
    ) {
      refuse("operator-key", "An operator has no usable public key");
    }
    keys.add(public_key);
  }
};

const SSV_KEYS_EXECUTABLES = {
  windows: "ssv-keys.exe",
  mac: "./ssv-keys-mac",
  linux: "./ssv-keys-lin",
} as const;

/**
 * The ssv-keys command for the target. Today's command for a legacy target;
 * for a proof target, the pre-release with the deployment's network, the
 * owner, the full nonce and each operator ID with its own key, in ID order.
 */
export const ssvKeysCommandFor = (
  target: OfflineCommandTarget,
  operators: Operator[],
  os: ReturnType<typeof getOSName>,
) => {
  if (target.kind === "legacy") {
    if (!isNonce(target.nonce))
      refuse("nonce", "The account nonce is not valid");
    return generateSSVKeysCMD({
      operators,
      nonce: target.nonce,
      account: target.owner,
    });
  }
  checkProofTarget(target);
  checkProofOperators(operators);
  const sorted = sortOperators(operators);
  return [
    SSV_KEYS_EXECUTABLES[os],
    `--network=${target.network}`,
    `--operator-keys=${sorted.map((o) => o.public_key).join(",")}`,
    `--operator-ids=${sorted.map((o) => o.id).join(",")}`,
    `--owner-address=${target.owner}`,
    `--owner-nonce=${target.nonce}`,
  ].join(" ");
};

/** Where the ssv-keys executables for the target are downloaded from. */
export const ssvKeysReleaseUrlFor = (target: OfflineCommandTarget) =>
  target.kind === "pop"
    ? `${links.SSV_KEYS_RELEASES_URL}/tag/v${SSV_KEYS_VERSIONS.HOODI_POP}`
    : links.SSV_KEYS_RELEASES_URL;

/**
 * The DKG ceremony command for the target. Today's command for a legacy
 * target (new or outdated client); for a proof target, the pre-release image
 * with the deployment's network, the owner and the full nonce. The validator
 * count is per ceremony, independent of registration transaction limits.
 */
export const dkgInitCommandFor = (
  target: OfflineCommandTarget,
  {
    operators,
    withdrawalAddress,
    validatorsCount,
    os,
    outdated = false,
    effectiveBalanceGwei,
    dkgVersion,
  }: {
    operators: Operator[];
    withdrawalAddress: Address;
    validatorsCount: number;
    os: ReturnType<typeof getOSName>;
    outdated?: boolean;
    /** A balance selects 0x02 credentials, including at the 32 ETH minimum. */
    effectiveBalanceGwei?: bigint;
    /**
     * For a proof target: the reviewed release every operator reported
     * (`checkPopDkgOperators`). The command runs its initiator image.
     */
    dkgVersion?: string;
  },
) => {
  const compounding = effectiveBalanceGwei !== undefined;
  if (
    compounding &&
    (typeof effectiveBalanceGwei !== "bigint" ||
      effectiveBalanceGwei < MIN_EFFECTIVE_BALANCE_GWEI ||
      effectiveBalanceGwei > MAX_EFFECTIVE_BALANCE_GWEI ||
      outdated)
  ) {
    refuse(
      "effective-balance",
      "Compounding requires 32 to 2048 ETH in Gwei and a supported client",
    );
  }
  if (target.kind === "legacy") {
    if (!isNonce(target.nonce))
      refuse("nonce", "The account nonce is not valid");
    return generateSSVKeysDockerCMD({
      operators,
      nonce: target.nonce,
      account: target.owner,
      withdrawalAddress,
      chainId: target.chainId,
      validatorsCount,
      os,
      compounding,
      effectiveBalanceGwei,
      version: outdated ? DKG_VERSIONS.OLD : DKG_VERSIONS.NEW,
    });
  }
  checkProofTarget(target);
  checkProofOperators(operators);
  if (!isDkgPopVersion(dkgVersion)) {
    refuse("dkg-version", "The DKG version is not a reviewed proof release");
  }
  for (const { dkg_address } of operators) {
    if (
      typeof dkg_address !== "string" ||
      !OPERATOR_ADDRESS.test(dkg_address)
    ) {
      refuse("operator-address", "An operator has no usable DKG endpoint");
    }
  }
  if (!isAddress(withdrawalAddress)) {
    refuse("withdrawal-address", "The withdrawal address is not valid");
  }
  if (
    !Number.isInteger(validatorsCount) ||
    validatorsCount < 1 ||
    validatorsCount > MAX_CEREMONY_VALIDATORS
  ) {
    refuse(
      "validators-count",
      `A ceremony makes 1 to ${MAX_CEREMONY_VALIDATORS} validators`,
    );
  }
  return generateSSVKeysDockerCMD({
    operators,
    nonce: target.nonce,
    account: target.owner,
    withdrawalAddress,
    chainId: target.chainId,
    network: target.network!,
    validatorsCount,
    os,
    compounding,
    effectiveBalanceGwei,
    version: dkgVersion,
  });
};

export type PopDkgOperatorIssue =
  | "no-address"
  | "id-mismatch"
  | "unhealthy"
  | "outdated"
  | "version-missing"
  | "version-old"
  | "version-other-release"
  | "version-mixed";

export type PopDkgOperatorsCheck =
  /** `version`: the reviewed release every operator reported. */
  | { ok: true; version: string }
  | { ok: false; reason: "health-unavailable" }
  | { ok: false; reason: "health-malformed" }
  | { ok: false; reason: "health-partial" }
  | {
      ok: false;
      reason: "operator-issue";
      issues: Record<number, PopDkgOperatorIssue>;
    };

type HealthReply = {
  id: string;
  isHealthy: boolean;
  isMismatchId: boolean;
  isOutdated: boolean;
  version?: unknown;
};

const isHealthReply = (value: unknown): value is HealthReply => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    /^[0-9]+$/.test(v.id) &&
    typeof v.isHealthy === "boolean" &&
    typeof v.isMismatchId === "boolean" &&
    typeof v.isOutdated === "boolean"
  );
};

const versionIssue = (
  version: unknown,
  reviewed: readonly string[],
): PopDkgOperatorIssue | null => {
  if (typeof version !== "string" || version === "") return "version-missing";
  const bare = version.replace(/^v/, "");
  if (reviewed.includes(bare)) return null;
  const triple = /^([0-9]+)\.([0-9]+)\.([0-9]+)/.exec(bare);
  if (triple) {
    const [major, minor, patch] = triple.slice(1).map(Number);
    const [x, y, z] = reviewed[0].split(/[.-]/).map(Number);
    const older = major !== x ? major < x : minor !== y ? minor < y : patch < z;
    if (older) return "version-old";
  }
  return "version-other-release";
};

/**
 * Whether every selected operator can join a proof ceremony: a complete,
 * well-formed health reply for exactly the selection, and each operator
 * healthy, with its own ID, an endpoint and a reviewed proof release, the
 * same one on all of them. When they report different reviewed releases, the
 * operators behind the newest of those are the ones named.
 */
export const checkPopDkgOperators = (
  operators: Operator[],
  health: unknown,
  /** The reviewed proof releases, oldest first. */
  reviewed: readonly string[] = DKG_POP_VERSIONS,
): PopDkgOperatorsCheck => {
  if (health === undefined || health === null) {
    return { ok: false, reason: "health-unavailable" };
  }
  if (!Array.isArray(health) || !health.every(isHealthReply)) {
    return { ok: false, reason: "health-malformed" };
  }
  const selected = new Set(operators.map((o) => String(o.id)));
  const byId = new Map<string, HealthReply>();
  for (const reply of health) {
    if (byId.has(reply.id) || !selected.has(reply.id)) {
      return { ok: false, reason: "health-malformed" };
    }
    byId.set(reply.id, reply);
  }
  if (byId.size !== selected.size) {
    return { ok: false, reason: "health-partial" };
  }
  const issues: Record<number, PopDkgOperatorIssue> = {};
  for (const operator of operators) {
    const reply = byId.get(String(operator.id))!;
    const issue: PopDkgOperatorIssue | null = !operator.dkg_address
      ? "no-address"
      : reply.isMismatchId
        ? "id-mismatch"
        : !reply.isHealthy
          ? "unhealthy"
          : reply.isOutdated
            ? "outdated"
            : versionIssue(reply.version, reviewed);
    if (issue) issues[operator.id] = issue;
  }
  if (Object.keys(issues).length) {
    return { ok: false, reason: "operator-issue", issues };
  }
  const versionOf = (operator: Operator) =>
    (byId.get(String(operator.id))!.version as string).replace(/^v/, "");
  const newest = Math.max(
    ...operators.map((o) => reviewed.indexOf(versionOf(o))),
  );
  const version = reviewed[newest];
  if (version === undefined) return { ok: false, reason: "health-partial" };
  for (const operator of operators) {
    if (versionOf(operator) !== version) issues[operator.id] = "version-mixed";
  }
  return Object.keys(issues).length
    ? { ok: false, reason: "operator-issue", issues }
    : { ok: true, version };
};

/** Identity of a shown command: a copy counts only while this is unchanged. */
export const offlineCommandKey = (
  target: OfflineCommandTarget,
  command: string,
) => JSON.stringify([target.contextKey, target.nonce, command]);

export type CommandCopyDecision =
  | { action: "copy"; text: string }
  | {
      action: "refresh";
      reason:
        | "unavailable"
        | "nonce-behind"
        | "context-changed"
        | "nonce-changed";
    };

/**
 * Whether the shown command may be copied, given an account read made at the
 * moment of the copy: only for the same context and nonce. Otherwise the
 * page takes the new read and nothing is copied.
 */
export const decideCommandCopy = (
  shown: { target: OfflineCommandTarget; command: string },
  fresh: AccountReadResult,
): CommandCopyDecision => {
  if (!fresh.ok) {
    return {
      action: "refresh",
      // a reply below the highest nonce seen for the account: it is behind
      reason: fresh.reason === "nonce-behind" ? "nonce-behind" : "unavailable",
    };
  }
  if (fresh.contextKey !== shown.target.contextKey) {
    return { action: "refresh", reason: "context-changed" };
  }
  if (fresh.nonce !== shown.target.nonce) {
    return { action: "refresh", reason: "nonce-changed" };
  }
  return { action: "copy", text: shown.command };
};

/**
 * How long the reply of a further check made for a click (the operators' DKG
 * health) counts as current after it arrives. A copy or Next acts on it only
 * within this time, measured when the click takes effect.
 */
export const FURTHER_CHECK_FRESH_MS = 10_000;

/**
 * A further check made for one click: whether it passed, and when its reply
 * arrived, in milliseconds on the clock the effect time is read from.
 */
export type FurtherCheckResult = { passed: boolean; receivedAt: number };

const receivedWithin = (receivedAt: number, at: number | undefined) =>
  at !== undefined &&
  Number.isFinite(receivedAt) &&
  Number.isFinite(at) &&
  at >= receivedAt &&
  at - receivedAt <= FURTHER_CHECK_FRESH_MS;

/**
 * Whether a further check still counts at the moment `at`: it passed and its
 * reply is no older than `FURTHER_CHECK_FRESH_MS`. A plain boolean is a check
 * without a reply that can age (true when no check was asked for).
 */
export const isFurtherCheckCurrent = (
  check: boolean | FurtherCheckResult,
  at: number | undefined,
) =>
  typeof check === "boolean"
    ? check
    : check.passed && receivedWithin(check.receivedAt, at);

export type OfflineStepInput = {
  /** What the click acts on: the clipboard write, or going on to the next step. */
  effect: "copy" | "next";
  /** The command shown when the owner clicked. */
  started: { target: OfflineCommandTarget; command: string };
  /** Key of the command the page shows now (`offlineCommandKey`), null for none. */
  shownNow: string | null;
  /** Key of the command whose copy counts now, if any. */
  copiedNow: string | null;
  /** The account read made for this click. */
  account: AccountReadResult;
  /**
   * The further check made for this click: whether it passed and when its
   * reply arrived, or a plain boolean when it has no reply that can age
   * (true when none was asked for).
   */
  ready: boolean | FurtherCheckResult;
  /**
   * When the click takes effect (the clipboard write, or going on), on the
   * clock of `ready.receivedAt`. A reply older than `FURTHER_CHECK_FRESH_MS`
   * by then, or with no time to compare, does not count.
   */
  effectAt?: number;
};

export type OfflineStepDecision =
  | { action: "go"; text: string }
  | {
      action: "hold";
      reason:
        | Extract<CommandCopyDecision, { action: "refresh" }>["reason"]
        | "not-ready"
        | "aged"
        | "changed"
        | "not-copied";
    };

/**
 * Whether a copy or a Next may take effect now that the checks made for the
 * click are in. They take a moment, and meanwhile the owner may have changed
 * the operators, the system or another input, or a later read may have
 * changed the command; then the page shows another command (or none) and
 * nothing happens. Next also needs the shown command to be the one copied.
 * A further check counts only while its reply is current when the click
 * takes effect: the account read can take longer than the reply stays
 * current.
 */
export const decideOfflineStep = ({
  effect,
  started,
  shownNow,
  copiedNow,
  account,
  ready,
  effectAt,
}: OfflineStepInput): OfflineStepDecision => {
  const decision = decideCommandCopy(started, account);
  if (decision.action !== "copy") {
    return { action: "hold", reason: decision.reason };
  }
  if (typeof ready === "boolean" ? !ready : !ready.passed) {
    return { action: "hold", reason: "not-ready" };
  }
  if (
    typeof ready !== "boolean" &&
    !receivedWithin(ready.receivedAt, effectAt)
  ) {
    return { action: "hold", reason: "aged" };
  }
  const key = offlineCommandKey(started.target, started.command);
  if (shownNow !== key) return { action: "hold", reason: "changed" };
  if (effect === "next" && copiedNow !== key) {
    return { action: "hold", reason: "not-copied" };
  }
  return { action: "go", text: decision.text };
};

// ---------------------------------------------------------------------------
// Copying an offline command, judged when the browser's write takes effect
// ---------------------------------------------------------------------------

/** The browser's clipboard, as the offline command page uses it. */
export type OfflineClipboard = {
  /**
   * Writes text given later, as one write started by the click (a
   * ClipboardItem write), so the browser keeps it a user action while the
   * click's checks are made; absent when the browser takes text only. It
   * rejects when the text is not given or the browser refuses the write.
   */
  writeLater?: (text: Promise<string>) => Promise<void>;
  writeText: (text: string) => Promise<void>;
};

export type OfflineHold = Extract<OfflineStepDecision, { action: "hold" }>;

export type OfflineCopyOutcome =
  /** The command is on the clipboard and everything was current when it got there. */
  | { status: "copied" }
  /** Nothing was written: the click held before the write. */
  | { status: "held"; decision: OfflineHold }
  /** The browser refused the write. */
  | { status: "refused" }
  /**
   * The write took effect when something the copy acts on was no longer
   * current; the clipboard was cleared again.
   */
  | { status: "withdrawn"; decision: OfflineHold }
  /** As withdrawn, but the browser refused to clear the clipboard. */
  | { status: "stuck"; decision: OfflineHold };

/**
 * What a copy's clipboard writes did, told when each takes effect: the
 * command write (with the decision made again at that moment), then, for a
 * write that was too late, the page's clear of it (allowed or refused).
 */
export type OfflineCopyEffect =
  | { kind: "written"; now: OfflineStepDecision }
  | { kind: "cleared"; ok: boolean };

/**
 * Copies a command for one click. `decided` is the click's decision (made
 * once its checks are in); `atEffect` decides again on what is current at
 * the moment it is called. The browser chooses when a clipboard write takes
 * effect, so the copy counts only if `atEffect` still goes once the write has
 * taken effect, on either path: the ClipboardItem write started by the click
 * (its text given when the decision is in), or a text-only write; both are
 * decided again right before the text is given. A write that took effect too late is cleared
 * at once, so the command does not stay on the clipboard. `before`, called
 * once the decision is in and goes, resolves when the clears the page asked
 * for until then have taken effect; the command is written only after them,
 * so they cannot remove it. `effect` is told of each write as it takes
 * effect, in the order the browser completes them.
 */
export const copyOfflineCommand = async ({
  decided: decision,
  clipboard,
  atEffect,
  before,
  effect = () => undefined,
}: {
  decided: Promise<OfflineStepDecision>;
  clipboard: OfflineClipboard;
  atEffect: () => OfflineStepDecision;
  before: () => Promise<unknown>;
  effect?: (e: OfflineCopyEffect) => void;
}): Promise<OfflineCopyOutcome> => {
  const decided = decision.then(async (d) => {
    if (d.action !== "go") return d;
    await before().catch(() => undefined);
    // decided again once those clears are done, right before the write
    return atEffect();
  });
  const afterWrite = async (): Promise<OfflineCopyOutcome> => {
    const now = atEffect();
    effect({ kind: "written", now });
    if (now.action === "go") return { status: "copied" };
    let ok = true;
    try {
      await clipboard.writeText("");
    } catch {
      ok = false;
    }
    effect({ kind: "cleared", ok });
    return ok
      ? { status: "withdrawn", decision: now }
      : { status: "stuck", decision: now };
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
  try {
    await clipboard.writeText(d.text);
  } catch {
    return { status: "refused" };
  }
  return afterWrite();
};

/** What the last copy or Next click left to tell, other than a stale clipboard. */
export type OfflineOwnNotice =
  /** Nothing to tell: copied, gone on, or nothing happened. */
  | { kind: "none" }
  /** The click held, and the clipboard holds nothing of its command. */
  | { kind: "hold"; decision: OfflineHold; at: "copy" | "next" }
  /** The browser refused the write. */
  | { kind: "refused" }
  /**
   * A clear the owner asked for took effect after a copy did, so the
   * clipboard no longer holds the command shown as Copied.
   */
  | { kind: "cleared" }
  /**
   * The page's clear of a late write took effect after a later copy did, so
   * the clipboard no longer holds the command shown as Copied.
   */
  | { kind: "removed" };

/**
 * What the page knows of the clipboard and what it tells; it cannot read the
 * clipboard, only what its own writes did, in the order they took effect.
 */
export type OfflineCopyState = {
  /** Key of the command shown as Copied, the one Next may go on with. */
  copied: string | null;
  /**
   * The clipboard holds a command the browser wrote after its checks no
   * longer held: the page is clearing it (`pending`), or the browser did not
   * let it (`refused`), also when the owner asked (`refused-again`).
   */
  stale: { clear: "pending" | "refused" | "refused-again" } | null;
  /** The reason of the latest click that did not do what was asked. */
  notice: OfflineOwnNotice;
  /** Key of the registration context that click was made in. */
  context: string | null;
  /**
   * A proof ceremony command waits for its operators' health (for the
   * operators of `key`): no current reply was had at the click.
   */
  healthHold: { key: string; at: "copy" | "next"; checking: boolean } | null;
};

export const initialOfflineCopyState: OfflineCopyState = {
  copied: null,
  stale: null,
  notice: { kind: "none" },
  context: null,
  healthHold: null,
};

/**
 * A copy's command write took effect, whichever click it came from: the
 * clipboard holds that command now. It counts as Copied only if `now`, the
 * decision made again at that moment, still goes; otherwise it is stale
 * until a clear takes effect.
 */
export const offlineWriteResult = (
  state: OfflineCopyState,
  { key, now }: { key: string; now: OfflineStepDecision },
): OfflineCopyState =>
  now.action === "go"
    ? {
        ...state,
        copied: key,
        stale: null,
        notice: { kind: "none" },
        // everything was current when it took effect, health included
        healthHold: null,
      }
    : {
        ...state,
        copied: null,
        stale: { clear: "pending" },
        notice: { kind: "hold", decision: now, at: "copy" },
      };

/**
 * The page's clear of a write that took effect too late. Allowed, the
 * clipboard is empty, whatever took effect in between (a copy shown as
 * Copied meanwhile no longer counts, and the page says so). Refused, the
 * clipboard is as it was: the stale command, unless another write or clear
 * took effect after it (`overtaken`), which the state already tells.
 */
export const offlineWithdrawResult = (
  state: OfflineCopyState,
  {
    ok,
    overtaken,
    decision,
  }: { ok: boolean; overtaken: boolean; decision: OfflineHold },
): OfflineCopyState => {
  if (ok) {
    return {
      ...state,
      copied: null,
      stale: null,
      notice:
        overtaken && state.copied !== null
          ? { kind: "removed" }
          : { kind: "hold", decision, at: "copy" },
    };
  }
  return overtaken ? state : { ...state, stale: { clear: "refused" } };
};

/**
 * The latest copy click wrote nothing: it held, or the browser refused the
 * write. The clipboard is unchanged, so a stale command stays warned of.
 */
export const offlineCopyResult = (
  state: OfflineCopyState,
  outcome: Extract<OfflineCopyOutcome, { status: "held" | "refused" }>,
): OfflineCopyState => ({
  ...state,
  copied: null,
  notice:
    outcome.status === "held"
      ? { kind: "hold", decision: outcome.decision, at: "copy" }
      : { kind: "refused" },
});

/**
 * When a clear the owner asked for takes effect, judged on what the page
 * shows at that moment (a copy may have taken effect meanwhile). Allowed,
 * the clipboard is empty: no stale command is left, and a command shown as
 * Copied meanwhile no longer counts. Refused, the clipboard is as it was:
 * the warning stays and says so, if a stale command is still there.
 */
export const offlineClearResult = (
  state: OfflineCopyState,
  cleared: boolean,
): OfflineCopyState => {
  if (cleared && state.copied !== null) {
    return { ...state, copied: null, stale: null, notice: { kind: "cleared" } };
  }
  if (cleared) return { ...state, stale: null };
  if (state.stale === null) return state;
  return { ...state, stale: { clear: "refused-again" } };
};

/** A Next click's decision, for the latest Next click only. */
export const offlineNextResult = (
  state: OfflineCopyState,
  decision: OfflineStepDecision,
): OfflineCopyState =>
  decision.action === "go"
    ? { ...state, notice: { kind: "none" } }
    : { ...state, notice: { kind: "hold", decision, at: "next" } };

/** Identity of the operators a ceremony command names, for its health check. */
export const offlineOperatorsKey = (operators: Operator[]) =>
  JSON.stringify(operators.map(({ id, dkg_address }) => [id, dkg_address]));

/**
 * An account read gave a nonce below the highest one seen for the account
 * (`account-mark.ts`): what every page says about it, before what it held.
 */
export const ACCOUNT_BEHIND_TEXT =
  "The account data we read is behind: its nonce is lower than one already seen for your account";

const OFFLINE_NOTICE = {
  account: (at: "copy" | "next") =>
    at === "copy"
      ? "We could not confirm your account nonce, so nothing was copied. Try again."
      : "We could not confirm your account nonce, so you cannot continue yet. Try again.",
  behind: (at: "copy" | "next") =>
    at === "copy"
      ? `${ACCOUNT_BEHIND_TEXT}, so nothing was copied. Try again in a minute.`
      : `${ACCOUNT_BEHIND_TEXT}, so you cannot continue yet. Try again in a minute.`,
  nonce: (at: "copy" | "next") =>
    at === "copy"
      ? "Your account nonce changed, so the command was updated and nothing was copied. Copy the new command."
      : "Your account nonce changed since the copy, so the command was updated. Copy the new command and run it instead of the earlier one.",
  changed: (at: "copy" | "next") =>
    at === "copy"
      ? "The command changed while it was being copied, so nothing was copied. Copy the command shown now."
      : "The command changed while it was being checked, so you cannot continue yet. Copy the command shown now.",
  health: (at: "copy" | "next") =>
    at === "copy"
      ? "We could not check the selected operators' DKG nodes, so nothing was copied. Try again in a moment."
      : "We could not check the selected operators' DKG nodes, so you cannot continue yet. Try again in a moment.",
  refused: "The browser did not let the command be copied. Copy it again.",
  cleared:
    "The clear you asked for took effect after the command was copied, so your clipboard no longer holds it. Copy the command again.",
  removed:
    "An earlier copy took effect when it was no longer current, and removing it also removed the command copied after it. Copy the command again.",
  stale: (clear: "pending" | "refused" | "refused-again") => {
    const held =
      "Your clipboard still holds a command that was no longer current when the browser wrote it";
    switch (clear) {
      case "pending":
        return `${held}, and this page is removing it. Do not run it.`;
      case "refused":
        return `${held}, and the browser did not let this page remove it. Do not run it. Select Retry to remove it, then copy the command again.`;
      case "refused-again":
        return `${held}, and the browser again did not let this page remove it. Do not run it: replace it by copying any other text, or select Retry to try again.`;
    }
  },
};

const ownNoticeText = (notice: OfflineOwnNotice): string | null => {
  switch (notice.kind) {
    case "none":
      return null;
    case "refused":
      return OFFLINE_NOTICE.refused;
    case "cleared":
      return OFFLINE_NOTICE.cleared;
    case "removed":
      return OFFLINE_NOTICE.removed;
    case "hold":
      switch (notice.decision.reason) {
        case "unavailable":
          return OFFLINE_NOTICE.account(notice.at);
        case "nonce-behind":
          return OFFLINE_NOTICE.behind(notice.at);
        case "context-changed":
        case "nonce-changed":
          return OFFLINE_NOTICE.nonce(notice.at);
        case "changed":
        case "not-copied":
          return OFFLINE_NOTICE.changed(notice.at);
        default:
          // a health hold is told where the command waits; an operator the
          // reply names as not ready is shown in the operators' list
          return null;
      }
  }
};

/** What the offline command page shows of the copy, for one operator set. */
export type OfflinePageView = {
  /** Key of the command shown as Copied, the one Next may go on with. */
  copiedKey: string | null;
  /**
   * The clipboard holds a command that must not be run: the warning, shown
   * with a Retry that removes it.
   */
  stale: string | null;
  /** Why the last copy or Next click did not do what was asked. */
  notice: string | null;
  /**
   * The proof ceremony command waits for its operators' health: shown in its
   * place (a Retry checks again), with no text while it is being checked or
   * while the clipboard warning is shown.
   */
  health: { checking: boolean; text: string | null } | null;
};

/**
 * The page's view of a state, for the operators and the registration context
 * it shows. While the clipboard holds a stale command, the page tells only
 * that (and the reason behind it once it is removed), so no notice says
 * nothing was copied while a command is there. A click's notice is told only
 * in the context it was made in.
 */
export const offlinePageView = (
  state: OfflineCopyState,
  {
    operatorsKey,
    contextKey,
  }: { operatorsKey: string; contextKey: string | null },
): OfflinePageView => {
  const hold =
    state.healthHold && state.healthHold.key === operatorsKey
      ? state.healthHold
      : null;
  const holdText = hold && OFFLINE_NOTICE.health(hold.at);
  return {
    copiedKey: state.copied,
    stale: state.stale ? OFFLINE_NOTICE.stale(state.stale.clear) : null,
    notice:
      state.stale || state.context !== contextKey
        ? null
        : ownNoticeText(state.notice),
    health: hold
      ? {
          checking: hold.checking,
          text: hold.checking || state.stale ? null : holdText,
        }
      : null,
  };
};

/** A health read made on demand: the reply as received, or none in time. */
export type OfflineHealthRead =
  | { ok: true; reply: unknown; receivedAt?: number }
  | { ok: false };

/** The parts of the browser the copier writes the clipboard with. */
export type OfflineBrowser = {
  navigator?: { clipboard?: Partial<Pick<Clipboard, "write" | "writeText">> };
  ClipboardItem?: typeof ClipboardItem;
};

/**
 * The browser's clipboard as the copier uses it: a ClipboardItem write whose
 * text is given later, where the browser has one, and a text write.
 */
export const offlineBrowserClipboard = (
  browser: OfflineBrowser,
): OfflineClipboard => {
  const clipboard = browser.navigator?.clipboard;
  const Item = browser.ClipboardItem;
  const writeText = async (text: string) => {
    if (!clipboard?.writeText) throw new Error("no clipboard");
    await clipboard.writeText(text);
  };
  if (!Item || !clipboard?.write) return { writeText };
  return {
    writeLater: async (text) => {
      const blob = text.then((t) => new Blob([t], { type: "text/plain" }));
      blob.catch(() => undefined);
      await clipboard.write!([new Item({ "text/plain": blob })]);
    },
    writeText,
  };
};

/** What the offline command page gives the copier to work with. */
export type OfflineCopierSources = {
  /** The registration context the page shows now. */
  registration: () => ContextResult;
  /** Reads the account of a context afresh (`readRegistrationAccount`). */
  readAccount: (
    context: RegistrationContext,
    options: AccountReadOptions,
  ) => Promise<AccountReadResult>;
  /** A fresh health read for exactly these operators, outside any cache. */
  readHealth: (operators: Operator[]) => Promise<OfflineHealthRead>;
  /** The browser, for its clipboard. */
  browser: () => OfflineBrowser;
  /** Reads the account again for the page, after a click that calls for it. */
  refreshAccount: () => void;
  /** The state changed. */
  changed: (state: OfflineCopyState) => void;
};

/** One copy or Next click: the shown command, its target, tool and operators. */
export type OfflineCopyRequest = {
  target: OfflineCommandTarget;
  command: string;
  /** The tool that runs the command; a proof ceremony needs healthy operators. */
  tool: "ssv-keys" | "dkg";
  /** The operators the command names. */
  operators: Operator[];
  /** For a proof ceremony: the release whose image the command runs. */
  dkgVersion?: string;
};

export type OfflineCopier = {
  state: () => OfflineCopyState;
  /** The page's view, for the operators the page shows. */
  view: (operators: Operator[]) => OfflinePageView;
  /**
   * The page tells which command it shows now (its `offlineCommandKey`, null
   * for none); a copy or Next acts only on the command shown when it takes
   * effect, so with none shown, nothing is copied.
   */
  show: (key: string | null) => void;
  /** Copies the shown command; call it in the owner's click. */
  copy: (request: OfflineCopyRequest) => Promise<void>;
  /**
   * Next: checks again what a copy checks and calls `go` only if the shown
   * command is the one copied and every check is current at that moment.
   */
  next: (request: OfflineCopyRequest, go: () => void) => Promise<void>;
  /** Removes a stale command from the clipboard; call it in the owner's click. */
  removeStale: () => void;
  /** Asks the health service again for a command waiting on it. */
  retryHealth: (operators: Operator[]) => Promise<void>;
};

const readsAccountAgain = (reason: OfflineHold["reason"]) =>
  reason === "unavailable" ||
  reason === "nonce-behind" ||
  reason === "context-changed" ||
  reason === "nonce-changed";

/**
 * The copy and Next of the offline command page, with everything they check
 * and when. A click reads the account first; a proof ceremony then asks for
 * its operators' health (so the reply is as new as it can be when the click
 * takes effect). A copy counts only if all of it is still current when the
 * browser's write has taken effect (the account as the newest read has it),
 * a late write is cleared, and a write the browser does not let the page
 * clear is warned of until the owner removes or replaces it. What the page
 * shows follows the writes in the order they took effect, whichever click
 * made them. Next goes on only for the command shown and copied, with every
 * check current at the moment it goes on.
 */
export const createOfflineCopier = (
  sources: OfflineCopierSources,
): OfflineCopier => {
  let state = initialOfflineCopyState;
  let shown: string | null = null;
  let copyClicks = 0;
  let nextClicks = 0;
  // writes and clears that took effect, counted in the order they did
  let effects = 0;
  // the latest clear asked for from the warning; a copy writes after it
  let clearing: Promise<unknown> = Promise.resolve();
  // the newest account read that answered, by when it was asked
  let accountReads = 0;
  let newestAccount: { read: number; result: AccountReadResult } | null = null;
  const set = (next: OfflineCopyState) => {
    if (next === state) return;
    state = next;
    sources.changed(state);
  };
  const contextNow = () => {
    const result = sources.registration();
    return result.ok ? result.context : null;
  };

  const readAccount = async (target: OfflineCommandTarget) => {
    const read = ++accountReads;
    const context = contextNow();
    const result: AccountReadResult =
      context === null || context.key !== target.contextKey
        ? { ok: false, reason: "context-changed" }
        : await sources
            .readAccount(context, {
              isCurrent: (c) => contextNow()?.key === c.key,
            })
            .catch(
              (): AccountReadResult => ({ ok: false, reason: "unavailable" }),
            );
    if (result.ok && (newestAccount === null || read > newestAccount.read)) {
      newestAccount = { read, result };
    }
    return { read, result };
  };

  const readHealth = async (
    operators: Operator[],
    dkgVersion: string | undefined,
  ) => {
    const fresh = await sources
      .readHealth(operators)
      .catch((): OfflineHealthRead => ({ ok: false }));
    const now = performance.now();
    // the operators must still be on the release the shown command runs
    const check = fresh.ok
      ? checkPopDkgOperators(operators, fresh.reply)
      : null;
    return fresh.ok
      ? {
          passed: check !== null && check.ok && check.version === dkgVersion,
          receivedAt: Math.min(fresh.receivedAt ?? now, now),
          reached: true,
        }
      : { passed: false, receivedAt: now, reached: false };
  };

  /** The checks for one click, and a decision that can be made again. */
  const decideClick = async (
    effect: "copy" | "next",
    { target, command, tool, operators, dkgVersion }: OfflineCopyRequest,
  ) => {
    const own = await readAccount(target);
    const decide = (ready: boolean | FurtherCheckResult) =>
      decideOfflineStep({
        effect,
        started: { target, command },
        shownNow: shown,
        copiedNow: state.copied,
        // a read asked for after this click's own knows better
        account:
          newestAccount !== null && newestAccount.read > own.read
            ? newestAccount.result
            : own.result,
        ready,
        effectAt: performance.now(),
      });
    const first = decide(true);
    const needsHealth = tool === "dkg" && target.kind === "pop";
    if (first.action === "hold" || !needsHealth) {
      return {
        decision: first,
        atEffect: () => decide(true),
        healthReached: true,
      };
    }
    const checked = await readHealth(operators, dkgVersion);
    return {
      decision: decide(checked),
      atEffect: () => decide(checked),
      healthReached: checked.reached,
    };
  };

  /** A hold that leaves the ceremony command waiting on its health, or a new account read. */
  const afterHold = (
    s: OfflineCopyState,
    decision: OfflineHold,
    at: "copy" | "next",
    request: OfflineCopyRequest,
    healthReached: boolean,
  ): OfflineCopyState => {
    if (readsAccountAgain(decision.reason)) sources.refreshAccount();
    const waits =
      decision.reason === "aged" ||
      (decision.reason === "not-ready" && !healthReached);
    return waits
      ? {
          ...s,
          healthHold: {
            key: offlineOperatorsKey(request.operators),
            at,
            checking: false,
          },
        }
      : s;
  };

  const copy = async (request: OfflineCopyRequest) => {
    if (contextNow()?.key !== request.target.contextKey) return;
    const click = ++copyClicks;
    const key = offlineCommandKey(request.target, request.command);
    const inContext = (s: OfflineCopyState) => ({
      ...s,
      context: request.target.contextKey,
    });
    let atEffect: (() => OfflineStepDecision) | undefined;
    let healthReached = true;
    const decided = decideClick("copy", request).then((r) => {
      atEffect = r.atEffect;
      healthReached = r.healthReached;
      return r.decision;
    });
    // this click's write, by when it took effect, and the decision then
    let written: { at: number; now: OfflineHold } | null = null;
    const outcome = await copyOfflineCommand({
      decided,
      clipboard: offlineBrowserClipboard(sources.browser()),
      // called only once the click's decision is in
      atEffect: () =>
        atEffect ? atEffect() : { action: "hold", reason: "not-ready" },
      before: () => clearing,
      effect: (e) => {
        if (e.kind === "written") {
          const at = ++effects;
          const next = inContext(
            offlineWriteResult(state, { key, now: e.now }),
          );
          if (e.now.action === "go") {
            set(next);
            return;
          }
          written = { at, now: e.now };
          set(afterHold(next, e.now, "copy", request, healthReached));
          return;
        }
        if (written === null) return;
        const overtaken = effects !== written.at;
        if (e.ok) effects += 1;
        set(
          inContext(
            offlineWithdrawResult(state, {
              ok: e.ok,
              overtaken,
              decision: written.now,
            }),
          ),
        );
      },
    });
    if (outcome.status !== "held" && outcome.status !== "refused") return;
    // a click that wrote nothing tells only while it is the latest
    if (click !== copyClicks) return;
    const next = inContext(offlineCopyResult(state, outcome));
    set(
      outcome.status === "held"
        ? afterHold(next, outcome.decision, "copy", request, healthReached)
        : next,
    );
  };

  const next = async (request: OfflineCopyRequest, go: () => void) => {
    if (contextNow()?.key !== request.target.contextKey) return;
    const click = ++nextClicks;
    // decided once every check is in, at the moment the page goes on
    const { decision, healthReached } = await decideClick("next", request);
    if (click !== nextClicks) return;
    set({
      ...offlineNextResult(state, decision),
      context: request.target.contextKey,
    });
    if (decision.action === "go") {
      go();
      return;
    }
    set(afterHold(state, decision, "next", request, healthReached));
  };

  const removeStale = () => {
    if (state.stale === null) return;
    // asked for within the click, which the browser may require for a write
    const cleared = (async () => {
      await offlineBrowserClipboard(sources.browser()).writeText("");
      return true;
    })().catch(() => false);
    clearing = cleared;
    void cleared.then((ok) => {
      if (ok) effects += 1;
      set(offlineClearResult(state, ok));
    });
  };

  const retryHealth = async (operators: Operator[]) => {
    const key = offlineOperatorsKey(operators);
    const at = state.healthHold?.key === key ? state.healthHold.at : "copy";
    set({ ...state, healthHold: { key, at, checking: true } });
    const fresh = await sources
      .readHealth(operators)
      .catch((): OfflineHealthRead => ({ ok: false }));
    set({
      ...state,
      healthHold: fresh.ok ? null : { key, at, checking: false },
    });
  };

  return {
    state: () => state,
    view: (operators) =>
      offlinePageView(state, {
        operatorsKey: offlineOperatorsKey(operators),
        contextKey: contextNow()?.key ?? null,
      }),
    show: (key) => {
      shown = key;
    },
    copy,
    next,
    removeStale,
    retryHealth,
  };
};
