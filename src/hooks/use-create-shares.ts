import { useCallback, useEffect, useReducer, useRef } from "react";
import type { Hex } from "viem";
import type { Operator as KeysharesOperator } from "@/types/keyshares";
import {
  generateShares,
  ShareGenerationError,
  type GeneratedShares,
  type GenerateSharesRequest,
  type LegacyShareInput,
} from "@/lib/registration/generate";
import {
  generationReducer,
  initialGeneration,
} from "@/lib/registration/generate-session";

import { KeySharesItem, SSVKeys } from "@ssv-labs/ssv-sdk/keys";
const ssvKeys = new SSVKeys();

type KeySharesPayload = KeySharesItem["payload"];

const createAndEncryptShares = async (
  privateKey: string,
  operators: KeysharesOperator[],
) => {
  const threshold = await ssvKeys.createThreshold(privateKey, operators);
  const encryptedShares = await ssvKeys.encryptShares(
    operators,
    threshold.shares,
  );
  return {
    threshold,
    encryptedShares,
  };
};

export const createKeystorePayload = async (data: LegacyShareInput) => {
  const { threshold, encryptedShares } = await createAndEncryptShares(
    data.privateKey,
    data.operators,
  );

  const shares = (await new KeySharesItem().buildPayload(
    {
      publicKey: threshold.publicKey,
      operators: data.operators,
      encryptedShares,
    },
    {
      ownerAddress: data.account,
      ownerNonce: data.nonce,
      privateKey: data.privateKey,
    },
  )) as KeySharesPayload;

  return shares;
};

export type ShareGenerationInput = Omit<
  GenerateSharesRequest,
  "isCurrent" | "buildLegacy" | "createProof"
>;

/**
 * Share generation for the keystore page, held in component state only: the
 * key and the password are arguments of one call and are not kept, cached
 * or persisted. A generation completes only while the context key it was
 * started with is still the page's; a newer run, a context change or leaving
 * the page drops its result.
 */
export const useCreateShares = (contextKey: string | null) => {
  const [state, dispatch] = useReducer(generationReducer, initialGeneration);
  const runRef = useRef(0);
  const leftRef = useRef(false);
  const keyRef = useRef(contextKey);
  keyRef.current = contextKey;

  useEffect(() => {
    dispatch({ type: "context", contextKey });
  }, [contextKey]);

  // leaving the page: nothing started here, or started later by a call
  // that was already under way, may complete
  useEffect(() => {
    leftRef.current = false;
    return () => {
      leftRef.current = true;
      runRef.current += 1;
    };
  }, []);

  /**
   * Generates for `contextKey`, the registration the target was resolved
   * for; refused when the page has moved on to another one since.
   */
  const generate = useCallback(
    async (
      input: ShareGenerationInput,
      contextKey: string | null,
    ): Promise<GeneratedShares<Hex>> => {
      runRef.current += 1;
      const run = runRef.current;
      const key = contextKey;
      const isCurrent = () =>
        !leftRef.current && runRef.current === run && keyRef.current === key;
      dispatch({ type: "start", run, contextKey: key });
      try {
        if (
          !isCurrent() ||
          key === null ||
          (input.target.kind === "bound" && input.target.context.key !== key)
        ) {
          throw new ShareGenerationError("context-changed");
        }
        const shares = await generateShares({
          ...input,
          isCurrent,
          buildLegacy: createKeystorePayload,
        });
        if (!isCurrent()) throw new ShareGenerationError("context-changed");
        dispatch({ type: "completed", run, contextKey: key, shares });
        return shares;
      } catch (error) {
        dispatch({
          type: "failed",
          run,
          reason:
            error instanceof ShareGenerationError
              ? error.reason
              : "generation-failed",
        });
        throw error;
      }
    },
    [],
  );

  /** A new file or operator selection: start over. */
  const restart = useCallback(() => {
    runRef.current += 1;
    dispatch({ type: "input" });
  }, []);

  return { state, generate, restart };
};
