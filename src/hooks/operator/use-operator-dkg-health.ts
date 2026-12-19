import { checkOperatorDKGHealth } from "@/api/operator";
import type { Operator } from "@/types/api";
import { useQuery, queryOptions } from "@tanstack/react-query";
import { ms } from "@/lib/utils/number";
import type { UseQueryOptions } from "@/lib/react-query";
import { getDefaultChainedQueryOptions, enabled } from "@/lib/react-query";
import { getSSVNetworkDetails } from "@/hooks/use-ssv-network-details";
import { useChainId } from "wagmi";
import { useMemo } from "react";
import { DKG_VERSIONS } from "@/lib/utils/keyshares";
import { withMinDkgVersionFlags } from "@/lib/utils/version";

export type OperatorDKGHealthResponse = {
  id: string;
  isHealthy: boolean;
  isMultiSig: boolean;
  isOutdated: boolean;
  isEthClientConnected: boolean;
  isMismatchId: boolean;
  /**
   * Version the DKG node reported; `null` when it didn't answer or its answer
   * couldn't be decoded. Once ssv-api validates versions, also `null` for a
   * malformed one.
   */
  version?: string | null;
};

// The flags are required so that a result that skipped
// `withMinDkgVersionFlags` doesn't type-check.
export type EnrichedOperatorDKGHealthResponse = OperatorDKGHealthResponse & {
  /**
   * TEMPORARY: the node is outdated, below
   * `DKG_VERSIONS.MIN_VERSION_FOR_ADDRESS`, or answered without a usable
   * version (see `withMinDkgVersionFlags`). Its `dkg_address` must be treated
   * as unusable so it never reaches the user or a ceremony command.
   */
  isBelowMinVersionForAddress: boolean;
  /** TEMPORARY: see `withMinDkgVersionFlags`. */
  isVersionUnknown: boolean;
};

export const getOperatorsDKGHealthQueryOptions = (
  operators: Operator[],
  {
    chainId = getSSVNetworkDetails().networkId,
    options,
  } = getDefaultChainedQueryOptions(),
) => {
  return queryOptions({
    gcTime: 0,
    staleTime: ms(10, "seconds"),
    queryKey: [
      "operators-dkg-health",
      operators.map(({ id, dkg_address }) => [id, dkg_address]),
      chainId,
    ],
    queryFn: async (): Promise<OperatorDKGHealthResponse[]> => {
      const payload = operators.map(({ id, dkg_address }) => {
        return {
          id: id.toString(),
          address: dkg_address,
        };
      });
      return checkOperatorDKGHealth(payload);
    },
    enabled: operators.length > 0 && enabled(options?.enabled),
  });
};

export const useOperatorsDKGHealth = (
  operators: Operator[],
  options: UseQueryOptions = {},
) => {
  const chainId = useChainId();
  const query = useQuery(
    getOperatorsDKGHealthQueryOptions(operators, {
      chainId,
      options,
    }),
  );

  const data = useMemo<EnrichedOperatorDKGHealthResponse[] | undefined>(() => {
    if (!query.data) return undefined;
    return query.data.map((item) =>
      withMinDkgVersionFlags(item, DKG_VERSIONS.MIN_VERSION_FOR_ADDRESS),
    ) satisfies EnrichedOperatorDKGHealthResponse[];
  }, [query.data]);

  // Only release endpoints when every requested ID has a usable response.
  const canUseAddresses =
    query.isSuccess &&
    operators.length > 0 &&
    data?.length === operators.length &&
    operators.every(
      ({ id, dkg_address }) =>
        Boolean(dkg_address) &&
        data.some(
          (item) =>
            item.id === String(id) &&
            item.isHealthy &&
            !item.isMismatchId &&
            !item.isBelowMinVersionForAddress,
        ),
    );

  return { ...query, data, canUseAddresses };
};
