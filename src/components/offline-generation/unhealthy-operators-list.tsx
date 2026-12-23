import type { ComponentPropsWithRef, FC } from "react";
import { cn } from "@/lib/utils/tw";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  OperatorDetails,
  type OperatorDetailsProps,
} from "@/components/operator/operator-details";
import type { BadgeVariants } from "@/components/ui/badge";
import { Badge } from "@/components/ui/badge";
import type { EnrichedOperatorDKGHealthResponse } from "@/hooks/operator/use-operator-dkg-health";
import type { PopDkgOperatorIssue } from "@/lib/utils/keyshares";

type Props = {
  operators: OperatorDetailsProps["operator"][];
  health: EnrichedOperatorDKGHealthResponse[];
  isMultiSigFlow?: boolean;
  /** Issues found by the share-proof check, keyed by operator ID. When set, these decide the badges. */
  popIssues?: Record<number, PopDkgOperatorIssue>;
};

const popBadgeInfo = (
  issue: PopDkgOperatorIssue | undefined,
): { variant: BadgeVariants["variant"]; text: string } => {
  switch (issue) {
    case undefined:
      return { variant: "success", text: "DKG Enabled" };
    case "no-address":
      return { variant: "error", text: "No DKG Endpoint" };
    case "id-mismatch":
      return { variant: "error", text: "ID/IP Mismatch" };
    case "unhealthy":
      return { variant: "error", text: "DKG Disabled" };
    case "outdated":
    case "version-old":
      return { variant: "warning", text: "DKG Outdated" };
    case "version-missing":
      return { variant: "warning", text: "DKG Version Unknown" };
    case "version-other-release":
      return { variant: "warning", text: "DKG Version Not Supported" };
    case "version-mixed":
      return { variant: "warning", text: "DKG Version Differs" };
  }
};

const getBadgeInfo = (
  healthData: EnrichedOperatorDKGHealthResponse,
  isMultiSigFlow?: boolean,
): { variant: BadgeVariants["variant"]; text: string } => {
  if (healthData.isMismatchId) {
    return {
      variant: "error" as BadgeVariants["variant"],
      text: "ID/IP Mismatch",
    };
  }
  // `isOutdated`: ssv-api couldn't decode the node's answer, taken to mean it
  // is too old to speak the health-check protocol. TEMPORARY: a node below
  // `MIN_VERSION_FOR_ADDRESS` gets the same badge, or "DKG Version Unknown" if
  // it answered without a usable version.
  if (healthData.isOutdated || healthData.isBelowMinVersionForAddress) {
    return {
      variant: "warning" as BadgeVariants["variant"],
      text: healthData.isVersionUnknown
        ? "DKG Version Unknown"
        : "DKG Outdated",
    };
  }
  if (isMultiSigFlow) {
    if (!healthData.isEthClientConnected) {
      return {
        variant: "error" as BadgeVariants["variant"],
        text: "ETH1 Node Offline",
      };
    }
    if (healthData.isHealthy) {
      return {
        variant: "success" as BadgeVariants["variant"],
        text: "DKG Enabled",
      };
    }
    return {
      variant: "error" as BadgeVariants["variant"],
      text: "DKG Disabled",
    };
  }

  return healthData.isHealthy
    ? { variant: "success", text: "DKG Enabled" }
    : { variant: "error", text: "DKG Disabled" };
};

export const UnhealthyOperatorsList: FC<
  ComponentPropsWithRef<"div"> & Props
> = ({ className, operators, health, isMultiSigFlow, popIssues, ...props }) => {
  return (
    <div className={cn("flex flex-col gap-2", className)} {...props}>
      <Alert variant="error">
        <AlertDescription>
          DKG method is unavailable because one or more selected operators have
          an issue that prevents DKG operations.
        </AlertDescription>
      </Alert>
      <div className="grid grid-cols-2 gap-2 ">
        {operators.map((operator) => {
          const healthData = health.find(
            (h) => h.id === operator.id.toString(),
          );

          const { variant: badgeVariant, text: badgeText } = popIssues
            ? popBadgeInfo(popIssues[operator.id])
            : getBadgeInfo(
                healthData || ({} as EnrichedOperatorDKGHealthResponse),
                isMultiSigFlow,
              );

          return (
            <div
              className="flex justify-between items-center p-4 py-3 rounded-xl border border-gray-300"
              key={operator.id}
            >
              <OperatorDetails isShowExplorerLink={false} operator={operator} />
              <Badge size="sm" variant={badgeVariant}>
                {badgeText}
              </Badge>
            </div>
          );
        })}
      </div>
    </div>
  );
};
