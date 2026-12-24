import { queryOptions } from "@tanstack/react-query";
import {
  getAllValidators,
  getValidatorsWithdrawCredentials,
} from "@/api/validators";
import {
  getSharedWithdrawal,
  type WithdrawalQuery,
  type Withdrawal,
  withdrawalErrors,
  withdrawalQuerySettings,
} from "@/hooks/operator/useGetWithdrawCredentials";
import type { RegistrationContext } from "@/lib/registration/context";
import { parseCeremonyWithdrawal } from "@/lib/utils/dkg";
import type { ManualScope } from "./manual-withdrawal";

/** As the strict lookup, or "empty": the API said that it has none (below). */
type ProofWithdrawal =
  | Awaited<ReturnType<typeof getSharedWithdrawal>>
  | "empty";
export type ProofWithdrawalQuery = WithdrawalQuery<"empty">;

/** Exactly `{"withdraw_credentials":""}`, the API's answer when it has none. */
const isEmptyReply = (reply: unknown) =>
  typeof reply === "object" &&
  reply !== null &&
  Object.keys(reply).length === 1 &&
  (reply as { withdraw_credentials?: unknown }).withdraw_credentials === "";

/**
 * The lookup where a manual entry may be offered. It tells an explicit empty
 * reply for a current member of the selected cluster ("empty") from every
 * other reply without usable credentials (null). A failed request throws.
 */
const getManualScopeWithdrawal = async (
  { publicKey, clusterHash }: ManualScope,
  signal?: AbortSignal,
) => {
  signal?.throwIfAborted();
  const reply = await getValidatorsWithdrawCredentials([publicKey]);
  const withdrawal = parseCeremonyWithdrawal(reply?.withdraw_credentials);
  if (withdrawal) return withdrawal;
  if (!isEmptyReply(reply)) return null;
  signal?.throwIfAborted();
  const members: unknown = (await getAllValidators(clusterHash))?.data;
  return Array.isArray(members) &&
    members.some(
      (key) =>
        typeof key === "string" &&
        key.toLowerCase() === publicKey.toLowerCase(),
    )
    ? ("empty" as const)
    : null;
};

export const proofWithdrawalQuery = (
  context: Pick<RegistrationContext, "deployment" | "mode"> | null,
  publicKeys: string[],
  manualScope: ManualScope | null = null,
) =>
  queryOptions({
    // The two lookups mean different things by their results, so they never
    // share one.
    queryKey: manualScope
      ? ["ceremony-withdraw-credentials-or-empty", manualScope.key]
      : ["ceremony-withdraw-credentials", context?.deployment, publicKeys],
    queryFn: ({ signal }): Promise<ProofWithdrawal> =>
      manualScope
        ? getManualScopeWithdrawal(manualScope, signal)
        : getSharedWithdrawal(publicKeys, signal),
    enabled: context?.mode === "pop" && publicKeys.length > 0,
    ...withdrawalQuerySettings,
  });

export const proofWithdrawalKey = (withdrawal: Withdrawal | null) =>
  `${withdrawal?.compounding ? "0x02" : "0x01"}:${withdrawal?.address ?? "none"}`;

/**
 * Whether the API answered explicitly that it has no credentials. It holds
 * during a refetch, so the form keeps its fields, but not for a reply kept
 * from before this page was opened, nor after a failed refetch.
 */
export const isEmptyWithdrawal = (query: ProofWithdrawalQuery) =>
  query.isSuccess && query.isFetchedAfterMount && query.data === "empty";

/** Asks again, and says whether the answer is still explicitly empty. */
export const confirmEmptyWithdrawal = async (query: ProofWithdrawalQuery) => {
  const askedAt = Date.now();
  const fresh = await query.refetch({ throwOnError: true }).catch(() => null);
  return (
    fresh !== null &&
    fresh.fetchStatus === "idle" &&
    isEmptyWithdrawal(fresh) &&
    // a cancelled read resolves with the reply kept from before
    fresh.dataUpdatedAt >= askedAt
  );
};

export const checkProofWithdrawal = (query: ProofWithdrawalQuery) => {
  // A refetch can retain the prior data even if the new lookup fails.
  if (query.isPending || query.isFetching) {
    return { withdrawal: null, error: null };
  }
  if (query.isError || query.fetchStatus !== "idle") {
    return { withdrawal: null, error: withdrawalErrors.unavailable };
  }
  // a good read without usable credentials: Retry gives the same
  if (!query.data) {
    return { withdrawal: null, error: withdrawalErrors.missing };
  }
  if (query.data === "mixed") {
    return { withdrawal: null, error: withdrawalErrors.mixed };
  }
  if (query.data === "empty") {
    return {
      withdrawal: null,
      error: isEmptyWithdrawal(query) ? null : withdrawalErrors.unavailable,
    };
  }
  return { withdrawal: query.data, error: null };
};
