import type { FC } from "react";
import { useSyncExternalStore } from "react";
import { Container } from "@/components/ui/container";
import { Card } from "@/components/ui/card";
import { Text } from "@/components/ui/text";
import { useAccount } from "@/hooks/account/use-account";
import { shortenAddress } from "@/lib/utils/strings";
import { FaCircleInfo } from "react-icons/fa6";
import { useOperators } from "@/hooks/operator/use-operators";
import { OperatorAvatar } from "@/components/operator/operator-avatar";
import { Tooltip } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { Link, Navigate } from "react-router-dom";
import { useSearchParam } from "react-use";
import { createClusterHash } from "@/lib/utils/cluster";
import { links } from "@/config/links";
import { useSSVNetworkDetails } from "@/hooks/use-ssv-network-details";
import {
  outcomeView,
  submissionPathFor,
  submissionScope,
} from "@/lib/registration/submit";
import {
  latestAttempt,
  submissionSession,
} from "@/lib/registration/submit-session";

export const RegisterValidatorSuccess: FC = () => {
  const { address } = useAccount();

  const operatorIds =
    useSearchParam("operatorIds")
      ?.split(",")
      .map((id) => Number(id)) ?? [];

  const clusterHash = createClusterHash(address!, operatorIds);
  const operators = useOperators(operatorIds);

  // a registration with proofs: what was observed, and what it does not show
  const network = useSSVNetworkDetails();
  const session = useSyncExternalStore(
    submissionSession.subscribe,
    submissionSession.get,
  );
  const attempt =
    submissionPathFor(network?.networkId) === "bound"
      ? latestAttempt(session, submissionScope(network?.networkId, address))
      : null;
  const outcome = attempt?.mode === "pop" ? outcomeView(attempt) : null;

  if (!operatorIds.length) return <Navigate to="/clusters" />;

  return (
    <Container variant="vertical" className="py-6">
      <Card>
        <Text variant="headline4">Welcome to the SSV Network!</Text>
        <Text variant="body-2-medium">
          Your new validator is managed by the following cluster:
        </Text>
        <Tooltip
          asChild
          content={
            <>
              Clusters represent a unique set of operators who operate your
              validators.{" "}
              <Button
                as={Link}
                to={links.MORE_ON_CLUSTERS}
                target="_blank"
                variant="link"
              >
                Read more on clusters
              </Button>
            </>
          }
        >
          <div className="flex items-center gap-2 w-fit">
            <Text variant="body-3-bold">
              Validator Cluster {shortenAddress(clusterHash)}
            </Text>
            <FaCircleInfo className="size-3 text-gray-500" />
          </div>
        </Tooltip>

        <div className="flex flex-wrap gap-6">
          {operators.data?.map((operator) => (
            <div className="flex flex-col gap-2" key={operator.id}>
              <OperatorAvatar
                src={operator.logo}
                className="rounded-full size-14"
              />
              <div>
                <Text variant="overline">{operator.name}</Text>
                <Text variant="overline">ID: {operator.id}</Text>
              </div>
            </div>
          ))}
        </div>
        {outcome ? (
          <div className="space-y-2" data-submission-outcome>
            {outcome.lines.map((line) => (
              <Text variant="body-2-medium" key={line}>
                {line}
              </Text>
            ))}
            {outcome.warning && (
              <Text variant="body-3-medium" className="text-gray-500">
                {outcome.warning}
              </Text>
            )}
          </div>
        ) : (
          <Text variant="body-2-medium">
            Your cluster operators have been notified and will start your
            validator operation instantly.
          </Text>
        )}
        <Button as={Link} to={`/clusters/${clusterHash}`} size="xl">
          Manage Cluster
        </Button>
      </Card>
    </Container>
  );
};

RegisterValidatorSuccess.displayName = "RegisterValidatorSuccess";
