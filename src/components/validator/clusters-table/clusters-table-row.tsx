import { OperatorAvatar } from "@/components/operator/operator-avatar";
import { OperatorDetails } from "@/components/operator/operator-details";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { TableCell, TableRow } from "@/components/ui/table";
import { Span } from "@/components/ui/text";
import { Tooltip } from "@/components/ui/tooltip";
import { useCluster } from "@/hooks/cluster/use-cluster";
import { useClusterBalance } from "@/hooks/cluster/use-cluster-balance";
import { useClusterRunway } from "@/hooks/cluster/use-cluster-runway";
import { useOptimisticOrProvidedOperator } from "@/hooks/operator/use-optimistic-operator";
import {
  formatEffectiveBalance,
  formatETH,
  formatSSV,
} from "@/lib/utils/number";
import { shortenClusterId } from "@/lib/utils/strings";
import { cn } from "@/lib/utils/tw";
import type { Cluster } from "@/types/api";
import { merge } from "lodash-es";
import type { ComponentPropsWithoutRef, FC } from "react";
import { Link, useLocation } from "react-router-dom";

const UNAVAILABLE_MESSAGE =
  "Couldn't read this value from the network. It will appear once the connection recovers.";

export type ClustersTableRowProps = {
  cluster: Cluster;
  rowIndex?: number;
};

type FCProps = FC<
  Omit<ComponentPropsWithoutRef<typeof TableRow>, keyof ClustersTableRowProps> &
    ClustersTableRowProps
>;

export const ClustersTableRow: FCProps = ({
  cluster,
  rowIndex,
  className,
  ...props
}) => {
  const location = useLocation();
  const from = `${location.pathname}${location.search}${location.hash}`;

  const { data: apiCluster } = useCluster(cluster.clusterId);
  const balance = useClusterBalance(cluster.clusterId);
  const runway = useClusterRunway(cluster.clusterId);
  const isLiquidated = apiCluster?.isLiquidated;
  // The runway is computed from defaulted inputs until its reads resolve, so
  // don't show it (or the low-runway warning) before then. Liquidated rows
  // keep today's behaviour.
  const isRunwayUnavailable = !isLiquidated && runway.isUnavailable;
  const isLoadingRunway =
    !isLiquidated && !runway.isUnavailable && runway.isPending;
  const isRunwayReady =
    isLiquidated ||
    (!runway.isUnavailable && !runway.isPending && !runway.isIdle);
  const isAtRisk = isRunwayReady && runway.data?.isAtRisk;

  const resolvedCluster = merge({}, cluster, apiCluster);

  const effectiveBalance = Math.max(
    Number(resolvedCluster.effectiveBalance),
    resolvedCluster.validatorCount * 32,
  );

  const isMigrated = resolvedCluster.migrated;
  const isSsvCluster = !isMigrated;
  return (
    <TableRow
      key={cluster.id}
      data-testid="dashboard-clusters-table-row"
      data-testid-index={rowIndex}
      data-testid-entity={cluster.clusterId}
      className={cn("cursor-pointer", className, {
        "bg-warning-200": isAtRisk,
        "bg-error-50": isLiquidated,
      })}
      {...props}
    >
      <TableCell data-testid="dashboard-clusters-table-row-name">
        <div className="max-w-[88px] truncate">
          {resolvedCluster.name || shortenClusterId(cluster.clusterId)}
        </div>
      </TableCell>
      <TableCell data-testid="dashboard-clusters-table-row-operators">
        <div className="flex gap-[2px]">
          {cluster.operators.map((o) => {
            const Cmp: FC = () => {
              const operator = useOptimisticOrProvidedOperator(o);
              return (
                <Tooltip
                  asChild
                  content={
                    <OperatorDetails
                      isShowExplorerLink={false}
                      operator={operator}
                    />
                  }
                >
                  <OperatorAvatar
                    src={operator.logo}
                    isPrivate={operator.is_private}
                    size="xs"
                    variant="square"
                    className={cn(
                      "bg-white border border-gray-300 rounded-[7px] overflow-hidden",
                      {
                        "border-red-400 [&_img]:opacity-40 [&_svg]:opacity-40":
                          operator.is_deleted,
                      },
                    )}
                  />
                </Tooltip>
              );
            };

            return <Cmp key={o.id} />;
          })}
        </div>
      </TableCell>
      <TableCell data-testid="dashboard-clusters-table-row-validators-count">
        {resolvedCluster.validatorCount}
      </TableCell>
      <TableCell data-testid="dashboard-clusters-table-row-effective-balance">
        <div className="flex items-center gap-1 text-gray-800 font-medium">
          <img src="/images/networks/dark.svg" className="size-5" />{" "}
          {formatEffectiveBalance(BigInt(effectiveBalance))}
        </div>
      </TableCell>
      <TableCell data-testid="dashboard-clusters-table-row-balance">
        {isSsvCluster ? (
          <div className="flex items-center gap-1 text-gray-800 font-medium">
            <img src="/images/ssvIcons/icon.svg" className="size-5" />{" "}
            {formatSSV(balance.data)}
          </div>
        ) : (
          <div className="flex items-center gap-1 text-gray-800 font-medium">
            <img src="/images/networks/dark.svg" className="size-5" />{" "}
            {formatETH(balance.data)}
          </div>
        )}
      </TableCell>
      <TableCell data-testid="dashboard-clusters-table-row-runway">
        {isRunwayUnavailable ? (
          <Tooltip asChild content={UNAVAILABLE_MESSAGE}>
            <Span
              data-testid="dashboard-clusters-table-row-runway-unavailable"
              className="text-error-500"
            >
              Unavailable
            </Span>
          </Tooltip>
        ) : isLoadingRunway ? (
          <Skeleton
            data-testid="dashboard-clusters-table-row-runway-loading"
            className="h-5 w-14"
          />
        ) : isRunwayReady && resolvedCluster.validatorCount > 0 ? (
          runway.data?.runwayDisplay
        ) : (
          "-"
        )}
      </TableCell>
      <TableCell
        data-testid="dashboard-clusters-table-row-status"
        className="whitespace-nowrap"
      >
        {isLiquidated ? (
          <Badge
            data-testid="dashboard-clusters-table-row-liquidated-badge"
            size="sm"
            variant="error"
          >
            Liquidated
          </Badge>
        ) : !isRunwayReady ? null : (
          <>
            {isAtRisk && (
              <Badge
                data-testid="dashboard-clusters-table-row-low-runway-badge"
                size="sm"
                variant="warning"
              >
                Low runway
              </Badge>
            )}
          </>
        )}
      </TableCell>
      <TableCell>
        {isSsvCluster && (
          <Button
            data-testid="dashboard-clusters-table-row-switch-to-eth-btn"
            as={Link}
            to={`/switch-wizard/${cluster.clusterId}`}
            state={{ from }}
            onClick={(ev) => {
              ev.stopPropagation();
            }}
            variant="outline"
            colorScheme="primary"
            className="px-5"
            size="sm"
            disabled={resolvedCluster.validatorCount === 0}
          >
            <Span variant="body-3-semibold" className="text-primary-500">
              Switch to ETH
            </Span>
          </Button>
        )}
      </TableCell>
    </TableRow>
  );
};

ClustersTableRow.displayName = "ClustersTableRow";
