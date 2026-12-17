import ReshareDkg from "@/app/routes/reshare-dkg/reshare-dkg.tsx";
import { UnhealthyOperatorsList } from "@/components/offline-generation/unhealthy-operators-list.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Link } from "react-router-dom";
import { useLegacyOperatorsDKGHealth } from "@/hooks/operator/use-operator-dkg-health.ts";
import { Container } from "@/components/ui/container";
import { Card } from "@/components/ui/card";
import { Text } from "@/components/ui/text.tsx";
import { useBulkActionContext } from "@/guard/bulk-action-guard.tsx";
import { SsvLoader } from "@/components/ui/ssv-loader.tsx";
import { motion } from "framer-motion";
import { cn } from "@/lib/utils/tw.ts";
import { isContractWallet } from "@/hooks/account/use-account.ts";
import { useClusterPageParams } from "@/hooks/cluster/use-cluster-page-params.ts";
import { useRegistrationContext } from "@/hooks/use-registration-context";
import { ceremonyKindFor } from "@/lib/utils/dkg.ts";
import ProofReshare from "@/app/routes/reshare-dkg/proof-reshare.tsx";
import { useSSVNetworkDetails } from "@/hooks/use-ssv-network-details";
import { usesUnboundPath } from "@/lib/registration/generate";

/** Today's resign and reshare (mainnet, and Hoodi before share proofs). */
const LegacyReshare = () => {
  const context = useBulkActionContext();
  const operators = context.dkgReshareState.newOperators.length
    ? context.dkgReshareState.newOperators
    : context.dkgReshareState.operators;
  const health = useLegacyOperatorsDKGHealth(operators);
  const operatorsHealthy = isContractWallet()
    ? health.data?.every(
        ({ isHealthy, isEthClientConnected, isOutdated, isMismatchId }) =>
          isHealthy && isEthClientConnected && !isOutdated && !isMismatchId,
      )
    : health.data?.every(
        ({ isHealthy, isMismatchId, isOutdated }) =>
          isHealthy && !isMismatchId && !isOutdated,
      );

  // TEMPORARY: a reshare embeds every operator's DKG endpoint in the ceremony
  // command, so block the flow while any node is below the minimum version.
  const reshareAccepted =
    operatorsHealthy && !health.hasOperatorsBelowMinVersionForAddress;
  const { clusterHash } = useClusterPageParams();

  if (health.isLoading) {
    return (
      <motion.div
        className={cn(
          "fixed flex-col gap-1 bg-gray-50 inset-0 flex h-screen items-center justify-center",
        )}
        key="loading"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
      >
        <SsvLoader className={"size-[160px]"} />
      </motion.div>
    );
  }

  return reshareAccepted ? (
    <ReshareDkg />
  ) : (
    <Container
      size="lg"
      variant="vertical"
      className="py-6"
      backButtonLabel={"Pick Cluster"}
      navigateRoutePath={`/clusters/${clusterHash}/reshare/select-operators`}
    >
      <Card className="w-full">
        <Text variant="headline4">
          Pick the cluster of network operators to run your validator
        </Text>
        <UnhealthyOperatorsList
          isMultiSigFlow={isContractWallet()}
          operators={operators ?? []}
          health={health.data ?? []}
        />

        <Button
          as={Link}
          to="../select-operators?has_dkg_address=true"
          size="xl"
          className="w-full"
        >
          Change Operators
        </Button>
      </Card>
    </Container>
  );
};

/**
 * Resign and reshare on Hoodi follow the registration context: today's flow
 * before the pause; with share proofs once a deployment requires them, paused
 * around the switch, and not offered while the network, wallet or registry
 * cannot be confirmed.
 */
const ContextReshare = () => {
  const registration = useRegistrationContext();
  const kind = ceremonyKindFor(registration.result);
  if (kind === "legacy") return <LegacyReshare />;
  return <ProofReshare registration={registration} />;
};

/** Mainnet keeps today's flow whatever the registration context says. */
const Reshare = () => {
  const network = useSSVNetworkDetails();
  return usesUnboundPath(network?.networkId) ? (
    <LegacyReshare />
  ) : (
    <ContextReshare />
  );
};

export default Reshare;
