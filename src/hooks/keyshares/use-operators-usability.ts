import { useOperators } from "@/hooks/operator/use-operators";
import { useGetValidatorsPerOperatorLimit } from "@/lib/contract-interactions/hooks/getter";
import type { UseQueryOptions } from "@/lib/react-query";
import { ms } from "@/lib/utils/number";
import { canAccountUseOperator } from "@/lib/utils/operator";
import type { Operator } from "@/types/api";
import type { OperatorID } from "@/types/types";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { Address } from "abitype";
import { useChainId } from "wagmi";
import { useLocalStorage } from "react-use";
import { useCallback } from "react";
import {
  importCapacityFrom,
  importCapacityIds,
  type Capacity,
} from "@/lib/registration/selection";

type Props = {
  account: Address;
  operatorIds: OperatorID[];
  additionalValidators?: number;
};

type Result = {
  operators: {
    operator: Operator;
    isUsable: boolean;
    status: string;
  }[];
  hasPermissionedOperators: boolean;
  hasExceededValidatorsLimit: boolean;
  maxAddableValidators: number;
  hasDeletedOperators: boolean;
};

export const useOperatorsUsability = (
  { account, operatorIds, additionalValidators = 0 }: Props,
  { enabled = true, ...options }: UseQueryOptions<Result> = {},
) => {
  const { data: maxValidators = 0 } = useGetValidatorsPerOperatorLimit();
  const operators = useOperators(operatorIds, {
    placeholderData: keepPreviousData,
  });

  const chainId = useChainId();
  const [skipValidation] = useLocalStorage("skipValidatorsMaxCount", false);

  return useQuery({
    staleTime: ms(12, "seconds"),
    gcTime: ms(12, "seconds"),
    queryKey: [
      "canAccountUseOperator",
      operators,
      account,
      maxValidators,
      chainId,
    ],
    queryFn: async () => {
      const result = await Promise.all(
        operators.data!.map(
          async (operator) =>
            [
              operator.id,
              await canAccountUseOperator(account, operator),
            ] as const,
        ),
      );

      const usabilityMap = Object.fromEntries(result);

      return operators.data!.reduce(
        (acc, operator) => {
          const hasExceededValidatorsLimit =
            !skipValidation && operator?.validators_count >= maxValidators;
          const isUsable = usabilityMap[operator.id] ?? false;

          const willExceedValidatorsLimit =
            !skipValidation &&
            operator.validators_count + additionalValidators >= maxValidators;

          acc.operators.push({
            operator,
            isUsable:
              isUsable &&
              !hasExceededValidatorsLimit &&
              !operator.is_deleted &&
              !willExceedValidatorsLimit,
            status: hasExceededValidatorsLimit
              ? "exceeded_validators_limit"
              : !isUsable
                ? "is_permissioned"
                : willExceedValidatorsLimit
                  ? "will_exceed_validators_limit"
                  : "usable",
          });

          acc.hasPermissionedOperators ||= !isUsable;
          acc.hasExceededValidatorsLimit ||= hasExceededValidatorsLimit;
          acc.hasDeletedOperators ||= operator.is_deleted;
          acc.maxAddableValidators = Math.min(
            acc.maxAddableValidators,
            maxValidators - operator.validators_count,
          );
          return acc;
        },
        {
          operators: [],
          hasPermissionedOperators: false,
          hasExceededValidatorsLimit: false,
          maxAddableValidators: Infinity,
          hasDeletedOperators: false,
        } as Result,
      );
    },
    ...options,
    enabled: Boolean(operators.data && enabled),
  });
};

/**
 * The capacity the import with proofs is bounded by, for the operators of the
 * imported file. It is read fresh, and never taken as zero or unlimited while
 * a read is missing or failed. `retry` reads it again after a failed read.
 */
export const useImportCapacity = ({
  account,
  operatorIds,
  enabled,
}: {
  account: Address | undefined;
  operatorIds: readonly number[];
  enabled: boolean;
}): Capacity & { retry: () => void } => {
  const ids = importCapacityIds(operatorIds);
  const on = enabled && ids.length > 0 && Boolean(account);
  const limit = useGetValidatorsPerOperatorLimit({ enabled: on });
  const operators = useOperators(ids, { enabled: on, staleTime: 0 });
  const chainId = useChainId();
  const permitted = useQuery({
    queryKey: ["import-operators-permitted", account, operators.data, chainId],
    queryFn: () =>
      Promise.all(
        operators.data!.map((operator) =>
          canAccountUseOperator(account!, operator),
        ),
      ),
    enabled: on && Boolean(operators.data),
    staleTime: 0,
    gcTime: 0,
  });
  const { refetch: readLimit } = limit;
  const { refetch: readOperators, data: operatorsRead } = operators;
  const { refetch: readPermitted } = permitted;
  const retry = useCallback(() => {
    if (!on) return;
    void readLimit();
    void readOperators();
    // asked per operator read; new operator records ask for it themselves
    if (operatorsRead) void readPermitted();
  }, [on, readLimit, readOperators, readPermitted, operatorsRead]);
  if (!on) return { status: "loading", retry };
  return {
    ...importCapacityFrom({ operatorIds, limit, operators, permitted }),
    retry,
  };
};
