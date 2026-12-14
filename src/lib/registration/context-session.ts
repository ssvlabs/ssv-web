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
  | { status: "failed"; contextKey: string; reason: AccountReadFailure };

export interface SessionState {
  inputs: ContextInputs;
  result: ContextResult;
  account: AccountState;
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
    inputs,
    result,
    account: changed ? IDLE : state.account,
  };
};

export const initialSession = (inputs: ContextInputs): SessionState => ({
  inputs,
  result: createRegistrationContext(inputs),
  account: IDLE,
});

const consistent = (o: ChainObservation) =>
  o.finalizedTimestamp <= o.headTimestamp && o.finalizedNumber <= o.headNumber;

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
      return withInputs(state, {
        ...state.inputs,
        observation: mergeObservation(
          state.inputs.observation,
          event.observation,
        ),
        chainReadFailed: false,
        hostNow,
      });
    }
    case "chain-failed":
      return withInputs(state, {
        ...state.inputs,
        chainReadFailed: true,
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
      return {
        ...state,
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
