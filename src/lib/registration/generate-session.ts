import type { GeneratedShares, ShareGenerationRefusal } from "./generate";

/**
 * The share generation session of the keystore page.
 *
 * - A new file, a regenerated input or an operator change starts over from
 *   empty in every state, discarding what was generated or rejected.
 * - Leaving the page resets to empty.
 * - A generation is current only while its run, its input and its context
 *   are; a completion or failure of any other run changes nothing.
 * - A change of the registration context rejects a generation that is
 *   running or done for another context.
 * - Generated shares always belong to the context they were started for.
 *
 * Context keys are the registration snapshot's key on Hoodi, an owner and
 * chain key on mainnet, and null when no registration can start.
 */
export type GenerationState =
  | { status: "empty"; input: number }
  | {
      status: "generating";
      input: number;
      run: number;
      contextKey: string | null;
    }
  | {
      status: "generated";
      input: number;
      run: number;
      contextKey: string | null;
      shares: GeneratedShares;
    }
  | {
      status: "rejected";
      input: number;
      reason: ShareGenerationRefusal | "not-ready";
    };

export type GenerationEvent =
  | { type: "input" }
  | { type: "reset" }
  | { type: "start"; run: number; contextKey: string | null }
  | { type: "context"; contextKey: string | null }
  | {
      type: "completed";
      run: number;
      contextKey: string | null;
      shares: GeneratedShares;
    }
  | { type: "failed"; run: number; reason: ShareGenerationRefusal };

export const initialGeneration: GenerationState = Object.freeze({
  status: "empty",
  input: 0,
});

export const generationReducer = (
  state: GenerationState,
  event: GenerationEvent,
): GenerationState => {
  switch (event.type) {
    case "input":
    case "reset":
      return { status: "empty", input: state.input + 1 };
    case "start":
      return {
        status: "generating",
        input: state.input,
        run: event.run,
        contextKey: event.contextKey,
      };
    case "context":
      if (
        (state.status === "generating" || state.status === "generated") &&
        state.contextKey !== event.contextKey
      ) {
        return {
          status: "rejected",
          input: state.input,
          reason: "context-changed",
        };
      }
      return state;
    case "completed": {
      const boundTo = event.shares.binding?.context.key ?? null;
      if (
        state.status !== "generating" ||
        state.run !== event.run ||
        state.contextKey !== event.contextKey ||
        (event.shares.binding !== null && boundTo !== state.contextKey)
      ) {
        return state;
      }
      return {
        status: "generated",
        input: state.input,
        run: state.run,
        contextKey: state.contextKey,
        shares: event.shares,
      };
    }
    case "failed":
      if (state.status !== "generating" || state.run !== event.run) {
        return state;
      }
      return { status: "rejected", input: state.input, reason: event.reason };
  }
};

/** Whether a completion of `run` for `contextKey` would still be accepted. */
export const isCurrentRun = (
  state: GenerationState,
  run: number,
  contextKey: string | null,
) =>
  state.status === "generating" &&
  state.run === run &&
  state.contextKey === contextKey;
