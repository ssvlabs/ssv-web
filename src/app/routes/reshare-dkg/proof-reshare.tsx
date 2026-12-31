import { WindowsCommandLengthNotice } from "@/components/offline-generation/windows-command-length-notice";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { useForm } from "react-hook-form";
import { useMountedState } from "react-use";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import type { Address, Hex } from "viem";
import { isAddress, isAddressEqual, sha256, stringToBytes } from "viem";
import { LuCheck, LuCopy } from "react-icons/lu";
import { Container } from "@/components/ui/container.tsx";
import { Card, CardHeader } from "@/components/ui/card.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Text } from "@/components/ui/text.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Alert, AlertDescription } from "@/components/ui/alert.tsx";
import { CompletedBadge } from "@/components/ui/completed-badge.tsx";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form.tsx";
import CeremonySummary from "@/app/routes/create-cluster/ceremony-summary.tsx";
import { DkgAddressInput } from "@/app/routes/reshare-dkg/dkg-address-input.tsx";
import RemoveValidatorsSection from "@/app/routes/reshare-dkg/remove-validators-section.tsx";
import { useBulkActionContext } from "@/guard/bulk-action-guard.tsx";
import { useReshareDkg } from "@/hooks/use-reshare-dkg.ts";
import { useClusterPageParams } from "@/hooks/cluster/use-cluster-page-params.ts";
import { isContractWallet } from "@/hooks/account/use-account.ts";
import { useOperatorsDKGHealth } from "@/hooks/operator/use-operator-dkg-health.ts";
import { useCeremonySignature } from "@/hooks/operator/use-reshare-signature-payload.ts";
import {
  confirmWithdrawal,
  sameWithdrawal,
  withdrawalForInputs,
} from "@/hooks/operator/useGetWithdrawCredentials";
import type { useRegistrationContext } from "@/hooks/use-registration-context";
import { readRegistrationAccount } from "@/lib/registration/context-account";
import type { AccountReadResult } from "@/lib/registration/context-account";
import {
  checkProofWithdrawal,
  confirmEmptyWithdrawal,
  isEmptyWithdrawal,
  proofWithdrawalKey,
  proofWithdrawalQuery,
} from "./proof-withdrawal";
import {
  blankManualDraft,
  manualDraftKey,
  manualWithdrawal,
  manualWithdrawalScope,
} from "./manual-withdrawal";
import {
  ManualWithdrawalForm,
  ManualWithdrawalValues,
} from "./manual-withdrawal-form";
import {
  buildCeremonyRequest,
  ceremonyClearResult,
  ceremonyCommandFor,
  ceremonyCopyResult,
  ceremonyInputsKey,
  ceremonyOperatorUnion,
  ceremonyReducer,
  ceremonySigningMessage,
  copyCeremonyCommand,
  decideCeremonyStep,
  initialCeremonyState,
  parseCeremonySignature,
  ReshareSteps,
  verifyCeremonyProofs,
  type CeremonyClipboard,
  type CeremonyCopyNotice,
  type CeremonyEvent,
  type CeremonyRequest,
  type CeremonyRequestError,
  type CeremonyState,
  type CeremonyStepDecision,
} from "@/lib/utils/dkg.ts";
import {
  ACCOUNT_BEHIND_TEXT,
  checkPopDkgOperators,
  DKG_POP_VERSIONS,
  type FurtherCheckResult,
  type PopDkgOperatorIssue,
} from "@/lib/utils/keyshares.ts";
import { shortenAddress } from "@/lib/utils/strings.ts";
import type { Operator } from "@/types/api.ts";

/*
 * Resign and reshare on a Hoodi deployment that requires share proofs.
 *
 * The owner signs one request bound to the deployment (chain and registry),
 * the owner, the full nonce, the withdrawal credentials, both operator sets
 * and every proof, and the ceremony command is built from exactly that
 * signed request. Every operator of the old and the new cluster must run the
 * proof release. Any change after signing asks for a new signature, and a
 * copy or Next acts only on what is still current when it takes effect: the
 * same signed request and inputs, a fresh account read with the same
 * nonce, a fresh operators' health reply and the command still shown. For a
 * copy that is when the browser's clipboard write has taken effect; a write
 * that lands later than that is cleared again and does not count.
 */

type Registration = ReturnType<typeof useRegistrationContext>;

type OperatorsCheck =
  | { ok: true; version: string }
  | {
      ok: false;
      reason: "health-unavailable" | "health-malformed" | "health-partial";
    }
  | {
      ok: false;
      reason: "operator-issue";
      issues: Record<number, PopDkgOperatorIssue | "eth-client">;
    };

/**
 * Whether every operator of both sets can join the ceremony: the proof
 * release on each, and each with its Ethereum client connected (the
 * operators check the owner's signature on chain for a contract wallet).
 */
const checkCeremonyOperators = (
  operators: Operator[],
  reply: unknown,
): OperatorsCheck => {
  const check = checkPopDkgOperators(operators, reply);
  const issues: Record<number, PopDkgOperatorIssue | "eth-client"> =
    !check.ok && check.reason === "operator-issue" ? { ...check.issues } : {};
  if (!check.ok && check.reason !== "operator-issue") return check;
  for (const row of reply as { id: string; isEthClientConnected?: unknown }[]) {
    if (row.isEthClientConnected !== true && !issues[Number(row.id)]) {
      issues[Number(row.id)] = "eth-client";
    }
  }
  return Object.keys(issues).length || !check.ok
    ? { ok: false, reason: "operator-issue", issues }
    : { ok: true, version: check.version };
};

const POP_VERSIONS_TEXT = DKG_POP_VERSIONS.join(" or ");

const ISSUE_TEXT: Record<PopDkgOperatorIssue | "eth-client", string> = {
  "no-address": "has no DKG endpoint",
  "id-mismatch": "answers with another operator ID",
  unhealthy: "is not reachable",
  outdated: "runs an outdated DKG node",
  "version-missing": "did not report its DKG version",
  "version-old": `runs a DKG version older than ${DKG_POP_VERSIONS[0]}`,
  "version-other-release": `does not run a supported ssv-dkg release (${POP_VERSIONS_TEXT})`,
  "version-mixed": "runs an older ssv-dkg release than the other operators",
  "eth-client": "has no connected Ethereum client",
};

const issueList = (issues: Record<number, string>) =>
  Object.entries(issues)
    .map(([id, issue]) => `operator ${id} ${ISSUE_TEXT[issue as never]}`)
    .join("; ");

const NOTICE = {
  hold: "Resign and reshare are paused while this network moves to share proofs. Come back once the upgrade is active.",
  changedAfterSign:
    "The request changed after it was signed, so that signature no longer applies. Sign the request shown now.",
  manualEnded:
    "The withdrawal credentials entered here could not be confirmed again, so any signature made for them was discarded. Review what is shown now before you sign. If you already copied a command for them, do not run it.",
  nonceChanged:
    "Your account nonce changed while this request was being checked, so nothing was signed for it. Sign the request again.",
  walletPending:
    "Your wallet still has an earlier request open. Answer or reject it there, then sign again.",
  walletRefused:
    "The signature was not given in your wallet, so nothing was signed. Sign again when you are ready.",
  signatureWrong:
    "This signature does not match this request. It must be the owner's signature of the request shown now; sign it again.",
  signatureUnavailable:
    "We could not confirm the signature with the owner's wallet contract on chain. Try again in a moment.",
  ownerKept: (owner: string) =>
    `A resign with share proofs keeps the validator's owner (${owner}): its proofs were made for that owner. Set the owner address back to sign.`,
  account: (at: "sign" | "copy" | "next") =>
    at === "sign"
      ? "We could not read your account nonce, so nothing was signed. Try again."
      : at === "copy"
        ? "We could not read your account nonce, so nothing was copied. Try again."
        : "We could not read your account nonce, so you cannot continue yet. Try again.",
  accountBehind: (at: "sign" | "copy" | "next") =>
    at === "sign"
      ? `${ACCOUNT_BEHIND_TEXT}, so nothing was signed. Try again in a minute.`
      : at === "copy"
        ? `${ACCOUNT_BEHIND_TEXT}, so nothing was copied. Try again in a minute.`
        : `${ACCOUNT_BEHIND_TEXT}, so you cannot continue yet. Try again in a minute.`,
  credentials: (at: "copy" | "next") =>
    at === "copy"
      ? "We could not read the validators' withdrawal credentials, so nothing was copied. Retry."
      : "We could not read the validators' withdrawal credentials, so you cannot continue yet. Retry.",
  health: (at: "copy" | "next") =>
    at === "copy"
      ? "We could not check the operators' DKG nodes, so nothing was copied. Try again in a moment."
      : "We could not check the operators' DKG nodes, so you cannot continue yet. Try again in a moment.",
  operators: (issues: Record<number, string>, at?: "copy" | "next") =>
    `The proof DKG method is unavailable: ${issueList(issues)}. Every operator of the old and the new cluster must run the same ssv-dkg release (${POP_VERSIONS_TEXT})${at === "copy" ? ", so nothing was copied" : at === "next" ? ", so you cannot continue yet" : ""}.`,
  changedDuring: (at: "copy" | "next") =>
    at === "copy"
      ? "The command changed while it was being copied, so nothing was copied. Copy the command shown now."
      : "The command changed while it was being checked, so you cannot continue yet. Copy the command shown now.",
  clipboard: "The browser did not let the command be copied. Copy it again.",
  cleared:
    "The clear you asked for took effect after the command was copied, so your clipboard no longer holds it. Copy the command again.",
  stale: (clearRefused: boolean) =>
    clearRefused
      ? "Your clipboard still holds a ceremony command that was no longer current when the browser wrote it, and the browser again did not let this page remove it. Do not run it: replace it by copying any other text, or select Retry to try again."
      : "Your clipboard still holds a ceremony command that was no longer current when the browser wrote it, and the browser did not let this page remove it. Do not run it. Select Retry to remove it, then copy the command again.",
};

/** What to say about an account read that gave no nonce to use. */
const accountNotice = (
  account: Extract<AccountReadResult, { ok: false }> | null,
  at: "sign" | "copy" | "next",
) =>
  account?.reason === "nonce-behind"
    ? NOTICE.accountBehind(at)
    : NOTICE.account(at);

const REQUEST_TEXT: Partial<Record<CeremonyRequestError["reason"], string>> = {
  nonce: "Your account nonce cannot be used for this request.",
  "withdrawal-address": "The withdrawal address is not valid.",
  "operator-count": "Select 4, 7, 10 or 13 operators.",
  "same-operators": "A reshare must move the validator to other operators.",
  "validators-count": "A request covers 1 to 100 validators.",
  "proof-count":
    "The proofs file does not have one proof from each of the cluster's operators.",
  "proof-validator": "The proofs file mixes proofs of different validators.",
  "proof-owner": "The proofs file was made for another owner.",
  "proof-format": "The proofs file is not well formed.",
  "operator-key": "An operator has no usable public key.",
  "operator-address": "An operator has no usable DKG endpoint.",
};

const requestNotice = (error: unknown) =>
  REQUEST_TEXT[(error as CeremonyRequestError)?.reason] ??
  "This request cannot be signed for the selected cluster.";

/**
 * The browser's clipboard: a ClipboardItem write whose text is given when the
 * click's checks are in, where the browser has one, and text writes.
 */
const browserClipboard = (): CeremonyClipboard => ({
  ...(typeof ClipboardItem !== "undefined" && navigator.clipboard?.write
    ? {
        writeLater: (text: Promise<string>) => {
          const blob = text.then((t) => new Blob([t], { type: "text/plain" }));
          blob.catch(() => undefined);
          return navigator.clipboard.write([
            new ClipboardItem({ "text/plain": blob }),
          ]);
        },
      }
    : {}),
  writeText: (text: string) => navigator.clipboard.writeText(text),
});

type Notice = {
  text: string;
  retry?: () => void;
  /** Shown only until the credentials are read again. */
  whileCredentialsFail?: true;
} | null;

const NoticeBox = ({ notice }: { notice: Notice }) =>
  notice ? (
    <Alert variant="warning">
      <AlertDescription>
        <div className="flex flex-col gap-2">
          <span>{notice.text}</span>
          {notice.retry && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="self-start"
              onClick={notice.retry}
            >
              Retry
            </Button>
          )}
        </div>
      </AlertDescription>
    </Alert>
  ) : null;

const ProofReshare = ({ registration }: { registration: Registration }) => {
  const { clusterHash } = useClusterPageParams();
  const bulk = useBulkActionContext();
  const reshareContext = useReshareDkg();
  const proofs = reshareContext.proofsQuery;
  const oldOperators = bulk.dkgReshareState.operators as Operator[];
  const newOperators = bulk.dkgReshareState.newOperators as Operator[];
  const isReshare = newOperators.length > 0;
  const allOperators = useMemo(
    () => ceremonyOperatorUnion(oldOperators, newOperators),
    [oldOperators, newOperators],
  );
  const os = bulk.dkgReshareState.selectedOs as "windows" | "mac" | "linux";
  const isMultiSign = isContractWallet();
  const { result, requestAccount } = registration;
  const context = result.ok ? result.context : null;
  const ceremonySignature = useCeremonySignature(context?.chainId);
  const health = useOperatorsDKGHealth(allOperators);

  const form = useForm<{
    ownerAddress: Address | string;
    signature: string;
  }>({
    mode: "all",
    defaultValues: {
      ownerAddress: context?.owner ?? "",
      signature: "",
    },
  });
  const [ownerLocked, setOwnerLocked] = useState(true);
  // the owner field follows the connected owner until the owner edits it
  const contextOwner = context?.owner ?? "";
  useEffect(() => {
    if (contextOwner) form.setValue("ownerAddress", contextOwner);
  }, [contextOwner, form]);
  const values = form.watch();

  // The account is read for each new context and again when the owner comes
  // back to the page; a read with another nonce than the one signed discards
  // the signature (below).
  const contextKey = context?.key ?? null;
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

  // ----- the withdrawal credentials the validators have, as the API gives them
  const publicKeys = (proofs.data?.validators ?? []).map((v) => v.publicKey);
  const proofsKey = useMemo(
    () =>
      proofs.data
        ? sha256(stringToBytes(JSON.stringify(proofs.data.validators)))
        : "none",
    [proofs.data],
  );
  const manualScopeFor = useCallback(
    (ctx: typeof context) =>
      manualWithdrawalScope({
        context: ctx,
        clusterHash,
        operatorIds: oldOperators.map((o) => o.id),
        newOperatorIds: newOperators.map((o) => o.id),
        proofs: proofs.isSuccess ? proofs.data : undefined,
        proofsKey,
      }),
    [
      clusterHash,
      oldOperators,
      newOperators,
      proofs.isSuccess,
      proofs.data,
      proofsKey,
    ],
  );
  const manualScope = manualScopeFor(context);
  const credentials = useQuery(
    proofWithdrawalQuery(context, publicKeys, manualScope),
  );
  const refetchCredentials = credentials.refetch;
  const checked = checkProofWithdrawal(credentials);
  const withdrawalError = checked.error;
  const inputWithdrawal = withdrawalForInputs(credentials);

  // ----- Hoodi stage QA only: credentials entered by hand while the API
  // explicitly has none. Whatever ends that (credentials appear, a lookup
  // fails, the scope changes) discards the entry while rendering, and it is
  // never brought back.
  const manual = isEmptyWithdrawal(credentials) ? manualScope : null;
  const manualKey = manual?.key ?? null;
  const [savedDraft, setDraft] = useState(() => blankManualDraft(manualKey));
  const draftEnded = savedDraft.scope !== manualKey;
  const draft = draftEnded ? blankManualDraft(manualKey) : savedDraft;
  if (draftEnded) setDraft(draft);
  const manualValues = manualWithdrawal(draft, manual);

  const withdrawal = !manual
    ? checked.withdrawal
    : credentials.isFetching
      ? null
      : manualValues;
  const withdrawalAddress = withdrawal?.address;
  const compounding = withdrawal?.compounding ?? false;

  // ----- what the signed request depends on
  const inputsKeyFor = (withdrawal: string) =>
    ceremonyInputsKey({
      contextKey: context?.key ?? null,
      owner: String(values.ownerAddress ?? ""),
      withdrawal,
      operators: oldOperators.map((o) => o.id),
      newOperators: newOperators.map((o) => o.id),
      proofs: proofsKey,
      checkedOperators: allOperators,
    });
  const inputsKey = inputsKeyFor(
    manual ? manualDraftKey(draft) : proofWithdrawalKey(inputWithdrawal),
  );
  const inputsKeyRef = useRef(inputsKey);
  inputsKeyRef.current = inputsKey;
  const contextRef = useRef(context);
  contextRef.current = context;

  // ----- the signing step, read synchronously by the handlers
  const [state, setState] = useState<CeremonyState>(() =>
    initialCeremonyState(inputsKey),
  );
  const stateRef = useRef(state);
  const send = useCallback((event: CeremonyEvent) => {
    const next = ceremonyReducer(stateRef.current, event);
    stateRef.current = next;
    setState(next);
    return next;
  }, []);
  const [notice, setNoticeState] = useState<Notice>(null);
  const setNotice = useCallback((n: Notice) => setNoticeState(n), []);
  const [progress, setProgress] = useState<"ceremony" | "remove" | "register">(
    "ceremony",
  );
  const [copied, setCopiedState] = useState<string | null>(null);
  const copiedRef = useRef<string | null>(null);
  const setCopied = useCallback((text: string | null) => {
    copiedRef.current = text;
    setCopiedState(text);
  }, []);
  // The warning that the clipboard holds a command written when it was no
  // longer current, which the browser did not let the page clear. While it is
  // shown it is the page's only notice; the notice behind it shows once the
  // command is removed or a current copy replaced it.
  const [stale, setStaleState] = useState<Extract<
    CeremonyCopyNotice,
    { kind: "stale" }
  > | null>(null);
  const staleRef = useRef<typeof stale>(null);
  const setStale = useCallback((n: typeof stale) => {
    staleRef.current = n;
    setStaleState(n);
  }, []);
  // a clear asked for from the warning, which a later copy's write waits for
  const clearing = useRef<Promise<unknown>>(Promise.resolve());
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasted, setPasted] = useState("");
  const signed = state.step.status === "signed" ? state.step : null;
  // Once a manual request's ceremony was started, its validator is removed
  // from the cluster as the page asks, which ends the entry but not the steps
  // left. Credentials the API gives now do, whatever they are.
  // For the others, only a good read that gives something else does: a read
  // that failed, or none while the context is away, says nothing about them.
  const withdrawalChanged =
    signed &&
    (signed.manual
      ? inputWithdrawal !== null
      : credentials.isSuccess &&
        !sameWithdrawal(inputWithdrawal, {
          address: signed.request.withdrawalAddress,
          compounding: signed.request.compounding,
        }));
  // Another owner, network or mode; not a moment without any context.
  const contextChanged =
    signed && context !== null && context.key !== signed.contextKey;

  // A change of any input discards what was prepared or signed (applied while
  // rendering, so no render shows a command for other inputs). React may
  // discard such a render and the state it set, but not the ref, so both are
  // compared.
  // One failed credentials read keeps a signature at every step (below).
  // Once the ceremony was started, the owner is sent back to sign only for
  // another context or other credentials: a wallet that disconnects for a
  // moment or a stalled head keeps the step as well.
  // The inputs then stay different from the signed ones until they are back,
  // so a Copy meanwhile writes nothing (its own account read, and
  // `decideCeremonyStep`).
  const steps = [stateRef.current, state];
  const account = registration.account;
  const accountRef = useRef(account);
  accountRef.current = account;
  // The page's account read as it was when the read for a request was started
  // at a click: older than that read, so it does not speak against it.
  const olderRead = useRef<{ id: number; account: typeof account } | null>(
    null,
  );
  // The signatures an account read for their context gives another nonce for.
  const outdated =
    progress === "ceremony" && account.status === "ready"
      ? steps.filter(
          ({ step }) =>
            step.status === "signed" &&
            account.contextKey === step.contextKey &&
            (!Number.isSafeInteger(account.nonce) ||
              BigInt(account.nonce) !== step.request.nonce),
        )
      : [];
  const accountIsOlder =
    outdated.length > 0 &&
    account.status === "ready" &&
    outdated.every(
      ({ step }) =>
        step.status === "signed" &&
        olderRead.current?.id === step.id &&
        olderRead.current.account === account &&
        // a nonce only goes up: a read from before the click can be behind
        // the click's read, never ahead of it
        Number.isSafeInteger(account.nonce) &&
        BigInt(account.nonce) < step.request.nonce,
    );
  // A failed credentials read says nothing about the credentials: a signature
  // made for the last good read stays, with everything else as signed, and so
  // does a request that is prepared or still open in the wallet, whose
  // signature then counts when it arrives. The inputs differ from the
  // request's until the next good read, so a Copy or a Next meanwhile does
  // nothing. A manual entry ends on a failed read.
  const credentialsFailed = credentials.isError;
  const credentialsFailedRef = useRef(credentialsFailed);
  credentialsFailedRef.current = credentialsFailed;
  const keptOnFailedRead = ({ step, inputs }: CeremonyState) =>
    credentialsFailed &&
    step.status !== "empty" &&
    !step.manual &&
    inputs ===
      inputsKeyFor(
        proofWithdrawalKey({
          address: step.request.withdrawalAddress,
          compounding: step.request.compounding,
        }),
      );
  if (
    (progress === "ceremony" || withdrawalChanged || contextChanged) &&
    steps.some((s) => s.inputs !== inputsKey && !keptOnFailedRead(s))
  ) {
    const wasSigned = steps.some((s) => s.step.status === "signed");
    send({ type: "inputs", inputs: inputsKey });
    setProgress("ceremony");
    setPasteOpen(false);
    setPasted("");
    if (wasSigned) {
      setNoticeState({ text: NOTICE.changedAfterSign });
      setCopiedState(null);
      copiedRef.current = null;
    }
    if (draftEnded && (savedDraft.address || savedDraft.type)) {
      setNoticeState({ text: NOTICE.manualEnded });
    }
  }
  // An account read for this context with another nonce than the one signed
  // (the owner registered meanwhile) discards the signature as well, unless
  // the read is older than the one the signature was made with.
  else if (outdated.length > 0 && !accountIsOlder) {
    send({ type: "reset" });
    setNoticeState({ text: NOTICE.changedAfterSign });
    setCopiedState(null);
    copiedRef.current = null;
  }
  // The older read is replaced, so the page does not keep a nonce that the
  // click's own read has passed. A new read that gives another nonce than the
  // one signed discards the signature (above).
  useEffect(() => {
    if (accountIsOlder) void requestAccount();
  }, [accountIsOlder, requestAccount]);

  const awaiting = state.step.status === "awaiting";

  // ----- the gate: both operator sets must be able to run the ceremony
  const gate: OperatorsCheck | null =
    health.reply === undefined && (health.isLoading || health.isFetching)
      ? null
      : checkCeremonyOperators(
          allOperators,
          health.isSuccess ? health.reply : undefined,
        );

  // ----- the command for the signed request
  let command: string | null = null;
  let commandError: string | null = null;
  // a manual request's command is not offered once its ceremony was started
  if (signed && gate?.ok && !(signed.manual && progress !== "ceremony")) {
    try {
      command = ceremonyCommandFor(
        {
          request: signed.request,
          message: signed.message,
          signature: signed.signature,
          signer: signed.signer,
          dkgVersion: gate.version,
        },
        os,
      );
    } catch (error) {
      commandError = requestNotice(error);
    }
  }
  const shownRef = useRef<string | null>(null);
  // the release whose image the shown command runs
  const shownVersionRef = useRef<string | null>(null);
  const gateVersion = gate?.ok ? gate.version : null;
  useLayoutEffect(() => {
    shownRef.current = command;
    shownVersionRef.current = command === null ? null : gateVersion;
  }, [command, gateVersion]);

  // ----- checks made when the owner signs or pastes a signature
  const isMounted = useMountedState();
  const confirmInputs = useCallback(
    async () =>
      (await (manual
        ? manualValues !== null && confirmEmptyWithdrawal(credentials)
        : confirmWithdrawal(withdrawal, credentials))) &&
      isMounted() &&
      inputsKeyRef.current === inputsKey,
    [manual, manualValues, withdrawal, credentials, isMounted, inputsKey],
  );

  /** Reads the account and prepares the request for the inputs shown now. */
  const prepare = useCallback(async () => {
    const ctx = contextRef.current;
    const key = inputsKeyRef.current;
    if (!ctx || ctx.mode !== "pop" || ctx.deployment === "mainnet") {
      return null;
    }
    const owner = String(form.getValues("ownerAddress") ?? "");
    if (
      !isReshare &&
      (!isAddress(owner) || !isAddressEqual(owner as Address, ctx.owner))
    ) {
      setNotice({ text: NOTICE.ownerKept(ctx.owner) });
      return null;
    }
    if (!withdrawalAddress || !proofs.data || !allOperators.length) return null;
    // decided again from the context, whatever the page offered
    if (manual && manualScopeFor(ctx)?.key !== manual.key) return null;
    const known = accountRef.current;
    const account: AccountReadResult = await readRegistrationAccount(ctx, {
      isCurrent: (c) => contextRef.current?.key === c.key,
    }).catch(() => ({ ok: false, reason: "unavailable" }) as const);
    if (!account.ok) {
      // a reply behind the highest nonce seen: the wallet is not asked
      setNotice({ text: accountNotice(account, "sign") });
      void requestAccount();
      return null;
    }
    if (inputsKeyRef.current !== key) return null;
    let request: CeremonyRequest;
    try {
      request = buildCeremonyRequest({
        kind: isReshare ? "reshare" : "resign",
        network: ctx.deployment,
        chainId: ctx.chainId,
        registry: ctx.registry,
        owner: ctx.owner,
        nonce: account.nonce,
        withdrawalAddress,
        compounding,
        operators: oldOperators,
        ...(isReshare ? { newOperators } : {}),
        validators: proofs.data.validators,
      });
    } catch (error) {
      setNotice({ text: requestNotice(error) });
      return null;
    }
    const verified = await verifyCeremonyProofs(request);
    if (!verified.ok) {
      setNotice({
        text: `The proofs file does not match this cluster: the proof of operator ${verified.operator} for validator ${verified.validator + 1} is not signed by the operator in its place. Upload the proofs file of this cluster.`,
      });
      return null;
    }
    if (
      !isMounted() ||
      inputsKeyRef.current !== key ||
      contextRef.current?.key !== ctx.key
    ) {
      return null;
    }
    const message = ceremonySigningMessage(request);
    const next = send({
      type: "prepare",
      inputs: key,
      contextKey: ctx.key,
      request,
      message,
      ...(manual ? { manual: true } : {}),
    });
    if (next.step.status !== "prepared") return null;
    olderRead.current = { id: next.step.id, account: known };
    return { id: next.step.id, request, message };
  }, [
    form,
    isMounted,
    isReshare,
    manual,
    manualScopeFor,
    withdrawalAddress,
    compounding,
    allOperators,
    proofs.data,
    oldOperators,
    newOperators,
    requestAccount,
    send,
    setNotice,
  ]);

  /** Whether this request still waits for its signature. */
  const isOpen = useCallback((id: number) => {
    const { step } = stateRef.current;
    return (
      (step.status === "prepared" || step.status === "awaiting") &&
      step.id === id
    );
  }, []);

  /**
   * For a manual entry, the last thing before the wallet is asked and before
   * a signature counts: the account has the nonce of the request, and the API
   * still has no credentials. The credentials are asked for last, so nothing
   * that ended the entry during either read is missed. Says what is wrong, if
   * anything.
   */
  const checkManual = useCallback(
    async ({ id, request }: { id: number; request: CeremonyRequest }) => {
      const ctx = contextRef.current;
      const known = accountRef.current;
      const account = ctx
        ? await readRegistrationAccount(ctx, {
            isCurrent: (c) => contextRef.current?.key === c.key,
          }).catch(() => null)
        : null;
      // changed or ended meanwhile: nothing left to ask the API about
      if (!isOpen(id)) return NOTICE.manualEnded;
      if (!account?.ok) {
        void requestAccount();
        return accountNotice(account, "sign");
      }
      if (!(await confirmInputs())) return NOTICE.manualEnded;
      // the page may have read the account once more meanwhile
      const now = accountRef.current;
      const nonces = [
        account.nonce,
        ...(now !== known &&
        now.status === "ready" &&
        now.contextKey === account.contextKey
          ? [now.nonce]
          : []),
      ];
      if (nonces.every((nonce) => nonce === Number(request.nonce))) return null;
      void requestAccount();
      return NOTICE.nonceChanged;
    },
    [isOpen, confirmInputs, requestAccount],
  );

  /** Checks a signature for a prepared request and keeps it if it matches. */
  const accept = useCallback(
    async (
      prepared: { id: number; request: CeremonyRequest; message: string },
      signature: Hex,
    ) => {
      // a late answer for a manual entry that was changed or has ended
      if (manual && !isOpen(prepared.id)) return false;
      const check = await ceremonySignature.checkSignature({
        message: prepared.message,
        owner: prepared.request.owner,
        signature,
      });
      if (!check.ok) {
        // as above, for one that ended while the signature was checked
        if (manual && !isOpen(prepared.id)) return false;
        send({ type: "failed", id: prepared.id });
        setNotice({
          text:
            check.reason === "unavailable"
              ? NOTICE.signatureUnavailable
              : NOTICE.signatureWrong,
        });
        return false;
      }
      const problem = manual && (await checkManual(prepared));
      if (problem) {
        if (isOpen(prepared.id)) {
          setNotice({ text: problem });
          send({ type: "reset" });
        }
        return false;
      }
      const next = send({
        type: "signature",
        id: prepared.id,
        signature,
        signer: check.signer,
      });
      if (next.step.status !== "signed" || next.step.id !== prepared.id) {
        // The request was discarded while its signature was on the way (the
        // wallet's prompt can stay open for minutes): the owner is told why
        // nothing came of it. A manual entry has said so when it ended.
        if (!manual) setNotice({ text: NOTICE.changedAfterSign });
        return false;
      }
      setNotice(null);
      setCopied(null);
      return true;
    },
    [
      manual,
      isOpen,
      checkManual,
      ceremonySignature,
      send,
      setNotice,
      setCopied,
    ],
  );

  const signing = useRef(false);
  const walletPending = useRef(false);
  const sign = useCallback(async () => {
    if (signing.current) {
      // Sign is offered again when the request was discarded while the
      // wallet's prompt for it is still open
      if (walletPending.current) setNotice({ text: NOTICE.walletPending });
      return;
    }
    signing.current = true;
    try {
      setNotice(null);
      if (!manual && !(await confirmInputs())) return;
      const prepared = await prepare();
      if (!prepared) return;
      const problem = manual && (await checkManual(prepared));
      if (problem) {
        if (isOpen(prepared.id)) {
          setNotice({ text: problem });
          send({ type: "reset" });
        }
        return;
      }
      // The wallet is asked only for a request that is still open: one that
      // was discarded while it was checked does not become awaited.
      const { step } = send({ type: "request", id: prepared.id });
      if (step.status !== "awaiting" || step.id !== prepared.id) return;
      let signature: Hex;
      try {
        walletPending.current = true;
        signature = await ceremonySignature
          .requestSignature(prepared.message)
          .finally(() => (walletPending.current = false));
      } catch {
        if (
          stateRef.current.step.status === "awaiting" &&
          stateRef.current.step.id === prepared.id
        ) {
          setNotice({ text: NOTICE.walletRefused });
        }
        send({ type: "failed", id: prepared.id });
        return;
      }
      await accept(prepared, signature);
    } finally {
      signing.current = false;
    }
  }, [
    manual,
    isOpen,
    confirmInputs,
    checkManual,
    prepare,
    send,
    ceremonySignature,
    accept,
    setNotice,
  ]);

  // ----- a signature the owners made elsewhere (a multisig)
  const openSignatureModal = async () => {
    if (await confirmInputs()) setPasteOpen(true);
  };
  const submitPasted = useCallback(async () => {
    const signature = parseCeremonySignature(pasted);
    setPasteOpen(false);
    setPasted("");
    if (!signature) {
      setNotice({ text: NOTICE.signatureWrong });
      return;
    }
    setNotice(null);
    // for a manual entry, confirmed when the signature is accepted
    if (!manual && !(await confirmInputs())) return;
    const s = stateRef.current;
    const current =
      (s.step.status === "prepared" || s.step.status === "awaiting") &&
      s.step.inputs === inputsKeyRef.current
        ? {
            id: s.step.id,
            request: s.step.request,
            message: s.step.message,
          }
        : await prepare();
    if (!current) return;
    await accept(current, signature);
  }, [manual, pasted, confirmInputs, prepare, accept, setNotice]);

  // ----- copy and Next: decided on what is still current when they act
  const decideClick = useCallback(
    async (
      effect: "copy" | "next",
      started: { id: number; command: string },
    ): Promise<{
      decision: CeremonyStepDecision;
      /** Decides again on what is current now, with the same reads. */
      atEffect: () => CeremonyStepDecision;
      operators?: OperatorsCheck;
    }> => {
      const ctx = contextRef.current;
      const account: AccountReadResult = ctx
        ? await readRegistrationAccount(ctx, {
            isCurrent: (c) => contextRef.current?.key === c.key,
          }).catch(() => ({ ok: false, reason: "unavailable" }) as const)
        : { ok: false, reason: "context-changed" };
      const decide = (
        healthCheck: FurtherCheckResult,
        effectAt: number | undefined,
      ) =>
        decideCeremonyStep({
          effect,
          started,
          state: stateRef.current,
          inputsNow: inputsKeyRef.current,
          account,
          health: healthCheck,
          effectAt,
          shownNow: shownRef.current,
          copiedNow: copiedRef.current,
        });
      const now = performance.now();
      const first = decide({ passed: true, receivedAt: now }, now);
      if (first.action === "hold") {
        return { decision: first, atEffect: () => first };
      }
      // the operators' health is asked for once the account read is in, so
      // its reply is as new as it can be when the click takes effect
      const fresh = await health.readFresh(allOperators);
      const operators: OperatorsCheck = fresh.ok
        ? checkCeremonyOperators(allOperators, fresh.reply)
        : { ok: false, reason: "health-unavailable" };
      const checked: FurtherCheckResult = {
        // the operators must still be on the release the shown command runs
        passed: operators.ok && operators.version === shownVersionRef.current,
        receivedAt: fresh.ok ? fresh.receivedAt : performance.now(),
      };
      // The credentials of a manual entry are asked for last, so nothing takes
      // effect after they appeared. Without a clear answer the signature goes.
      if (manual && !(await confirmInputs())) {
        const { step } = stateRef.current;
        if (step.status === "signed" && step.id === started.id) {
          send({ type: "reset" });
          setCopied(null);
        }
        const ended = { action: "hold", reason: "inputs-changed" } as const;
        return { decision: ended, atEffect: () => ended, operators };
      }
      return {
        decision: decide(checked, performance.now()),
        atEffect: () => decide(checked, performance.now()),
        operators,
      };
    },
    [health, allOperators, manual, confirmInputs, send, setCopied],
  );

  const holdNotice = useCallback(
    (
      d: Extract<CeremonyStepDecision, { action: "hold" }>,
      at: "copy" | "next",
      operators?: OperatorsCheck,
    ): Notice => {
      switch (d.reason) {
        case "unavailable":
          return { text: NOTICE.account(at) };
        case "nonce-behind":
          return { text: NOTICE.accountBehind(at) };
        case "not-signed":
        case "inputs-changed":
          // the signature is kept through a failed credentials read
          if (
            d.reason === "inputs-changed" &&
            !manual &&
            credentialsFailedRef.current
          ) {
            return {
              text: NOTICE.credentials(at),
              retry: () => void refetchCredentials(),
              whileCredentialsFail: true,
            };
          }
          return {
            text: manual ? NOTICE.manualEnded : NOTICE.changedAfterSign,
          };
        case "context-changed":
        case "nonce-changed":
          return { text: NOTICE.changedAfterSign };
        case "not-ready":
        case "aged":
          return operators &&
            !operators.ok &&
            operators.reason === "operator-issue"
            ? { text: NOTICE.operators(operators.issues, at) }
            : { text: NOTICE.health(at), retry: () => void health.refetch() };
        case "changed":
        case "not-copied":
          return { text: NOTICE.changedDuring(at) };
      }
    },
    [health, manual, refetchCredentials],
  );

  /** A hold on the account means the signed nonce may be stale: sign again. */
  const afterHold = useCallback(
    (d: Extract<CeremonyStepDecision, { action: "hold" }>) => {
      if (d.reason === "nonce-changed" || d.reason === "context-changed") {
        send({ type: "reset" });
        setCopied(null);
      }
      if (
        d.reason === "unavailable" ||
        d.reason === "nonce-behind" ||
        d.reason === "nonce-changed" ||
        d.reason === "context-changed"
      ) {
        void requestAccount();
      }
    },
    [send, setCopied, requestAccount],
  );

  const copyClicks = useRef(0);
  const copy = useCallback(async () => {
    const s = stateRef.current;
    const shown = shownRef.current;
    if (s.step.status !== "signed" || !shown) return;
    const click = ++copyClicks.current;
    const started = { id: s.step.id, command: shown };
    let operators: OperatorsCheck | undefined;
    let atEffect: (() => CeremonyStepDecision) | undefined;
    const decided = decideClick("copy", started).then((r) => {
      operators = r.operators;
      atEffect = r.atEffect;
      return r.decision;
    });
    const outcome = await copyCeremonyCommand({
      decided,
      clipboard: browserClipboard(),
      // called only once the click's decision is in
      atEffect: () =>
        atEffect ? atEffect() : { action: "hold", reason: "not-ready" },
      // the command is written only after the clears asked for until then
      before: () => clearing.current,
    });
    const result = ceremonyCopyResult({
      view: { copied: copiedRef.current, stale: staleRef.current !== null },
      outcome,
      latest: click === copyClicks.current,
      command: started.command,
    });
    if (!result) return;
    setCopied(result.view.copied);
    const own =
      result.notice.kind === "stale" ? result.notice.behind : result.notice;
    setNotice(
      own.kind === "hold"
        ? holdNotice(own.decision, "copy", operators)
        : own.kind === "refused"
          ? { text: NOTICE.clipboard }
          : own.kind === "cleared"
            ? { text: NOTICE.cleared }
            : null,
    );
    setStale(result.notice.kind === "stale" ? result.notice : null);
    if ("decision" in outcome) afterHold(outcome.decision);
  }, [decideClick, holdNotice, afterHold, setCopied, setNotice, setStale]);

  /**
   * Removes the stale command from the clipboard, as a clear made in the
   * owner's click on the warning's Retry; if the browser refuses it again,
   * the warning stays and says so.
   */
  const removeStale = useCallback(() => {
    if (!staleRef.current) return;
    // called within the click, which the browser may require for a write
    const cleared = (async () => {
      await browserClipboard().writeText("");
      return true;
    })().catch(() => false);
    clearing.current = cleared;
    void cleared.then((ok) => {
      // judged on what the page shows when the clear takes effect: a copy
      // may have taken effect meanwhile
      const r = ceremonyClearResult({
        view: { copied: copiedRef.current, stale: staleRef.current !== null },
        notice: staleRef.current ?? { kind: "none" },
        cleared: ok,
      });
      if (r.notice.kind === "cleared") {
        setCopied(null);
        setNotice({ text: NOTICE.cleared });
      }
      setStale(r.notice.kind === "stale" ? r.notice : null);
    });
  }, [setStale, setCopied, setNotice]);

  const shownNotice: Notice = stale
    ? { text: NOTICE.stale(stale.clearRefused), retry: removeStale }
    : notice?.whileCredentialsFail && !credentialsFailed
      ? null
      : notice;

  const nextClicks = useRef(0);
  const next = useCallback(async () => {
    const s = stateRef.current;
    const shown = shownRef.current;
    if (s.step.status !== "signed" || !shown) return;
    const click = ++nextClicks.current;
    const decided = await decideClick("next", {
      id: s.step.id,
      command: shown,
    });
    if (click !== nextClicks.current) return;
    // decided again at the moment the page goes on
    const d =
      decided.decision.action === "go" ? decided.atEffect() : decided.decision;
    const { operators } = decided;
    if (d.action === "go") {
      setNotice(null);
      setProgress("remove");
      return;
    }
    setNotice(holdNotice(d, "next", operators));
    afterHold(d);
  }, [decideClick, holdNotice, afterHold, setNotice]);

  // ----- the page
  const currentStep: ReshareSteps = !signed
    ? ReshareSteps.Signature
    : progress === "ceremony"
      ? ReshareSteps.Resign
      : progress === "remove"
        ? ReshareSteps.Remove
        : ReshareSteps.Register;
  const kindWord = isReshare ? "reshare" : "resign";
  const isHold = context?.mode === "hold";

  let signArea: ReactNode;
  if (!result.ok) {
    signArea = (
      <NoticeBox
        notice={{
          text:
            result.reason === "no-chain-data"
              ? "Reading the network state before the request can be signed."
              : "This network, wallet or registry cannot be used for a resign or reshare right now. Reconnect your wallet on the network of this cluster.",
        }}
      />
    );
  } else if (isHold) {
    signArea = <NoticeBox notice={{ text: NOTICE.hold }} />;
  } else if (!allOperators.length) {
    signArea = (
      <NoticeBox
        notice={{
          text: "The operator records do not agree. Select the operators again before signing.",
        }}
      />
    );
  } else if (gate === null) {
    signArea = (
      <Text className="text-gray-500">
        Asking the operators&apos; DKG nodes for their version.
      </Text>
    );
  } else if (!gate.ok) {
    signArea =
      gate.reason === "operator-issue" ? (
        <div className="flex flex-col gap-3">
          <NoticeBox notice={{ text: NOTICE.operators(gate.issues) }} />
          <Button
            as={Link}
            to="../select-operators?has_dkg_address=true"
            size="xl"
            className="w-full"
          >
            Change Operators
          </Button>
        </div>
      ) : (
        <NoticeBox
          notice={{
            text: "We could not check the operators' DKG nodes, so the request cannot be signed yet.",
            retry: () => void health.refetch(),
          }}
        />
      );
  } else if (withdrawalError) {
    signArea = (
      <NoticeBox
        notice={{
          text: withdrawalError,
          retry: () => void credentials.refetch(),
        }}
      />
    );
  } else {
    signArea = (
      <>
        {manual && (
          <ManualWithdrawalForm
            publicKey={manual.publicKey}
            draft={draft}
            onChange={setDraft}
            disabled={credentials.isFetching}
          />
        )}
        <div className="flex flex-row justify-between gap-1.5 w-full">
          <Button
            type="button"
            size="xl"
            className="w-full"
            onClick={() => void sign()}
            disabled={
              !ownerLocked ||
              !withdrawalAddress ||
              !proofs.data ||
              (!isMultiSign && awaiting)
            }
            isLoading={
              credentials.isFetching ||
              credentials.isPending ||
              (!isMultiSign && awaiting)
            }
          >
            {!isMultiSign && awaiting ? "Waiting for Confirmation..." : "Sign"}
          </Button>
          {isMultiSign && (
            <Button
              type="button"
              onClick={openSignatureModal}
              className="w-full"
              size="xl"
              variant="secondary"
              disabled={!ownerLocked || !withdrawalAddress || !proofs.data}
            >
              I Already Have Signatures
            </Button>
          )}
        </div>
      </>
    );
  }

  return (
    <Container
      variant="vertical"
      size="lg"
      className="py-5"
      backButtonLabel={"Pick Cluster"}
      navigateRoutePath={`/clusters/${clusterHash}/reshare/select-operators`}
    >
      <Form {...form}>
        <Card
          as="form"
          onSubmit={(e: FormEvent) => e.preventDefault()}
          className={`border ${currentStep === ReshareSteps.Signature ? "border-primary-500" : ""} w-full`}
        >
          <CardHeader
            title={
              <div className="flex w-full">
                <div className="flex w-full">
                  <Text className="text-primary-500">Step 1:</Text>&nbsp;
                  <Text>Signature</Text>
                </div>
                {currentStep > ReshareSteps.Signature && <CompletedBadge />}
              </div>
            }
          />
          {currentStep === ReshareSteps.Signature && (
            <div className="flex flex-col gap-4">
              <Text>
                To proceed with the {kindWord} ceremony, you must verify
                ownership by signing the requested changes using the wallet
                identified as your validator&apos;s owner address. The request
                names this network&apos;s registry, your account nonce, the
                withdrawal credentials, the operators and every proof.
              </Text>
              {isMultiSign && (
                <Text>
                  You will receive a request in your wallet to approve the{" "}
                  {kindWord}. Once all required signatories have signed it,
                  return here and provide the final signature to build the
                  ceremony command.
                </Text>
              )}
              {!isReshare && (
                <FormField
                  control={form.control}
                  name="ownerAddress"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Owner Address</FormLabel>
                      <FormControl>
                        <DkgAddressInput
                          field={field}
                          isAcceptedButtonDisabled={!field.value}
                          isInputDisabled={ownerLocked}
                          acceptedButtonLabel={ownerLocked ? "Change" : "Save"}
                          setIsInputDisabled={setOwnerLocked}
                          value={
                            ownerLocked
                              ? shortenAddress(String(field.value ?? ""))
                              : String(field.value ?? "")
                          }
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              )}
              <NoticeBox notice={shownNotice} />
              {!manual && withdrawal && gate?.ok && context?.mode === "pop" && (
                <div className="flex flex-col gap-1">
                  <Text variant="body-3-medium">
                    {withdrawal.compounding
                      ? "Compounding (0x02)"
                      : "Regular Withdrawals (0x01)"}
                  </Text>
                  <Text className="break-all">{withdrawal.address}</Text>
                </div>
              )}
              {signArea}
            </div>
          )}
        </Card>
      </Form>
      <Card
        className={`border ${currentStep === ReshareSteps.Resign ? "border-primary-500" : ""} w-full`}
      >
        <CardHeader
          title={
            <div className="flex w-full">
              <div className="flex w-full">
                <Text className="text-primary-500">Step 2:</Text>&nbsp;
                <Text>{isReshare ? "Reshare" : "Resign"} Validator</Text>
              </div>
              {currentStep > ReshareSteps.Resign && <CompletedBadge />}
            </div>
          }
          description={
            <div className="flex flex-col gap-6">
              <Text>
                Redistribute your validator&apos;s keyshares to a new set of
                cluster operators by starting the{" "}
                {isReshare ? "resharing" : "resigning"} ceremony.
              </Text>
              {currentStep >= ReshareSteps.Resign && (
                <div className="flex flex-col gap-6">
                  {currentStep === ReshareSteps.Resign && (
                    <div className="flex flex-col gap-6">
                      <Text>
                        Make sure{" "}
                        <Button
                          as="a"
                          href="https://docs.docker.com/engine/install"
                          variant="link"
                          size="xl"
                          target="_blank"
                        >
                          Docker is installed
                        </Button>{" "}
                        on the machine hosting the DKG client, and run the
                        command from the directory containing the proofs.json
                        file you signed for.
                      </Text>
                      <NoticeBox notice={shownNotice} />
                      {!gate?.ok && signArea}
                      {commandError && (
                        <NoticeBox notice={{ text: commandError }} />
                      )}
                    </div>
                  )}
                  {command && signed?.manual && (
                    <ManualWithdrawalValues
                      withdrawal={{
                        address: signed.request.withdrawalAddress,
                        compounding: signed.request.compounding,
                      }}
                      publicKey={signed.request.validators[0].publicKey}
                    />
                  )}
                  {command && (
                    <div>
                      <div className="flex justify-between">
                        <Text className="text-gray-500 text-[14px]">
                          Ceremony Command
                        </Text>
                        <div className="flex gap-1">
                          {(
                            [
                              ["windows", "Windows"],
                              ["mac", "MacOS"],
                              ["linux", "Linux"],
                            ] as const
                          ).map(([value, label]) => (
                            <Button
                              key={value}
                              size="sm"
                              type="button"
                              onClick={() =>
                                (useBulkActionContext.state.dkgReshareState.selectedOs =
                                  value)
                              }
                              className="font-bold text-xs h-auto py-1 px-4"
                              variant={os === value ? "secondary" : "outline"}
                            >
                              {label}
                            </Button>
                          ))}
                        </div>
                      </div>
                      <WindowsCommandLengthNotice command={command} os={os} />
                      <div className="flex bg-gray-700 text-gray-50 text-sm p-4 py-2 pr-2 rounded-lg items-center gap-4 w-full overflow-hidden">
                        <Text className="flex-1 overflow-hidden text-ellipsis whitespace-nowrap max-w-full">
                          {command}
                        </Text>
                        <Button
                          size="sm"
                          type="button"
                          className="h-8"
                          variant={copied === command ? "success" : "secondary"}
                          onClick={() => void copy()}
                        >
                          <Text>{copied === command ? "Copied" : "Copy"}</Text>
                          {copied === command ? (
                            <LuCheck
                              className="size-3 text-inherit"
                              strokeWidth="3"
                            />
                          ) : (
                            <LuCopy
                              className="size-3 text-inherit"
                              strokeWidth="2.5"
                            />
                          )}
                        </Button>
                      </div>
                    </div>
                  )}
                  {currentStep === ReshareSteps.Resign && (
                    <div className="flex flex-col gap-4">
                      <Text>
                        Experiencing issues initiating the ceremony? Explore
                        solutions in the{" "}
                        <Button
                          as="a"
                          href="https://docs.ssv.network/developers/tools/ssv-dkg-client/troubleshooting"
                          variant="link"
                          target="_blank"
                        >
                          troubleshooting guide.
                        </Button>
                      </Text>
                      <CeremonySummary isDkgReshareFlow />
                    </div>
                  )}
                </div>
              )}
            </div>
          }
        />
        {/* stays in place until the page goes on, so a signature discarded
            while Next is checked never looks like going on */}
        {progress === "ceremony" && (
          <Button
            size="xl"
            type="button"
            disabled={!command || copied !== command}
            onClick={() => void next()}
          >
            DKG Ceremony Initiated
          </Button>
        )}
      </Card>
      <RemoveValidatorsSection
        activateStep={() => undefined}
        clusterHash={clusterHash || ""}
        isCompletedStep={currentStep > ReshareSteps.Remove}
        isEnabled={currentStep === ReshareSteps.Remove}
        nextStep={() => setProgress("register")}
        validators={proofs.data?.validators || []}
      />
      <Card
        className={`border ${currentStep === ReshareSteps.Register ? "border-primary-500" : ""} w-full`}
      >
        <CardHeader
          title={
            <div className="flex">
              <Text className="text-primary-500">Step 4:</Text>&nbsp;
              <Text>Register Validator</Text>
            </div>
          }
          description="Register the validator with the generated key shares on the SSV Network, distributing them to your cluster operators."
        />
        {currentStep === ReshareSteps.Register && (
          <Button
            size="xl"
            as={Link}
            to={
              isReshare
                ? `/join/validator/keyshares`
                : `/join/validator/${clusterHash}/keyshares`
            }
          >
            Register Validator
          </Button>
        )}
      </Card>
      {pasteOpen && (
        <div
          style={{ backgroundColor: "rgba(11, 42, 60, 0.16)" }}
          className="fixed inset-0 z-50 flex items-center justify-center backdrop-blur-sm"
        >
          <div className="relative rounded-lg shadow-lg w-96">
            <Card
              as="form"
              onSubmit={(e: FormEvent) => {
                e.preventDefault();
                void submitPasted();
              }}
            >
              <div className="flex flex-col gap-6">
                <div className="flex flex-col gap-3">
                  <div className="flex flex-row justify-between items-center">
                    <Text className="font-bold text-xl">Submit Signatures</Text>
                    <button
                      type="button"
                      onClick={() => {
                        setPasteOpen(false);
                        setPasted("");
                      }}
                      className="text-gray-600 hover:text-gray-800"
                    >
                      &#10005;
                    </button>
                  </div>
                  <Text>
                    Insert the final signature your wallet&apos;s owners made
                    for this request
                  </Text>
                </div>
                <Input
                  value={pasted}
                  onChange={(e) => setPasted(e.target.value)}
                />
                <Button
                  type="submit"
                  size="xl"
                  className="w-full"
                  disabled={parseCeremonySignature(pasted) === null}
                >
                  Submit
                </Button>
              </div>
            </Card>
          </div>
        </div>
      )}
    </Container>
  );
};

export default ProofReshare;
