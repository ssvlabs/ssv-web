import type { FC } from "react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Container } from "@/components/ui/container";
import { Card } from "@/components/ui/card";
import { Text } from "@/components/ui/text";
import { SelectionCard } from "@/components/ui/selection-card";
import Cmd from "@/assets/images/cmd.svg?react";
import Dkg from "@/assets/images/dkg.svg?react";
import { useSelectedOperatorIds } from "@/guard/register-validator-guard";
import { useOperatorsDKGHealth } from "@/hooks/operator/use-operator-dkg-health";
import { useOperators } from "@/hooks/operator/use-operators";
import { UnhealthyOperatorsList } from "@/components/offline-generation/unhealthy-operators-list";
import { Button } from "@/components/ui/button";
import { Link } from "react-router-dom";
import {
  DockerInstructions,
  LegacyDockerInstructions,
  useInitForm,
} from "@/components/offline-generation/docker-instructions";
import {
  LegacySSVKeysInstructions,
  SSVKeysInstructions,
} from "@/components/offline-generation/ssv-keys-instructions";
import { parseAsStringEnum, useQueryState } from "nuqs";
import { useClusterPageParams } from "@/hooks/cluster/use-cluster-page-params";
import { NavigateBackBtn } from "@/components/ui/navigate-back-btn";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { useRegistrationContext } from "@/hooks/use-registration-context";
import { readRegistrationAccount } from "@/lib/registration/context-account";
import type { AccountState } from "@/lib/registration/context-session";
import type {
  OfflineCommandTarget,
  OfflineCommandTargetResult,
  OfflineCopyRequest,
  OfflineHealthRead,
  OfflinePageView,
} from "@/lib/utils/keyshares";
import {
  ACCOUNT_BEHIND_TEXT,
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
  /**
   * The owner and the deployment the context is for (null when there is no
   * context).
   */
  ownerKey: string | null;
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
 * account read for exactly that context: read when the context is new, when
 * the read was discarded, and again when the owner comes back to the page.
 * Copy and Next go through the copier, which reads the account (and a proof
 * ceremony's operators' health) again at the click and judges a copy when the
 * browser's write has taken effect.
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

  // The account is read for each new context, and again when its read is
  // discarded while the context stays (a chain poll that sees a lower or
  // another head).
  const discarded = registration.account.status === "idle";
  const readFor = useRef<string | null>(null);
  useEffect(() => {
    if (!contextKey) {
      readFor.current = null;
    } else if (readFor.current !== contextKey || discarded) {
      readFor.current = contextKey;
      void requestAccount();
    }
  }, [contextKey, discarded, requestAccount]);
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

  // The account is read again each time the owner comes back to the page.
  // While that read is out, the account last read for the same context stays
  // in use, so the command stays on the page and the first click after coming
  // back is not lost. A Copy or a Next never relies on it: each reads the
  // account itself at the click. A read that failed or was discarded is not
  // brought back.
  const lastAccount = useRef<Extract<AccountState, { status: "ready" }> | null>(
    null,
  );
  if (registration.account.status === "ready") {
    lastAccount.current = registration.account;
  } else if (
    registration.account.status !== "loading" ||
    registration.account.contextKey !== lastAccount.current?.contextKey
  ) {
    lastAccount.current = null;
  }
  const account =
    registration.account.status === "loading" && lastAccount.current
      ? lastAccount.current
      : registration.account;

  const resolved = resolveOfflineCommandTarget({
    result: registration.result,
    account,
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

  const ownerKey = result.ok
    ? [
        result.context.chainId,
        result.context.registry.toLowerCase(),
        result.context.owner.toLowerCase(),
      ].join("|")
    : null;

  return {
    resolved,
    kind,
    ownerKey,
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
          {resolved.reason === "nonce-unavailable" &&
          resolved.cause === "nonce-behind"
            ? `${ACCOUNT_BEHIND_TEXT}. The command needs the current nonce; retry in a minute.`
            : "We could not read your account nonce, which the command needs."}
          <Button size="sm" variant="secondary" onClick={state.retry}>
            Retry
          </Button>
        </AlertDescription>
      </Alert>
    );
  }
  if (resolved.reason === "no-chain-data") {
    return (
      <Text variant="body-2-medium">
        Reading the network&apos;s latest block before the command can be shown…
      </Text>
    );
  }
  if (resolved.reason === "stalled-head") {
    return (
      <Alert variant="warning">
        <AlertDescription>
          The latest block of the network looks too old to tell which command
          the network accepts now. The command is shown once the network&apos;s
          blocks are current. If this does not pass, check that this
          device&apos;s clock is right.
        </AlertDescription>
      </Alert>
    );
  }
  if (
    resolved.reason === "chain-data-invalid" ||
    resolved.reason === "chain-data-other-chain"
  ) {
    return (
      <Alert variant="warning">
        <AlertDescription>
          The network&apos;s latest blocks could not be read, so the command
          cannot be shown now. This page keeps trying. If this does not pass,
          check your wallet&apos;s connection to the network.
        </AlertDescription>
      </Alert>
    );
  }
  if (resolved.reason === "disconnected" || resolved.reason === "wrong-chain") {
    return (
      <Alert variant="error">
        <AlertDescription>
          Connect your wallet to the network of this app to get the command.
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <Alert variant="error">
      <AlertDescription>
        This network&apos;s details could not be confirmed, so the command is
        not available now.
      </AlertDescription>
    </Alert>
  );
};

/** The offline commands for the registration context (Hoodi). */
const ContextDistributeOffline: FC = () => {
  const inCluster = Boolean(useClusterPageParams().clusterHash);

  const [selectedOption, setSelectedOption] = useQueryState(
    "method",
    parseAsStringEnum(["existing", "new"]),
  );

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
  // The init form lives here, above the instructions: they leave the page
  // while one health reply names an operator as not ready, or while the
  // context gives no command (a head that looks too old after a wake), and
  // what the owner entered must still be there when they come back.
  const init = useInitForm("hoodi");
  // The withdrawal address is confirmed by one owner, for one deployment.
  // When the context is for another owner or deployment, also after a moment
  // with no context, the address stays in the field but has to be confirmed
  // again before a command is shown. The same owner coming back keeps it.
  const { ownerKey } = offline;
  const { setValue } = init.form;
  const confirmedFor = useRef(ownerKey);
  useLayoutEffect(() => {
    if (ownerKey === null || ownerKey === confirmedFor.current) return;
    if (confirmedFor.current !== null) setValue("hasConfirmed", false);
    confirmedFor.current = ownerKey;
  }, [ownerKey, setValue]);
  const isPop = offline.kind === "pop";
  // A proof ceremony needs every operator on the same reviewed proof release,
  // and a complete health reply for the selection.
  //
  // A reply already on the page stays in use while it is asked for again, and
  // when asking again fails: swapping the instructions out would reset what
  // the owner entered (address, count, withdrawal type). A Copy or a Next
  // never relies on this reply; each reads a fresh one first.
  const popReply =
    health.isSuccess || health.isRefetchError ? health.reply : undefined;
  const popCheck = isPop
    ? checkPopDkgOperators(operators.data ?? [], popReply)
    : null;
  const popChecking =
    isPop &&
    (operators.isLoading ||
      (health.reply === undefined && (health.isLoading || health.isFetching)));

  const held = offline.health;

  // While the account is read again, the instructions stay on the page (with
  // what the owner entered) and only the command waits for the read.
  const dkgTarget = offline.resolved.ok ? offline.resolved.target : null;
  const dkgPending = <OfflineCommandNotice state={offline} />;
  const renderDkg = () => {
    if (offline.kind === null) return dkgPending;
    if (!isPop) {
      if (health.isLoading) return null;
      if (!health.canUseAddresses) {
        return (
          <>
            <UnhealthyOperatorsList
              operators={operators.data ?? []}
              health={health.data ?? []}
            />
            {!inCluster && (
              <Button
                data-testid="create-cluster-distribute-offline-change-operators-btn"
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
          operators={operators.data ?? []}
          offline={offline}
          init={init}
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
              data-testid="create-cluster-distribute-offline-change-operators-btn"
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
        operators={shownOperators}
        offline={offline}
        init={init}
        dkgVersion={popCheck?.ok ? popCheck.version : undefined}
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
    <Container
      data-testid="create-cluster-distribute-offline-page"
      size="lg"
      variant="vertical"
      className="py-6"
    >
      <NavigateBackBtn
        data-testid="create-cluster-distribute-offline-back-btn"
        by="path"
        to="../distribution-method"
      />
      <Card className="w-full">
        <Text
          data-testid="create-cluster-distribute-offline-title"
          variant="headline4"
        >
          How do you want to generate your keyshares?
        </Text>
        <div className="flex gap-6">
          <SelectionCard
            data-testid="create-cluster-distribute-offline-cli-card"
            icon={<Cmd />}
            title="Command Line Interface"
            description="Generate from Existing Key"
            selected={selectedOption === "existing"}
            onClick={() => setSelectedOption("existing")}
          />
          <SelectionCard
            data-testid="create-cluster-distribute-offline-dkg-card"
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
  const inCluster = Boolean(useClusterPageParams().clusterHash);

  const [selectedOption, setSelectedOption] = useQueryState(
    "method",
    parseAsStringEnum(["existing", "new"]),
  );

  const isNew = selectedOption === "new";

  const selectedOperators = useSelectedOperatorIds();
  const operators = useOperators(selectedOperators);
  const health = useOperatorsDKGHealth(operators.data ?? [], {
    enabled: isNew,
  });

  const hasIssuedOperator =
    health.isError || (health.isSuccess && !health.canUseAddresses);

  return (
    <Container
      data-testid="create-cluster-distribute-offline-page"
      size="lg"
      variant="vertical"
      className="py-6"
    >
      <NavigateBackBtn
        data-testid="create-cluster-distribute-offline-back-btn"
        by="path"
        to="../distribution-method"
      />
      <Card className="w-full">
        <Text
          data-testid="create-cluster-distribute-offline-title"
          variant="headline4"
        >
          How do you want to generate your keyshares?
        </Text>
        <div className="flex gap-6">
          <SelectionCard
            data-testid="create-cluster-distribute-offline-cli-card"
            icon={<Cmd />}
            title="Command Line Interface"
            description="Generate from Existing Key"
            selected={selectedOption === "existing"}
            onClick={() => setSelectedOption("existing")}
          />
          <SelectionCard
            data-testid="create-cluster-distribute-offline-dkg-card"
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
                data-testid="create-cluster-distribute-offline-change-operators-btn"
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
        {isNew && health.canUseAddresses && (
          <LegacyDockerInstructions operators={operators.data ?? []} />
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
