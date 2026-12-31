/**
 * The last check before a registration's wallet request, and what the pages
 * say about it afterwards.
 *
 * The confirmation page turns the wizard's selection into an intent: the
 * validators, their shares and the binding they were made or selected with.
 * A click re-reads every input that can change after the selection (the
 * chain's mode, the wallet, the account's nonce, each validator's registered
 * state, the cluster, the operators' capacity and the file) for the click's
 * own context, and only a decision on those fresh reads hands a request to
 * the wallet. Mainnet keeps today's page; before the hold, Hoodi keeps
 * today's request and adds only the chain's mode, read at the click.
 *
 * What the pages report afterwards is what was observed: a wallet's answer,
 * a receipt, a block and a change of the cluster's validator count. None of
 * these says that the operators run the validators.
 */
import type { Address, Hex } from "viem";
import { getAddress, isAddress } from "viem";
import { createClusterHash, toSolidityCluster } from "@/lib/utils/cluster";
import type { Cluster, SolidityCluster } from "@/types/api";
import type {
  ChainObservation,
  ContextResult,
  NetworkEntry,
  RegistrationContext,
} from "./context";
import { accountMarkKey } from "./account-mark";
import { createRegistrationContext } from "./context";
import type { AccountReadResult } from "./context-account";
import type { ChainReadResult } from "./context-chain";
import type { ShareBinding } from "./generate";
import { bindingMatches, usesUnboundPath } from "./generate";
import type { OperatorsReply, RegistrationLookup } from "./import";
import { keysharesDigest } from "./import";
import type { Capacity, ImportBinding } from "./selection";
import {
  importCapacity,
  importCapacityIds,
  registrationCap,
} from "./selection";
import type { Attempt, SubmissionState } from "./submit-session";

// ---------------------------------------------------------------------------
// Paths and scopes
// ---------------------------------------------------------------------------

/** Mainnet keeps today's page; every other network takes the bound page. */
export const submissionPathFor = (
  networkId: number | undefined,
): "unbound" | "bound" => (usesUnboundPath(networkId) ? "unbound" : "bound");

/** At most one request in flight per network and owner. */
export const submissionScope = (
  networkId: number | undefined,
  owner: string | undefined,
) => `${networkId ?? "none"}|${(owner ?? "").toLowerCase()}`;

// ---------------------------------------------------------------------------
// Layouts
// ---------------------------------------------------------------------------

const SIGNATURE_BYTES = 96;
const LEGACY_SHARE_BYTES = 48 + 256;
const PROOF_SHARE_BYTES = LEGACY_SHARE_BYTES + 96;
const HEX = /^0x[0-9a-fA-F]*$/;

const byteLength = (hex: string) =>
  HEX.test(hex) && hex.length % 2 === 0 ? (hex.length - 2) / 2 : -1;
const layoutOf = (sharesData: string, operators: number) => {
  const bytes = byteLength(sharesData);
  if (bytes === SIGNATURE_BYTES + PROOF_SHARE_BYTES * operators) return "pop";
  if (bytes === SIGNATURE_BYTES + LEGACY_SHARE_BYTES * operators)
    return "legacy";
  return null;
};

/**
 * True when any of the shares is in the layout with share proofs. Such shares
 * are made for one registration on a network that checks proofs, so a page
 * that sends shares as they are (mainnet today) must refuse them.
 */
export const carriesShareProofs = (
  shares: readonly {
    sharesData: string;
    operatorIds?: readonly number[];
  }[],
) =>
  shares.some(
    (s) => layoutOf(s.sharesData, (s.operatorIds ?? []).length) === "pop",
  );

const ascending = (ids: readonly number[]) =>
  [...ids].map(Number).sort((a, b) => a - b);
const sameList = (a: readonly number[], b: readonly number[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// ---------------------------------------------------------------------------
// The intent
// ---------------------------------------------------------------------------

export interface IntentShare {
  publicKey: string;
  operatorIds: readonly number[];
  sharesData: string;
}

/** The confirmation page's raw inputs, as the wizard and the page hold them. */
export interface IntentInput {
  shares: readonly IntentShare[];
  sharesBinding: ShareBinding | null;
  sharesImport: ImportBinding | null;
  selectedValidatorsCount: number;
  /** The operators the page derives (picker, file or cluster). */
  operatorIds: readonly number[];
  depositAmount: bigint;
  inCluster: boolean;
}

export type IntentRefusal =
  | "no-shares"
  | "unbound-shares"
  | "binding-mismatch"
  | "count-mismatch"
  | "operators-mismatch"
  | "nonce-order"
  | "layout"
  | "over-cap";

export interface SubmissionValidator {
  publicKey: string;
  /** Exactly the bytes that were verified or generated. */
  sharesData: string;
  /** The nonce the proof was made for; null for shares without a binding. */
  ownerNonce: number | null;
  /** The item's position in the file; null for shares not from a file. */
  index: number | null;
}

export interface SubmissionIntent {
  /** Identity of everything the request is built from. */
  key: string;
  mode: "legacy" | "pop";
  source: "generated" | "import" | "file";
  contextKey: string | null;
  owner: Address | null;
  operatorIds: number[];
  validators: SubmissionValidator[];
  accountNonce: number | null;
  fileDigest: string | null;
  value: bigint;
  inCluster: boolean;
}

export type IntentResult =
  | { ok: true; intent: SubmissionIntent }
  | { ok: false; reason: IntentRefusal };

const refuseIntent = (reason: IntentRefusal): IntentResult => ({
  ok: false,
  reason,
});

const finish = (intent: Omit<SubmissionIntent, "key">): IntentResult => ({
  ok: true,
  intent: {
    ...intent,
    key: JSON.stringify(intent, (_, v) =>
      typeof v === "bigint" ? `${v}n` : v,
    ),
  },
});

const fromImport = (
  input: IntentInput,
  binding: ImportBinding,
): IntentResult => {
  const { shares } = input;
  if (
    !Array.isArray(binding.validators) ||
    !Array.isArray(binding.operatorIds) ||
    typeof binding.contextKey !== "string" ||
    typeof binding.fileDigest !== "string"
  )
    return refuseIntent("binding-mismatch");
  if (
    shares.length !== binding.validators.length ||
    input.selectedValidatorsCount !== shares.length
  )
    return refuseIntent("count-mismatch");
  const bound = ascending(binding.operatorIds);
  for (const [i, share] of shares.entries()) {
    const v = binding.validators[i];
    if (
      String(share.publicKey).toLowerCase() !==
        String(v.publicKey).toLowerCase() ||
      !sameList(ascending(share.operatorIds ?? []), bound)
    )
      return refuseIntent("binding-mismatch");
  }
  if (!sameList(ascending(input.operatorIds), bound))
    return refuseIntent("operators-mismatch");
  for (const [i, v] of binding.validators.entries()) {
    if (
      !Number.isSafeInteger(v.ownerNonce) ||
      v.ownerNonce !== binding.accountNonce + i
    )
      return refuseIntent("nonce-order");
  }
  if (shares.some((s) => layoutOf(s.sharesData, bound.length) !== "pop"))
    return refuseIntent("layout");
  const cap = registrationCap("pop", bound.length);
  if (cap === null || shares.length > cap) return refuseIntent("over-cap");
  return finish({
    mode: "pop",
    source: "import",
    contextKey: binding.contextKey,
    owner: isAddress(binding.owner, { strict: false })
      ? getAddress(binding.owner)
      : null,
    operatorIds: bound,
    validators: shares.map((s, i) => ({
      publicKey: String(s.publicKey).toLowerCase(),
      sharesData: s.sharesData,
      ownerNonce: binding.validators[i].ownerNonce,
      index: binding.validators[i].index,
    })),
    accountNonce: binding.accountNonce,
    fileDigest: binding.fileDigest,
    value: input.depositAmount,
    inCluster: input.inCluster,
  });
};

const fromGenerated = (
  input: IntentInput,
  binding: ShareBinding,
): IntentResult => {
  const { shares } = input;
  if (shares.length !== 1) return refuseIntent("count-mismatch");
  const [share] = shares;
  if (
    !binding.context ||
    !bindingMatches(binding, {
      publicKey: share.publicKey,
      operatorIds: [...share.operatorIds],
      sharesData: share.sharesData,
    })
  )
    return refuseIntent("binding-mismatch");
  const bound = ascending(binding.operatorIds);
  if (!sameList(ascending(input.operatorIds), bound))
    return refuseIntent("operators-mismatch");
  if (layoutOf(share.sharesData, bound.length) !== binding.mode)
    return refuseIntent("layout");
  const pop = binding.mode === "pop";
  return finish({
    mode: binding.mode,
    source: "generated",
    contextKey: binding.context.key,
    owner: binding.context.owner,
    // today's request keeps the page's own order and spelling
    operatorIds: pop ? bound : [...input.operatorIds].map(Number),
    validators: [
      {
        publicKey: pop ? share.publicKey.toLowerCase() : share.publicKey,
        sharesData: share.sharesData,
        ownerNonce: binding.nonce,
        index: null,
      },
    ],
    accountNonce: binding.nonce,
    fileDigest: null,
    value: input.depositAmount,
    inCluster: input.inCluster,
  });
};

/**
 * The intent of the wizard's selection, or why it cannot be submitted.
 * Shares from a file with proofs must arrive with their import binding and
 * shares made in the browser with theirs; shares without a binding are
 * today's file, in the layout without proofs only.
 */
export const submissionIntent = (input: IntentInput): IntentResult => {
  const shares = input.shares ?? [];
  if (shares.length === 0) return refuseIntent("no-shares");
  if (input.sharesBinding && input.sharesImport)
    return refuseIntent("binding-mismatch");
  if (input.sharesImport) return fromImport(input, input.sharesImport);
  if (input.sharesBinding) return fromGenerated(input, input.sharesBinding);
  // shares with proofs are bound by construction: without a binding they
  // are what Back, then Forward, leaves of an import
  if (carriesShareProofs(shares)) return refuseIntent("unbound-shares");
  if (shares.some((s) => !HEX.test(s.sharesData)))
    return refuseIntent("layout");
  return finish({
    mode: "legacy",
    source: "file",
    contextKey: null,
    owner: null,
    operatorIds: [...input.operatorIds].map(Number),
    validators: shares.map((s) => ({
      publicKey: s.publicKey,
      sharesData: s.sharesData,
      ownerNonce: null,
      index: null,
    })),
    accountNonce: null,
    fileDigest: null,
    value: input.depositAmount,
    inCluster: input.inCluster,
  });
};

// ---------------------------------------------------------------------------
// Fresh reads and the decision
// ---------------------------------------------------------------------------

/** A cluster as the deployment's API serves it. */
export type ApiCluster = Pick<
  Cluster,
  | "validatorCount"
  | "networkFeeIndex"
  | "index"
  | "balance"
  | "active"
  | "ownerAddress"
> & {
  ethBalance?: string;
  migrated?: boolean;
  operators: readonly ({ id: number } | number)[];
};

export type ClusterRead =
  | { ok: true; cluster: ApiCluster | null }
  | { ok: false; reason: "unavailable" | "malformed" | "mismatch" };

export type FileRead =
  | {
      ok: true;
      digest: string;
      items: { publicKey: string; sharesData: string }[];
    }
  | { ok: false };

/** Everything read at the click, for the click's context. */
export interface FreshReads {
  context: ContextResult;
  /** The registry the setter hook sends to. */
  target: string;
  account?: AccountReadResult;
  /**
   * The nonce the owner's account has reached on this deployment with the
   * registrations of this page session that were mined (their first nonce
   * plus their validators); null or absent when there is none.
   */
  minedNonce?: number | null;
  /** By validator public key, as the intent spells it. */
  registered?: Readonly<Record<string, RegistrationLookup>>;
  cluster?: ClusterRead;
  capacity?: Capacity;
  fileRead?: FileRead;
  /** Today's cluster tuple, as today's page builds it (pre-hold path). */
  pageCluster?: SolidityCluster;
}

export type WalletRequest =
  | {
      functionName: "registerValidator";
      args: {
        publicKey: Hex;
        operatorIds: bigint[];
        sharesData: Hex;
        cluster: SolidityCluster;
      };
      value: bigint;
    }
  | {
      functionName: "bulkRegisterValidator";
      args: {
        publicKeys: Hex[];
        operatorIds: bigint[];
        sharesData: Hex[];
        cluster: SolidityCluster;
      };
      value: bigint;
    };

export type SubmissionRefusal =
  | IntentRefusal
  | "context-blocked"
  | "hold"
  | "mode-changed"
  | "context-changed"
  | "wrong-target"
  | "account-failed"
  | "nonce-advanced"
  | "nonce-behind"
  | "registered"
  | "lookup-failed"
  | "cluster-failed"
  | "operators-failed"
  | "operator-removed"
  | "permissioned"
  | "capacity"
  | "file-changed"
  | "shares-changed"
  | "changed"
  | "busy"
  | "submitted"
  | "wallet-chain"
  | "wallet-unanswered"
  | "wallet-account"
  | "wallet-account-unanswered";

export interface NonceDetail {
  shares: number;
  account: number;
  /**
   * The nonce the account has reached with the registrations of this page
   * session that were mined, when the read is below it.
   */
  mined?: number;
  /**
   * The highest nonce read for the account before, when the read was refused
   * for being below it.
   */
  seen?: number;
}

/**
 * The owner's account on one deployment, and the nonce of a request's first
 * validator: what a mined request tells about the account's nonce.
 */
export interface RequestAccount {
  /** See `registrationAccountKey`. */
  key: string;
  nonce: number;
}

/** An owner's account on one deployment: chain, registry and owner. */
export const registrationAccountKey = accountMarkKey;

export type SubmissionDecision =
  | {
      ok: true;
      request: WalletRequest;
      /** In proof mode: the account and nonce the request was decided for. */
      account?: RequestAccount;
    }
  | { ok: false; reason: SubmissionRefusal; nonce?: NonceDetail };

const refuse = (
  reason: SubmissionRefusal,
  nonce?: NonceDetail,
): SubmissionDecision =>
  nonce ? { ok: false, reason, nonce } : { ok: false, reason };

const NEW_CLUSTER: SolidityCluster = {
  validatorCount: 0,
  networkFeeIndex: 0n,
  index: 0n,
  active: true,
  balance: 0n,
};

/** The request for an intent and a cluster tuple. */
export const walletRequestFor = (
  intent: SubmissionIntent,
  cluster: SolidityCluster,
): WalletRequest => {
  const operatorIds = intent.operatorIds.map(BigInt);
  if (intent.validators.length === 1) {
    const [v] = intent.validators;
    return {
      functionName: "registerValidator",
      args: {
        publicKey: v.publicKey as Hex,
        operatorIds,
        sharesData: v.sharesData as Hex,
        cluster,
      },
      value: intent.value,
    };
  }
  return {
    functionName: "bulkRegisterValidator",
    args: {
      publicKeys: intent.validators.map((v) => v.publicKey as Hex),
      operatorIds,
      sharesData: intent.validators.map((v) => v.sharesData as Hex),
      cluster,
    },
    value: intent.value,
  };
};

const sameAddress = (a: unknown, b: string) => {
  try {
    return typeof a === "string" && getAddress(a) === getAddress(b);
  } catch {
    return false;
  }
};

const clusterOperatorIds = (cluster: ApiCluster) =>
  ascending(
    (cluster.operators ?? []).map((o) =>
      typeof o === "number" ? o : Number(o.id),
    ),
  );

/**
 * Whether the fresh reads still match the intent, and the request if they
 * do. Every refusal names one input that changed or could not be read.
 */
export const decideSubmission = (
  intent: SubmissionIntent,
  fresh: FreshReads,
): SubmissionDecision => {
  if (!fresh.context.ok) return refuse("context-blocked");
  const context = fresh.context.context;
  if (context.mode === "hold") return refuse("hold");
  if (context.mode !== intent.mode) return refuse("mode-changed");
  if (intent.contextKey !== null && intent.contextKey !== context.key)
    return refuse("context-changed");
  if (!sameAddress(fresh.target, context.registry))
    return refuse("wrong-target");

  if (intent.mode === "legacy")
    // before the hold: today's request, with today's cluster tuple
    return {
      ok: true,
      request: walletRequestFor(intent, fresh.pageCluster ?? NEW_CLUSTER),
    };

  const account = fresh.account;
  // The account read itself refuses a nonce below the highest one seen for
  // the account (a mined registration of this page session, or an earlier
  // read): the same refusal as a read below the shares' nonce, told apart
  // by what the read was below.
  if (
    account &&
    !account.ok &&
    account.reason === "nonce-behind" &&
    intent.accountNonce !== null
  ) {
    const mined = fresh.minedNonce;
    return refuse("nonce-behind", {
      shares: intent.accountNonce,
      account: account.nonce,
      ...(typeof mined === "number" && account.nonce < mined
        ? { mined }
        : { seen: account.highest }),
    });
  }
  if (
    !account?.ok ||
    account.contextKey !== context.key ||
    !sameAddress(account.owner, context.owner) ||
    intent.accountNonce === null
  )
    return refuse("account-failed");
  const nonce = { shares: intent.accountNonce, account: account.nonce };
  // A registration of this page session that was mined moved the account's
  // nonce past its validators. A read below that comes from data that is
  // behind, also when it equals the nonce the shares were made for: the
  // shares would then be for a nonce the chain has already used.
  const mined = fresh.minedNonce;
  if (typeof mined === "number" && account.nonce < mined)
    return refuse("nonce-behind", { ...nonce, mined });
  if (account.nonce > intent.accountNonce)
    return refuse("nonce-advanced", nonce);
  if (account.nonce < intent.accountNonce) return refuse("nonce-behind", nonce);

  for (const v of intent.validators) {
    const lookup = fresh.registered?.[v.publicKey];
    if (!lookup || !lookup.ok) return refuse("lookup-failed");
    if (lookup.registered) return refuse("registered");
  }

  if (intent.source === "import") {
    const file = fresh.fileRead;
    if (!file || !file.ok || file.digest !== intent.fileDigest)
      return refuse("file-changed");
    for (const v of intent.validators) {
      const item = v.index === null ? undefined : file.items[v.index];
      if (
        !item ||
        item.publicKey.toLowerCase() !== v.publicKey.toLowerCase() ||
        item.sharesData !== v.sharesData
      )
        return refuse("shares-changed");
    }
  }

  const capacity = fresh.capacity;
  if (!capacity || capacity.status !== "ok") return refuse("operators-failed");
  if (capacity.deleted) return refuse("operator-removed");
  if (capacity.permissioned) return refuse("permissioned");
  if (capacity.exceeded || capacity.maxAddable < intent.validators.length)
    return refuse("capacity");

  const read = fresh.cluster;
  if (!read || !read.ok) return refuse("cluster-failed");
  let tuple = NEW_CLUSTER;
  if (read.cluster === null) {
    // the cluster page registers into an existing cluster only
    if (intent.inCluster) return refuse("cluster-failed");
  } else {
    if (
      !sameAddress(read.cluster.ownerAddress, context.owner) ||
      !sameList(clusterOperatorIds(read.cluster), intent.operatorIds)
    )
      return refuse("cluster-failed");
    tuple = toSolidityCluster(read.cluster as Partial<Cluster>);
  }
  return {
    ok: true,
    request: walletRequestFor(intent, tuple),
    account: {
      key: registrationAccountKey(context),
      nonce: intent.accountNonce,
    },
  };
};

// ---------------------------------------------------------------------------
// The final check: every read at the click, for the click's context
// ---------------------------------------------------------------------------

export interface WalletState {
  address: string | undefined;
  chainId: number | undefined;
  isConnected: boolean;
  /** The connection the app's copy of the wallet comes from. */
  connector?: string;
}

export interface FinalCheckIo {
  /** The page's intent now, from its current raw inputs. */
  intent: () => IntentResult;
  wallet: () => WalletState;
  entry: () => NetworkEntry | undefined;
  /** The registry the setter hook sends to. */
  target: () => string;
  readChain: () => Promise<ChainReadResult>;
  /** Host clock in seconds, used only to notice a stalled head. */
  hostNow: () => number;
  readAccount: (
    context: RegistrationContext,
    isCurrent: (context: RegistrationContext) => boolean,
  ) => Promise<AccountReadResult>;
  readRegistration: (
    context: RegistrationContext,
    publicKey: string,
    isCurrent: () => boolean,
  ) => Promise<RegistrationLookup>;
  readCluster: (
    context: RegistrationContext,
    clusterHash: string,
  ) => Promise<ClusterRead>;
  readCapacity: (
    context: RegistrationContext,
    operatorIds: readonly number[],
  ) => Promise<Capacity>;
  readKeyshares: () => Promise<FileRead>;
  /** Today's cluster tuple, as today's page builds it. */
  pageCluster: () => SolidityCluster;
  /**
   * The nonce the context's owner has reached with the registrations of this
   * page session that were mined (`minedNonceFloor`), or null.
   */
  minedNonce?: (context: RegistrationContext) => number | null;
}

const sameWallet = (a: WalletState, b: WalletState) =>
  (a.address ?? "").toLowerCase() === (b.address ?? "").toLowerCase() &&
  a.chainId === b.chainId &&
  a.isConnected === b.isConnected &&
  (a.connector ?? null) === (b.connector ?? null);

const sameEntry = (a: NetworkEntry | undefined, b: NetworkEntry | undefined) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Reads everything the decision needs, at the click and for the click's
 * context, and decides on those reads only. A read that throws is a failed
 * read. A wallet, network or selection that changed while the reads were out
 * refuses the click.
 */
export const runFinalCheck = async (
  clicked: SubmissionIntent,
  io: FinalCheckIo,
): Promise<SubmissionDecision> => {
  const wallet = io.wallet();
  const entry = io.entry();
  let chain: ChainReadResult;
  try {
    chain = await io.readChain();
  } catch {
    chain = { ok: false, reason: "unavailable" };
  }
  const observation: ChainObservation | undefined = chain.ok
    ? chain.observation
    : undefined;
  const context = createRegistrationContext({
    entry,
    walletChainId: wallet.chainId,
    owner: wallet.address,
    isConnected: wallet.isConnected,
    observation,
    chainReadFailed: !chain.ok,
    hostNow: io.hostNow(),
  });
  const unchanged = () =>
    sameWallet(io.wallet(), wallet) && sameEntry(io.entry(), entry);
  const stillClicked = () => {
    const now = io.intent();
    return now.ok && now.intent.key === clicked.key;
  };
  const target = io.target();
  const settle = (fresh: FreshReads): SubmissionDecision => {
    if (!unchanged()) return refuse("context-changed");
    if (!stillClicked()) return refuse("changed");
    return decideSubmission(clicked, fresh);
  };
  if (!context.ok || context.context.mode !== "pop" || clicked.mode !== "pop")
    return settle({ context, target, pageCluster: io.pageCluster() });

  const c = context.context;
  const isCurrent = () => unchanged();
  const [account, lookups, cluster, capacity, fileRead] = await Promise.all([
    io
      .readAccount(c, isCurrent)
      .catch((): AccountReadResult => ({ ok: false, reason: "unavailable" })),
    Promise.all(
      clicked.validators.map((v) =>
        io
          .readRegistration(c, v.publicKey, isCurrent)
          .catch(
            (): RegistrationLookup => ({ ok: false, reason: "unavailable" }),
          )
          .then((lookup) => [v.publicKey, lookup] as const),
      ),
    ),
    io
      .readCluster(c, createClusterHash(c.owner, clicked.operatorIds))
      .catch((): ClusterRead => ({ ok: false, reason: "unavailable" })),
    io
      .readCapacity(c, importCapacityIds(clicked.operatorIds))
      .catch((): Capacity => ({ status: "failed" })),
    clicked.source === "import"
      ? io.readKeyshares().catch((): FileRead => ({ ok: false }))
      : Promise.resolve(undefined),
  ]);
  return settle({
    context,
    target,
    account,
    // as the session has it now, after the reads
    minedNonce: io.minedNonce?.(c) ?? null,
    registered: Object.fromEntries(lookups),
    cluster,
    capacity,
    fileRead,
  });
};

// ---------------------------------------------------------------------------
// The wallet's own chain, asked last
// ---------------------------------------------------------------------------

export type WalletChainAnswer = { ok: true; chainId: number } | { ok: false };

const WALLET_CHAIN_TIMEOUT_MS = 10_000;

/** A chain id as a wallet spells it: hex, a number or decimal digits. */
export const walletChainFrom = (raw: unknown): WalletChainAnswer => {
  let id: number | null = null;
  if (typeof raw === "number") id = raw;
  else if (typeof raw === "string") {
    if (/^0x[0-9a-f]+$/i.test(raw)) id = Number.parseInt(raw.slice(2), 16);
    else if (/^[0-9]+$/.test(raw)) id = Number(raw);
  }
  return id !== null && Number.isSafeInteger(id) && id > 0
    ? { ok: true, chainId: id }
    : { ok: false };
};

/**
 * Asks the wallet itself which chain it is on, once. No answer, a failure or
 * an answer later than the timeout is no answer.
 */
export const askWalletChain = async (
  provider: unknown,
  timeoutMs = WALLET_CHAIN_TIMEOUT_MS,
): Promise<WalletChainAnswer> => {
  if (!isRecord(provider) || typeof provider.request !== "function")
    return { ok: false };
  const request = provider.request as (args: {
    method: "eth_chainId";
  }) => Promise<unknown>;
  const late = Symbol("late");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = await Promise.race([
      request.call(provider, { method: "eth_chainId" }),
      new Promise<typeof late>((resolve) => {
        timer = setTimeout(() => resolve(late), timeoutMs);
      }),
    ]);
    return answer === late ? { ok: false } : walletChainFrom(answer);
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
};

/** A decided request goes only to a wallet that says it is on the chain. */
export const decideWalletChain = (
  decision: SubmissionDecision,
  chainId: number | undefined,
  answer: WalletChainAnswer,
): SubmissionDecision => {
  if (!decision.ok) return decision;
  if (!answer.ok) return refuse("wallet-unanswered");
  if (answer.chainId !== chainId) return refuse("wallet-chain");
  return decision;
};

export interface SubmissionCheckIo extends FinalCheckIo {
  /** The wallet's own answer to which chain it is on, asked now. */
  askWalletChain: () => Promise<WalletChainAnswer>;
}

/**
 * The final check of a proof-mode click, then the wallet's own chain: after
 * every read, and only for a click the reads allow, the wallet is asked
 * which chain it is on. A wallet that answers another chain, or none, gets
 * no request, whatever the app was told about it. A wallet, network or
 * selection that changed while the wallet answered refuses the click.
 */
export const runSubmissionCheck = async (
  clicked: SubmissionIntent,
  io: SubmissionCheckIo,
): Promise<SubmissionDecision> => {
  const wallet = io.wallet();
  const entry = io.entry();
  const decision = await runFinalCheck(clicked, io);
  if (!decision.ok) return decision;
  let answer: WalletChainAnswer;
  try {
    answer = await io.askWalletChain();
  } catch {
    answer = { ok: false };
  }
  if (!sameWallet(io.wallet(), wallet) || !sameEntry(io.entry(), entry))
    return refuse("context-changed");
  const now = io.intent();
  if (!now.ok || now.intent.key !== clicked.key) return refuse("changed");
  return decideWalletChain(decision, entry?.networkId, answer);
};

// ---------------------------------------------------------------------------
// The wallet's own account, asked with its chain and again at the send
// ---------------------------------------------------------------------------

export type WalletAccountAnswer = { ok: true; account: string } | { ok: false };

const WALLET_ACCOUNT_TIMEOUT_MS = 10_000;

/** The wallet's current account: the first one it lists, a valid address. */
export const walletAccountFrom = (raw: unknown): WalletAccountAnswer => {
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false };
  const [first] = raw;
  if (typeof first !== "string" || !isAddress(first, { strict: false }))
    return { ok: false };
  return { ok: true, account: getAddress(first) };
};

/**
 * Asks the wallet itself which account it uses now, once and without opening
 * it: `eth_accounts`, never `eth_requestAccounts`. No answer, a failure, an
 * empty list or an answer later than the timeout is no answer.
 */
export const askWalletAccount = async (
  provider: unknown,
  timeoutMs = WALLET_ACCOUNT_TIMEOUT_MS,
): Promise<WalletAccountAnswer> => {
  if (!isRecord(provider) || typeof provider.request !== "function")
    return { ok: false };
  const request = provider.request as (args: {
    method: "eth_accounts";
  }) => Promise<unknown>;
  const late = Symbol("late");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = await Promise.race([
      request.call(provider, { method: "eth_accounts" }),
      new Promise<typeof late>((resolve) => {
        timer = setTimeout(() => resolve(late), timeoutMs);
      }),
    ]);
    return answer === late ? { ok: false } : walletAccountFrom(answer);
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
};

/** A decided request goes only to a wallet whose current account is the owner. */
export const decideWalletAccount = (
  decision: SubmissionDecision,
  owner: string | undefined,
  answer: WalletAccountAnswer,
): SubmissionDecision => {
  if (!decision.ok) return decision;
  if (!answer.ok) return refuse("wallet-account-unanswered");
  if (!owner || !sameAddress(answer.account, owner))
    return refuse("wallet-account");
  return decision;
};

export interface RegistrationCheckIo extends SubmissionCheckIo {
  /** The wallet's own answer to which account it uses, asked now. */
  askWalletAccount: () => Promise<WalletAccountAnswer>;
}

/** A wallet's answer, or the given one when the question fails. */
const askedOr = <T>(ask: () => Promise<T>, none: T): Promise<T> =>
  Promise.resolve()
    .then(ask)
    .catch(() => none);

/**
 * The final check of a proof-mode click, then the wallet's own chain and
 * current account, asked together: after every read, and only for a click
 * the reads allow. A wallet that answers another chain, or another current
 * account than the owner, or does not answer, gets no request, whatever the
 * app was told about it. A wallet, network or selection that changed while
 * the wallet answered refuses the click.
 */
export const runRegistrationCheck = async (
  clicked: SubmissionIntent,
  io: RegistrationCheckIo,
): Promise<SubmissionDecision> => {
  const asClicked = io.wallet();
  const network = io.entry();
  const decision = await runFinalCheck(clicked, io);
  if (!decision.ok) return decision;
  const [chain, account] = await Promise.all([
    askedOr<WalletChainAnswer>(io.askWalletChain, { ok: false }),
    askedOr<WalletAccountAnswer>(io.askWalletAccount, { ok: false }),
  ]);
  const walletMoved = !sameWallet(io.wallet(), asClicked);
  if (walletMoved || !sameEntry(io.entry(), network))
    return refuse("context-changed");
  const current = io.intent();
  if (!current.ok || current.intent.key !== clicked.key)
    return refuse("changed");
  const onChain = decideWalletChain(decision, network?.networkId, chain);
  return decideWalletAccount(onChain, asClicked.address, account);
};

const accountError = (name: string, message: string) =>
  Object.assign(new Error(message), { name });
const accountUnanswered = () =>
  accountError("AccountUnansweredError", "No current account was named.");
const otherAccount = () =>
  accountError("AccountMismatchError", "Another account is current.");

/**
 * Hands the request to the wallet library only while the wallet itself still
 * names the owner as its current account, asked once more right before the
 * write; the write names the owner as the sender.
 */
export const sendFromOwner = async <T>(
  owner: string | undefined,
  askAccount: () => Promise<WalletAccountAnswer>,
  write: (account: Address) => Promise<T>,
): Promise<T> => {
  const answer = await askedOr(askAccount, { ok: false } as const);
  if (!answer.ok) throw accountUnanswered();
  if (!owner || !sameAddress(owner, answer.account)) throw otherAccount();
  return write(getAddress(owner));
};

// ---------------------------------------------------------------------------
// The reads the final check makes
// ---------------------------------------------------------------------------

const CLUSTER_TIMEOUT_MS = 15_000;

const isAmount = (value: unknown) => {
  if (typeof value !== "string" && typeof value !== "number") return false;
  try {
    return BigInt(value) >= 0n;
  } catch {
    return false;
  }
};

const validCluster = (value: unknown): value is ApiCluster => {
  if (!isRecord(value)) return false;
  const operators = value.operators;
  return (
    Number.isSafeInteger(value.validatorCount) &&
    (value.validatorCount as number) >= 0 &&
    isAmount(value.networkFeeIndex) &&
    isAmount(value.index) &&
    isAmount(value.balance) &&
    (value.ethBalance === undefined ||
      value.ethBalance === null ||
      isAmount(value.ethBalance)) &&
    typeof value.active === "boolean" &&
    typeof value.ownerAddress === "string" &&
    isAddress(value.ownerAddress, { strict: false }) &&
    Array.isArray(operators) &&
    operators.every(
      (o) =>
        (typeof o === "number" && Number.isSafeInteger(o)) ||
        (isRecord(o) && Number.isSafeInteger(Number(o.id))),
    )
  );
};

/** The cluster from the context's API, uncached, at the click. */
export const readSubmissionCluster = async (
  context: RegistrationContext,
  clusterHash: string,
  options: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<ClusterRead> => {
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? CLUSTER_TIMEOUT_MS,
  );
  let status: number;
  let text: string;
  try {
    const response = await doFetch(
      `${context.apiBase}/clusters/${clusterHash}?operatorDetails=true`,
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
  if (status < 200 || status >= 300)
    return { ok: false, reason: "unavailable" };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (!isRecord(body) || !("cluster" in body))
    return { ok: false, reason: "malformed" };
  if (body.cluster === null) return { ok: true, cluster: null };
  if (!validCluster(body.cluster)) return { ok: false, reason: "malformed" };
  return { ok: true, cluster: body.cluster };
};

export interface CapacityIo {
  readOperators: (
    context: RegistrationContext,
    operatorIds: readonly number[],
  ) => Promise<OperatorsReply>;
  readLimit: () => Promise<bigint | number>;
  canUse: (
    owner: Address,
    operator: Record<string, unknown> & { id: number },
  ) => Promise<boolean>;
}

/** The operators' capacity and permission, from fresh reads at the click. */
export const readSubmissionCapacity = async (
  context: RegistrationContext,
  operatorIds: readonly number[],
  io: CapacityIo,
): Promise<Capacity> => {
  const ids = importCapacityIds(operatorIds);
  try {
    const [reply, limit] = await Promise.all([
      io.readOperators(context, ids),
      io.readLimit(),
    ]);
    if (!reply.ok || !Array.isArray(reply.operators))
      return { status: "failed" };
    const raw = (reply.operators as unknown[]).filter(isRecord);
    if (raw.length !== reply.operators.length) return { status: "failed" };
    const records = raw.map((o): Record<string, unknown> & { id: number } => ({
      ...o,
      id: Number(o.id),
    }));
    const permitted = await Promise.all(
      records.map((o) => io.canUse(context.owner, o)),
    );
    return importCapacity({
      limit: { status: "ok", value: limit },
      operators: {
        status: "ok",
        records: records.map((o) => ({
          id: o.id,
          validators_count: o.validators_count as number,
          is_deleted: o.is_deleted === true,
        })),
      },
      operatorIds: ids,
      permitted: { status: "ok", value: permitted },
    });
  } catch {
    return { status: "failed" };
  }
};

/** The chosen keyshares file, read again by its bytes. */
export const readSubmissionFile = async (
  chosen: { arrayBuffer: () => Promise<ArrayBuffer> } | null | undefined,
): Promise<FileRead> => {
  if (!chosen) return { ok: false };
  try {
    const bytes = new Uint8Array(await chosen.arrayBuffer());
    const content: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!isRecord(content) || !Array.isArray(content.shares))
      return { ok: false };
    const items = (content.shares as unknown[]).map((item) => {
      const payload = isRecord(item) ? item.payload : undefined;
      return isRecord(payload) &&
        typeof payload.publicKey === "string" &&
        typeof payload.sharesData === "string"
        ? { publicKey: payload.publicKey, sharesData: payload.sharesData }
        : { publicKey: "", sharesData: "" };
    });
    return { ok: true, digest: keysharesDigest(bytes), items };
  } catch {
    return { ok: false };
  }
};

// ---------------------------------------------------------------------------
// What the pages say
// ---------------------------------------------------------------------------

const REFUSAL_TEXT: Record<SubmissionRefusal, string> = {
  "context-blocked":
    "This network's latest data could not be confirmed, so nothing can be sent now. Check your wallet's network and try again in a minute.",
  hold: "Validator registration is paused while the network switches to the new key share format. Please try again in a few minutes.",
  "mode-changed":
    "The network switched key share formats since these key shares were made. Upload or generate key shares in the current format.",
  "context-changed":
    "Your wallet account or network changed. Nothing was sent; review the registration and try again.",
  "wrong-target":
    "This registration would go to another contract than this network's. Nothing was sent.",
  "account-failed":
    "Your account's registration nonce could not be read. Nothing was sent; please try again.",
  "nonce-advanced":
    "Your account's registration nonce has moved since these key shares were made, and key shares cannot be reused for another nonce. Split your key again, generate new key shares, or resign the keyshares file for the current nonce.",
  "nonce-behind":
    "Your account's registration nonce was read lower than these key shares expect. The network's data may be behind; please try again in a minute.",
  registered:
    "A validator in this selection is already registered. Go back and select the validators again.",
  "lookup-failed":
    "Whether each validator is already registered could not be checked. Nothing was sent; please try again.",
  "cluster-failed":
    "The cluster's details could not be read or do not match this registration. Nothing was sent; please try again.",
  "operators-failed":
    "The operators' details could not be read. Nothing was sent; please try again.",
  "operator-removed":
    "One of the selected operators has been removed. Select other operators.",
  permissioned:
    "One of the selected operators is permissioned and does not take validators from this account.",
  capacity:
    "The selected operators have no room for this many validators now. Select fewer validators or other operators.",
  "file-changed":
    "The keyshares file could not be read again or has changed since it was checked. Upload it again.",
  "shares-changed":
    "The selected key shares no longer match the uploaded keyshares file. Upload the file again.",
  changed:
    "Your selection changed while it was being checked. Nothing was sent; review it and register again.",
  busy: "A registration from this account is already waiting for your wallet or the network.",
  "wallet-chain":
    "Your wallet says it is on another network than this registration's. Nothing was sent. Switch your wallet to this network, then register again.",
  "wallet-unanswered":
    "Your wallet did not say which network it is on. Nothing was sent. Check that your wallet is unlocked and connected, then register again.",
  "wallet-account":
    "Your wallet's current account is not the account this registration is for. Nothing was sent. Switch back to that account in your wallet, or disconnect and reconnect your wallet here, then register again.",
  "wallet-account-unanswered":
    "Your wallet did not say which account it is using. Nothing was sent. Check that your wallet is unlocked and connected to this site, then register again.",
  submitted:
    "This selection was already included in a block. Open your cluster to follow it.",
  "unbound-shares":
    "These key shares are no longer tied to the keyshares file and selection they came from. Upload the file again and select the validators.",
  "binding-mismatch":
    "These key shares differ from the ones that were checked. Upload the keyshares file again and select the validators.",
  "count-mismatch":
    "The number of selected validators changed. Select the validators again.",
  "operators-mismatch":
    "These key shares were made for other operators than the ones selected. Select the operators again.",
  "nonce-order":
    "The selected validators' nonces do not follow your account's registration nonce. Select the validators again.",
  layout:
    "These key shares have the wrong format or size for the selected operators. Upload the keyshares file again.",
  "over-cap":
    "More validators are selected than one registration can carry: at most 65, 40, 28 or 20 for 4, 7, 10 or 13 operators. Select fewer validators.",
  "no-shares":
    "No key shares are selected. Upload a keyshares file or generate key shares first.",
};

/** What to tell the owner about a refused click, and what to do next. */
export const submissionRefusalText = (
  reason: SubmissionRefusal,
  nonce?: NonceDetail | null,
): string => {
  if (reason === "nonce-advanced" && nonce)
    return `Your account's registration nonce is now ${nonce.account}, but these key shares were made for nonce ${nonce.shares}, and key shares cannot be reused for another nonce. Split your key again, generate new key shares, or resign the keyshares file for nonce ${nonce.account}.`;
  if (reason === "nonce-behind" && nonce?.mined !== undefined)
    return `A registration sent from this page was mined, and the network's data does not show it yet: your account's registration nonce was read as ${nonce.account}, and it is at least ${nonce.mined} by now. Nothing was sent; please try again in a minute.`;
  if (reason === "nonce-behind" && nonce?.seen !== undefined)
    return `Your account's registration nonce was read as ${nonce.account}, lower than the ${nonce.seen} read for it earlier, so the network's data is behind. Nothing was sent; please try again in a minute.`;
  return REFUSAL_TEXT[reason] ?? REFUSAL_TEXT.changed;
};

export type WalletErrorKind =
  | "rejected"
  | "failed"
  | "wrong-chain"
  | "wrong-account"
  | "no-account";

const CHAIN_MISMATCH = new Set([
  "ChainMismatchError",
  "ConnectorChainMismatchError",
]);

/** Refusals of the account before the send: another one, or none named. */
const ACCOUNT_MISMATCH = new Set([
  "AccountMismatchError",
  "ConnectorAccountNotFoundError",
]);

/**
 * Whether the owner rejected the request, or the wallet library refused it
 * before the send because the wallet is on another chain, from the error's
 * codes and names only.
 */
export const walletErrorKind = (error: unknown): WalletErrorKind => {
  let e: unknown = error;
  let wrongChain = false;
  let account: "wrong-account" | "no-account" | null = null;
  for (let depth = 0; depth < 8 && isRecord(e); depth += 1) {
    if (e.code === 4001 || e.name === "UserRejectedRequestError")
      return "rejected";
    if (typeof e.name === "string" && CHAIN_MISMATCH.has(e.name))
      wrongChain = true;
    if (typeof e.name === "string" && ACCOUNT_MISMATCH.has(e.name))
      account = "wrong-account";
    else if (e.name === "AccountUnansweredError") account ??= "no-account";
    e = e.cause;
  }
  if (e instanceof Error && (e as { code?: unknown }).code === 4001)
    return "rejected";
  if (!wrongChain && account) return account;
  return wrongChain ? "wrong-chain" : "failed";
};

export const walletErrorText = (kind: WalletErrorKind | "receipt"): string => {
  if (kind === "rejected") return "The request was rejected in your wallet.";
  if (kind === "wrong-chain") return REFUSAL_TEXT["wallet-chain"];
  if (kind === "wrong-account") return REFUSAL_TEXT["wallet-account"];
  if (kind === "no-account") return REFUSAL_TEXT["wallet-account-unanswered"];
  if (kind === "receipt")
    return "The transaction's outcome could not be observed.";
  return "Your wallet reported an error.";
};

export type StatusKind =
  | "checking"
  | "refused"
  | "awaiting-wallet"
  | "rejected"
  | "pending"
  | "mined"
  | "reverted"
  | "uncertain";

export interface StatusView {
  kind: StatusKind;
  text: string;
  action?: "check-again";
}

/** What lifts the block of a transaction that is never found, and what it does not undo. */
const NEVER_FOUND =
  "If it is never found, reloading the page lifts this block; the transaction may still be included later, and every registration is checked again first.";

/** The status of an attempt, in observed facts and the next step. */
export const statusView = (attempt: Attempt | null): StatusView | null => {
  if (!attempt) return null;
  const block = attempt.block?.number;
  switch (attempt.phase) {
    case "checking":
      return {
        kind: "checking",
        text: "Checking your account, the validators, the cluster and the operators before opening your wallet.",
      };
    case "refused":
      return {
        kind: "refused",
        text: submissionRefusalText(
          attempt.refusal ?? "changed",
          attempt.refusalNonce,
        ),
      };
    case "awaiting-wallet":
      return {
        kind: "awaiting-wallet",
        text: "Waiting for your wallet. Confirm or reject the request there; nothing is sent until you do.",
      };
    case "rejected":
      return {
        kind: "rejected",
        text: "The request was rejected in your wallet, or not sent. You can register again; everything is checked again first.",
      };
    case "pending":
      return {
        kind: "pending",
        text: "Your transaction was sent. Waiting to confirm its inclusion in a block.",
      };
    case "mined":
      return {
        kind: "mined",
        text: `Your transaction was included in block ${block}. This does not confirm that the operators run your validators.`,
      };
    case "reverted":
      return {
        kind: "reverted",
        text: `Your transaction was included in block ${block} but reverted, so no validator was registered. You can register again; everything is checked again first.`,
      };
    case "uncertain":
      return {
        kind: "uncertain",
        action: "check-again",
        text: attempt.reorg
          ? `The block that included your transaction was replaced by a chain reorganization, so whether it is included now is not known. Check again before registering again. ${NEVER_FOUND}`
          : attempt.block
            ? "The network returned a receipt but could not confirm whether its block is on the current chain. Check again before registering again. Reloading the page lifts this block on registration. The transaction may still be included, and every registration is checked again first."
            : attempt.hash
              ? `The outcome of your transaction could not be observed yet. Check again to look for it before registering again. ${NEVER_FOUND}`
              : "Your wallet reported an error, so whether it sent the transaction is not known. Check your wallet's activity, then check again.",
      };
    default:
      return null;
  }
};

const BUSY_PHASES = new Set([
  "checking",
  "awaiting-wallet",
  "pending",
  "uncertain",
]);

export interface ConfirmationNotice {
  kind: StatusKind | "blocked" | "hold" | "intent";
  text: string;
  action?: "check-again";
}

export interface ConfirmationView {
  canRegister: boolean;
  count: number;
  operatorIds: number[];
  publicKeys: string[];
  notice: ConfirmationNotice | null;
  /** The outcome of an earlier attempt from another selection, not yet shown. */
  earlier: ConfirmationNotice | null;
}

const validatorsText = (n: number) => `${n} validator${n === 1 ? "" : "s"}`;

/** An earlier attempt's observed outcome, attributed to that attempt. */
const earlierNotice = (attempt: Attempt): ConfirmationNotice | null => {
  const block = attempt.block?.number;
  if (attempt.phase === "mined" && block)
    return {
      kind: "mined",
      text: `An earlier registration of ${validatorsText(attempt.validators)} from this account was included in block ${block}. This does not confirm that the operators run those validators.`,
    };
  if (attempt.phase === "reverted" && block)
    return {
      kind: "reverted",
      text: `An earlier registration of ${validatorsText(attempt.validators)} from this account was included in block ${block} but reverted, so those validators were not registered.`,
    };
  return null;
};

const CONTEXT_TEXT =
  "This network's latest data could not be confirmed for your wallet, so nothing can be sent now. Check your wallet's account and network.";

/**
 * What the confirmation page shows and whether its button may start a click:
 * exactly what the request would carry, and the latest attempt's status.
 */
export const confirmationView = (input: {
  intent: IntentResult;
  attempt: Attempt | null;
  context: ContextResult;
  /** Whether the success page was opened for an attempt. */
  shown?: (id: number) => boolean;
}): ConfirmationView => {
  const { intent, attempt, context } = input;
  const busy = attempt !== null && BUSY_PHASES.has(attempt.phase);
  const own =
    intent.ok && attempt !== null && attempt.intentKey === intent.intent.key;
  const earlier =
    attempt && !busy && !own && !(input.shown?.(attempt.id) ?? false)
      ? earlierNotice(attempt)
      : null;
  if (!intent.ok)
    return {
      canRegister: false,
      count: 0,
      operatorIds: [],
      publicKeys: [],
      // an attempt in flight is still shown when the selection is gone
      notice: busy
        ? statusView(attempt)
        : { kind: "intent", text: submissionRefusalText(intent.reason) },
      earlier,
    };
  const shown = {
    count: intent.intent.validators.length,
    operatorIds: [...intent.intent.operatorIds],
    publicKeys: intent.intent.validators.map((v) => v.publicKey),
    earlier,
  };
  const status = busy || own ? statusView(attempt) : null;
  if (busy) return { ...shown, canRegister: false, notice: status };
  if (!context.ok)
    return {
      ...shown,
      canRegister: false,
      notice: { kind: "blocked", text: CONTEXT_TEXT },
    };
  if (context.context.mode === "hold")
    return {
      ...shown,
      canRegister: false,
      notice: { kind: "hold", text: submissionRefusalText("hold") },
    };
  if (context.context.mode !== intent.intent.mode)
    return {
      ...shown,
      canRegister: false,
      notice: { kind: "intent", text: submissionRefusalText("mode-changed") },
    };
  if (own && attempt?.phase === "mined")
    return { ...shown, canRegister: false, notice: status };
  return { ...shown, canRegister: true, notice: status };
};

/**
 * The attempt whose outcome the confirmation page moves on to: mined, its
 * count read, not shown yet, and either the page's own selection or a page
 * whose selection was lost while it was in flight (the wizard's state is
 * reset when the dashboard mounts the page again).
 */
export const outcomeToShow = (input: {
  attempt: Attempt | null;
  intent: IntentResult;
  shown: (id: number) => boolean;
}): Attempt | null => {
  const { attempt, intent } = input;
  if (
    !attempt ||
    attempt.phase !== "mined" ||
    attempt.indexed === null ||
    input.shown(attempt.id)
  )
    return null;
  const own = intent.ok
    ? intent.intent.key === attempt.intentKey
    : intent.reason === "no-shares";
  return own ? attempt : null;
};

export interface OutcomeView {
  lines: string[];
  warning: string | null;
}

/** What the success page says: what was observed, and what it does not show. */
export const outcomeView = (attempt: Attempt | null): OutcomeView => {
  if (!attempt || attempt.phase !== "mined" || !attempt.block)
    return {
      lines: [
        attempt
          ? statusView(attempt)?.text ?? ""
          : "No registration transaction was observed on this page.",
        "Open the cluster to see its validators as the network's data shows them.",
      ].filter(Boolean),
      warning: null,
    };
  const lines = [
    `Your registration transaction was included in block ${attempt.block.number}.`,
  ];
  if (attempt.indexed === "changed")
    lines.push(
      "The cluster's validator count has changed in the network's data.",
    );
  if (attempt.indexed === "not-seen")
    lines.push(
      "The cluster's validator count has not yet changed in the network's data. It can take a few minutes.",
    );
  return {
    lines,
    warning:
      "Inclusion in a block does not confirm that the operators run your validators. Follow their status on the cluster page.",
  };
};

export type SuccessView =
  | { kind: "today" }
  | {
      kind: "observed";
      attempt: Attempt | null;
      view: OutcomeView;
      title: string;
      lead: string | null;
    };

/**
 * What the success page shows. Mainnet, and Hoodi before the hold, keep
 * today's page. In proof mode the page reports only an outcome of the
 * current owner, network and context: the one it was opened for, or the
 * owner's latest attempt; with none, it says that nothing was observed.
 */
export const successView = (input: {
  path: "bound" | "unbound";
  state: SubmissionState;
  /** The attempt the confirmation page opened the success page for. */
  opened: number | null | undefined;
  scope: string;
  context: ContextResult | null;
  /** Today's request was sent from this page session (pre-hold page). */
  todaySent: boolean;
}): SuccessView => {
  const { state, scope, context } = input;
  const attributed = (a: Attempt | null | undefined): Attempt | null =>
    a &&
    a.mode === "pop" &&
    a.scope === scope &&
    (!context?.ok || a.contextKey === context.context.key)
      ? a
      : null;
  const observed = (a: Attempt | null): SuccessView => ({
    kind: "observed",
    attempt: a,
    view: outcomeView(a),
    title: a ? "Your registration transaction" : "Registration status",
    lead: a ? "Sent for the following cluster:" : null,
  });
  if (input.opened !== null && input.opened !== undefined)
    return observed(
      attributed(state.attempts.find((a) => a.id === input.opened)),
    );
  if (input.path === "unbound") return { kind: "today" };
  const latest = attributed(
    [...state.attempts].reverse().find((a) => a.scope === scope),
  );
  if (latest) return observed(latest);
  const mode = context?.ok ? context.context.mode : null;
  if (input.todaySent && mode !== "pop" && mode !== "hold")
    return { kind: "today" };
  if (mode === "legacy") return { kind: "today" };
  return observed(null);
};

export interface SubmissionTelemetry {
  validators_amount: number;
  status: "mined" | "reverted" | "error";
  error_reason?: string;
}

/** Telemetry for a finished attempt: a status and a reason code, no message. */
export const submissionTelemetry = (
  attempt: Attempt,
  error: unknown,
): SubmissionTelemetry | null => {
  const base = { validators_amount: attempt.validators };
  switch (attempt.phase) {
    case "mined":
      return { ...base, status: "mined" };
    case "reverted":
      return { ...base, status: "reverted" };
    case "rejected":
      return {
        ...base,
        status: "error",
        error_reason: error ? walletErrorKind(error) : "rejected",
      };
    case "uncertain":
      return {
        ...base,
        status: "error",
        error_reason: attempt.reorg
          ? "reorg"
          : attempt.block
            ? "receipt-block-unverified"
            : attempt.hash
              ? "receipt-unknown"
              : "wallet-failed",
      };
    case "refused":
      return {
        ...base,
        status: "error",
        error_reason: attempt.refusal ?? "refused",
      };
    default:
      return null;
  }
};
