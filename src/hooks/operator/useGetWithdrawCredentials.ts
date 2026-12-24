import { chunk } from "lodash-es";
import {
  queryOptions,
  type QueryKey,
  type UseQueryResult,
} from "@tanstack/react-query";
import { useReshareDkg } from "@/hooks/use-reshare-dkg.ts";
import { useChainedQuery } from "@/hooks/react-query/use-chained-query";
import { getValidatorsWithdrawCredentials } from "@/api/validators.ts";
import { parseCeremonyWithdrawal } from "@/lib/utils/dkg";
import { DKG_VERSIONS, supportsCompounding } from "@/lib/utils/keyshares";
import { isVersionGTE } from "@/lib/utils/version";

export const withdrawalErrors = {
  // the read did not succeed
  unavailable:
    "We could not confirm 0x01 or 0x02 withdrawal credentials for every validator. Retry before signing.",
  // the read succeeded, and a validator has other credentials (0x00) or none
  missing:
    "We found no 0x01 or 0x02 withdrawal credentials for at least one of these validators. A resign or reshare needs them: Retry gives the same answer until the validator has 0x01 or 0x02 credentials.",
  mixed:
    "These validators have different withdrawal credentials. Use separate proofs files for each withdrawal type and address.",
  unsupported:
    "The DKG clients of the selected operators do not support generating compounding validators",
};

type OperatorVersions = { version?: string | null }[] | undefined;
export type Withdrawal = NonNullable<
  ReturnType<typeof parseCeremonyWithdrawal>
>;
export type WithdrawalQuery<Extra = never> = UseQueryResult<
  Awaited<ReturnType<typeof getSharedWithdrawal>> | Extra
>;

export const sameWithdrawal = (a: Withdrawal | null, b: Withdrawal) =>
  a?.address === b.address && a.compounding === b.compounding;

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
      if (shared && !sameWithdrawal(shared, current)) {
        return "mixed" as const;
      }
      shared = current;
    }
  }
  return shared;
};

/** Every read is new: nothing kept from before is taken for an answer. */
export const withdrawalQuerySettings = {
  retry: false,
  staleTime: 0,
  gcTime: 0,
  refetchOnWindowFocus: false,
  refetchOnReconnect: true,
  // Let an offline click fail instead of resuming it later on reconnect.
  networkMode: "always",
} as const;

export const withdrawalQuery = (
  publicKeys: string[],
  scope: QueryKey = ["legacy-withdraw-credentials"],
  enabled = true,
) =>
  queryOptions({
    queryKey: [...scope, publicKeys],
    queryFn: ({ signal }) => getSharedWithdrawal(publicKeys, signal),
    enabled: enabled && publicKeys.length > 0,
    ...withdrawalQuerySettings,
  });

// Keep the form and prepared request stable during a refetch. A failed
// refetch can retain old data, so only a successful result identifies inputs.
export const withdrawalForInputs = (query: WithdrawalQuery<"empty">) =>
  query.isSuccess && typeof query.data === "object" ? query.data : null;

export const confirmWithdrawal = async (
  shown: Withdrawal | null,
  query: WithdrawalQuery<"empty">,
) => {
  if (!shown || query.fetchStatus !== "idle") return false;
  // Cancellation must also stop the click, even if the cache rolls back.
  const fresh = await query.refetch({ throwOnError: true }).catch(() => null);
  if (!fresh || fresh.fetchStatus !== "idle") return false;
  return sameWithdrawal(withdrawalForInputs(fresh), shown);
};

export const checkWithdrawal = (
  result: Awaited<ReturnType<typeof getSharedWithdrawal>> | undefined,
  operators: OperatorVersions,
) => {
  // undefined: no successful read; null: one without usable credentials
  if (!result) {
    return {
      withdrawal: null,
      error: result === null ? "missing" : "unavailable",
    } as const;
  }
  if (result === "mixed") return { withdrawal: null, error: result } as const;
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

export const legacyWithdrawalState = (
  credentials: WithdrawalQuery & { queryKey: QueryKey },
  operators: OperatorVersions,
) => {
  const checked = checkWithdrawal(
    credentials.isSuccess ? credentials.data : undefined,
    operators,
  );
  return {
    ...(credentials.fetchStatus === "idle"
      ? checked
      : checkWithdrawal(undefined, operators)),
    // Reset any signature and command when the chain, selection or credentials change.
    key: JSON.stringify([credentials.queryKey, checked.withdrawal]),
    // The chain and the selection the credentials are read for.
    scope: JSON.stringify(credentials.queryKey),
    // A failed read says nothing about the credentials, until the next good one.
    readFailed: credentials.isError,
    confirm: () => confirmWithdrawal(checked.withdrawal, credentials),
  };
};

type PageKey = Pick<ReturnType<typeof legacyWithdrawalState>, "key" | "scope">;

/**
 * The key the page keeps its signature, command and form under. It changes
 * for another chain or selection, and for a good read with other credentials.
 * A failed read keeps it: the page stays as it is, and Sign and Copy wait for
 * the next good read.
 */
export const legacyPageKey = (
  kept: PageKey,
  now: PageKey & { readFailed: boolean },
): PageKey =>
  now.scope !== kept.scope || (!now.readFailed && now.key !== kept.key)
    ? { key: now.key, scope: now.scope }
    : kept;

export const useGetWithdrawCredentials = (operators: OperatorVersions) => {
  const { proofsQuery } = useReshareDkg();
  const validators = proofsQuery.isSuccess ? proofsQuery.data.validators : [];
  const publicKeys = validators.map(({ publicKey }) => publicKey);
  const credentials = useChainedQuery(withdrawalQuery(publicKeys));
  return {
    ...legacyWithdrawalState(credentials, operators),
    validators,
    isLoading: proofsQuery.isLoading || credentials.isFetching,
    retry: () =>
      publicKeys.length ? credentials.refetch() : proofsQuery.refetch(),
  };
};

export type ReshareCredentials = ReturnType<typeof useGetWithdrawCredentials>;
