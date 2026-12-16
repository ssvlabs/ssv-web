import { KeysharesErrorAlert } from "@/components/keyshares/keyshares-error-alert";
import { OperatorAvatar } from "@/components/operator/operator-avatar";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Container } from "@/components/ui/container";
import { JSONFileUploader } from "@/components/ui/file-upload";

import {
  ProofValidatorsSelectionTable,
  ValidatorsSelectionTable,
} from "@/components/cluster/validators-selection-table";
import { Input } from "@/components/ui/input";
import { NavigateBackBtn } from "@/components/ui/navigate-back-btn";
import { Spacer } from "@/components/ui/spacer";
import { Text } from "@/components/ui/text";
import {
  useRegisterValidatorContext,
  useSelectedOperatorIds,
} from "@/guard/register-validator-guard";
import { useAccount } from "@/hooks/account/use-account";
import { useCluster } from "@/hooks/cluster/use-cluster";
import { useKeysharesValidation } from "@/hooks/keyshares/use-keyshares-validation";
import { useKeysharesValidatorsList } from "@/hooks/keyshares/use-keyshares-validators-state-validation";
import {
  useImportCapacity,
  useOperatorsUsability,
} from "@/hooks/keyshares/use-operators-usability";
import { useRegistrationContext } from "@/hooks/use-registration-context";
import { useSSVNetworkDetails } from "@/hooks/use-ssv-network-details";
import { usesUnboundPath } from "@/lib/registration/generate";
import {
  importReducer,
  initialImportState,
  keysharesDigest,
  readImportOperators,
  readValidatorRegistration,
  runProofImport,
} from "@/lib/registration/import";
import {
  confirmImportNext,
  importNextState,
  proofImportModel,
  uploadPathFor,
  type ProofImportModel,
} from "@/lib/registration/selection";
import { createClusterHash } from "@/lib/utils/cluster";
import { cn } from "@/lib/utils/tw";
import {
  type ComponentPropsWithoutRef,
  type FC,
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { useNavigate } from "react-router-dom";
import { ref } from "valtio";
import { Tooltip } from "@/components/ui/tooltip";
import { globals } from "@/config";
import { links } from "@/config/links";
import type { ClusterSize } from "@/components/operator/operator-picker/operator-cluster-size-picker.tsx";

export type GenerateKeySharesOfflineProps = {
  // TODO: Add props or remove this type
};

type FCProps = FC<
  Omit<ComponentPropsWithoutRef<"div">, keyof GenerateKeySharesOfflineProps> &
    GenerateKeySharesOfflineProps
>;

const clusterSizesMap = {
  [globals.CLUSTER_SIZES.QUAD_CLUSTER]:
    globals.FIXED_VALIDATORS_COUNT_PER_CLUSTER_SIZE.QUAD_CLUSTER,
  [globals.CLUSTER_SIZES.SEPT_CLUSTER]:
    globals.FIXED_VALIDATORS_COUNT_PER_CLUSTER_SIZE.SEPT_CLUSTER,
  [globals.CLUSTER_SIZES.DECA_CLUSTER]:
    globals.FIXED_VALIDATORS_COUNT_PER_CLUSTER_SIZE.DECA_CLUSTER,
  [globals.CLUSTER_SIZES.TRISKAIDEKA_CLUSTER]:
    globals.FIXED_VALIDATORS_COUNT_PER_CLUSTER_SIZE.TRISKAIDEKA_CLUSTER,
};

const LegacyUploadKeyshares: FCProps = ({ ...props }) => {
  const account = useAccount();
  const navigate = useNavigate();

  const { state } = useRegisterValidatorContext;
  const context = useRegisterValidatorContext();
  const validatedShares = useKeysharesValidation(
    context.keysharesFile.files?.[0] ?? null,
  );

  const operatorIds = useSelectedOperatorIds();

  const { query: validators } = useKeysharesValidatorsList(
    validatedShares.data,
    {
      enabled: validatedShares.isSuccess,
    },
  );

  const cluster = useCluster(createClusterHash(account.address!, operatorIds));
  const operatorsUsability = useOperatorsUsability(
    {
      account: account.address!,
      operatorIds,
      additionalValidators: validators.data?.tags.available.length,
    },
    { enabled: validatedShares.isSuccess },
  );

  const maxAddable = Math.min(
    operatorsUsability.data?.maxAddableValidators || 0,
    validators.data?.tags.available.length || 0,
    clusterSizesMap[state.clusterSize],
  );

  useEffect(() => {
    if (
      state.selectedValidatorsCount < 1 ||
      state.selectedValidatorsCount > maxAddable ||
      isNaN(state.selectedValidatorsCount)
    ) {
      state.selectedValidatorsCount = maxAddable;
    }
  }, [state, validators.data?.tags.available.length, maxAddable]);

  useEffect(() => {
    state.clusterSize = operatorIds.length as ClusterSize;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [operatorIds.length]);

  const submit = () => {
    state.shares =
      validators.data?.tags.available
        .slice(0, context.selectedValidatorsCount)
        .map((share) => share.payload) || [];

    // if (cluster.data)
    //   return navigate(`/join/validator/${cluster.data.clusterId}/funding`);
    navigate("../effective-balance");
  };

  const canProceed =
    Boolean(validators.data?.tags.available.length) &&
    !operatorsUsability.data?.hasExceededValidatorsLimit &&
    !operatorsUsability.data?.hasPermissionedOperators &&
    context.selectedValidatorsCount > 0 &&
    context.selectedValidatorsCount <= maxAddable;

  return (
    <Container
      variant="vertical"
      size={validators.data?.sharesWithStatuses?.length ? "xl" : "default"}
      className="h-full py-6"
    >
      <NavigateBackBtn by="history" />
      <div className="flex gap-6 w-full">
        <Card className="flex-1 h-fit" {...props}>
          <Text variant="headline4">Enter KeyShares File</Text>
          <JSONFileUploader
            files={context.keysharesFile.files ?? []}
            onValueChange={(files) => {
              state.keysharesFile.files = files ? ref(files) : [];
            }}
            isError={validatedShares.isError}
            error={<KeysharesErrorAlert error={validatedShares.error} />}
            isLoading={validatedShares.isLoading || validators.isLoading}
            loadingText={
              validatedShares.isLoading
                ? "Validating keyshares..."
                : validators.isLoading
                  ? `Processing ${validatedShares.data?.length} validators...`
                  : undefined
            }
          />

          {validators.data?.sharesWithStatuses.length && (
            <div className="space-y-2">
              <Text variant="body-3-medium" className="text-gray-500">
                Keyshares Summary
              </Text>
              <div className="flex items-center w-full gap-2 justify-between">
                <Text variant="body-2-medium">Validators</Text>
                <Text variant="body-2-medium">
                  {validators.data?.sharesWithStatuses?.length}
                </Text>
              </div>
              <div className="flex gap-2">
                <Text variant="body-2-medium" className="pr-2">
                  Operators
                </Text>
                <Spacer />
                {operatorsUsability.data?.operators?.map(
                  ({ operator, isUsable }) => (
                    <div
                      className="flex flex-1 max-w-8 flex-col items-center"
                      key={operator.id}
                    >
                      <Tooltip content={operator.validators_count}>
                        <OperatorAvatar
                          variant="circle"
                          src={operator.logo}
                          className={cn("border", {
                            "border-error-500": !isUsable,
                            "border-transparent": isUsable,
                          })}
                        />
                      </Tooltip>
                      <Text
                        className={cn("text-[10px] text-gray-500 font-medium", {
                          "text-error-500": !isUsable,
                        })}
                      >
                        ID:{operator.id.toString()}
                      </Text>
                    </div>
                  ),
                )}
              </div>
            </div>
          )}

          {operatorsUsability.data?.hasPermissionedOperators ? (
            <Alert variant="warning">
              <AlertDescription>
                One of your chosen operators is a permissioned operator. Please
                select an alternative operator.
              </AlertDescription>
            </Alert>
          ) : (operatorsUsability?.data?.maxAddableValidators ?? 0) <
            (validators.data?.tags.available.length ?? 0) ? (
            <Alert variant="warning">
              <AlertDescription>
                The number of validators you wish to onboard would exceed the
                maximum validator capacity for one of your selected operators.
                You may proceed with onboarding only {maxAddable} validators.
              </AlertDescription>
            </Alert>
          ) : null}
        </Card>
        {Boolean(validators.data?.sharesWithStatuses?.length) && (
          <Card className="flex-1">
            <div className="flex items-center gap-1 justify-between">
              <Text variant="headline4" className="flex-1">
                Selected Validators
              </Text>
              <div className="flex items-center gap-1 justify-between">
                <Button
                  disabled={context.selectedValidatorsCount <= 1}
                  variant="secondary"
                  onClick={() =>
                    (state.selectedValidatorsCount = Math.max(
                      state.selectedValidatorsCount - 1,
                      1,
                    ))
                  }
                >
                  -
                </Button>
                <Input
                  className="w-16 px-0"
                  inputProps={{ className: "text-center" }}
                  value={context.selectedValidatorsCount}
                  onChange={(ev) => {
                    const value = ev.target.value;
                    if (/^\d+$/.test(value)) {
                      const number = Number(value);
                      if (number > maxAddable) {
                        state.selectedValidatorsCount = maxAddable;
                      } else {
                        state.selectedValidatorsCount = number;
                      }
                    }
                  }}
                />
                <Button
                  disabled={context.selectedValidatorsCount === maxAddable}
                  onClick={() =>
                    (state.selectedValidatorsCount = Math.min(
                      state.selectedValidatorsCount + 1,
                      maxAddable,
                    ))
                  }
                  variant="secondary"
                >
                  +
                </Button>
              </div>
            </div>
            {Boolean(validators.data?.tags.incorrect.length) && (
              <Alert variant="error">
                <AlertDescription>
                  Validators within this file have an incorrect{" "}
                  <Button
                    as="a"
                    variant="link"
                    target="_blank"
                    href={links.INCORRECT_OWNER_NONCE_LINK}
                  >
                    registration nonce
                  </Button>
                  . Please split the validator keys to new key shares aligned
                  with the correct one.
                </AlertDescription>
              </Alert>
            )}
            <ValidatorsSelectionTable
              taggedValidators={
                validators.data?.tags || {
                  registered: [],
                  incorrect: [],
                  available: [],
                  all: [],
                }
              }
              sharesWithStatuses={validators.data?.sharesWithStatuses || []}
              selectedAmount={context.selectedValidatorsCount}
            />
            <Button
              isLoading={cluster.isLoading}
              size="xl"
              onClick={submit}
              disabled={!canProceed}
            >
              Next
            </Button>
          </Card>
        )}
      </div>
    </Container>
  );
};

LegacyUploadKeyshares.displayName = "GenerateKeySharesOffline";

/**
 * Hoodi: today's upload before the hold, a notice on hold or while the
 * registration context is blocked, and the import with proofs in proof mode.
 */
const HoodiUploadKeyshares: FCProps = (props) => {
  const network = useSSVNetworkDetails();
  const registration = useRegistrationContext();
  const path = uploadPathFor(network?.networkId, registration.result);
  return path === "legacy" || path === "unbound" ? (
    <LegacyUploadKeyshares {...props} />
  ) : (
    <ProofUploadKeyshares {...props} registration={registration} />
  );
};

/** Mainnet keeps today's upload; Hoodi goes through the registration context. */
export const UploadKeyshares: FCProps = (props) => {
  const network = useSSVNetworkDetails();
  return usesUnboundPath(network?.networkId) ? (
    <LegacyUploadKeyshares {...props} />
  ) : (
    <HoodiUploadKeyshares {...props} />
  );
};

UploadKeyshares.displayName = "UploadKeyshares";

type Registration = ReturnType<typeof useRegistrationContext>;

const readBytes = async (upload: File) =>
  new Uint8Array(await upload.arrayBuffer());

const ProofUploadKeyshares: FC<
  ComponentPropsWithoutRef<"div"> & { registration: Registration }
> = ({ registration, ...props }) => {
  const navigate = useNavigate();
  const account = useAccount();
  const { state } = useRegisterValidatorContext;
  const context = useRegisterValidatorContext();
  const selectedOperatorIds = useSelectedOperatorIds();
  const [importState, dispatch] = useReducer(importReducer, initialImportState);
  const { result, account: accountState, ready, requestAccount } = registration;

  // the chosen file, read once per selection and identified by its bytes
  const file = context.keysharesFile.files?.[0] ?? null;
  const tokens = useRef(0);
  useEffect(() => {
    if (!file) {
      dispatch({ type: "file-cleared" });
      return;
    }
    tokens.current += 1;
    const token = tokens.current;
    dispatch({ type: "file-selected", token });
    readBytes(file).then(
      (bytes) => dispatch({ type: "file-read", token, bytes }),
      () => dispatch({ type: "file-unreadable", token }),
    );
  }, [file]);

  // the account's nonce, read for the current context
  useEffect(() => {
    if (
      result.ok &&
      result.context.mode === "pop" &&
      accountState.status === "idle"
    ) {
      void requestAccount();
    }
  }, [result, accountState.status, requestAccount]);
  useEffect(() => {
    const again = () => {
      if (document.visibilityState === "hidden") return;
      void requestAccount();
    };
    window.addEventListener("focus", again);
    document.addEventListener("visibilitychange", again);
    return () => {
      window.removeEventListener("focus", again);
      document.removeEventListener("visibilitychange", again);
    };
  }, [requestAccount]);

  const imported =
    importState.run.status === "done" && importState.run.outcome.ok
      ? importState.run.outcome.keyshares
      : null;
  const capacity = useImportCapacity({
    account: account.address,
    operatorIds: imported?.operatorIds ?? [],
    enabled: imported !== null,
  });

  const model = proofImportModel({
    registration: { result, account: accountState, ready },
    operatorIds: selectedOperatorIds,
    state: importState,
    capacity,
  });
  const latest = useRef(model);
  latest.current = model;

  // the run the current file, context and operators need
  const runs = useRef(0);
  const currentRun = useRef<string | null>(null);
  currentRun.current = model.run?.key ?? null;
  const startRun = useCallback(
    (run: NonNullable<ProofImportModel["run"]>, bytes: Uint8Array) => {
      runs.current += 1;
      const runId = runs.current;
      dispatch({ type: "run-started", runId, key: run.key });
      const isCurrent = () => currentRun.current === run.key;
      void runProofImport(
        bytes,
        { context: run.context, operatorIds: run.operatorIds },
        {
          readOperators: (ids) => readImportOperators(run.context, ids),
          readRegistration: (publicKey) =>
            readValidatorRegistration(run.context, publicKey, { isCurrent }),
          isCurrent,
        },
      ).then((outcome) =>
        dispatch({ type: "run-finished", runId, key: run.key, outcome }),
      );
    },
    [],
  );
  const runKey = model.run?.key ?? null;
  useEffect(() => {
    const run = latest.current.run;
    if (!run || importState.file.status !== "read") return;
    if (importState.run.status !== "idle" && importState.run.key === run.key)
      return;
    startRun(run, importState.file.bytes);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runKey, importState.file, importState.run.status]);

  // Next hands on what is shown, if it is still what the page shows once the
  // file has been read again
  const [nextRefused, setNextRefused] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const submit = async () => {
    const clicked = model;
    setChecking(true);
    setNextRefused(null);
    const decision = await confirmImportNext(clicked, {
      readDigest: async () => {
        const now = state.keysharesFile.files?.[0];
        return now ? keysharesDigest(await readBytes(now)) : null;
      },
      current: () => latest.current,
    });
    setChecking(false);
    if (!decision.ok) {
      setNextRefused(
        decision.reason === "file-changed"
          ? "The keyshares file changed since it was checked. It is checked again."
          : "The selection changed before Next. Please review it and continue again.",
      );
      return;
    }
    const patch = importNextState(decision);
    state.shares = patch.shares;
    state.sharesImport = ref(patch.sharesImport);
    state.sharesBinding = patch.sharesBinding;
    state.selectedValidatorsCount = patch.selectedValidatorsCount;
    navigate("../effective-balance");
  };

  // the owner's count, kept only for this selection
  const [typed, setTyped] = useState<string | null>(null);
  useEffect(() => setTyped(null), [model.selectionKey]);
  const choose = (count: number) => {
    if (!model.selectionKey) return;
    dispatch({ type: "choose", key: model.selectionKey, count });
  };
  const typedCount =
    typed !== null && /^\d+$/.test(typed) ? Number(typed) : null;
  const typedTooMany = typedCount !== null && typedCount > model.limit;

  const busy =
    importState.file.status === "reading" ||
    (model.phase === "waiting" && importState.run.status === "running");
  const notice = model.notice;
  const showRows = model.rows.length > 0;

  return (
    <Container
      variant="vertical"
      size={showRows ? "xl" : "default"}
      className="h-full py-6"
    >
      <NavigateBackBtn by="history" />
      <div className="flex gap-6 w-full">
        <Card className="flex-1 h-fit" {...props}>
          <Text variant="headline4">Enter KeyShares File</Text>
          <JSONFileUploader
            files={context.keysharesFile.files ?? []}
            onValueChange={(files) => {
              state.keysharesFile.files = files ? ref(files) : [];
            }}
            isError={model.phase === "refused"}
            error={notice?.text}
            isLoading={busy}
            loadingText={
              importState.file.status === "reading"
                ? "Reading keyshares..."
                : "Validating keyshares..."
            }
          />
          {notice && model.phase !== "refused" && (
            <Alert variant={notice.kind === "info" ? "default" : notice.kind}>
              <AlertDescription>
                {notice.text}
                {notice.retry === "account" && (
                  <Button variant="link" onClick={() => void requestAccount()}>
                    Retry
                  </Button>
                )}
              </AlertDescription>
            </Alert>
          )}
          {notice && model.phase === "refused" && (
            <Alert variant="error">
              <AlertDescription>
                {notice.text}
                {notice.retry === "import" &&
                  model.run &&
                  importState.file.status === "read" && (
                    <Button
                      variant="link"
                      onClick={() => {
                        if (model.run && importState.file.status === "read")
                          startRun(model.run, importState.file.bytes);
                      }}
                    >
                      Retry
                    </Button>
                  )}
              </AlertDescription>
            </Alert>
          )}
          {imported && (
            <div className="space-y-2">
              <Text variant="body-3-medium" className="text-gray-500">
                Keyshares Summary
              </Text>
              <div className="flex items-center w-full gap-2 justify-between">
                <Text variant="body-2-medium">Validators</Text>
                <Text variant="body-2-medium">
                  {imported.validators.length}
                </Text>
              </div>
              <div className="flex items-center w-full gap-2 justify-between">
                <Text variant="body-2-medium">Operators</Text>
                <Text variant="body-2-medium">
                  {imported.operatorIds.join(", ")}
                </Text>
              </div>
            </div>
          )}
          {/* a checked file whose validators cannot be selected yet */}
          {!showRows && model.run && imported && model.phase !== "refused" && (
            <Button size="xl" disabled>
              Next
            </Button>
          )}
        </Card>
        {showRows && (
          <Card className="flex-1">
            <div className="flex items-center gap-1 justify-between">
              <Text variant="headline4" className="flex-1">
                Selected Validators
              </Text>
              <div className="flex items-center gap-1 justify-between">
                <Button
                  disabled={model.limit < 1 || model.selectedCount <= 1}
                  variant="secondary"
                  onClick={() => choose(Math.max(model.selectedCount - 1, 1))}
                >
                  -
                </Button>
                <Input
                  className="w-16 px-0"
                  aria-label="Validators to register"
                  inputProps={{ className: "text-center" }}
                  disabled={model.limit < 1}
                  value={
                    typed ??
                    (model.selectedCount ? String(model.selectedCount) : "")
                  }
                  onChange={(ev) => {
                    const value = ev.target.value;
                    if (value !== "" && !/^\d+$/.test(value)) return;
                    setTyped(value);
                    if (value === "") dispatch({ type: "withdraw" });
                    else choose(Number(value));
                  }}
                />
                <Button
                  disabled={
                    model.limit < 1 || model.selectedCount >= model.limit
                  }
                  onClick={() =>
                    choose(Math.min(model.selectedCount + 1, model.limit))
                  }
                  variant="secondary"
                >
                  +
                </Button>
              </div>
            </div>
            {typedTooMany && (
              <Alert variant="error">
                <AlertDescription>
                  At most {model.limit} validators can be registered now;{" "}
                  {typed} is not selected.
                </AlertDescription>
              </Alert>
            )}
            {model.rows.some((r) => r.status === "incorrect") && (
              <Alert variant="error">
                <AlertDescription>
                  Validators within this file have an incorrect{" "}
                  <Button
                    as="a"
                    variant="link"
                    target="_blank"
                    href={links.INCORRECT_OWNER_NONCE_LINK}
                  >
                    registration nonce
                  </Button>
                  . Please split the validator keys to new key shares aligned
                  with the correct one.
                </AlertDescription>
              </Alert>
            )}
            {nextRefused && (
              <Alert variant="warning">
                <AlertDescription>{nextRefused}</AlertDescription>
              </Alert>
            )}
            <ProofValidatorsSelectionTable rows={model.rows} />
            <Button
              size="xl"
              isLoading={checking}
              onClick={() => void submit()}
              disabled={!model.canProceed || checking}
            >
              Next
            </Button>
          </Card>
        )}
      </div>
    </Container>
  );
};
