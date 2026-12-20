import { queryOptions, type UseQueryResult } from "@tanstack/react-query";
import {
  getSharedWithdrawal,
  withdrawalErrors,
} from "@/hooks/operator/useGetWithdrawCredentials";
import type { RegistrationContext } from "@/lib/registration/context";

export const proofWithdrawalQuery = (
  context: Pick<RegistrationContext, "deployment" | "mode"> | null,
  publicKeys: string[],
) =>
  queryOptions({
    queryKey: [
      "ceremony-withdraw-credentials",
      context?.deployment,
      publicKeys,
    ],
    queryFn: ({ signal }) => getSharedWithdrawal(publicKeys, signal),
    enabled: context?.mode === "pop" && publicKeys.length > 0,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });

export const checkProofWithdrawal = (
  query: UseQueryResult<Awaited<ReturnType<typeof getSharedWithdrawal>>>,
) => {
  // A refetch can retain the prior data even if the new lookup fails.
  if (query.isPending || query.isFetching) {
    return { withdrawal: null, error: null };
  }
  if (query.isError || query.fetchStatus !== "idle" || !query.data) {
    return { withdrawal: null, error: withdrawalErrors.unavailable };
  }
  if (query.data === "mixed") {
    return { withdrawal: null, error: withdrawalErrors.mixed };
  }
  return { withdrawal: query.data, error: null };
};
