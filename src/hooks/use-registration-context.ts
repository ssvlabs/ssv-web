import { useCallback, useEffect, useReducer, useRef } from "react";
import { useAccount as useWalletAccount, usePublicClient } from "wagmi";
import { useSSVNetworkDetails } from "@/hooks/use-ssv-network-details";
import { canRequestWallet } from "@/lib/registration/context";
import { readRegistrationAccount } from "@/lib/registration/context-account";
import { readChainObservation } from "@/lib/registration/context-chain";
import type { SessionState } from "@/lib/registration/context-session";
import {
  initialSession,
  sessionReady,
  sessionReducer,
} from "@/lib/registration/context-session";

const nowSeconds = () => Math.floor(Date.now() / 1000);

/**
 * The registration context for the connected wallet: which deployment and
 * signing mode a registration started now is bound to, and the owner's
 * nonce read for exactly that context.
 *
 * The owner is the wallet account that sends the transaction. The chain head
 * and finalized block are polled from the build's RPC for the selected chain;
 * the host clock is only used to notice a head that stopped advancing.
 */
export const useRegistrationContext = ({
  pollMs = 12_000,
}: { pollMs?: number } = {}) => {
  const entry = useSSVNetworkDetails();
  const wallet = useWalletAccount();
  const client = usePublicClient({ chainId: entry?.networkId });

  const [state, dispatch] = useReducer(
    sessionReducer,
    undefined,
    (): SessionState =>
      initialSession({
        entry,
        walletChainId: wallet.chainId,
        owner: wallet.address,
        isConnected: wallet.isConnected,
        observation: undefined,
        chainReadFailed: false,
        hostNow: nowSeconds(),
      }),
  );
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    dispatch({
      type: "inputs",
      inputs: {
        entry,
        walletChainId: wallet.chainId,
        owner: wallet.address,
        isConnected: wallet.isConnected,
        hostNow: nowSeconds(),
      },
    });
  }, [entry, wallet.chainId, wallet.address, wallet.isConnected]);

  useEffect(() => {
    if (!client) return;
    let cancelled = false;
    const poll = async () => {
      const read = await readChainObservation(client);
      if (cancelled) return;
      dispatch(
        read.ok
          ? {
              type: "observe",
              observation: read.observation,
              hostNow: nowSeconds(),
            }
          : { type: "chain-failed", hostNow: nowSeconds() },
      );
    };
    void poll();
    const timer = setInterval(poll, pollMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [client, pollMs]);

  const requestIdRef = useRef(0);
  const requestAccount = useCallback(async () => {
    const current = stateRef.current.result;
    if (!current.ok) return;
    const context = current.context;
    requestIdRef.current += 1;
    const requestId = requestIdRef.current;
    dispatch({ type: "account-requested", requestId, contextKey: context.key });
    const result = await readRegistrationAccount(context, {
      isCurrent: (c) => {
        const latest = stateRef.current.result;
        return latest.ok && latest.context.key === c.key;
      },
    });
    dispatch({ type: "account-result", requestId, result });
  }, []);

  const ready = sessionReady(state);
  return {
    result: state.result,
    account: state.account,
    ready,
    canRequestWallet: state.result.ok && canRequestWallet(state.result.context),
    requestAccount,
  };
};
