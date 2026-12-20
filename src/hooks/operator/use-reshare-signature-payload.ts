import { useReshareDkg } from "@/hooks/use-reshare-dkg.ts";
import type { Address, Hex } from "viem";
import { useCallback } from "react";
import { getOwnerNonce } from "@/api/account.ts";
import { getChainId } from "@wagmi/core";
import { config } from "@/wagmi/config.ts";
import type { MessageData } from "@/lib/utils/dkg.ts";
import { FORKS } from "@/lib/utils/dkg.ts";
import { DEFAULT_AMOUNT } from "@/lib/utils/dkg.ts";
import { getSignaturePayload } from "@/lib/utils/dkg.ts";
import { toWithdrawalCredentials } from "@/lib/utils/dkg.ts";
import { checkCeremonySignature } from "@/lib/utils/dkg.ts";
import { usePublicClient, useSignMessage } from "wagmi";
import { useBulkActionContext } from "@/guard/bulk-action-guard.tsx";

export const useReshareSignaturePayload = ({
  ownerAddress,
  withdrawAddress,
  cliVersion,
  effectiveBalanceGwei,
}: {
  ownerAddress: Address;
  withdrawAddress: Address;
  cliVersion: string | undefined;
  effectiveBalanceGwei: bigint;
}) => {
  const { proofsQuery } = useReshareDkg();
  const context = useBulkActionContext();
  const sign = useSignMessage();

  const getSignature = async () => {
    const nonce = await getOwnerNonce(ownerAddress);
    const chainId = FORKS[getChainId(config)];
    const { compounding } = context.dkgReshareState;
    const amount = compounding ? Number(effectiveBalanceGwei) : DEFAULT_AMOUNT;
    const withdrawalCredentials = toWithdrawalCredentials(
      withdrawAddress,
      cliVersion,
      compounding,
    );
    const payload = (proofsQuery.data?.validators || []).map(
      ({ publicKey, proofs }, index: number) => {
        const messageData: MessageData = {
          publicKey,
          oldOperators: context.dkgReshareState.operators,
          chainId,
          withdrawalCredentials,
          ownerAddress,
          nonce: nonce + index,
          amount,
        };
        if (context.dkgReshareState.newOperators.length) {
          messageData.newOperators = context.dkgReshareState.newOperators;
        }
        return {
          messageData,
          proofs,
        };
      },
    );

    return sign.signMessageAsync({
      message: getSignaturePayload(payload),
    });
  };
  return { getSignature, isLoading: sign.isPending };
};

const EIP1271_ABI = [
  {
    type: "function",
    name: "isValidSignature",
    stateMutability: "view",
    inputs: [
      { name: "hash", type: "bytes32" },
      { name: "signature", type: "bytes" },
    ],
    outputs: [{ name: "", type: "bytes4" }],
  },
] as const;

/**
 * The owner's signature of a resign or reshare request with share proofs:
 * the wallet request for the request's message, and the check of a
 * signature (from the wallet, or made by a multisig's owners and pasted)
 * against exactly that message and owner, on the request's chain.
 */
export const useCeremonySignature = (chainId: number | undefined) => {
  const client = usePublicClient({ chainId });
  const sign = useSignMessage();

  const requestSignature = useCallback(
    (message: string) => sign.signMessageAsync({ message }),
    [sign],
  );

  const checkSignature = useCallback(
    (signed: { message: string; owner: Address; signature: Hex }) =>
      checkCeremonySignature(signed, {
        getCode: async (address) => {
          if (!client) throw new Error("no chain client");
          return client.getCode({ address });
        },
        isValidSignature: async (hash, signature) => {
          if (!client) throw new Error("no chain client");
          return client.readContract({
            address: signed.owner,
            abi: EIP1271_ABI,
            functionName: "isValidSignature",
            args: [hash, signature],
          });
        },
      }),
    [client],
  );

  return { requestSignature, checkSignature, isPending: sign.isPending };
};
