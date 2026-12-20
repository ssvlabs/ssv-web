import {
  type WithdrawalQuery,
  type Withdrawal,
  withdrawalQuery,
  withdrawalErrors,
} from "@/hooks/operator/useGetWithdrawCredentials";
import type { RegistrationContext } from "@/lib/registration/context";

export const proofWithdrawalQuery = (
  context: Pick<RegistrationContext, "deployment" | "mode"> | null,
  publicKeys: string[],
) =>
  withdrawalQuery(
    publicKeys,
    ["ceremony-withdraw-credentials", context?.deployment],
    context?.mode === "pop",
  );

export const proofWithdrawalKey = (withdrawal: Withdrawal | null) =>
  `${withdrawal?.compounding ? "0x02" : "0x01"}:${withdrawal?.address ?? "none"}`;

export const checkProofWithdrawal = (query: WithdrawalQuery) => {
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
