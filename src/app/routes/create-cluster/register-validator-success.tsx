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
import { Link, Navigate, useLocation } from "react-router-dom";
import { useSearchParam } from "react-use";
import { createClusterHash } from "@/lib/utils/cluster";
import { links } from "@/config/links";
import { useSSVNetworkDetails } from "@/hooks/use-ssv-network-details";
import { useRegistrationContext } from "@/hooks/use-registration-context";
import type { ContextResult } from "@/lib/registration/context";
import {
  submissionPathFor,
  submissionScope,
  successView,
} from "@/lib/registration/submit";
import {
  submissionSession,
  todaySent,
} from "@/lib/registration/submit-session";

/** The attempt the confirmation page opened this page for, if any. */
const openedFor = (state: unknown): number | null => {
  const id = (state as { registration?: unknown } | null)?.registration;
  return typeof id === "number" && Number.isSafeInteger(id) ? id : null;
};

const SuccessPage: FC<{ context: ContextResult | null }> = ({ context }) => {
  const { address } = useAccount();
  const location = useLocation();
  const network = useSSVNetworkDetails();
  const session = useSyncExternalStore(
    submissionSession.subscribe,
    submissionSession.get,
  );
  const scope = submissionScope(network?.networkId, address);
  // what the page may say: today's page, or only what was observed for the
  // current owner, network and context
  const view = successView({
    path: submissionPathFor(network?.networkId),
    state: session,
    opened: openedFor(location.state),
    scope,
    context,
    todaySent: todaySent(scope),
  });

  const searchIds =
    useSearchParam("operatorIds")
      ?.split(",")
      .map((id) => Number(id)) ?? [];
  const observed = view.kind === "observed" ? view : null;
  const operatorIds = observed
    ? observed.attempt?.operatorIds ?? []
    : searchIds;

  const clusterHash = createClusterHash(address!, operatorIds);
  const operators = useOperators(operatorIds);

  if (observed && !observed.attempt)
    return (
      <Container variant="vertical" className="py-6">
        <Card>
          <Text variant="headline4">{observed.title}</Text>
          <div className="space-y-2" data-submission-outcome>
            {observed.view.lines.map((line) => (
              <Text variant="body-2-medium" key={line}>
                {line}
              </Text>
            ))}
          </div>
          <Button as={Link} to="/clusters" size="xl">
            My Clusters
          </Button>
        </Card>
      </Container>
    );

  if (!operatorIds.length) return <Navigate to="/clusters" />;

  return (
    <Container
      data-testid="create-cluster-register-success-page"
      variant="vertical"
      className="py-6"
    >
      <Card>
        <Text
          data-testid="create-cluster-register-success-title"
          variant="headline4"
        >
          {observed ? observed.title : "Welcome to the SSV Network!"}
        </Text>
        <Text variant="body-2-medium">
          {observed
            ? observed.lead
            : "Your new validator is managed by the following cluster:"}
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
        {observed ? (
          <div className="space-y-2" data-submission-outcome>
            {observed.view.lines.map((line) => (
              <Text variant="body-2-medium" key={line}>
                {line}
              </Text>
            ))}
            {observed.view.warning && (
              <Text variant="body-3-medium" className="text-gray-500">
                {observed.view.warning}
              </Text>
            )}
          </div>
        ) : (
          <Text variant="body-2-medium">
            Your cluster operators have been notified and will start your
            validator operation instantly.
          </Text>
        )}
        <Button
          data-testid="create-cluster-register-success-manage-cluster-btn"
          as={Link}
          to={`/clusters/${clusterHash}`}
          size="xl"
        >
          Manage Cluster
        </Button>
      </Card>
    </Container>
  );
};

/** Hoodi: the registration context the outcome is attributed to. */
const BoundSuccessPage: FC = () => (
  <SuccessPage context={useRegistrationContext().result} />
);

/** Mainnet keeps today's page unless it was opened for an observed outcome. */
export const RegisterValidatorSuccess: FC = () => {
  const network = useSSVNetworkDetails();
  return submissionPathFor(network?.networkId) === "bound" ? (
    <BoundSuccessPage />
  ) : (
    <SuccessPage context={null} />
  );
};

RegisterValidatorSuccess.displayName = "RegisterValidatorSuccess";
