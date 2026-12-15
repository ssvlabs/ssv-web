import { sortNumbers } from "@/lib/utils/number";
import { getOperatorIds, sortOperators } from "@/lib/utils/operator";
import type { Operator } from "@/types/api";
import type { KeySharesItem } from "@ssv-labs/ssv-sdk/keys";
import type { Address } from "viem";
import { isAddress } from "viem";
import { getChainName } from "@/lib/utils/wagmi";
import { getChainId } from "@wagmi/core";
import { config } from "@/wagmi/config";
import { getOSName, isWindows } from "@/lib/utils/os";
import { links } from "@/config/links";
import type {
  ContextBlockReason,
  ContextResult,
} from "@/lib/registration/context";
import type { AccountState } from "@/lib/registration/context-session";
import type { AccountReadResult } from "@/lib/registration/context-account";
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
  // The Hoodi pre-release that makes one share proof per operator. Used only
  // for Hoodi registrations with share proofs; every operator of such a
  // ceremony must run exactly this version.
  HOODI_POP: "4.0.0-hoodi.0",
};

export const SSV_KEYS_VERSIONS = {
  // The ssv-keys pre-release for Hoodi registrations with share proofs.
  HOODI_POP: "3.0.0-hoodi.0",
};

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

  return `${cmd} --operator-keys=${operatorPublicKeys} --operator-ids=${operatorIds} --owner-address=${account} --owner-nonce=${nonce}`;
};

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
}: GenerateSSVKeysDockerCMDParams) => {
  const chainName =
    network ??
    (chainId === 1 ? "mainnet" : getChainName(chainId)?.toLowerCase());
  const sortedOperators = sortOperators(operators);
  const operatorIds = sortedOperators.map((op) => op.id).join(",");
  const dynamicFullPath = os === "windows" ? "%cd%" : "$(pwd)";

  const getOperatorsData = (operators: Operator[]) => {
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

  if (signatures) {
    return `docker pull ssvlabs/ssv-dkg:v${version} && docker run --rm -v ${dynamicFullPath}:/ssv-dkg/data -it "ssvlabs/ssv-dkg:v${version}" ${isReshare ? "reshare" : "resign"} --operatorIDs ${operatorIds} ${
      newOperators?.length
        ? `--newOperatorIDs ${sortOperators(newOperators)
            .map((op) => op.id)
            .join(",")}`
        : ""
    } --withdrawAddress ${withdrawalAddress} --owner ${account} --nonce ${nonce} --network ${chainName} ${proofsString ? `--proofsString '${proofsString}'` : "--proofsFilePath ./data/proofs.json"} --operatorsInfo ${newOperators ? getOperatorsData([...operators, ...newOperators]) : getOperatorsData(operators)} --signatures ${signatures.slice(2)} --outputPath ./data --logLevel info --logFormat json --logLevelFormat capitalColor --logFilePath ./data/debug.log --tlsInsecure`;
  }
  return `docker pull ssvlabs/ssv-dkg:v${version} && docker run --rm -v ${dynamicFullPath}:/${version === DKG_VERSIONS.OLD ? "data" : "ssv-dkg/data"} -it "ssvlabs/ssv-dkg:v${version}" init --owner ${account} --nonce ${nonce} --withdrawAddress ${withdrawalAddress} --operatorIDs ${operatorIds} --operatorsInfo ${getOperatorsData(sortedOperators)} --network ${chainName} --validators ${validatorsCount} ${version === DKG_VERSIONS.OLD ? "--logFilePath /data/debug.log --outputPath /data" : "--logFilePath ./data/debug.log --outputPath ./data --tlsInsecure"}`;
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
    | "withdrawal-address"
    | "validators-count";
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
  }: {
    operators: Operator[];
    withdrawalAddress: Address;
    validatorsCount: number;
    os: ReturnType<typeof getOSName>;
    outdated?: boolean;
  },
) => {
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
      version: outdated ? DKG_VERSIONS.OLD : DKG_VERSIONS.NEW,
    });
  }
  checkProofTarget(target);
  checkProofOperators(operators);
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
    version: DKG_VERSIONS.HOODI_POP,
  });
};

export type PopDkgOperatorIssue =
  | "no-address"
  | "id-mismatch"
  | "unhealthy"
  | "outdated"
  | "version-missing"
  | "version-old"
  | "version-other-release";

export type PopDkgOperatorsCheck =
  | { ok: true }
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

const versionIssue = (version: unknown): PopDkgOperatorIssue | null => {
  if (typeof version !== "string" || version === "") return "version-missing";
  const bare = version.replace(/^v/, "");
  if (bare === DKG_VERSIONS.HOODI_POP) return null;
  const triple = /^([0-9]+)\.([0-9]+)\.([0-9]+)/.exec(bare);
  if (triple) {
    const [major, minor, patch] = triple.slice(1).map(Number);
    const [x, y, z] = DKG_VERSIONS.HOODI_POP.split(/[.-]/).map(Number);
    const older = major !== x ? major < x : minor !== y ? minor < y : patch < z;
    if (older) return "version-old";
  }
  return "version-other-release";
};

/**
 * Whether every selected operator can join a proof ceremony: a complete,
 * well-formed health reply for exactly the selection, and each operator
 * healthy, with its own ID, an endpoint and exactly the pre-release.
 */
export const checkPopDkgOperators = (
  operators: Operator[],
  health: unknown,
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
            : versionIssue(reply.version);
    if (issue) issues[operator.id] = issue;
  }
  return Object.keys(issues).length
    ? { ok: false, reason: "operator-issue", issues }
    : { ok: true };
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
      reason: "unavailable" | "context-changed" | "nonce-changed";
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
  if (!fresh.ok) return { action: "refresh", reason: "unavailable" };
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
