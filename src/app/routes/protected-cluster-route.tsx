import { Loading } from "@/components/ui/Loading";
import { useCluster } from "@/hooks/cluster/use-cluster";
import { useClusterPageParams } from "@/hooks/cluster/use-cluster-page-params";
import { isUndefined } from "lodash-es";
import type { ComponentPropsWithoutRef, FC } from "react";
import { Navigate } from "react-router-dom";
import { isFrom } from "@/lib/utils/router.ts";
import { useBulkActionContext } from "@/guard/bulk-action-guard.tsx";
import { useLocation } from "react-router-dom";
import { useRegisterValidatorContext } from "@/guard/register-validator-guard.tsx";
import { useSSVNetworkDetails } from "@/hooks/use-ssv-network-details";
import { offersResignAndReshare } from "@/lib/utils/dkg";

export const ProtectedClusterRoute: FC<ComponentPropsWithoutRef<"div">> = ({
  ...props
}) => {
  const { clusterHash } = useClusterPageParams();
  const cluster = useCluster(clusterHash ?? "");
  const { resetState } = useBulkActionContext;
  const location = useLocation();
  const currentPath = location.pathname;
  const network = useSSVNetworkDetails();
  if (isUndefined(clusterHash)) return <Navigate to="/clusters" />;
  if (cluster.isLoading) return <Loading />;
  if (cluster.isError || !cluster.data) return <Navigate to="/clusters" />;
  // also for a link or a typed address: the menu does not lead here
  if (
    // the router matches paths without regard to case
    currentPath.toLowerCase().split("/").includes("reshare") &&
    !offersResignAndReshare(network?.networkId)
  ) {
    return <Navigate to={`/clusters/${clusterHash}`} replace />;
  }
  if (isFrom("/clusters/:clusterHash") && currentPath.includes("reshare")) {
    useRegisterValidatorContext.resetState();
    resetState();
  }

  return props.children;
};

ProtectedClusterRoute.displayName = "ProtectedOperatorRoute";
