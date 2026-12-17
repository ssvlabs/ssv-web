import type { FC } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Container } from "@/components/ui/container";
import { Card } from "@/components/ui/card";
import { Text } from "@/components/ui/text";
import { SelectionCard } from "@/components/ui/selection-card";
import Cmd from "@/assets/images/cmd.svg?react";
import Dkg from "@/assets/images/dkg.svg?react";
import { useSelectedOperatorIds } from "@/guard/register-validator-guard";
import {
  useLegacyOperatorsDKGHealth,
  useOperatorsDKGHealth,
} from "@/hooks/operator/use-operator-dkg-health";
import { useOperators } from "@/hooks/operator/use-operators";
import { UnhealthyOperatorsList } from "@/components/offline-generation/unhealthy-operators-list";
import { Button } from "@/components/ui/button";
import { Link } from "react-router-dom";
import {
  DockerInstructions,
  LegacyDockerInstructions,
} from "@/components/offline-generation/docker-instructions";
import {
  LegacySSVKeysInstructions,
  SSVKeysInstructions,
} from "@/components/offline-generation/ssv-keys-instructions";
import { useSearchParams } from "react-router-dom";
import { useClusterPageParams } from "@/hooks/cluster/use-cluster-page-params";
import { NavigateBackBtn } from "@/components/ui/navigate-back-btn";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { useRegistrationContext } from "@/hooks/use-registration-context";
import { readRegistrationAccount } from "@/lib/registration/context-account";
import type {
  OfflineCommandTarget,
  OfflineCommandTargetResult,
  OfflineCopyRequest,
  OfflineHealthRead,
  OfflinePageView,
} from "@/lib/utils/keyshares";
import {
  checkPopDkgOperators,
  createOfflineCopier,
  initialOfflineCopyState,
  resolveOfflineCommandTarget,
} from "@/lib/utils/keyshares";
import type { Operator } from "@/types/api";
import { useSSVNetworkDetails } from "@/hooks/use-ssv-network-details";
import { usesUnboundPath } from "@/lib/registration/generate";

export type OfflineCommandState = {
  resolved: OfflineCommandTargetResult;
  /**
   * The kind of command the context calls for, known before the account is
   * read (null when the context gives no command).
   */
  kind: OfflineCommandTarget["kind"] | null;
  /** Key of the command whose copy still counts, if any. */
  copiedKey: string | null;
  /** Why the last copy or Next click did nothing, in the owner's words. */
  notice: string | null;
  /**
   * The clipboard holds a command that must not be run (the browser wrote
   * it after its checks no longer held and did not let the page remove it).
   */
  stale: string | null;
  /** A proof ceremony command waiting for its operators' health. */
  health: OfflinePageView["health"];
  /**
   * Copies the shown command. The copy counts only if the account, the shown
   * command and, for a proof ceremony, a fresh health reply are all still
   * current when the browser's write has taken effect.
   */
  copy: (request: OfflineCopyRequest) => Promise<void>;
  /**
   * Next on a proof command: the same fresh checks as a copy, made at the
   * click; `go` is called only for the command shown and copied, with every
   * check current at that moment.
   */
  next: (request: OfflineCopyRequest, go: () => void) => Promise<void>;
  /**
   * The page says which command it shows now (its `offlineCommandKey`, null
   * for none), so that a copy or Next whose checks are still out can tell.
   */
  show: (key: string | null) => void;
  retry: () => void;
  /** Removes the stale command from the clipboard, in the owner's click. */
  removeStale: () => void;
  /** Asks the health service again for a command waiting on it. */
  retryHealth: (operators: Operator[]) => Promise<void>;
};

/**
 * The registration context the offline commands are made for, with an
 * account read for exactly that context: read when the context is new and
 * again when the owner comes back to the page. Copy and Next go through the
 * copier, which reads the account (and a proof ceremony's operators' health)
 * again at the click and judges a copy when the browser's write has taken
 * effect.
 */
const useOfflineCommand = ({
  operators,
  readHealth,
}: {
  /** The operators the page shows. */
  operators: Operator[];
  /** A fresh health read for exactly these operators. */
  readHealth: (operators: Operator[]) => Promise<OfflineHealthRead>;
}): OfflineCommandState => {
  const registration = useRegistrationContext();
  const { requestAccount } = registration;
  const contextKey = registration.result.ok
    ? registration.result.context.key
    : null;

  useEffect(() => {
    if (contextKey) void requestAccount();
  }, [contextKey, requestAccount]);
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== "hidden") void requestAccount();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [requestAccount]);

  const resolved = resolveOfflineCommandTarget({
    result: registration.result,
    account: registration.account,
  });

  // what the copier reads when a click's checks are in or its write has
  // taken effect: the page as it is then
  const resultRef = useRef(registration.result);
  resultRef.current = registration.result;
  const readHealthRef = useRef(readHealth);
  readHealthRef.current = readHealth;
  const requestAccountRef = useRef(requestAccount);
  requestAccountRef.current = requestAccount;
  const [, setCopyState] = useState(initialOfflineCopyState);
  const [copier] = useState(() =>
    createOfflineCopier({
      registration: () => resultRef.current,
      readAccount: readRegistrationAccount,
      readHealth: (shown) => readHealthRef.current(shown),
      browser: () => globalThis,
      refreshAccount: () => void requestAccountRef.current(),
      changed: setCopyState,
    }),
  );
  const view = copier.view(operators);
  const retry = useCallback(() => void requestAccount(), [requestAccount]);

  const result = registration.result;
  const kind: OfflineCommandState["kind"] =
    !result.ok || result.context.mode === "hold"
      ? null
      : result.context.mode === "pop" && result.context.deployment !== "mainnet"
        ? "pop"
        : "legacy";

  return {
    resolved,
    kind,
    copiedKey: view.copiedKey,
    notice: view.notice,
    stale: view.stale,
    health: view.health,
    copy: copier.copy,
    next: copier.next,
    show: copier.show,
    retry,
    removeStale: copier.removeStale,
    retryHealth: copier.retryHealth,
  };
};

/** Why there is no command now, in the owner's terms. */
export const OfflineCommandNotice: FC<{ state: OfflineCommandState }> = ({
  state,
}) => {
  const { resolved } = state;
  if (resolved.ok) return null;
  if (resolved.reason === "hold") {
    return (
      <Alert variant="warning">
        <AlertDescription>
          Hoodi registrations are paused while the network switches to share
          proofs. The commands will be available again after the switch.
        </AlertDescription>
      </Alert>
    );
  }
  if (resolved.reason === "nonce-loading") {
    return <Text variant="body-2-medium">Loading your account nonce…</Text>;
  }
  if (
    resolved.reason === "nonce-unavailable" ||
    resolved.reason === "nonce-invalid"
  ) {
    return (
      <Alert variant="error">
        <AlertDescription className="flex items-center justify-between gap-4">
          We could not read your account nonce, which the command needs.
          <Button size="sm" variant="secondary" onClick={state.retry}>
            Retry
          </Button>
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <Alert variant="error">
      <AlertDescription>
        Connect your wallet to the network of this app to get the command.
      </AlertDescription>
    </Alert>
  );
};

/** The offline commands for the registration context (Hoodi). */
const ContextDistributeOffline: FC = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const inCluster = Boolean(useClusterPageParams().clusterHash);

  const selectedOption = searchParams.get("option") as
    | "existing"
    | "new"
    | null;

  const setSelectedOption = (option: "existing" | "new" | null) => {
    if (option) {
      setSearchParams({ option });
    } else {
      searchParams.delete("option");
      setSearchParams(searchParams);
    }
  };

  const isNew = selectedOption === "new";

  const selectedOperators = useSelectedOperatorIds();
  const operators = useOperators(selectedOperators);
  const shownOperators = operators.data ?? [];
  const health = useOperatorsDKGHealth(shownOperators, {
    enabled: isNew,
  });

  // The health reply above may be old by the time the owner copies the proof
  // ceremony command or goes on with Next. Both therefore ask the health
  // service again for exactly the operators in the command, once the click's
  // account read is in, and act only when that reply is healthy for all of
  // them and still current when the clipboard write has taken effect or the
  // page moves on. When the service gives no reply, or the reply is no longer
  // current by then, the command waits behind a notice with Retry (the form
  // keeps what was entered).
  const offline = useOfflineCommand({
    operators: shownOperators,
    readHealth: health.readFresh,
  });
  const isPop = offline.kind === "pop";
  const hasOutdatedOperator = health.data?.some(({ isOutdated }) => isOutdated);
  const isAllOperatorsAreOutdated =
    health.data?.every(({ isOutdated }) => isOutdated) || false;
  const hasUnhealthyOperators = health.data?.some(
    ({ isHealthy, isMismatchId }) => !isHealthy || isMismatchId,
  );
  // TEMPORARY: the DKG ceremony command embeds each operator's endpoint, so an
  // operator below the minimum version counts as an issue and blocks the flow.
  // Outdated nodes count as below it, so until the gate is removed a set where
  // every node is outdated is blocked rather than given the old-client command.
  const hasIssuedOperator =
    (hasOutdatedOperator
      ? hasUnhealthyOperators || !isAllOperatorsAreOutdated
      : hasUnhealthyOperators) || health.hasOperatorsBelowMinVersionForAddress;
  // a reply that is not a list of objects cannot be checked
  const healthUnreadable = health.isSuccess && health.data === undefined;

  // A proof ceremony needs every operator on exactly the pre-release, and a
  // complete health reply for the selection.
  const popCheck = isPop
    ? checkPopDkgOperators(
        operators.data ?? [],
        health.isSuccess ? health.reply : undefined,
      )
    : null;
  const popChecking =
    isPop && (operators.isLoading || health.isLoading || health.isFetching);

  const held = offline.health;

  // While the account is read again, the instructions stay on the page (with
  // what the owner entered) and only the command waits for the read.
  const dkgTarget = offline.resolved.ok ? offline.resolved.target : null;
  const dkgPending = <OfflineCommandNotice state={offline} />;
  const renderDkg = () => {
    if (offline.kind === null) return dkgPending;
    if (!isPop) {
      if (healthUnreadable) {
        return (
          <Alert variant="error">
            <AlertDescription>
              We could not check the selected operators&apos; DKG nodes. Try
              again in a moment.
            </AlertDescription>
          </Alert>
        );
      }
      if (hasIssuedOperator) {
        return (
          <>
            <UnhealthyOperatorsList
              operators={operators.data ?? []}
              health={health.data ?? []}
            />
            {!inCluster && (
              <Button
                as={Link}
                to="../select-operators?has_dkg_address=true"
                size="xl"
                className="w-full"
              >
                Change Operators
              </Button>
            )}
          </>
        );
      }
      if (!health.isSuccess) return null;
      return (
        <DockerInstructions
          isOutdatedOperators={isAllOperatorsAreOutdated}
          operators={operators.data ?? []}
          offline={offline}
          target={dkgTarget}
          pending={dkgPending}
        />
      );
    }
    if (popChecking) {
      return (
        <Text variant="body-2-medium">
          Checking the selected operators&apos; DKG nodes…
        </Text>
      );
    }
    if (popCheck && !popCheck.ok) {
      if (popCheck.reason !== "operator-issue") {
        return (
          <Alert variant="error">
            <AlertDescription className="flex items-center justify-between gap-4">
              We could not check the selected operators&apos; DKG nodes. Try
              again in a moment.
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void health.refetch()}
              >
                Retry
              </Button>
            </AlertDescription>
          </Alert>
        );
      }
      return (
        <>
          <UnhealthyOperatorsList
            operators={operators.data ?? []}
            health={health.data ?? []}
            popIssues={popCheck.issues}
          />
          {!inCluster && (
            <Button
              as={Link}
              to="../select-operators?has_dkg_address=true"
              size="xl"
              className="w-full"
            >
              Change Operators
            </Button>
          )}
        </>
      );
    }
    return (
      <DockerInstructions
        isOutdatedOperators={false}
        operators={shownOperators}
        offline={offline}
        target={held ? null : dkgTarget}
        pending={
          !held ? (
            dkgPending
          ) : held.checking ? (
            <Text variant="body-2-medium">
              Checking the selected operators&apos; DKG nodes…
            </Text>
          ) : held.text ? (
            <Alert variant="error">
              <AlertDescription className="flex items-center justify-between gap-4">
                {held.text}
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void offline.retryHealth(shownOperators)}
                >
                  Retry
                </Button>
              </AlertDescription>
            </Alert>
          ) : null
        }
      />
    );
  };

  return (
    <Container size="lg" variant="vertical" className="py-6">
      <NavigateBackBtn by="path" to="../distribution-method" />
      <Card className="w-full">
        <Text variant="headline4">
          How do you want to generate your keyshares?
        </Text>
        <div className="flex gap-6">
          <SelectionCard
            icon={<Cmd />}
            title="Command Line Interface"
            description="Generate from Existing Key"
            selected={selectedOption === "existing"}
            onClick={() => setSelectedOption("existing")}
          />
          <SelectionCard
            icon={<Dkg />}
            title="DKG"
            description="Generate from New Key"
            selected={selectedOption === "new"}
            onClick={() => setSelectedOption("new")}
            isLoading={health.isLoading}
          />
        </div>
        {offline.stale && (
          <Alert variant="error">
            <AlertDescription className="flex items-center justify-between gap-4">
              {offline.stale}
              <Button
                size="sm"
                variant="secondary"
                onClick={offline.removeStale}
              >
                Retry
              </Button>
            </AlertDescription>
          </Alert>
        )}
        {isNew && renderDkg()}
        {selectedOption === "existing" &&
          (offline.resolved.ok ? (
            <SSVKeysInstructions
              operators={operators.data ?? []}
              offline={offline}
              target={offline.resolved.target}
            />
          ) : (
            <OfflineCommandNotice state={offline} />
          ))}
      </Card>
    </Container>
  );
};

ContextDistributeOffline.displayName = "ContextDistributeOffline";

// ---------------------------------------------------------------------------
// Today's page, unchanged (mainnet)
// ---------------------------------------------------------------------------

const MainnetDistributeOffline: FC = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const inCluster = Boolean(useClusterPageParams().clusterHash);

  const selectedOption = searchParams.get("option") as
    | "existing"
    | "new"
    | null;

  const setSelectedOption = (option: "existing" | "new" | null) => {
    if (option) {
      setSearchParams({ option });
    } else {
      searchParams.delete("option");
      setSearchParams(searchParams);
    }
  };

  const isNew = selectedOption === "new";

  const selectedOperators = useSelectedOperatorIds();
  const operators = useOperators(selectedOperators);
  const health = useLegacyOperatorsDKGHealth(operators.data ?? [], {
    enabled: isNew,
  });
  const hasOutdatedOperator = health.data?.some(({ isOutdated }) => isOutdated);
  const isAllOperatorsAreOutdated =
    health.data?.every(({ isOutdated }) => isOutdated) || false;
  const hasUnhealthyOperators = health.data?.some(
    ({ isHealthy, isMismatchId }) => !isHealthy || isMismatchId,
  );
  // TEMPORARY: the DKG ceremony command embeds each operator's endpoint, so an
  // operator below the minimum version counts as an issue and blocks the flow.
  // Outdated nodes count as below it, so until the gate is removed a set where
  // every node is outdated is blocked rather than given the old-client command.
  const hasIssuedOperator =
    (hasOutdatedOperator
      ? hasUnhealthyOperators || !isAllOperatorsAreOutdated
      : hasUnhealthyOperators) || health.hasOperatorsBelowMinVersionForAddress;

  return (
    <Container size="lg" variant="vertical" className="py-6">
      <NavigateBackBtn by="path" to="../distribution-method" />
      <Card className="w-full">
        <Text variant="headline4">
          How do you want to generate your keyshares?
        </Text>
        <div className="flex gap-6">
          <SelectionCard
            icon={<Cmd />}
            title="Command Line Interface"
            description="Generate from Existing Key"
            selected={selectedOption === "existing"}
            onClick={() => setSelectedOption("existing")}
          />
          <SelectionCard
            icon={<Dkg />}
            title="DKG"
            description="Generate from New Key"
            selected={selectedOption === "new"}
            onClick={() => setSelectedOption("new")}
            isLoading={health.isLoading}
          />
        </div>
        {isNew && hasIssuedOperator && (
          <>
            <UnhealthyOperatorsList
              operators={operators.data ?? []}
              health={health.data ?? []}
            />
            {!inCluster && (
              <Button
                as={Link}
                to="../select-operators?has_dkg_address=true"
                size="xl"
                className="w-full"
              >
                Change Operators
              </Button>
            )}
          </>
        )}
        {selectedOption === "new" && !hasIssuedOperator && health.isSuccess && (
          <LegacyDockerInstructions
            isOutdatedOperators={isAllOperatorsAreOutdated}
            operators={operators.data ?? []}
          />
        )}
        {selectedOption === "existing" && (
          <LegacySSVKeysInstructions operators={operators.data ?? []} />
        )}
      </Card>
    </Container>
  );
};

MainnetDistributeOffline.displayName = "MainnetDistributeOffline";

/** Mainnet keeps today's page; Hoodi goes through the registration context. */
export const DistributeOffline: FC = () => {
  const network = useSSVNetworkDetails();
  return usesUnboundPath(network?.networkId) ? (
    <MainnetDistributeOffline />
  ) : (
    <ContextDistributeOffline />
  );
};

DistributeOffline.displayName = "DistributeOffline";
