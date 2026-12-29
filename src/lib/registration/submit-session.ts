/**
 * The registration attempts of this page session, outside any component, so
 * a remount of the page (the dashboard shows its loader while the account's
 * clusters reload) neither loses an attempt nor allows a second request. A
 * reload starts a new session.
 *
 * One attempt per explicit click. An attempt moves only on what was observed
 * for it: the wallet's answer, its hash, its receipt and the cluster's count.
 * Nothing here sends a request again on its own.
 */
import type {
  NonceDetail,
  RequestAccount,
  SubmissionDecision,
  SubmissionIntent,
  SubmissionRefusal,
  WalletErrorKind,
  WalletRequest,
} from "./submit";
import { raiseAccountNonceMark } from "./account-mark";
import { walletErrorKind } from "./submit";

export type AttemptPhase =
  | "checking"
  | "refused"
  | "awaiting-wallet"
  | "rejected"
  | "pending"
  | "mined"
  | "reverted"
  | "uncertain";

export interface Attempt {
  id: number;
  intentKey: string;
  /** Network and owner (see `submissionScope`). */
  scope: string;
  mode: "legacy" | "pop";
  /** Validators the request carries. */
  validators: number;
  operatorIds: number[];
  phase: AttemptPhase;
  refusal: SubmissionRefusal | null;
  refusalNonce?: NonceDetail | null;
  hash: string | null;
  block: { number: string; hash: string } | null;
  /** Whether the cluster's validator count moved after mining. */
  indexed: "changed" | "not-seen" | null;
  /** A reorganization was observed after the receipt. */
  reorg: boolean;
  /** The registration context the click was decided for, when it had one. */
  contextKey: string | null;
  /**
   * In proof mode, once the click's check allowed the request: the owner's
   * account on the deployment and the nonce of the request's first validator.
   */
  account: RequestAccount | null;
}

export interface SubmissionState {
  nextId: number;
  attempts: readonly Attempt[];
}

export const initialSubmissionState: SubmissionState = Object.freeze({
  nextId: 1,
  attempts: Object.freeze([]) as readonly Attempt[],
});

export interface BeginInput {
  intentKey: string;
  scope: string;
  mode: "legacy" | "pop";
  validators: number;
  operatorIds: readonly number[];
  contextKey?: string | null;
}

export type SubmissionEvent =
  | ({ type: "begin" } & BeginInput)
  | {
      type: "refused";
      id: number;
      reason: SubmissionRefusal;
      nonce?: NonceDetail;
    }
  | { type: "wallet"; id: number; account?: RequestAccount }
  | { type: "hash"; id: number; hash: string }
  | { type: "wallet-error"; id: number; kind?: WalletErrorKind }
  | {
      type: "receipt";
      id: number;
      transactionHash: string;
      status: "success" | "reverted";
      blockNumber: bigint;
      blockHash: string;
      afterMined?: AfterMinedResult;
    }
  | { type: "indexed"; id: number; changed: boolean }
  | { type: "reorg"; id: number }
  /** Checked again without a transaction to look for: free for a new click. */
  | { type: "released"; id: number };

const BUSY: readonly AttemptPhase[] = [
  "checking",
  "awaiting-wallet",
  "pending",
  "uncertain",
];
export const isBusy = (attempt: Attempt) => BUSY.includes(attempt.phase);

export const busyAttempt = (
  state: SubmissionState,
  scope: string,
): Attempt | null =>
  state.attempts.find((a) => a.scope === scope && isBusy(a)) ?? null;

export const latestAttempt = (
  state: SubmissionState,
  scope: string,
): Attempt | null =>
  [...state.attempts].reverse().find((a) => a.scope === scope) ?? null;

/**
 * The nonce an owner's account has reached on a deployment, as far as this
 * page session knows: past the validators of each of its registrations that
 * was mined (and not seen reorganized since). Null when it knows of none.
 *
 * The API learns of a mined registration from its indexer, which may be
 * late. Until its nonce reaches this one, a click is refused as "nonce
 * behind"; nothing here expires, and nothing needs to: a read at or above
 * this nonce passes. Another owner or deployment has its own.
 */
export const minedNonceFloor = (
  state: SubmissionState,
  accountKey: string,
): number | null => {
  let floor: number | null = null;
  for (const a of state.attempts) {
    if (a.phase !== "mined" || a.account?.key !== accountKey) continue;
    const reached = a.account.nonce + a.validators;
    if (floor === null || reached > floor) floor = reached;
  }
  return floor;
};

const update = (
  state: SubmissionState,
  id: number,
  change: (a: Attempt) => Attempt | null,
): SubmissionState => {
  const i = state.attempts.findIndex((a) => a.id === id);
  if (i < 0) return state;
  const next = change(state.attempts[i]);
  if (!next) return state;
  const attempts = [...state.attempts];
  attempts[i] = next;
  return { ...state, attempts };
};

export const submissionReducer = (
  state: SubmissionState,
  event: SubmissionEvent,
): SubmissionState => {
  switch (event.type) {
    case "begin": {
      if (busyAttempt(state, event.scope)) return state;
      const attempt: Attempt = {
        id: state.nextId,
        intentKey: event.intentKey,
        scope: event.scope,
        mode: event.mode,
        validators: event.validators,
        operatorIds: [...event.operatorIds],
        phase: "checking",
        refusal: null,
        refusalNonce: null,
        hash: null,
        block: null,
        indexed: null,
        reorg: false,
        contextKey: event.contextKey ?? null,
        account: null,
      };
      return {
        nextId: state.nextId + 1,
        attempts: [...state.attempts, attempt],
      };
    }
    case "refused":
      return update(state, event.id, (a) =>
        a.phase === "checking"
          ? {
              ...a,
              phase: "refused",
              refusal: event.reason,
              refusalNonce: event.nonce ?? null,
            }
          : null,
      );
    case "wallet":
      return update(state, event.id, (a) =>
        a.phase === "checking"
          ? { ...a, phase: "awaiting-wallet", account: event.account ?? null }
          : null,
      );
    case "hash":
      // one hash per attempt: a second report, or another hash, changes nothing
      return update(state, event.id, (a) =>
        a.hash === null && a.phase === "awaiting-wallet"
          ? { ...a, phase: "pending", hash: event.hash }
          : null,
      );
    case "wallet-error":
      return update(state, event.id, (a) => {
        // the library refused before the send: the wallet received nothing
        if (
          a.phase === "awaiting-wallet" &&
          a.hash === null &&
          event.kind === "wrong-chain"
        )
          return {
            ...a,
            phase: "refused",
            refusal: "wallet-chain",
            refusalNonce: null,
          };
        // the wallet named another account, or none, right before the send
        const accountRefusal =
          event.kind === "wrong-account"
            ? "wallet-account"
            : event.kind === "no-account"
              ? "wallet-account-unanswered"
              : null;
        if (accountRefusal && a.phase === "awaiting-wallet" && a.hash === null)
          return {
            ...a,
            phase: "refused",
            refusal: accountRefusal,
            refusalNonce: null,
          };
        if (a.phase === "awaiting-wallet" && a.hash === null)
          return {
            ...a,
            phase: event.kind === "rejected" ? "rejected" : "uncertain",
          };
        if (a.phase === "pending") return { ...a, phase: "uncertain" };
        return null;
      });
    case "receipt":
      return update(state, event.id, (a) => {
        if (a.hash !== null && a.hash !== event.transactionHash) return null;
        if (!["awaiting-wallet", "pending", "uncertain"].includes(a.phase))
          return null;
        const after = event.afterMined;
        const blockUnverified = after && "blockUnverified" in after;
        const reorg = after && !blockUnverified ? after.reorg : false;
        return {
          ...a,
          hash: event.transactionHash,
          phase:
            event.status === "reverted"
              ? "reverted"
              : blockUnverified || reorg
                ? "uncertain"
                : "mined",
          block: {
            number: event.blockNumber.toString(),
            hash: event.blockHash,
          },
          indexed:
            event.status === "success" && after && !blockUnverified && !reorg
              ? after.indexed
                ? "changed"
                : "not-seen"
              : null,
          reorg,
        };
      });
    case "indexed":
      return update(state, event.id, (a) =>
        a.phase === "mined" && a.indexed === null
          ? { ...a, indexed: event.changed ? "changed" : "not-seen" }
          : null,
      );
    case "reorg":
      return update(state, event.id, (a) =>
        a.phase === "mined" || a.phase === "pending"
          ? { ...a, phase: "uncertain", reorg: true }
          : null,
      );
    case "released":
      return update(state, event.id, (a) =>
        a.phase === "uncertain" && a.hash === null
          ? { ...a, phase: "rejected" }
          : null,
      );
    default:
      return state;
  }
};

export interface SubmissionSession {
  get: () => SubmissionState;
  subscribe: (listener: () => void) => () => void;
  /** Starts an attempt; null while another attempt in its scope is busy. */
  begin: (input: BeginInput) => number | null;
  dispatch: (event: SubmissionEvent) => void;
  /** The success page was opened for this attempt. */
  markShown: (id: number) => void;
  isShown: (id: number) => boolean;
}

export const createSubmissionSession = (): SubmissionSession => {
  let state = initialSubmissionState;
  const shown = new Set<number>();
  const listeners = new Set<() => void>();
  const dispatch = (event: SubmissionEvent) => {
    const next = submissionReducer(state, event);
    if (next === state) return;
    state = next;
    listeners.forEach((l) => l());
  };
  return {
    get: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    begin: (input) => {
      const before = state;
      dispatch({ type: "begin", ...input });
      if (state === before) return null;
      return state.attempts[state.attempts.length - 1].id;
    },
    dispatch,
    markShown: (id) => {
      shown.add(id);
    },
    isShown: (id) => shown.has(id),
  };
};

/** The page session's attempts: one per loaded page, shared by its mounts. */
export const submissionSession = createSubmissionSession();

// Each registration of the page session that was mined raises its account's
// nonce mark once, so every account read (the resign, reshare and offline
// command pages included) refuses a reply that does not show it yet. Once
// only: a mark lowered since (see `account-mark.ts`) is not raised again by
// the same registration.
const markedAttempts = new Set<number>();
submissionSession.subscribe(() => {
  for (const a of submissionSession.get().attempts) {
    if (a.phase !== "mined" || !a.account || markedAttempts.has(a.id)) continue;
    markedAttempts.add(a.id);
    raiseAccountNonceMark(a.account.key, a.account.nonce + a.validators);
  }
});

/** Whether the page session has moved on to an attempt's outcome. */
export const outcomeShown = (
  id: number,
  session: SubmissionSession = submissionSession,
) => session.isShown(id);
export const markOutcomeShown = (
  id: number,
  session: SubmissionSession = submissionSession,
) => session.markShown(id);

/** Scopes that sent today's request (the pre-hold page) in this page session. */
const todayScopes = new Set<string>();
export const markTodaySent = (scope: string) => {
  todayScopes.add(scope);
};
export const todaySent = (scope: string) => todayScopes.has(scope);

/**
 * Whether the success page may open without the wizard's state: only for
 * the latest attempt of the current owner and network (its scope), once its
 * outcome was moved on to (the wizard's state is reset when the dashboard
 * mounts the page again). Another owner's or network's outcome never opens
 * it.
 */
export const outcomeOpen = (
  scope: string,
  session: SubmissionSession = submissionSession,
) => {
  const last = latestAttempt(session.get(), scope);
  return Boolean(last && last.phase === "mined" && session.isShown(last.id));
};

export interface SentReceipt {
  transactionHash: string;
  status: "success" | "reverted";
  blockNumber: bigint;
  blockHash: string;
}

export type AfterMinedResult =
  | { indexed: boolean; reorg: boolean }
  | { blockUnverified: true };

export const readReceiptBlock = async (
  receipt: SentReceipt,
  getBlock: (
    blockNumber: bigint,
  ) => Promise<{ hash: string | null } | null | undefined> | undefined,
): Promise<"matched" | "reorg" | "unverified"> => {
  try {
    const block = await getBlock(receipt.blockNumber);
    const blockHash = /^0x[0-9a-f]{64}$/i;
    if (
      !block?.hash ||
      !blockHash.test(block.hash) ||
      !blockHash.test(receipt.blockHash)
    )
      return "unverified";
    return block.hash.toLowerCase() === receipt.blockHash.toLowerCase()
      ? "matched"
      : "reorg";
  } catch {
    return "unverified";
  }
};

export interface SubmitterIo {
  session: SubmissionSession;
  /** The final check, at the click. */
  check: (intent: SubmissionIntent) => Promise<SubmissionDecision>;
  /** Hands the request to the wallet; resolves with the receipt. */
  send: (
    request: WalletRequest,
    onHash: (hash: string) => void,
  ) => Promise<SentReceipt>;
  /** After a successful receipt: the cluster's count and the block's place. */
  afterMined: (receipt: SentReceipt) => Promise<AfterMinedResult>;
  /** Looks for a known transaction's receipt again. */
  readReceipt: (hash: string) => Promise<SentReceipt | null>;
  /** Every attempt that reaches an observed outcome, once per outcome. */
  onOutcome?: (attempt: Attempt, error: unknown) => void;
}

export type ClickResult =
  | { sent: true }
  | { sent: false; reason: SubmissionRefusal };

// The confirmation page can create a new submitter for each Check again click.
const checkingReceipts = new WeakSet<Attempt>();

export const createSubmitter = (io: SubmitterIo) => {
  const { session } = io;
  const find = (id: number) =>
    session.get().attempts.find((a) => a.id === id) ?? null;
  const report = (id: number, error: unknown = null) => {
    const a = find(id);
    if (a) io.onOutcome?.(a, error);
  };

  const received = async (a: Attempt, receipt: SentReceipt) => {
    if (find(a.id) !== a) return;
    let afterMined: AfterMinedResult | undefined;
    if (receipt.status === "success") {
      try {
        afterMined = await io.afterMined(receipt);
      } catch {
        afterMined = { blockUnverified: true };
      }
    }
    if (find(a.id) !== a) return;
    // the receipt the wallet's own request resolved with belongs to it
    session.dispatch({
      type: "receipt",
      id: a.id,
      transactionHash: a.hash ?? receipt.transactionHash,
      status: receipt.status,
      blockNumber: receipt.blockNumber,
      blockHash: receipt.blockHash,
      afterMined,
    });
    if (find(a.id) !== a) report(a.id);
  };

  const click = async (
    intent: SubmissionIntent,
    scope: string,
  ): Promise<ClickResult> => {
    const latest = latestAttempt(session.get(), scope);
    if (latest && isBusy(latest)) return { sent: false, reason: "busy" };
    if (latest?.intentKey === intent.key && latest.phase === "mined")
      return { sent: false, reason: "submitted" };
    const id = session.begin({
      intentKey: intent.key,
      scope,
      mode: intent.mode,
      validators: intent.validators.length,
      operatorIds: intent.operatorIds,
      contextKey: intent.contextKey,
    });
    if (id === null) return { sent: false, reason: "busy" };
    let decision: SubmissionDecision;
    try {
      decision = await io.check(intent);
    } catch {
      decision = { ok: false, reason: "changed" };
    }
    if (!decision.ok) {
      session.dispatch({
        type: "refused",
        id,
        reason: decision.reason,
        nonce: decision.nonce,
      });
      report(id);
      return { sent: false, reason: decision.reason };
    }
    session.dispatch({ type: "wallet", id, account: decision.account });
    let sending: Promise<SentReceipt>;
    try {
      sending = io.send(decision.request, (hash) =>
        session.dispatch({ type: "hash", id, hash }),
      );
    } catch (error) {
      sending = Promise.reject(error);
    }
    sending.then(
      (receipt) => {
        const a = find(id);
        if (a) return received(a, receipt);
      },
      (error) => {
        const a = find(id);
        if (!a) return;
        session.dispatch({
          type: "wallet-error",
          id,
          kind: a.hash === null ? walletErrorKind(error) : "failed",
        });
        report(id, error);
      },
    );
    return { sent: true };
  };

  /** Looks again for an uncertain attempt's transaction. */
  const checkAgain = async (scope: string) => {
    const a = latestAttempt(session.get(), scope);
    if (!a || a.phase !== "uncertain" || checkingReceipts.has(a)) return;
    if (a.hash === null) {
      session.dispatch({ type: "released", id: a.id });
      return;
    }
    checkingReceipts.add(a);
    try {
      let receipt: SentReceipt | null;
      try {
        receipt = await io.readReceipt(a.hash);
      } catch {
        receipt = null;
      }
      if (receipt) await received(a, receipt);
    } finally {
      checkingReceipts.delete(a);
    }
  };

  return { click, checkAgain };
};
