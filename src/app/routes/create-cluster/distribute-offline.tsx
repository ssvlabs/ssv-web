import type { FC } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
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
import { DockerInstructions } from "@/components/offline-generation/docker-instructions";
import { SSVKeysInstructions } from "@/components/offline-generation/ssv-keys-instructions";
import { useSearchParams } from "react-router-dom";
import { useClusterPageParams } from "@/hooks/cluster/use-cluster-page-params";
import { NavigateBackBtn } from "@/components/ui/navigate-back-btn";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { useRegistrationContext } from "@/hooks/use-registration-context";
import { readRegistrationAccount } from "@/lib/registration/context-account";
import type {
  CommandCopyDecision,
  OfflineCommandTarget,
  OfflineCommandTargetResult,
} from "@/lib/utils/keyshares";
import {
  checkPopDkgOperators,
  decideCommandCopy,
  offlineCommandKey,
  resolveOfflineCommandTarget,
} from "@/lib/utils/keyshares";

/**
 * Writes the text once it is known. The write is started inside the click, so
 * the browser keeps it a user action while the account is read again; when
 * the text turns out to be null, nothing is written.
 */
const writeClipboard = async (text: Promise<string | null>) => {
  const blob = text.then((t) => {
    if (t === null) throw new Error("not copied");
    return new Blob([t], { type: "text/plain" });
  });
  blob.catch(() => undefined);
  if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    try {
      await navigator.clipboard.write([
        new ClipboardItem({ "text/plain": blob }),
      ]);
      return true;
    } catch {
      // the text was refused, or this browser takes text only: below
    }
  }
  const t = await text;
  if (t === null) return false;
  try {
    await navigator.clipboard.writeText(t);
    return true;
  } catch {
    return false;
  }
};

export type OfflineCommandState = {
  resolved: OfflineCommandTargetResult;
  /**
   * The kind of command the context calls for, known before the account is
   * read (null when the context gives no command).
   */
  kind: OfflineCommandTarget["kind"] | null;
  /** Key of the command whose copy still counts, if any. */
  copiedKey: string | null;
  /** Why the last copy click copied nothing. */
  notice: Exclude<CommandCopyDecision, { action: "copy" }>["reason"] | null;
  /**
   * Copies the shown command after a fresh account read. `ready`, when
   * given, is a further check made at the same moment; the command is copied
   * only when it resolves true.
   */
  copy: (
    target: OfflineCommandTarget,
    command: string,
    ready?: () => Promise<boolean>,
  ) => Promise<void>;
  retry: () => void;
};

/**
 * The registration context the offline commands are made for, with an
 * account read for exactly that context: read when the context is new and
 * again when the owner comes back to the page. A copy reads the account once
 * more and copies only while the context and nonce are unchanged.
 */
const useOfflineCommand = (): OfflineCommandState => {
  const registration = useRegistrationContext();
  const { requestAccount } = registration;
  const contextKey = registration.result.ok
    ? registration.result.context.key
    : null;
  const contextKeyRef = useRef(contextKey);
  contextKeyRef.current = contextKey;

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

  const [copied, setCopied] = useState<string | null>(null);
  const [notice, setNotice] = useState<OfflineCommandState["notice"]>(null);
  useEffect(() => setNotice(null), [contextKey]);

  const result = registration.result;
  const copy = useCallback(
    async (
      target: OfflineCommandTarget,
      command: string,
      ready?: () => Promise<boolean>,
    ) => {
      if (!result.ok || result.context.key !== target.contextKey) return;
      const decision = readRegistrationAccount(result.context, {
        isCurrent: (c) => contextKeyRef.current === c.key,
      }).then((fresh) => decideCommandCopy({ target, command }, fresh));
      const allowed = ready
        ? ready().catch(() => false)
        : Promise.resolve(true);
      const both = Promise.all([decision, allowed]);
      const written = await writeClipboard(
        both.then(([d, ok]) => (d.action === "copy" && ok ? d.text : null)),
      );
      const [d, ok] = await both;
      if (d.action === "copy" && ok && written) {
        setCopied(offlineCommandKey(target, command));
        setNotice(null);
        return;
      }
      setCopied(null);
      if (d.action === "copy" && !ok) {
        // the further check refused; its own notice says why
        setNotice(null);
        return;
      }
      setNotice(d.action === "copy" ? "unavailable" : d.reason);
      void requestAccount();
    },
    [result, requestAccount],
  );
  const retry = useCallback(() => void requestAccount(), [requestAccount]);

  const kind: OfflineCommandState["kind"] =
    !result.ok || result.context.mode === "hold"
      ? null
      : result.context.mode === "pop" && result.context.deployment !== "mainnet"
        ? "pop"
        : "legacy";

  return { resolved, kind, copiedKey: copied, notice, copy, retry };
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

export const DistributeOffline: FC = () => {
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

  const offline = useOfflineCommand();
  const isPop = offline.kind === "pop";

  const selectedOperators = useSelectedOperatorIds();
  const operators = useOperators(selectedOperators);
  const shownOperators = operators.data ?? [];
  const health = useOperatorsDKGHealth(shownOperators, {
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

  // The health reply above may be old by the time the owner copies the proof
  // ceremony command. The copy therefore asks the health service again for
  // exactly the operators in the command and copies only when that reply is
  // healthy for all of them. When the service gives no reply, the command
  // waits behind a notice with Retry (the form keeps what was entered).
  const operatorsKey = JSON.stringify(
    shownOperators.map(({ id, dkg_address }) => [id, dkg_address]),
  );
  const [healthHold, setHealthHold] = useState<{
    operatorsKey: string;
    checking: boolean;
  } | null>(null);
  const held = healthHold?.operatorsKey === operatorsKey ? healthHold : null;
  const confirmOperatorsNow = async () => {
    const fresh = await health.readFresh(shownOperators);
    if (!fresh.ok) {
      setHealthHold({ operatorsKey, checking: false });
      return false;
    }
    return checkPopDkgOperators(shownOperators, fresh.reply).ok;
  };
  const retryOperatorsCheck = async () => {
    setHealthHold({ operatorsKey, checking: true });
    const fresh = await health.readFresh(shownOperators);
    setHealthHold(fresh.ok ? null : { operatorsKey, checking: false });
  };
  const popOffline: OfflineCommandState = {
    ...offline,
    copy: (target, command) =>
      offline.copy(target, command, confirmOperatorsNow),
  };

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
        offline={popOffline}
        target={held ? null : dkgTarget}
        pending={
          !held ? (
            dkgPending
          ) : held.checking ? (
            <Text variant="body-2-medium">
              Checking the selected operators&apos; DKG nodes…
            </Text>
          ) : (
            <Alert variant="error">
              <AlertDescription className="flex items-center justify-between gap-4">
                We could not check the selected operators&apos; DKG nodes, so
                nothing was copied. Try again in a moment.
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void retryOperatorsCheck()}
                >
                  Retry
                </Button>
              </AlertDescription>
            </Alert>
          )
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

DistributeOffline.displayName = "DistributeOffline";
