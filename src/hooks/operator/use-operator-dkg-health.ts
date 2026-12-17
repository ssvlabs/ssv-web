import { checkOperatorDKGHealth } from "@/api/operator";
import type { Operator } from "@/types/api";
import { useQuery, useQueryClient, queryOptions } from "@tanstack/react-query";
import { ms } from "@/lib/utils/number";
import type { UseQueryOptions } from "@/lib/react-query";
import { getDefaultChainedQueryOptions, enabled } from "@/lib/react-query";
import { getSSVNetworkDetails } from "@/hooks/use-ssv-network-details";
import { useChainId } from "wagmi";
import { useCallback, useMemo } from "react";
import { DKG_VERSIONS, FURTHER_CHECK_FRESH_MS } from "@/lib/utils/keyshares";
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

const healthRequest = (operators: Operator[]) =>
  operators.map(({ id, dkg_address }) => ({
    id: id.toString(),
    address: dkg_address,
  }));

/** How long a health check made on demand may take before it counts as failed. */
const FRESH_HEALTH_TIMEOUT_MS = 10_000;

/** `receivedAt`: when the reply arrived, on the `performance.now()` clock. */
export type FreshOperatorsDKGHealth =
  | { ok: true; reply: unknown; receivedAt: number }
  | { ok: false };

export const getOperatorsDKGHealthQueryOptions = (
  operators: Operator[],
  {
    chainId = getSSVNetworkDetails().networkId,
    options,
  } = getDefaultChainedQueryOptions(),
) => {
  return queryOptions({
    gcTime: 0,
    // as long as a copy or Next may act on a reply
    staleTime: FURTHER_CHECK_FRESH_MS,
    queryKey: ["operators-dkg-health", operators.map(({ id }) => id), chainId],
    queryFn: async (): Promise<OperatorDKGHealthResponse[]> =>
      checkOperatorDKGHealth(healthRequest(operators)),
    enabled: operators.length > 0 && enabled(options?.enabled),
  });
};

export const useOperatorsDKGHealth = (
  operators: Operator[],
  options: UseQueryOptions = {},
) => {
  const chainId = useChainId();
  const queryClient = useQueryClient();
  const query = useQuery(
    getOperatorsDKGHealthQueryOptions(operators, {
      chainId,
      options,
    }),
  );

  const data = useMemo<EnrichedOperatorDKGHealthResponse[] | undefined>(() => {
    // the reply comes from JSON: anything but a list of objects is left to
    // `reply`
    if (
      !Array.isArray(query.data) ||
      !query.data.every((item) => typeof item === "object" && item !== null)
    ) {
      return undefined;
    }
    return query.data.map((item) =>
      withMinDkgVersionFlags(item, DKG_VERSIONS.MIN_VERSION_FOR_ADDRESS),
    ) satisfies EnrichedOperatorDKGHealthResponse[];
  }, [query.data]);

  // TEMPORARY: any operator below the minimum version blocks the DKG flows, so
  // its real endpoint is never handed out. Remove alongside the constant.
  const hasOperatorsBelowMinVersionForAddress = useMemo(
    () =>
      (data ?? []).some(
        ({ isBelowMinVersionForAddress }) => isBelowMinVersionForAddress,
      ),
    [data],
  );

  /**
   * Asks the health service again now, outside the cache, for exactly the
   * given operators (the ones a step is about to use), for a step that must
   * not rely on an earlier reply. A reply is also kept as the query's data, so
   * the page shows what was just observed; no reply in time counts as failed
   * and leaves the data as it was.
   */
  const readFresh = useCallback(
    async (shown: Operator[]): Promise<FreshOperatorsDKGHealth> => {
      if (shown.length === 0) return { ok: false };
      const { queryKey } = getOperatorsDKGHealthQueryOptions(shown, {
        chainId,
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const reply: unknown = await Promise.race([
          checkOperatorDKGHealth(healthRequest(shown)),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("timed out")),
              FRESH_HEALTH_TIMEOUT_MS,
            );
          }),
        ]);
        const receivedAt = performance.now();
        queryClient.setQueryData(
          queryKey,
          reply as OperatorDKGHealthResponse[],
        );
        return { ok: true, reply, receivedAt };
      } catch {
        return { ok: false };
      } finally {
        clearTimeout(timer);
      }
    },
    [queryClient, chainId],
  );

  return {
    ...query,
    data,
    readFresh,
    /** The reply as received, for checks that validate its shape themselves. */
    reply: query.data as unknown,
    hasOperatorsBelowMinVersionForAddress,
  };
};

// ---------------------------------------------------------------------------
// Today's health query, unchanged (mainnet's offline commands page)
// ---------------------------------------------------------------------------

const legacyOperatorsDKGHealthQueryOptions = (
  operators: Operator[],
  chainId: number,
  options: UseQueryOptions,
) =>
  queryOptions({
    gcTime: 0,
    staleTime: ms(10, "seconds"),
    queryKey: ["operators-dkg-health", operators.map(({ id }) => id), chainId],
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

export const useLegacyOperatorsDKGHealth = (
  operators: Operator[],
  options: UseQueryOptions = {},
) => {
  const chainId = useChainId();
  const query = useQuery(
    legacyOperatorsDKGHealthQueryOptions(operators, chainId, options),
  );

  const data = useMemo<EnrichedOperatorDKGHealthResponse[] | undefined>(() => {
    if (!query.data) return undefined;
    return query.data.map((item) =>
      withMinDkgVersionFlags(item, DKG_VERSIONS.MIN_VERSION_FOR_ADDRESS),
    ) satisfies EnrichedOperatorDKGHealthResponse[];
  }, [query.data]);

  // TEMPORARY: any operator below the minimum version blocks the DKG flows, so
  // its real endpoint is never handed out. Remove alongside the constant.
  const hasOperatorsBelowMinVersionForAddress = useMemo(
    () =>
      (data ?? []).some(
        ({ isBelowMinVersionForAddress }) => isBelowMinVersionForAddress,
      ),
    [data],
  );

  return { ...query, data, hasOperatorsBelowMinVersionForAddress };
};
