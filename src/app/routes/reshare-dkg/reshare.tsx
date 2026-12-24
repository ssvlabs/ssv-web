import { uniqBy } from "lodash-es";
import ReshareDkg from "@/app/routes/reshare-dkg/reshare-dkg.tsx";
import { UnhealthyOperatorsList } from "@/components/offline-generation/unhealthy-operators-list.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Link } from "react-router-dom";
import { useOperatorsDKGHealth } from "@/hooks/operator/use-operator-dkg-health.ts";
import { useState } from "react";
import {
  legacyPageKey,
  withdrawalErrors,
  useGetWithdrawCredentials,
} from "@/hooks/operator/useGetWithdrawCredentials";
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
  // The command includes both sets of endpoints, even when only some IDs change.
  const { operators: previous, newOperators } = context.dkgReshareState;
  const operators = uniqBy([...previous, ...newOperators], "id");
  const health = useOperatorsDKGHealth(operators);
  const credentials = useGetWithdrawCredentials(health.data);
  // One failed credentials read must not start the page again (applied while
  // rendering, so no render shows a command under another key).
  const [kept, setKept] = useState({
    key: credentials.key,
    scope: credentials.scope,
  });
  const page = legacyPageKey(kept, credentials);
  if (page !== kept) setKept(page);
  const reshareAccepted =
    health.canUseAddresses &&
    newOperators.every((op) =>
      operators.some(
        ({ id, dkg_address }) => id === op.id && dkg_address === op.dkg_address,
      ),
    ) &&
    (!isContractWallet() ||
      health.data?.every(({ isEthClientConnected }) => isEthClientConnected));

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
    <ReshareDkg key={page.key} credentials={credentials} />
  ) : (
    <Container
      data-testid="reshare-unhealthy-operators-page"
      size="lg"
      variant="vertical"
      className="py-6"
      backButtonLabel={"Pick Cluster"}
      navigateRoutePath={`/clusters/${clusterHash}/reshare/select-operators`}
    >
      <Card className="w-full">
        <Text
          data-testid="reshare-unhealthy-operators-title"
          variant="headline4"
        >
          Pick the cluster of network operators to run your validator
        </Text>
        {credentials.error === "unsupported" && !!health.data?.length && (
          <Text>{withdrawalErrors.unsupported}</Text>
        )}
        <UnhealthyOperatorsList
          isMultiSigFlow={isContractWallet()}
          operators={operators ?? []}
          health={health.data ?? []}
        />

        <Button
          data-testid="reshare-unhealthy-operators-change-btn"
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
