import { ClusterHeader } from "@/components/cluster/cluster-header";
import { ClusterValidatorsList } from "@/components/cluster/cluster-validators-list";
import { EstimatedOperationalRunway } from "@/components/cluster/estimated-operational-runway";
import { ValidatorsActionsMenu } from "@/components/cluster/validators-actions-menu";
import { OperatorStatCard } from "@/components/operator/operator-stat-card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Container } from "@/components/ui/container";
import { Divider } from "@/components/ui/divider";
import { Skeleton } from "@/components/ui/skeleton";
import { Spacer } from "@/components/ui/spacer";
import { Text } from "@/components/ui/text";
import { Tooltip } from "@/components/ui/tooltip";
import { useCluster } from "@/hooks/cluster/use-cluster";
import { useClusterBalance } from "@/hooks/cluster/use-cluster-balance";
import { useClusterPageParams } from "@/hooks/cluster/use-cluster-page-params";
import { useIsClusterLiquidated } from "@/hooks/cluster/use-is-cluster-liquidated";
import { useOperatorsUsability } from "@/hooks/keyshares/use-operators-usability";
import { getOperatorIds } from "@/lib/utils/operator";
import { PlusIcon } from "lucide-react";
import type { FC } from "react";
import { Link, useLocation } from "react-router-dom";
import { useAccount } from "@/hooks/account/use-account";
import { BalanceDisplay } from "@/components/ui/balance-display";
import { SwitchToEthMenuOptionTooltip } from "@/components/cluster/switch-to-eth-menu-option-tooltip";

export const Cluster: FC = () => {
  const account = useAccount();
  const { clusterHash } = useClusterPageParams();
  const location = useLocation();
  const from = `${location.pathname}${location.search}${location.hash}`;

  const cluster = useCluster(clusterHash!);
  const isLiquidated = useIsClusterLiquidated(clusterHash!, { watch: true });
  const balance = useClusterBalance(clusterHash!, { watch: true });

  const isMigrated = cluster.data?.migrated;
  const hasNoValidators = cluster.data?.validatorCount === 0;

  const operatorsUsability = useOperatorsUsability({
    account: account.address!,
    operatorIds: getOperatorIds(cluster.data?.operators ?? []),
  });

  const getTooltipContent = () => {
    if (isLiquidated.data)
      return "You cannot perform this operation when your cluster is liquidated. Please reactivate to proceed.";
    if (operatorsUsability.isError)
      return "Unable to fetch all operators. Adding validators is currently blocked due to unknown operator status. Please refresh the page and try again.";
    if (operatorsUsability.data?.hasDeletedOperators)
      return "One of your chosen operators has been removed by its owner. To onboard validators, you'll need to select a new cluster.";
    if (operatorsUsability.data?.hasPermissionedOperators)
      return "One of your chosen operators has shifted to a permissioned status. To onboard validators, you'll need to select a new cluster.";
    if (operatorsUsability.data?.hasExceededValidatorsLimit)
      return "One of your operators has reached their maximum number of validators";
    if (!isMigrated) return "Switch to ETH to enable this option";
  };

  return (
    <>
      <ClusterHeader
        backRoutePath="/clusters"
        backButtonLabel="Cluster Details"
      />
      <Container
        data-testid="dashboard-cluster-page"
        variant="vertical"
        size="xl"
        className="min-h-full py-6"
      >
        <div
          data-testid="dashboard-cluster-operators-stats"
          className="grid grid-cols-4 gap-6 w-full"
        >
          {cluster.data?.operators.map((operator) => (
            <OperatorStatCard
              isClusterMigrated={isMigrated}
              key={operator.id}
              className="w-full"
              operatorId={operator.id}
            />
          ))}
        </div>
        <div className="flex flex-1 items-start gap-6 w-full">
          <Card
            data-testid="dashboard-cluster-balance-card"
            className="flex-[1]"
          >
            <div className="flex flex-col gap-2 ">
              <div className="flex gap-2 items-center">
                <Text
                  data-testid="dashboard-cluster-balance-label"
                  variant="headline4"
                  className="text-gray-500"
                >
                  Balance
                </Text>
                {isLiquidated.data && (
                  <Badge
                    data-testid="dashboard-cluster-liquidated-badge"
                    variant="error"
                  >
                    Liquidated
                  </Badge>
                )}
              </div>
              {balance.isLoading ? (
                <Skeleton className="h-10 w-24 my-1" />
              ) : (
                <BalanceDisplay
                  data-testid="dashboard-cluster-balance-display"
                  amount={balance.data}
                  token={balance.token}
                />
              )}
            </div>
            {Boolean(cluster.data?.validatorCount) && (
              <>
                <Divider />
                {balance.isLoading ? (
                  <div className="space-y-1">
                    <Skeleton className="h-6 w-[208px] " />
                    <Skeleton className="h-7 w-24 " />
                  </div>
                ) : (
                  <EstimatedOperationalRunway />
                )}
                <Divider />
              </>
            )}

            {isLiquidated.data ? (
              isMigrated ? (
                <Button
                  data-testid="dashboard-cluster-reactivate-btn"
                  as={Link}
                  to="reactivate-balance"
                  size="xl"
                >
                  Reactivate Cluster
                </Button>
              ) : (
                <Button
                  data-testid="dashboard-cluster-switch-to-eth-btn-liquidated"
                  as={Link}
                  to={`/switch-wizard/${clusterHash}`}
                  state={{ from }}
                  size="xl"
                  disabled={hasNoValidators}
                >
                  Switch to ETH
                </Button>
              )
            ) : (
              <div className="flex flex-col gap-6">
                <div className="flex gap-6 [&>*]:flex-1">
                  <SwitchToEthMenuOptionTooltip asChild enabled={!isMigrated}>
                    <Button
                      data-testid="dashboard-cluster-deposit-btn"
                      as={Link}
                      to="deposit"
                      size="xl"
                      disabled={!isMigrated}
                    >
                      Deposit
                    </Button>
                  </SwitchToEthMenuOptionTooltip>
                  <Button
                    data-testid="dashboard-cluster-withdraw-btn"
                    as={Link}
                    to="withdraw"
                    size="xl"
                    variant="secondary"
                  >
                    Withdraw
                  </Button>
                </div>
                {!isMigrated && (
                  <Button
                    data-testid="dashboard-cluster-switch-to-eth-btn-live"
                    as={Link}
                    to={`/switch-wizard/${clusterHash}`}
                    state={{ from }}
                    size="xl"
                    variant="default"
                    disabled={hasNoValidators}
                  >
                    Switch to ETH
                  </Button>
                )}
              </div>
            )}
          </Card>
          <Card
            data-testid="dashboard-cluster-validators-card"
            className="flex-[2] h-full"
          >
            <div className="flex w-full gap-2 justify-between">
              <Text
                data-testid="dashboard-cluster-validators-label"
                variant="headline4"
                className="text-gray-500"
              >
                Validators
              </Text>
              <Badge
                data-testid="dashboard-cluster-validators-count"
                size="sm"
                variant="primary"
                className="h-fit"
              >
                {cluster.data?.validatorCount}
              </Badge>
              <Spacer />
              <ValidatorsActionsMenu
                isLiquidated={Boolean(isLiquidated.data)}
                isMigrated={isMigrated}
              />
              <Tooltip content={getTooltipContent()}>
                <Button
                  data-testid="dashboard-cluster-add-validator-btn"
                  disabled={
                    operatorsUsability.isError ||
                    operatorsUsability.data?.hasExceededValidatorsLimit ||
                    operatorsUsability.data?.hasPermissionedOperators ||
                    operatorsUsability.data?.hasDeletedOperators ||
                    isLiquidated.data ||
                    !isMigrated
                  }
                  isLoading={
                    operatorsUsability.isLoading || isLiquidated.isLoading
                  }
                  as={Link}
                  to={`/join/validator/${clusterHash}/distribution-method`}
                >
                  <Text>Add Validator</Text>
                  <PlusIcon className="size-4" />
                </Button>
              </Tooltip>
            </div>

            <ClusterValidatorsList className="min-h-96" />
          </Card>
        </div>
      </Container>
    </>
  );
};

Cluster.displayName = "Cluster";
