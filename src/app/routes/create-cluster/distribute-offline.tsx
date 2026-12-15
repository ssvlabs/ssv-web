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
import type { AccountReadResult } from "@/lib/registration/context-account";
import type {
  FurtherCheckResult,
  OfflineCommandTarget,
  OfflineCommandTargetResult,
  OfflineStepDecision,
} from "@/lib/utils/keyshares";
import {
  checkPopDkgOperators,
  decideOfflineStep,
  isFurtherCheckCurrent,
  offlineCommandKey,
  resolveOfflineCommandTarget,
} from "@/lib/utils/keyshares";

/**
 * Writes the text once it is known. The write is started inside the click, so
 * the browser keeps it a user action while the checks are made; when
 * the text turns out to be null, nothing is written. A browser that takes
 * text only writes it later, and only while `stillCurrent` holds.
 */
const writeClipboard = async (
  text: Promise<string | null>,
  stillCurrent: () => boolean,
) => {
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
  if (t === null || !stillCurrent()) return false;
  try {
    await navigator.clipboard.writeText(t);
    return true;
  } catch {
    return false;
  }
};

/**
 * A further check for a copy or Next (the operators' DKG health), made once
 * the click's account read is in.
 */
export type FurtherCheck = {
  /** Makes the check now and says whether it passed and when its reply came. */
  run: () => Promise<FurtherCheckResult>;
  /** Its reply had stopped being current when the click would take effect. */
  aged: () => void;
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
  /** Why the last copy or Next click did nothing, in the owner's words. */
  notice: string | null;
  /**
   * Copies the shown command after a fresh account read. `further`, when
   * given, is a further check made once that read is in; the command is
   * copied only when it passed and its reply is still current at the write,
   * and only if the page still shows the same command by then.
   */
  copy: (
    target: OfflineCommandTarget,
    command: string,
    further?: FurtherCheck,
  ) => Promise<void>;
  /**
   * For Next on a proof command: the same fresh checks as a copy, made at
   * the click. Resolves true when the page may go on: the checks passed and
   * the page still shows the command that was copied.
   */
  next: (
    target: OfflineCommandTarget,
    command: string,
    further?: FurtherCheck,
  ) => Promise<boolean>;
  /**
   * The page says which command it shows now (its `offlineCommandKey`, null
   * for none), so that a copy or Next whose checks are still out can tell.
   */
  show: (key: string | null) => void;
  retry: () => void;
};

type HoldReason = Extract<OfflineStepDecision, { action: "hold" }>["reason"];

/** What the owner is told when a copy or a Next click did nothing. */
const noticeFor = (reason: HoldReason, at: "copy" | "next") => {
  switch (reason) {
    case "unavailable":
      return at === "copy"
        ? "We could not confirm your account nonce, so nothing was copied. Try again."
        : "We could not confirm your account nonce, so you cannot continue yet. Try again.";
    case "context-changed":
    case "nonce-changed":
      return at === "copy"
        ? "Your account nonce changed, so the command was updated and nothing was copied. Copy the new command."
        : "Your account nonce changed since the copy, so the command was updated. Copy the new command and run it instead of the earlier one.";
    case "changed":
    case "not-copied":
      return at === "copy"
        ? "The command changed while it was being copied, so nothing was copied. Copy the command shown now."
        : "The command changed while it was being checked, so you cannot continue yet. Copy the command shown now.";
    default:
      // the further check shows its own notice
      return null;
  }
};

/** Whether a refused click calls for reading the account again. */
const readsAccountAgain = (reason: HoldReason) =>
  reason === "unavailable" ||
  reason === "context-changed" ||
  reason === "nonce-changed";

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

  // The command the page shows now and the one whose copy counts, read when
  // the checks of a copy or Next click are in (the owner may have changed an
  // input meanwhile).
  const shownRef = useRef<string | null>(null);
  const show = useCallback((key: string | null) => {
    shownRef.current = key;
  }, []);
  const [copied, setCopiedState] = useState<string | null>(null);
  const copiedRef = useRef<string | null>(null);
  const setCopied = useCallback((key: string | null) => {
    copiedRef.current = key;
    setCopiedState(key);
  }, []);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => setNotice(null), [contextKey]);
  // only the latest click of each kind updates the page
  const copyClicks = useRef(0);
  const nextClicks = useRef(0);

  const result = registration.result;
  /**
   * The checks for one click and the decision on them. The account is read
   * first, and the further check is asked for only once that read is in:
   * the account read can take longer than a further reply stays current, so
   * the reply is as new as it can be when the click takes effect, and the
   * decision measures its age at that moment. When the account read or the
   * page already rules the click out, no further check is asked for.
   */
  const decideClick = useCallback(
    async (
      effect: "copy" | "next",
      target: OfflineCommandTarget,
      command: string,
      further?: FurtherCheck,
    ): Promise<{
      decision: OfflineStepDecision;
      checked?: FurtherCheckResult;
    }> => {
      const account: AccountReadResult = result.ok
        ? await readRegistrationAccount(result.context, {
            isCurrent: (c) => contextKeyRef.current === c.key,
          }).catch(() => ({ ok: false, reason: "unavailable" }) as const)
        : { ok: false, reason: "context-changed" };
      const decide = (ready: boolean | FurtherCheckResult, effectAt?: number) =>
        decideOfflineStep({
          effect,
          started: { target, command },
          shownNow: shownRef.current,
          copiedNow: copiedRef.current,
          account,
          ready,
          effectAt,
        });
      const first = decide(true);
      if (first.action === "hold" || !further) return { decision: first };
      const checked = await further
        .run()
        .catch(() => ({ passed: false, receivedAt: performance.now() }));
      return { decision: decide(checked, performance.now()), checked };
    },
    [result],
  );
  const copy = useCallback(
    async (
      target: OfflineCommandTarget,
      command: string,
      further?: FurtherCheck,
    ) => {
      if (!result.ok || result.context.key !== target.contextKey) return;
      const click = ++copyClicks.current;
      const key = offlineCommandKey(target, command);
      let checked: FurtherCheckResult | undefined;
      const decided = decideClick("copy", target, command, further).then(
        (r) => {
          checked = r.checked;
          return r.decision;
        },
      );
      const written = await writeClipboard(
        decided.then((d) => (d.action === "go" ? d.text : null)),
        () =>
          shownRef.current === key &&
          (checked === undefined ||
            isFurtherCheckCurrent(checked, performance.now())),
      );
      const d = await decided;
      if (click !== copyClicks.current) return;
      if (d.action === "go" && written) {
        setCopied(key);
        setNotice(null);
        return;
      }
      setCopied(null);
      if (d.action === "go") {
        // the browser refused the write
        setNotice(noticeFor("unavailable", "copy"));
        void requestAccount();
        return;
      }
      if (d.reason === "aged") further?.aged();
      setNotice(noticeFor(d.reason, "copy"));
      if (readsAccountAgain(d.reason)) void requestAccount();
    },
    [result, decideClick, requestAccount, setCopied],
  );
  const next = useCallback(
    async (
      target: OfflineCommandTarget,
      command: string,
      further?: FurtherCheck,
    ) => {
      if (!result.ok || result.context.key !== target.contextKey) return false;
      const click = ++nextClicks.current;
      const { decision: d } = await decideClick(
        "next",
        target,
        command,
        further,
      );
      if (click !== nextClicks.current) return false;
      if (d.action === "go") {
        setNotice(null);
        return true;
      }
      if (d.reason === "aged") further?.aged();
      setNotice(noticeFor(d.reason, "next"));
      if (readsAccountAgain(d.reason)) void requestAccount();
      return false;
    },
    [result, decideClick, requestAccount],
  );
  const retry = useCallback(() => void requestAccount(), [requestAccount]);

  const kind: OfflineCommandState["kind"] =
    !result.ok || result.context.mode === "hold"
      ? null
      : result.context.mode === "pop" && result.context.deployment !== "mainnet"
        ? "pop"
        : "legacy";

  return {
    resolved,
    kind,
    copiedKey: copied,
    notice,
    copy,
    next,
    show,
    retry,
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
  // ceremony command or goes on with Next. Both therefore ask the health
  // service again for exactly the operators in the command, once the click's
  // account read is in, and act only when that reply is healthy for all of
  // them and still current when the clipboard is written or the page moves
  // on. When the service gives no reply, or the reply is no longer current by
  // then, the command waits behind a notice with Retry (the form keeps what
  // was entered).
  const operatorsKey = JSON.stringify(
    shownOperators.map(({ id, dkg_address }) => [id, dkg_address]),
  );
  const [healthHold, setHealthHold] = useState<{
    operatorsKey: string;
    checking: boolean;
    at: "copy" | "next";
  } | null>(null);
  const held = healthHold?.operatorsKey === operatorsKey ? healthHold : null;
  const confirmOperatorsNow = (at: "copy" | "next"): FurtherCheck => ({
    run: async () => {
      const fresh = await health.readFresh(shownOperators);
      if (!fresh.ok) {
        setHealthHold({ operatorsKey, checking: false, at });
        return { passed: false, receivedAt: performance.now() };
      }
      return {
        passed: checkPopDkgOperators(shownOperators, fresh.reply).ok,
        receivedAt: fresh.receivedAt,
      };
    },
    aged: () => setHealthHold({ operatorsKey, checking: false, at }),
  });
  const retryOperatorsCheck = async () => {
    const at = held?.at ?? "copy";
    setHealthHold({ operatorsKey, checking: true, at });
    const fresh = await health.readFresh(shownOperators);
    setHealthHold(fresh.ok ? null : { operatorsKey, checking: false, at });
  };
  const popOffline: OfflineCommandState = {
    ...offline,
    copy: (target, command) =>
      offline.copy(target, command, confirmOperatorsNow("copy")),
    next: (target, command) =>
      offline.next(target, command, confirmOperatorsNow("next")),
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
                {held.at === "copy"
                  ? "We could not check the selected operators' DKG nodes, so nothing was copied. Try again in a moment."
                  : "We could not check the selected operators' DKG nodes, so you cannot continue yet. Try again in a moment."}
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
