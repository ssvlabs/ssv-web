import { chunk } from "lodash-es";
import { useReshareDkg } from "@/hooks/use-reshare-dkg.ts";
import { useChainedQuery } from "@/hooks/react-query/use-chained-query";
import { getValidatorsWithdrawCredentials } from "@/api/validators.ts";
import { parseCeremonyWithdrawal } from "@/lib/utils/dkg";
import { DKG_VERSIONS, supportsCompounding } from "@/lib/utils/keyshares";
import { isVersionGTE } from "@/lib/utils/version";

export const withdrawalErrors = {
  unavailable:
    "We could not confirm 0x01 or 0x02 withdrawal credentials for every validator. Retry before signing.",
  mixed:
    "These validators have different withdrawal credentials. Use separate proofs files for each withdrawal type and address.",
  unsupported:
    "The DKG clients of the selected operators do not support generating compounding validators",
};

type OperatorVersions = { version?: string | null }[] | undefined;
type Withdrawal = NonNullable<ReturnType<typeof parseCeremonyWithdrawal>>;

// A bulk API response contains only the first credential found. Check each
// distinct validator, limiting concurrent requests for large proof files.
export const getSharedWithdrawal = async (
  publicKeys: string[],
  signal?: AbortSignal,
) => {
  let shared: Withdrawal | null = null;
  for (const batch of chunk([...new Set(publicKeys)], 6)) {
    signal?.throwIfAborted();
    const replies = await Promise.all(
      batch.map((key) => getValidatorsWithdrawCredentials([key])),
    );
    for (const reply of replies) {
      const current = parseCeremonyWithdrawal(reply?.withdraw_credentials);
      if (!current) return null;
      if (
        shared &&
        (shared.address !== current.address ||
          shared.compounding !== current.compounding)
      ) {
        return "mixed" as const;
      }
      shared = current;
    }
  }
  return shared;
};

export const checkWithdrawal = (
  result: Awaited<ReturnType<typeof getSharedWithdrawal>> | undefined,
  operators: OperatorVersions,
) => {
  if (!result || result === "mixed") {
    return { withdrawal: null, error: result ?? "unavailable" } as const;
  }
  if (
    result.compounding &&
    (!supportsCompounding ||
      !operators?.length ||
      !operators.every(
        ({ version }) =>
          typeof version === "string" &&
          isVersionGTE(version, DKG_VERSIONS.COMPOUNDING_MIN),
      ))
  ) {
    return { withdrawal: null, error: "unsupported" } as const;
  }
  return { withdrawal: result, error: null };
};

export const useGetWithdrawCredentials = (operators: OperatorVersions) => {
  const { proofsQuery } = useReshareDkg();
  const validators = proofsQuery.isSuccess ? proofsQuery.data.validators : [];
  const publicKeys = validators.map(({ publicKey }) => publicKey);
  const credentials = useChainedQuery({
    queryKey: ["legacy-withdraw-credentials", publicKeys],
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    enabled: publicKeys.length > 0,
    queryFn: ({ signal }) => getSharedWithdrawal(publicKeys, signal),
  });
  const result =
    publicKeys.length &&
    credentials.isSuccess &&
    credentials.fetchStatus === "idle"
      ? credentials.data
      : null;
  const checked = checkWithdrawal(result, operators);
  return {
    ...checked,
    // Reset any signature and command when the chain, selection or credentials change.
    key: JSON.stringify([credentials.queryKey, checked.withdrawal]),
    validators,
    isLoading: proofsQuery.isLoading || credentials.isFetching,
    retry: () =>
      publicKeys.length ? credentials.refetch() : proofsQuery.refetch(),
  };
};

export type ReshareCredentials = ReturnType<typeof useGetWithdrawCredentials>;
