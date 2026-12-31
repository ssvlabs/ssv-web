import { getOperators } from "@/api/operator";
import {
  getSSVNetworkDetails,
  useSSVNetworkDetails,
} from "@/hooks/use-ssv-network-details";
import { queryClient, type QueryConfig } from "@/lib/react-query";
import {
  createDefaultOperator,
  getOperatorIds,
  sortOperators,
} from "@/lib/utils/operator";
import type { Operator } from "@/types/api";
import type { OperatorID } from "@/types/types";

import { queryOptions, useQuery } from "@tanstack/react-query";

/**
 * Operator IDs overlap between networks, so the records are kept per network:
 * the key carries the chain, and the request goes to that chain's API whatever
 * network the wallet is on when it is sent.
 */
export const operatorsQueryOptions = (
  operatorsOrIds: OperatorID[] | Operator[],
  chainId: number = getSSVNetworkDetails().networkId,
) => {
  const ids = getOperatorIds(operatorsOrIds as { id: number }[] | number[]);
  return queryOptions({
    queryKey: ["operators", ids, chainId],
    // `perPage: 20` is a safe upper bound: a cluster has at most 13 operators, so one page
    // always fits every ID in the cluster. This hook is only for resolving cluster operators—
    // use a paginated operators search hook for open-ended lists.
    queryFn: () =>
      getOperators({ id: ids, perPage: 20 }, chainId).then(({ operators }) =>
        sortOperators(
          ids.map(
            (id) =>
              operators.find((operator) => operator.id == id) ||
              // Operator not found, return removed operator
              createDefaultOperator({
                id: Number(id),
                is_deleted: true,
                status: "Removed",
              }),
          ),
        ),
      ),
  });
};

export const queryFetchOperators = async (
  operatorsOrIds: OperatorID[] | Operator[],
  chainId?: number,
) => {
  return queryClient.fetchQuery(operatorsQueryOptions(operatorsOrIds, chainId));
};

export const useOperators = (
  operatorsOrIds: OperatorID[] | Operator[],
  options: QueryConfig<typeof operatorsQueryOptions> = {},
) => {
  const chainId = useSSVNetworkDetails().networkId;
  return useQuery({
    ...operatorsQueryOptions(operatorsOrIds, chainId),
    ...options,
  });
};
