import { getCluster } from "@/api/cluster";
import { ClusterAdditionalFundingSummary } from "@/components/cluster/cluster-additional-funding-summary";
import { ClusterFundingSummary } from "@/components/cluster/cluster-funding-summary";
import { OperatorDetails } from "@/components/operator/operator-details";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Container } from "@/components/ui/container";
import { Divider } from "@/components/ui/divider";
import { Input } from "@/components/ui/input";
import { NavigateBackBtn } from "@/components/ui/navigate-back-btn";
import { Text } from "@/components/ui/text";
// import { WithAllowance } from "@/components/with-allowance/with-allowance";
import {
  useRegisterValidatorContext,
  useSelectedOperatorIds,
} from "@/guard/register-validator-guard";
import { useAccount } from "@/hooks/account/use-account";
import {
  getClusterQueryOptions,
  useCluster,
} from "@/hooks/cluster/use-cluster";
import { useClusterPageParams } from "@/hooks/cluster/use-cluster-page-params";
import { useClusterRunway } from "@/hooks/cluster/use-cluster-runway";
import { usePaginatedAccountClusters } from "@/hooks/cluster/use-paginated-account-clusters";
import { useOperators } from "@/hooks/operator/use-operators";
import { withTransactionModal } from "@/lib/contract-interactions/utils/useWaitForTransactionReceipt";
import { useBulkRegisterValidator } from "@/lib/contract-interactions/hooks/setter";
import { useRegisterValidator } from "@/lib/contract-interactions/hooks/setter";
import { track } from "@/lib/analytics/mixpanel";
import { queryClient } from "@/lib/react-query";
import { bigintifyNumbers } from "@/lib/utils/bigint";
import {
  createClusterHash,
  toSolidityCluster,
  getDefaultClusterData,
} from "@/lib/utils/cluster";
import { computeDailyAmount } from "@/lib/utils/keystore";
import { formatSSV } from "@/lib/utils/number";
import { retryPromiseUntilSuccess, wait } from "@/lib/utils/promise";
import type { Address } from "abitype";
import type { FC } from "react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useNavigate } from "react-router-dom";
import { getAccount, getPublicClient, readContract } from "@wagmi/core";
import { config } from "@/wagmi/config";
import { GetterABI } from "@/lib/abi/getter";
import { SetterABI } from "@/lib/abi/setter";
import {
  getSSVNetworkDetails,
  useSSVNetworkDetails,
} from "@/hooks/use-ssv-network-details";
import { useRegistrationContext } from "@/hooks/use-registration-context";
import { isContractWallet } from "@/hooks/account/use-account";
import {
  useMultisigTransactionModal,
  useTransactionModal,
} from "@/signals/modal";
import { canAccountUseOperator } from "@/lib/utils/operator";
import type { RegistrationContext } from "@/lib/registration/context";
import { readRegistrationAccount } from "@/lib/registration/context-account";
import { readChainObservation } from "@/lib/registration/context-chain";
import {
  readImportOperators,
  readValidatorRegistration,
} from "@/lib/registration/import";
import type {
  FinalCheckIo,
  IntentInput,
  SubmissionIntent,
  WalletRequest,
} from "@/lib/registration/submit";
import {
  askWalletAccount,
  askWalletChain,
  confirmationView,
  outcomeToShow,
  readSubmissionCapacity,
  readSubmissionCluster,
  readSubmissionFile,
  registrationAccountKey,
  runFinalCheck,
  runRegistrationCheck,
  sendFromOwner,
  submissionIntent,
  submissionPathFor,
  carriesShareProofs,
  submissionRefusalText,
  submissionScope,
  submissionTelemetry,
} from "@/lib/registration/submit";
import type {
  AfterMinedResult,
  SentReceipt,
} from "@/lib/registration/submit-session";
import {
  busyAttempt,
  createSubmitter,
  latestAttempt,
  markOutcomeShown,
  markTodaySent,
  minedNonceFloor,
  outcomeShown,
  readReceiptBlock,
  submissionSession,
} from "@/lib/registration/submit-session";

type LastCheck = (
  pageCluster: ReturnType<typeof getDefaultClusterData>,
  send: (request: WalletRequest) => unknown,
) => unknown;

const TodayRegisterValidatorConfirmation: FC<{
  /** Hoodi before the hold: the chain's mode, read at the click. */
  lastCheck?: LastCheck;
  refusal?: string | null;
}> = ({ lastCheck, refusal: lastCheckRefusal }) => {
  const inCluster = Boolean(useClusterPageParams().clusterHash);
  const [ownRefusal, setOwnRefusal] = useState<string | null>(null);
  const refusal = lastCheckRefusal ?? ownRefusal;

  const navigate = useNavigate();
  const accountClusters = usePaginatedAccountClusters();

  const account = useAccount();
  const { shares, depositAmount, fundingDays, effectiveBalance } =
    useRegisterValidatorContext();
  const isBulk = shares.length > 1;

  const operatorIds = useSelectedOperatorIds();
  const operators = useOperators(operatorIds);

  const clusterHash = createClusterHash(account.address!, operatorIds);
  const clusterQuery = useCluster(clusterHash, {
    retry: false,
  });

  const clusterRunway = useClusterRunway(clusterHash, {
    deltaEffectiveBalance: effectiveBalance,
    deltaBalance: depositAmount,
  });

  const displayFundingDays = inCluster
    ? Number(clusterRunway.data?.runway ?? 0n)
    : fundingDays;

  const registerValidator = useRegisterValidator();
  const bulkRegisterValidator = useBulkRegisterValidator();

  const isPending =
    registerValidator.isPending || bulkRegisterValidator.isPending;

  const handleRegisterValidator = () => {
    if (shares.length === 0)
      return setOwnRefusal(submissionRefusalText("no-shares"));
    // This page sends the shares as they are. Shares with proofs were made
    // for a registration on a network that checks them (what Back, then
    // Forward, and a network change leave of an import), never for this one.
    if (!lastCheck && carriesShareProofs(shares))
      return setOwnRefusal(submissionRefusalText("unbound-shares"));
    const clusterData = clusterQuery.data
      ? toSolidityCluster(clusterQuery.data)
      : getDefaultClusterData();
    const [share] = shares;

    const options = withTransactionModal({
      variant: "2-step",
      onMined: async () => {
        track("Validator Registered", {
          validators_amount: shares.length,
          status: "success",
        });

        await retryPromiseUntilSuccess(() =>
          getCluster(clusterHash)
            .then(
              (cluster) =>
                cluster &&
                clusterData.validatorCount !== cluster?.validatorCount,
            )
            .catch(() => false),
        );

        accountClusters.query.refetch();

        await queryClient.refetchQueries({
          queryKey: getClusterQueryOptions(clusterHash).queryKey,
        });

        return () =>
          navigate(`../success?operatorIds=${operatorIds.join(",")}`);
      },
      onError: (error) => {
        track("Validator Registered", {
          validators_amount: shares.length,
          status: "error",
          error_message: error?.message ?? "unknown error",
        });
      },
    });

    if (lastCheck)
      // the request the last check decided on, with today's options
      return lastCheck(clusterData, (request) =>
        request.functionName === "registerValidator"
          ? registerValidator.write({ ...request, options })
          : bulkRegisterValidator.write({ ...request, options }),
      );

    if (shares.length === 1)
      return registerValidator.write({
        args: {
          cluster: clusterData,
          operatorIds: bigintifyNumbers(operatorIds),
          publicKey: share.publicKey as Address,
          sharesData: share.sharesData as Address,
        },
        value: depositAmount,
        options,
      });

    return bulkRegisterValidator.write({
      args: {
        cluster: clusterData,
        operatorIds: bigintifyNumbers(operatorIds),
        publicKeys: shares.map((share) => share.publicKey as Address),
        sharesData: shares.map((share) => share.sharesData as Address),
      },
      value: depositAmount,
      options,
    });
  };

  return (
    <Container
      data-testid="create-cluster-register-confirmation-page"
      variant="vertical"
      className="py-6"
    >
      <NavigateBackBtn
        data-testid="create-cluster-register-confirmation-back-btn"
        by="history"
      />
      <Card className="w-full">
        <div className="flex justify-between w-full">
          <Text
            data-testid="create-cluster-register-confirmation-title"
            variant="headline4"
          >
            Transaction Details
          </Text>
          {isBulk && (
            <Badge
              data-testid="create-cluster-register-confirmation-validators-count-badge"
              variant="success"
            >
              {shares.length} Validators
            </Badge>
          )}
        </div>
        {shares.length === 1 && (
          <div className="space-y-2">
            <Text variant="body-3-semibold" className="text-gray-500">
              Validator Public Key
            </Text>
            <Input
              data-testid="create-cluster-register-confirmation-pubkey-input"
              disabled
              value={shares[0].publicKey}
            />
          </div>
        )}
        <div className="space-y-2">
          <Text variant="body-3-semibold" className="text-gray-500">
            Selected Operators
          </Text>
          {operators.data?.map((operator) => (
            <div className="flex justify-between" key={operator.public_key}>
              <OperatorDetails operator={operator} />
              <div className="text-end space-y-1">
                <Text variant="body-2-medium">
                  {formatSSV(
                    computeDailyAmount(
                      BigInt(operator.eth_fee),
                      displayFundingDays,
                    ),
                  )}{" "}
                  ETH
                </Text>
                <Text variant="body-3-medium" className="text-gray-500">
                  /{displayFundingDays} days
                </Text>
              </div>
            </div>
          ))}
        </div>
        <Divider />
        {inCluster ? (
          <ClusterAdditionalFundingSummary />
        ) : (
          <ClusterFundingSummary
            operators={operators.data ?? []}
            fundingDays={fundingDays}
            effectiveBalance={effectiveBalance}
          />
        )}
        {refusal && (
          <div
            role="alert"
            data-submission-notice="refused"
            className="text-error-500"
          >
            <Text variant="body-3-medium">{refusal}</Text>
          </div>
        )}
        {/*<WithAllowance size="xl" amount={depositAmount}>*/}
        <Button
          data-testid="create-cluster-register-confirmation-submit-btn"
          size="xl"
          isLoading={isPending}
          isActionBtn
          onClick={handleRegisterValidator}
        >
          Register Validator
        </Button>
        {/*</WithAllowance>*/}
      </Card>
    </Container>
  );
};

TodayRegisterValidatorConfirmation.displayName =
  "TodayRegisterValidatorConfirmation";

// ---------------------------------------------------------------------------
// Hoodi: the last check before the wallet, in both modes
// ---------------------------------------------------------------------------

/** Scopes with a request of today's page in the wallet or on its way. */
const todayInFlight = new Set<string>();

const nowSeconds = () => Math.floor(Date.now() / 1000);

const currentWallet = () => {
  const account = getAccount(config);
  return {
    address: account.address,
    chainId: account.chainId,
    isConnected: account.isConnected,
    connector: account.connector?.uid,
  };
};

/** The connected wallet's own answer to which chain it is on, asked now. */
const askConnectedWalletChain = async () =>
  askWalletChain(
    await getAccount(config)
      .connector?.getProvider()
      .catch(() => null),
  );

/** The connected wallet's own answer to which account it uses, asked now. */
const askConnectedWalletAccount = async () =>
  askWalletAccount(
    await getAccount(config)
      .connector?.getProvider()
      .catch(() => null),
  );

/** A request that would go out without a chain the wallet confirmed. */
const unconfirmedChain = () =>
  Object.assign(new Error("No confirmed chain for this request."), {
    name: "ChainMismatchError",
  });

type WizardState = (typeof useRegisterValidatorContext)["state"];

/** The page's raw inputs, as the wizard holds them now. */
const intentInputOf = (
  state: WizardState,
  operatorIds: readonly number[],
  inCluster: boolean,
): IntentInput => ({
  shares: state.shares,
  sharesBinding: state.sharesBinding,
  sharesImport: state.sharesImport,
  selectedValidatorsCount: state.selectedValidatorsCount,
  operatorIds,
  depositAmount: state.depositAmount,
  inCluster,
});

const readChainFor = (chainId: number | undefined) => {
  const client = getPublicClient(config, { chainId });
  if (!client) return Promise.reject(new Error("no client"));
  return readChainObservation(client);
};

/** Every read of the final check, for the click's own context. */
const finalCheckIo = (page: {
  intent: () => ReturnType<typeof submissionIntent>;
  target: () => string;
  pageCluster: FinalCheckIo["pageCluster"];
  chosenKeyshares: () => File | null | undefined;
  onClusterRead?: (context: RegistrationContext, clusterHash: string) => void;
}): FinalCheckIo => ({
  intent: page.intent,
  wallet: currentWallet,
  entry: () => getSSVNetworkDetails(),
  target: page.target,
  readChain: () => readChainFor(getSSVNetworkDetails()?.networkId),
  hostNow: nowSeconds,
  readAccount: (context, isCurrent) =>
    readRegistrationAccount(context, { isCurrent }),
  readRegistration: (context, publicKey, isCurrent) =>
    readValidatorRegistration(context, publicKey, { isCurrent }),
  readCluster: (context, clusterHash) => {
    page.onClusterRead?.(context, clusterHash);
    return readSubmissionCluster(context, clusterHash);
  },
  readCapacity: (context, operatorIds) =>
    readSubmissionCapacity(context, operatorIds, {
      readOperators: readImportOperators,
      readLimit: () =>
        readContract(config, {
          abi: GetterABI,
          address: context.views,
          functionName: "getValidatorsPerOperatorLimit",
          chainId: context.chainId,
        }),
      canUse: (owner, operator) =>
        canAccountUseOperator(
          owner,
          operator as unknown as Parameters<typeof canAccountUseOperator>[1],
        ),
    }),
  readKeyshares: () => readSubmissionFile(page.chosenKeyshares()),
  pageCluster: page.pageCluster,
  minedNonce: (context) =>
    minedNonceFloor(submissionSession.get(), registrationAccountKey(context)),
});

/** Hoodi before the hold: today's page, its request decided at the click. */
const LegacyRegisterValidatorConfirmation: FC = () => {
  const inCluster = Boolean(useClusterPageParams().clusterHash);
  const { state } = useRegisterValidatorContext;
  const operatorIds = useSelectedOperatorIds();
  const operatorIdsRef = useRef(operatorIds);
  operatorIdsRef.current = operatorIds;
  const target = getSSVNetworkDetails()?.setterContractAddress ?? "";
  const targetRef = useRef(target);
  targetRef.current = target;
  const [refusal, setRefusal] = useState<string | null>(null);

  const lastCheck: LastCheck = (pageCluster, send) => {
    const wallet = currentWallet();
    const scope = submissionScope(wallet.chainId, wallet.address);
    const intent = submissionIntent(
      intentInputOf(state, operatorIdsRef.current, inCluster),
    );
    if (!intent.ok) return setRefusal(submissionRefusalText(intent.reason));
    if (todayInFlight.has(scope) || busyAttempt(submissionSession.get(), scope))
      return;
    todayInFlight.add(scope);
    setRefusal(null);
    const release = () => todayInFlight.delete(scope);
    void runFinalCheck(
      intent.intent,
      finalCheckIo({
        intent: () =>
          submissionIntent(
            intentInputOf(state, operatorIdsRef.current, inCluster),
          ),
        target: () => targetRef.current,
        pageCluster: () => pageCluster,
        chosenKeyshares: () => state.keysharesFile.files?.[0],
      }),
    )
      .then((decision) => {
        if (!decision.ok) {
          release();
          setRefusal(submissionRefusalText(decision.reason, decision.nonce));
          return;
        }
        // the success page keeps today's sentence for today's request
        markTodaySent(scope);
        return Promise.resolve(send(decision.request)).finally(release);
      })
      .catch(release);
  };

  return (
    <TodayRegisterValidatorConfirmation
      lastCheck={lastCheck}
      refusal={refusal}
    />
  );
};

LegacyRegisterValidatorConfirmation.displayName =
  "LegacyRegisterValidatorConfirmation";

// ----- proof mode: one attempt per click, kept for the page session ---------

const transactionModal = {
  initiated: () => {
    if (isContractWallet()) useMultisigTransactionModal.state.open();
  },
  pending: (hash: string) => {
    if (isContractWallet()) useMultisigTransactionModal.state.open();
    else
      useTransactionModal.state.open({
        hash,
        variant: "2-step",
        step: "pending",
      });
  },
  indexing: (hash: string) => {
    useMultisigTransactionModal.state.close();
    useTransactionModal.state.open({
      hash,
      variant: "2-step",
      step: "indexing",
    });
  },
  close: () => {
    useTransactionModal.state.close();
    useMultisigTransactionModal.state.close();
  },
};

/** Where each transaction of this page session went, by its hash. */
const sentByHash = new Map<string, SentTo>();

const readReceiptOn =
  (chainId: number | undefined) =>
  async (hash: string): Promise<SentReceipt | null> => {
    const client = getPublicClient(config, { chainId });
    if (!client) return null;
    const receipt = await client
      .getTransactionReceipt({ hash: hash as `0x${string}` })
      .catch(() => null);
    if (!receipt) return null;
    return {
      transactionHash: hash,
      status: receipt.status,
      blockNumber: receipt.blockNumber,
      blockHash: receipt.blockHash,
    };
  };

interface SentTo {
  context: RegistrationContext | null;
  clusterHash: string | null;
  validatorCount: number;
}

/** After a successful receipt: the block's place, then the cluster's count. */
const afterMinedFor =
  (sent: SentTo) =>
  async (receipt: SentReceipt): Promise<AfterMinedResult> => {
    const { context, clusterHash } = sent;
    if (!context) return { blockUnverified: true };
    const block = await readReceiptBlock(receipt, (blockNumber) =>
      getPublicClient(config, { chainId: context.chainId })?.getBlock({
        blockNumber,
      }),
    );
    if (block === "unverified") return { blockUnverified: true };
    if (block === "reorg" || !clusterHash)
      return { indexed: false, reorg: block === "reorg" };
    let indexed = false;
    await retryPromiseUntilSuccess(async () => {
      if (indexed) return true;
      const read = await readSubmissionCluster(context, clusterHash);
      indexed =
        read.ok &&
        read.cluster !== null &&
        read.cluster.validatorCount !== sent.validatorCount;
      return indexed;
    });
    void queryClient.refetchQueries({
      queryKey: ["paginated-my-account-clusters"],
    });
    await queryClient
      .refetchQueries({
        queryKey: getClusterQueryOptions(clusterHash).queryKey,
      })
      .catch(() => undefined);
    // the dashboard holds navigation while the transaction modal is open
    transactionModal.close();
    await wait(0);
    return { indexed, reorg: false };
  };

const reportOutcome = (
  attempt: Parameters<typeof submissionTelemetry>[0],
  error: unknown,
) => {
  if (attempt.phase !== "pending") transactionModal.close();
  const telemetry = submissionTelemetry(attempt, error);
  if (telemetry) track("Validator Registered", { ...telemetry });
};

type Registration = ReturnType<typeof useRegistrationContext>;

const BoundRegisterValidatorConfirmation: FC<{
  registration: Registration;
}> = ({ registration }) => {
  const inCluster = Boolean(useClusterPageParams().clusterHash);
  const navigate = useNavigate();
  const network = useSSVNetworkDetails();

  const account = useAccount();
  const context = useRegisterValidatorContext();
  const { state } = useRegisterValidatorContext;
  const { depositAmount, fundingDays, effectiveBalance } = context;

  const operatorIds = useSelectedOperatorIds();
  const operatorIdsRef = useRef(operatorIds);
  operatorIdsRef.current = operatorIds;
  const operators = useOperators(operatorIds);

  const clusterHash = createClusterHash(account.address!, operatorIds);
  const clusterRunway = useClusterRunway(clusterHash, {
    deltaEffectiveBalance: effectiveBalance,
    deltaBalance: depositAmount,
  });
  const displayFundingDays = inCluster
    ? Number(clusterRunway.data?.runway ?? 0n)
    : fundingDays;

  const registerValidator = useRegisterValidator();
  const bulkRegisterValidator = useBulkRegisterValidator();
  // the registry these hooks send to
  const target = getSSVNetworkDetails()?.setterContractAddress ?? "";
  const targetRef = useRef(target);
  targetRef.current = target;

  const intent = submissionIntent({
    shares: context.shares,
    sharesBinding: context.sharesBinding,
    sharesImport: context.sharesImport,
    selectedValidatorsCount: context.selectedValidatorsCount,
    operatorIds,
    depositAmount,
    inCluster,
  });
  const scope = submissionScope(network?.networkId, account.address);
  const session = useSyncExternalStore(
    submissionSession.subscribe,
    submissionSession.get,
  );
  const attempt = latestAttempt(session, scope);
  const view = confirmationView({
    intent,
    attempt,
    context: registration.result,
    shown: outcomeShown,
  });

  // the attempt this page reached the success page with
  const outcome = outcomeToShow({
    attempt,
    intent,
    shown: outcomeShown,
  });
  useEffect(() => {
    if (!outcome) return;
    const { id } = outcome;
    const to = `../success?operatorIds=${outcome.operatorIds.join(",")}`;
    // after the closed modal no longer holds navigation
    const timer = setTimeout(() => {
      if (outcomeShown(id)) return;
      markOutcomeShown(id);
      // the success page reports this attempt, for its own owner only
      navigate(to, { state: { registration: id } });
    }, 0);
    return () => clearTimeout(timer);
  }, [outcome, navigate]);

  const submitter = (sent: SentTo, chainId: number | undefined) =>
    createSubmitter({
      session: submissionSession,
      // the reads at the click, then the wallet's own chain and current
      // account, asked last
      check: (clicked: SubmissionIntent) =>
        runRegistrationCheck(clicked, {
          ...finalCheckIo({
            intent: () =>
              submissionIntent(
                intentInputOf(state, operatorIdsRef.current, inCluster),
              ),
            target: () => targetRef.current,
            pageCluster: getDefaultClusterData,
            chosenKeyshares: () => state.keysharesFile.files?.[0],
            onClusterRead: (c, hash) => {
              sent.context = c;
              sent.clusterHash = hash;
            },
          }),
          askWalletChain: askConnectedWalletChain,
          askWalletAccount: askConnectedWalletAccount,
        }),
      send: async (request, onHash) => {
        sent.validatorCount = request.args.cluster.validatorCount;
        // the request names the chain the wallet confirmed: the wallet
        // library asks the wallet again right before sending and refuses
        // another chain, and the wallet signs for this chain only; it goes
        // to the registry the click's check compared with the page's target
        const chainId = sent.context?.chainId as
          | (typeof config)["chains"][number]["id"]
          | undefined;
        const address = sent.context?.registry;
        if (!chainId || !address) throw unconfirmedChain();
        // the wallet names the click's owner as its current account once
        // more, right before the request, which names the owner as its
        // sender and goes through the connection that answered
        const connector = getAccount(config).connector;
        const hash = await sendFromOwner(
          sent.context?.owner,
          async () =>
            askWalletAccount(await connector?.getProvider().catch(() => null)),
          (account) => {
            transactionModal.initiated();
            return request.functionName === "registerValidator"
              ? registerValidator.mutation.writeContractAsync({
                  abi: SetterABI,
                  address,
                  functionName: "registerValidator",
                  args: [
                    request.args.publicKey,
                    request.args.operatorIds,
                    request.args.sharesData,
                    request.args.cluster,
                  ],
                  value: request.value,
                  chainId,
                  account,
                  connector,
                })
              : bulkRegisterValidator.mutation.writeContractAsync({
                  abi: SetterABI,
                  address,
                  functionName: "bulkRegisterValidator",
                  args: [
                    request.args.publicKeys,
                    request.args.operatorIds,
                    request.args.sharesData,
                    request.args.cluster,
                  ],
                  value: request.value,
                  chainId,
                  account,
                  connector,
                });
          },
        );
        sentByHash.set(hash.toLowerCase(), sent);
        onHash(hash);
        transactionModal.pending(hash);
        const client = getPublicClient(config, {
          chainId: sent.context?.chainId ?? chainId,
        });
        if (!client) throw new Error("no client");
        let replaced = false;
        const receipt = await client.waitForTransactionReceipt({
          hash,
          onReplaced: (replacement) => {
            if (replacement.reason !== "repriced") replaced = true;
          },
        });
        if (replaced) throw new Error("replaced");
        if (receipt.status === "success") transactionModal.indexing(hash);
        return {
          transactionHash: hash,
          status: receipt.status,
          blockNumber: receipt.blockNumber,
          blockHash: receipt.blockHash,
        };
      },
      afterMined: afterMinedFor(sent),
      readReceipt: readReceiptOn(sent.context?.chainId ?? chainId),
      onOutcome: reportOutcome,
    });

  const register = () => {
    const now = submissionIntent(
      intentInputOf(state, operatorIdsRef.current, inCluster),
    );
    if (!now.ok || todayInFlight.has(scope)) return;
    const sent: SentTo = {
      context: null,
      clusterHash: null,
      validatorCount: 0,
    };
    void submitter(sent, network?.networkId).click(now.intent, scope);
  };

  const checkAgain = () => {
    const hash = latestAttempt(submissionSession.get(), scope)?.hash;
    // without the sent request's own reads, nothing is taken as indexed
    const sent: SentTo = (hash && sentByHash.get(hash.toLowerCase())) || {
      context: null,
      clusterHash: null,
      validatorCount: 0,
    };
    void submitter(sent, network?.networkId).checkAgain(scope);
  };

  const count = view.count || context.shares.length;
  const publicKey = view.publicKeys[0] ?? context.shares[0]?.publicKey ?? "";
  const phase = attempt?.phase;
  const waiting = phase === "checking" || phase === "awaiting-wallet";

  return (
    <Container variant="vertical" className="py-6">
      <NavigateBackBtn by="history" />
      <Card className="w-full">
        <div
          className="flex justify-between w-full"
          data-submission-view
          data-count={view.count}
          data-public-keys={view.publicKeys.join(",").toLowerCase()}
          data-operator-ids={view.operatorIds.join(",")}
        >
          <Text variant="headline4">Transaction Details</Text>
          {count > 1 && <Badge variant="success">{count} Validators</Badge>}
        </div>
        {count === 1 && (
          <div className="space-y-2">
            <Text variant="body-3-semibold" className="text-gray-500">
              Validator Public Key
            </Text>
            <Input disabled value={publicKey} />
          </div>
        )}
        <div className="space-y-2">
          <Text variant="body-3-semibold" className="text-gray-500">
            Selected Operators
          </Text>
          {operators.data?.map((operator) => (
            <div className="flex justify-between" key={operator.public_key}>
              <OperatorDetails operator={operator} />
              <div className="text-end space-y-1">
                <Text variant="body-2-medium">
                  {formatSSV(
                    computeDailyAmount(
                      BigInt(operator.eth_fee),
                      displayFundingDays,
                    ),
                  )}{" "}
                  ETH
                </Text>
                <Text variant="body-3-medium" className="text-gray-500">
                  /{displayFundingDays} days
                </Text>
              </div>
            </div>
          ))}
        </div>
        <Divider />
        {inCluster ? (
          <ClusterAdditionalFundingSummary />
        ) : (
          <ClusterFundingSummary
            operators={operators.data ?? []}
            fundingDays={fundingDays}
            effectiveBalance={effectiveBalance}
          />
        )}
        {view.earlier && (
          <div role="status" data-submission-notice="earlier">
            <Text variant="body-3-medium">{view.earlier.text}</Text>
          </div>
        )}
        {view.notice && (
          <div
            role="alert"
            data-submission-notice={view.notice.kind}
            className="flex flex-col gap-2"
          >
            <Text variant="body-3-medium">{view.notice.text}</Text>
            {view.notice.action === "check-again" && (
              <Button variant="secondary" size="sm" onClick={checkAgain}>
                Check again
              </Button>
            )}
          </div>
        )}
        <Button
          size="xl"
          isLoading={waiting}
          loadingText={
            phase === "checking"
              ? "Checking before your wallet opens..."
              : undefined
          }
          disabled={!view.canRegister}
          isActionBtn
          onClick={register}
        >
          Register Validator
        </Button>
      </Card>
    </Container>
  );
};

BoundRegisterValidatorConfirmation.displayName =
  "BoundRegisterValidatorConfirmation";

/**
 * Hoodi: today's page before the hold, with the chain's mode read at the
 * click; the bound page for shares made or selected with a binding, on hold
 * and in proof mode.
 */
const HoodiRegisterValidatorConfirmation: FC = () => {
  const inCluster = Boolean(useClusterPageParams().clusterHash);
  const registration = useRegistrationContext();
  const context = useRegisterValidatorContext();
  const operatorIds = useSelectedOperatorIds();
  const intent = submissionIntent({
    shares: context.shares,
    sharesBinding: context.sharesBinding,
    sharesImport: context.sharesImport,
    selectedValidatorsCount: context.selectedValidatorsCount,
    operatorIds,
    depositAmount: context.depositAmount,
    inCluster,
  });
  const result = registration.result;
  const today =
    intent.ok &&
    intent.intent.mode === "legacy" &&
    (!result.ok || result.context.mode === "legacy");
  return today ? (
    <LegacyRegisterValidatorConfirmation />
  ) : (
    <BoundRegisterValidatorConfirmation registration={registration} />
  );
};

/** Shares that were made or selected with a binding never take today's page. */
const hasBoundShares = (state: {
  sharesBinding: unknown;
  sharesImport: unknown;
}) => state.sharesBinding !== null || state.sharesImport !== null;

/** Mainnet keeps today's page; Hoodi goes through the last check. */
export const RegisterValidatorConfirmation: FC = () => {
  const network = useSSVNetworkDetails();
  const context = useRegisterValidatorContext();
  return submissionPathFor(network?.networkId) === "unbound" &&
    !hasBoundShares(context) ? (
    <TodayRegisterValidatorConfirmation />
  ) : (
    <HoodiRegisterValidatorConfirmation />
  );
};

RegisterValidatorConfirmation.displayName = "RegisterValidatorConfirmation";
