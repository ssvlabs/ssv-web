import type {
  ChainObservation,
  ContextInputs,
  ContextResult,
  RegistrationContext,
} from "@/lib/registration/context";
import {
  createRegistrationContext,
  mergeObservation,
} from "@/lib/registration/context";
import type { AccountReadFailure, AccountReadResult } from "./context-account";

/**
 * State of one registration session: the current inputs, the snapshot they
 * produce and the account read made for that snapshot.
 *
 * Any change of the snapshot discards the account read, and a reply is used
 * only for the request that is outstanding for the current snapshot, so a
 * late or superseded reply can never fill in another context.
 *
 * Observed lag or a reorg before finality also discards it: when the chain
 * shows a lower head or finality than already seen, or another block at a
 * height already seen, the account read made before is not used and a fresh
 * read is needed. The mode keeps using the highest head and finality seen on
 * each chain, so it never moves back. Likewise an account reply whose nonce
 * is below one already read for the same owner and deployment is lagging and
 * is not used, unless the read itself says that a lower nonce was taken as
 * the account's since (`lowerings`, see `account-mark.ts`).
 *
 * A chain read that fails (the poll gets no answer) does not block the
 * session by itself: the last good observation stays in use until it is too
 * old (`MAX_HEAD_AGE_SECONDS`). A read that answers with inconsistent data
 * does block it, until the next good read. A registration reads the chain
 * again when it is sent, and that read fails closed.
 */

export type AccountState =
  | { status: "idle" }
  | { status: "loading"; requestId: number; contextKey: string }
  | {
      status: "ready";
      contextKey: string;
      nonce: number;
      exists: boolean;
    }
  | {
      status: "failed";
      contextKey: string;
      reason: AccountReadFailure | "nonce-behind";
    };

export interface SessionState {
  inputs: ContextInputs;
  result: ContextResult;
  account: AccountState;
  /** Highest head and finality observed, per chain id. */
  chainMarks: Readonly<Record<number, ChainObservation>>;
  /** Highest nonce read, per chain, registry and owner. */
  nonceMarks: Readonly<Record<string, number>>;
  /** The `lowerings` of the read that gave it, where it had any. */
  nonceLowerings: Readonly<Record<string, number>>;
}

export type SessionEvent =
  | {
      type: "inputs";
      inputs: Partial<Omit<ContextInputs, "observation" | "chainReadFailed">>;
    }
  | { type: "observe"; observation: ChainObservation; hostNow?: number }
  | { type: "chain-failed"; hostNow?: number }
  | { type: "account-requested"; requestId: number; contextKey: string }
  | { type: "account-result"; requestId: number; result: AccountReadResult };

const IDLE: AccountState = { status: "idle" };

const keyOf = (result: ContextResult) =>
  result.ok ? result.context.key : null;

const withInputs = (
  state: SessionState,
  inputs: ContextInputs,
): SessionState => {
  const result = createRegistrationContext(inputs);
  const changed = keyOf(result) !== keyOf(state.result) || !result.ok;
  return {
    ...state,
    inputs,
    result,
    account: changed ? IDLE : state.account,
  };
};

export const initialSession = (inputs: ContextInputs): SessionState => ({
  inputs,
  result: createRegistrationContext(inputs),
  account: IDLE,
  chainMarks: inputs.observation
    ? { [inputs.observation.chainId]: inputs.observation }
    : {},
  nonceMarks: {},
  nonceLowerings: {},
});

const consistent = (o: ChainObservation) =>
  o.finalizedTimestamp <= o.headTimestamp && o.finalizedNumber <= o.headNumber;

/** Another block at a height: same number with a different timestamp, or the reverse. */
const otherBlock = (
  numberA: bigint,
  timestampA: number,
  numberB: bigint,
  timestampB: number,
) => (numberA === numberB) !== (timestampA === timestampB);

/**
 * Whether `next` shows lag or a reorg against the highest observation of
 * its chain: a lower head or finality, or another block at a seen height.
 */
const regressed = (mark: ChainObservation, next: ChainObservation) =>
  next.headNumber < mark.headNumber ||
  next.headTimestamp < mark.headTimestamp ||
  next.finalizedNumber < mark.finalizedNumber ||
  next.finalizedTimestamp < mark.finalizedTimestamp ||
  otherBlock(
    next.headNumber,
    next.headTimestamp,
    mark.headNumber,
    mark.headTimestamp,
  ) ||
  otherBlock(
    next.finalizedNumber,
    next.finalizedTimestamp,
    mark.finalizedNumber,
    mark.finalizedTimestamp,
  );

const accountOf = (context: RegistrationContext) =>
  [
    context.chainId,
    context.registry.toLowerCase(),
    context.owner.toLowerCase(),
  ].join("|");

export const sessionReducer = (
  state: SessionState,
  event: SessionEvent,
): SessionState => {
  switch (event.type) {
    case "inputs":
      return withInputs(state, { ...state.inputs, ...event.inputs });
    case "observe": {
      const hostNow = event.hostNow ?? state.inputs.hostNow;
      if (!consistent(event.observation)) {
        return withInputs(state, {
          ...state.inputs,
          chainReadFailed: true,
          hostNow,
        });
      }
      const { chainId } = event.observation;
      const mark = state.chainMarks[chainId];
      const merged = mergeObservation(mark, event.observation);
      const next = withInputs(
        { ...state, chainMarks: { ...state.chainMarks, [chainId]: merged } },
        {
          ...state.inputs,
          observation: merged,
          chainReadFailed: false,
          hostNow,
        },
      );
      return mark && regressed(mark, event.observation)
        ? { ...next, account: IDLE }
        : next;
    }
    case "chain-failed":
      // A failed read says nothing new about the chain, so the last good
      // observation stays in use and only the clock moves: the context is
      // blocked as "stalled-head" once that observation is too old. Without
      // any observation there is nothing to go on.
      return withInputs(state, {
        ...state.inputs,
        chainReadFailed:
          state.inputs.chainReadFailed || !state.inputs.observation,
        hostNow: event.hostNow ?? state.inputs.hostNow,
      });
    case "account-requested":
      if (!state.result.ok || state.result.context.key !== event.contextKey) {
        return state;
      }
      return {
        ...state,
        account: {
          status: "loading",
          requestId: event.requestId,
          contextKey: event.contextKey,
        },
      };
    case "account-result": {
      const account = state.account;
      if (
        account.status !== "loading" ||
        account.requestId !== event.requestId ||
        !state.result.ok ||
        state.result.context.key !== account.contextKey
      ) {
        return state;
      }
      const { result } = event;
      if (!result.ok) {
        return {
          ...state,
          account: {
            status: "failed",
            contextKey: account.contextKey,
            reason: result.reason,
          },
        };
      }
      if (result.contextKey !== account.contextKey) return state;
      const owner = accountOf(state.result.context);
      const highest = state.nonceMarks[owner];
      // a lower nonce is used when the read says that one was taken as the
      // account's since the highest one was read
      const lowerings = result.lowerings ?? 0;
      const known = state.nonceLowerings[owner] ?? 0;
      if (
        highest !== undefined &&
        result.nonce < highest &&
        lowerings <= known
      ) {
        return {
          ...state,
          account: {
            status: "failed",
            contextKey: account.contextKey,
            reason: "nonce-behind",
          },
        };
      }
      return {
        ...state,
        nonceMarks: { ...state.nonceMarks, [owner]: result.nonce },
        nonceLowerings: {
          ...state.nonceLowerings,
          [owner]: Math.max(lowerings, known),
        },
        account: {
          status: "ready",
          contextKey: account.contextKey,
          nonce: result.nonce,
          exists: result.exists,
        },
      };
    }
  }
};

/**
 * The snapshot and nonce a registration may proceed with, or null while
 * blocked, on hold, or without an account read for the current snapshot.
 */
export const sessionReady = (
  state: SessionState,
): { context: RegistrationContext; nonce: number; exists: boolean } | null => {
  const { result, account } = state;
  if (!result.ok || result.context.mode === "hold") return null;
  if (account.status !== "ready" || account.contextKey !== result.context.key) {
    return null;
  }
  return {
    context: result.context,
    nonce: account.nonce,
    exists: account.exists,
  };
};
