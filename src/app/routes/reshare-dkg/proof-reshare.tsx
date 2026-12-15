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
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import type { Address, Hex } from "viem";
import {
  getAddress,
  isAddress,
  isAddressEqual,
  sha256,
  stringToBytes,
} from "viem";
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
import type { useRegistrationContext } from "@/hooks/use-registration-context";
import { readRegistrationAccount } from "@/lib/registration/context-account";
import type { AccountReadResult } from "@/lib/registration/context-account";
import { getValidatorsWithdrawCredentials } from "@/api/validators.ts";
import {
  buildCeremonyRequest,
  ceremonyClearResult,
  ceremonyCommandFor,
  ceremonyCopyResult,
  ceremonyInputsKey,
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
  checkPopDkgOperators,
  DKG_VERSIONS,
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
  | { ok: true }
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
  return Object.keys(issues).length
    ? { ok: false, reason: "operator-issue", issues }
    : { ok: true };
};

const ISSUE_TEXT: Record<PopDkgOperatorIssue | "eth-client", string> = {
  "no-address": "has no DKG endpoint",
  "id-mismatch": "answers with another operator ID",
  unhealthy: "is not reachable",
  outdated: "runs an outdated DKG node",
  "version-missing": "did not report its DKG version",
  "version-old": `runs a DKG version older than ${DKG_VERSIONS.HOODI_POP}`,
  "version-other-release": `does not run ${DKG_VERSIONS.HOODI_POP}`,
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
  health: (at: "copy" | "next") =>
    at === "copy"
      ? "We could not check the operators' DKG nodes, so nothing was copied. Try again in a moment."
      : "We could not check the operators' DKG nodes, so you cannot continue yet. Try again in a moment.",
  operators: (issues: Record<number, string>, at?: "copy" | "next") =>
    `The proof DKG method is unavailable: ${issueList(issues)}. Every operator of the old and the new cluster must run ssv-dkg ${DKG_VERSIONS.HOODI_POP}${at === "copy" ? ", so nothing was copied" : at === "next" ? ", so you cannot continue yet" : ""}.`,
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

const unionOf = (a: Operator[], b: Operator[]) => {
  const all = new Map<number, Operator>();
  for (const o of [...a, ...b]) all.set(o.id, o);
  return [...all.values()].sort((x, y) => x.id - y.id);
};

const WITHDRAWAL_CREDENTIALS = /^0x(01|02)0{22}([0-9a-fA-F]{40})$/;

type Withdrawal =
  | { status: "reading" }
  | { status: "none" }
  | { status: "unsupported" }
  | { status: "known"; address: Address; compounding: boolean };

type Notice = { text: string; retry?: () => void } | null;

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
    () => unionOf(oldOperators, newOperators),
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
    withdrawAddress: Address | string;
    signature: string;
  }>({
    mode: "all",
    defaultValues: {
      ownerAddress: context?.owner ?? "",
      withdrawAddress: "",
      signature: "",
    },
  });
  const [ownerLocked, setOwnerLocked] = useState(true);
  // the owner field follows the connected owner until the owner edits it
  const contextOwner = context?.owner ?? "";
  useEffect(() => {
    if (contextOwner) form.setValue("ownerAddress", contextOwner);
  }, [contextOwner, form]);
  const [withdrawalLocked, setWithdrawalLocked] = useState(false);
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
  const credentials = useQuery({
    queryKey: ["ceremony-withdraw-credentials", publicKeys],
    queryFn: () => getValidatorsWithdrawCredentials(publicKeys),
    enabled: publicKeys.length > 0,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const withdrawal: Withdrawal = useMemo(() => {
    if (credentials.isLoading || !credentials.isFetched) {
      return { status: "reading" };
    }
    const raw = credentials.data?.withdraw_credentials;
    if (!raw) return { status: "none" };
    const m = WITHDRAWAL_CREDENTIALS.exec(raw);
    if (!m) return { status: "unsupported" };
    return {
      status: "known",
      address: getAddress(`0x${m[2]}`),
      compounding: m[1] === "02",
    };
  }, [credentials.isLoading, credentials.isFetched, credentials.data]);
  const withdrawalAddress =
    withdrawal.status === "known"
      ? withdrawal.address
      : withdrawal.status === "none" &&
          withdrawalLocked &&
          isAddress(values.withdrawAddress ?? "")
        ? getAddress(values.withdrawAddress)
        : null;
  const compounding = withdrawal.status === "known" && withdrawal.compounding;

  // ----- what the signed request depends on
  const proofsKey = useMemo(
    () =>
      proofs.data
        ? sha256(stringToBytes(JSON.stringify(proofs.data.validators)))
        : "none",
    [proofs.data],
  );
  const inputsKey = ceremonyInputsKey({
    contextKey: context?.key ?? null,
    owner: String(values.ownerAddress ?? ""),
    withdrawal: `${compounding ? "0x02" : "0x01"}:${withdrawalAddress ?? "none"}`,
    operators: oldOperators.map((o) => o.id),
    newOperators: newOperators.map((o) => o.id),
    proofs: proofsKey,
  });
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

  // A change of any input discards what was prepared or signed (applied while
  // rendering, so no render shows a command for other inputs).
  if (progress === "ceremony" && stateRef.current.inputs !== inputsKey) {
    const wasSigned = stateRef.current.step.status === "signed";
    send({ type: "inputs", inputs: inputsKey });
    if (wasSigned) {
      setNoticeState({ text: NOTICE.changedAfterSign });
      setCopiedState(null);
      copiedRef.current = null;
    }
  }
  // An account read for this context with another nonce than the one signed
  // (the owner registered meanwhile) discards the signature as well.
  const account = registration.account;
  const step = stateRef.current.step;
  if (
    progress === "ceremony" &&
    step.status === "signed" &&
    account.status === "ready" &&
    account.contextKey === step.contextKey &&
    (!Number.isSafeInteger(account.nonce) ||
      BigInt(account.nonce) !== step.request.nonce)
  ) {
    send({ type: "reset" });
    setNoticeState({ text: NOTICE.changedAfterSign });
    setCopiedState(null);
    copiedRef.current = null;
  }

  const signed = state.step.status === "signed" ? state.step : null;
  const awaiting = state.step.status === "awaiting";

  // ----- the command for the signed request
  let command: string | null = null;
  let commandError: string | null = null;
  if (signed) {
    try {
      command = ceremonyCommandFor(
        {
          request: signed.request,
          message: signed.message,
          signature: signed.signature,
          signer: signed.signer,
        },
        os,
      );
    } catch (error) {
      commandError = requestNotice(error);
    }
  }
  const shownRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    shownRef.current = command;
  }, [command]);

  // ----- the gate: both operator sets must be able to run the ceremony
  const gate: OperatorsCheck | null =
    health.reply === undefined && (health.isLoading || health.isFetching)
      ? null
      : checkCeremonyOperators(allOperators, health.reply);

  // ----- checks made when the owner signs or pastes a signature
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
    if (!withdrawalAddress || !proofs.data) return null;
    const account: AccountReadResult = await readRegistrationAccount(ctx, {
      isCurrent: (c) => contextRef.current?.key === c.key,
    }).catch(() => ({ ok: false, reason: "unavailable" }) as const);
    if (!account.ok) {
      setNotice({ text: NOTICE.account("sign") });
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
    if (inputsKeyRef.current !== key || contextRef.current?.key !== ctx.key) {
      return null;
    }
    const message = ceremonySigningMessage(request);
    const next = send({
      type: "prepare",
      inputs: key,
      contextKey: ctx.key,
      request,
      message,
    });
    if (next.step.status !== "prepared") return null;
    return { id: next.step.id, request, message };
  }, [
    form,
    isReshare,
    withdrawalAddress,
    compounding,
    proofs.data,
    oldOperators,
    newOperators,
    requestAccount,
    send,
    setNotice,
  ]);

  /** Checks a signature for a prepared request and keeps it if it matches. */
  const accept = useCallback(
    async (
      prepared: { id: number; request: CeremonyRequest; message: string },
      signature: Hex,
    ) => {
      const check = await ceremonySignature.checkSignature({
        message: prepared.message,
        owner: prepared.request.owner,
        signature,
      });
      if (!check.ok) {
        send({ type: "failed", id: prepared.id });
        setNotice({
          text:
            check.reason === "unavailable"
              ? NOTICE.signatureUnavailable
              : NOTICE.signatureWrong,
        });
        return false;
      }
      const next = send({
        type: "signature",
        id: prepared.id,
        signature,
        signer: check.signer,
      });
      if (next.step.status !== "signed" || next.step.id !== prepared.id) {
        return false;
      }
      setNotice(null);
      setCopied(null);
      return true;
    },
    [ceremonySignature, send, setNotice, setCopied],
  );

  const signing = useRef(false);
  const sign = useCallback(async () => {
    if (signing.current) return;
    signing.current = true;
    try {
      setNotice(null);
      const prepared = await prepare();
      if (!prepared) return;
      send({ type: "request", id: prepared.id });
      let signature: Hex;
      try {
        signature = await ceremonySignature.requestSignature(prepared.message);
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
  }, [prepare, send, ceremonySignature, accept, setNotice]);

  // ----- a signature the owners made elsewhere (a multisig)
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasted, setPasted] = useState("");
  const submitPasted = useCallback(async () => {
    const signature = parseCeremonySignature(pasted);
    setPasteOpen(false);
    setPasted("");
    if (!signature) {
      setNotice({ text: NOTICE.signatureWrong });
      return;
    }
    setNotice(null);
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
  }, [pasted, prepare, accept, setNotice]);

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
        passed: operators.ok,
        receivedAt: fresh.ok ? fresh.receivedAt : performance.now(),
      };
      return {
        decision: decide(checked, performance.now()),
        atEffect: () => decide(checked, performance.now()),
        operators,
      };
    },
    [health, allOperators],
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
        case "not-signed":
        case "inputs-changed":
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
    [health],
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
  } else if (withdrawal.status === "unsupported") {
    signArea = (
      <NoticeBox
        notice={{
          text: "These validators do not have 0x01 or 0x02 withdrawal credentials, which a resign or reshare keeps. They cannot be resigned here.",
        }}
      />
    );
  } else {
    signArea = (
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
            withdrawal.status === "reading" || (!isMultiSign && awaiting)
          }
        >
          {!isMultiSign && awaiting ? "Waiting for Confirmation..." : "Sign"}
        </Button>
        {isMultiSign && (
          <Button
            type="button"
            onClick={() => setPasteOpen(true)}
            className="w-full"
            size="xl"
            variant="secondary"
            disabled={!ownerLocked || !withdrawalAddress || !proofs.data}
          >
            I Already Have Signatures
          </Button>
        )}
      </div>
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
              {withdrawal.status === "none" && (
                <FormField
                  control={form.control}
                  name="withdrawAddress"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Set Withdrawal Address</FormLabel>
                      <FormControl>
                        <DkgAddressInput
                          field={field}
                          isAcceptedButtonDisabled={
                            !field.value || !isAddress(String(field.value))
                          }
                          isInputDisabled={withdrawalLocked}
                          acceptedButtonLabel={
                            withdrawalLocked ? "Change" : "Confirm"
                          }
                          setIsInputDisabled={setWithdrawalLocked}
                          value={String(field.value ?? "")}
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              )}
              <NoticeBox notice={shownNotice} />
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
                      {commandError && (
                        <NoticeBox notice={{ text: commandError }} />
                      )}
                    </div>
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
