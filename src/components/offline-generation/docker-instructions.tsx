import { WindowsCommandLengthNotice } from "@/components/offline-generation/windows-command-length-notice";
import {
  useState,
  useLayoutEffect,
  type ReactNode,
  type FormEventHandler,
  type FC,
} from "react";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { Spinner } from "@/components/ui/spinner";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip } from "@/components/ui/tooltip";
import {
  DKG_VERSIONS,
  generateSSVKeysDockerCMD,
  dkgInitCommandFor,
  offlineCommandKey,
  type OfflineCommandTarget,
  supportsCompounding,
  MIN_EFFECTIVE_BALANCE_GWEI,
  MAX_EFFECTIVE_BALANCE_GWEI,
} from "@/lib/utils/keyshares";
import type { Operator } from "@/types/api";
import { LuCheck, LuCopy } from "react-icons/lu";
import { useRegisterValidatorContext } from "@/guard/register-validator-guard";
import { useSSVAccount } from "@/hooks/use-ssv-account";
import { useQuery } from "@tanstack/react-query";
import type { Address } from "abitype";
import { useAccount } from "@/hooks/account/use-account";
import { isAddress } from "viem";
import { useCopyToClipboard } from "react-use";
import { stringifyBigints } from "@/lib/utils/bigint";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { BigNumberInput, NumberInput } from "@/components/ui/number-input";
import { useNavigate } from "react-router-dom";
import { cn } from "@/lib/utils/tw";
import type { OfflineCommandState } from "@/app/routes/create-cluster/distribute-offline";

interface LegacyDockerInstructionsProps {
  operators: Operator[];
}

const COMPOUNDING_TOOLTIP =
  "The DKG clients of the selected operators do not support generating compounding validators";

const schema = z.object({
  validators: z.number().int().positive().max(100, {
    message: "You can only generate up to 100 validators",
  }),
  effectiveBalance: z
    .bigint()
    .min(MIN_EFFECTIVE_BALANCE_GWEI, {
      message: "Effective balance must be at least 32 ETH",
    })
    .max(MAX_EFFECTIVE_BALANCE_GWEI, {
      message: "Effective balance cannot exceed 2048 ETH",
    }),
  withdrawalAddress: z.string().refine(isAddress, {
    message: "Invalid Ethereum address",
  }),
  hasConfirmed: z.boolean().refine((val) => val, {
    message: "Please confirm the withdrawal address",
  }),
});

const regularSchema = schema.extend({ effectiveBalance: z.bigint() });

type FormValues = z.infer<typeof schema>;

type Tab = "compounding" | "regular";

const StepBadge: FC<{ step: number }> = ({ step }) => (
  <div className="flex items-center justify-center size-7 rounded-lg bg-white border border-gray-300 shrink-0">
    <Text className="text-xs font-medium text-gray-600 leading-5">{step}</Text>
  </div>
);

/**
 * What the owner enters for an init ceremony. The Hoodi page holds it above
 * the instructions, so the values and the selected tab survive the
 * instructions leaving the page for a moment (an operator not ready in one
 * health reply, a context with no command for now).
 */
export const useInitForm = (network: "mainnet" | "hoodi") => {
  const { dkgCeremonyState } = useRegisterValidatorContext();
  // Mainnet keeps the page it had before the tabs: regular withdrawals only.
  // The compounding ceremony is not audited yet, so it is not offered there.
  const offersCompounding = network !== "mainnet";
  const [selectedTab, setTab] = useState<Tab>(
    offersCompounding ? "compounding" : "regular",
  );
  const tab =
    offersCompounding && supportsCompounding ? selectedTab : "regular";
  const isCompounding = tab === "compounding";
  const form = useForm<FormValues>({
    mode: "all",
    defaultValues: {
      validators: dkgCeremonyState.validatorsAmount,
      withdrawalAddress: dkgCeremonyState.withdrawalAddress as Address,
      effectiveBalance: MIN_EFFECTIVE_BALANCE_GWEI,
      hasConfirmed: false,
    },
    // A regular init never uses the hidden compounding balance.
    resolver: zodResolver(isCompounding ? schema : regularSchema),
  });

  return {
    form,
    dkgCeremonyState,
    isCompounding,
    offersCompounding,
    tab,
    setTab,
  };
};

export type InitForm = ReturnType<typeof useInitForm>;

export const LegacyDockerInstructions: FC<LegacyDockerInstructionsProps> = ({
  operators,
}) => {
  const navigate = useNavigate();
  const [copyState, copy] = useCopyToClipboard();
  const init = useInitForm("mainnet");
  const { dkgCeremonyState, form, isCompounding } = init;

  const account = useAccount();
  const ssvAccount = useSSVAccount();

  const { validators, withdrawalAddress, hasConfirmed, effectiveBalance } =
    form.watch();

  const canGenerateCMD =
    Boolean(ssvAccount.data) &&
    Boolean(account.address) &&
    isAddress(withdrawalAddress) &&
    validators > 0 &&
    hasConfirmed &&
    (!isCompounding || form.formState.isValid);

  const cmd = useQuery({
    queryKey: stringifyBigints([
      "docker-cmd",
      ssvAccount.data,
      account.address,
      validators,
      operators,
      withdrawalAddress,
      DKG_VERSIONS.NEW,
      dkgCeremonyState.selectedOs,
      account.chainId,
      isCompounding,
      effectiveBalance,
    ]),
    queryFn: async () => {
      return generateSSVKeysDockerCMD(
        stringifyBigints({
          operators,
          nonce: ssvAccount.data!.nonce,
          account: account.address!,
          withdrawalAddress: withdrawalAddress as Address,
          chainId: account.chainId,
          validatorsCount: validators,
          os: dkgCeremonyState.selectedOs,
          compounding: isCompounding,
          effectiveBalanceGwei: isCompounding ? effectiveBalance : undefined,
        }),
      );
    },
    enabled: canGenerateCMD,
  });

  // A copy counts only for the command shown now: after a change of the
  // withdrawal type, the number of validators or the address, the clipboard
  // holds another command than the one on the page.
  const command = canGenerateCMD ? cmd.data : undefined;
  const copied = command !== undefined && copyState.value === command;

  const submit = form.handleSubmit((data) => {
    if (!copied) return;
    useRegisterValidatorContext.state.dkgCeremonyState.validatorsAmount =
      data.validators;
    useRegisterValidatorContext.state.dkgCeremonyState.withdrawalAddress =
      data.withdrawalAddress;

    navigate("../ceremony-summary");
  });

  if (!ssvAccount || !account)
    return (
      <div className="flex justify-center items-center h-32">
        <Spinner />
      </div>
    );

  return (
    <InitInstructions
      init={init}
      submit={submit}
      command={command}
      copied={copied}
      onCopy={() => copy(command ?? "")}
      showAuditNotice={isCompounding}
    />
  );
};

LegacyDockerInstructions.displayName = "LegacyDockerInstructions";

interface DockerInstructionsProps {
  operators: Operator[];
  offline: OfflineCommandState;
  /** The form, held by the page (`useInitForm("hoodi")`). */
  init: InitForm;
  /** Null while the account is read; `pending` is shown in its place. */
  target: OfflineCommandTarget | null;
  pending: ReactNode;
  /** For a proof ceremony: the release every operator reported. */
  dkgVersion?: string;
}

export const DockerInstructions: FC<DockerInstructionsProps> = ({
  operators,
  offline,
  init,
  target,
  pending,
  dkgVersion,
}) => {
  const navigate = useNavigate();

  const { dkgCeremonyState, form, isCompounding } = init;
  const values = form.watch();
  const { validators, withdrawalAddress, effectiveBalance } = values;
  const canGenerateCMD = (isCompounding ? schema : regularSchema).safeParse(
    values,
  ).success;
  const built = (() => {
    if (!canGenerateCMD || !target) return {};
    try {
      return {
        command: dkgInitCommandFor(target, {
          operators,
          withdrawalAddress: withdrawalAddress as Address,
          validatorsCount: validators,
          os: dkgCeremonyState.selectedOs,
          effectiveBalanceGwei: isCompounding ? effectiveBalance : undefined,
          dkgVersion,
        }),
      };
    } catch (error) {
      return { error: (error as { reason?: string }).reason ?? "invalid" };
    }
  })();
  const shownKey =
    built.command !== undefined && target !== null
      ? offlineCommandKey(target, built.command)
      : null;
  const copied = shownKey !== null && offline.copiedKey === shownKey;
  const { show } = offline;
  useLayoutEffect(() => {
    show(shownKey);
    return () => show(null);
  }, [show, shownKey]);

  // Next on a proof command checks again, at the click, what the copy
  // checked: the account and the operators' DKG nodes; it goes on only for
  // the command shown and copied, with every check current at that moment
  const [checkingNext, setCheckingNext] = useState(false);
  const submit = form.handleSubmit(async (data) => {
    const go = () => {
      useRegisterValidatorContext.state.dkgCeremonyState.validatorsAmount =
        data.validators;
      useRegisterValidatorContext.state.dkgCeremonyState.withdrawalAddress =
        data.withdrawalAddress;
      navigate("../ceremony-summary");
    };
    if (!target || !built.command || !copied || checkingNext) return;
    if (target.kind !== "pop") return go();
    setCheckingNext(true);
    await offline
      .next(
        {
          target,
          command: built.command,
          tool: "dkg",
          operators,
          dkgVersion,
        },
        go,
      )
      .finally(() => setCheckingNext(false));
  });

  return (
    <InitInstructions
      init={init}
      submit={submit}
      showAuditNotice={offline.kind === "legacy"}
      command={built.command}
      copied={copied}
      checkingNext={checkingNext}
      onCopy={() => {
        if (target && built.command) {
          void offline.copy({
            target,
            command: built.command,
            tool: "dkg",
            operators,
            dkgVersion,
          });
        }
      }}
    >
      {built.error && (
        <Alert variant="error">
          <AlertDescription>
            {built.error === "operator-address" ||
            built.error === "operator-key"
              ? "One selected operator has no usable DKG endpoint or public key. Choose other operators to get the command."
              : "The command cannot be made for these inputs. Check the number of validators, the withdrawal address and the selected operators."}
          </AlertDescription>
        </Alert>
      )}
      {offline.notice && (
        <Alert variant="warning">
          <AlertDescription>{offline.notice}</AlertDescription>
        </Alert>
      )}
      {canGenerateCMD && !target && pending}
    </InitInstructions>
  );
};

DockerInstructions.displayName = "DockerInstructions";

const InitInstructions = ({
  init: {
    form,
    dkgCeremonyState,
    isCompounding,
    offersCompounding,
    tab,
    setTab,
  },
  submit,
  command,
  copied,
  onCopy,
  checkingNext = false,
  showAuditNotice,
  children,
}: {
  init: InitForm;
  submit: FormEventHandler<HTMLFormElement>;
  command?: string;
  copied: boolean;
  onCopy: () => void;
  checkingNext?: boolean;
  showAuditNotice: boolean;
  children?: ReactNode;
}) => {
  const hasConfirmed = form.watch("hasConfirmed");
  const helperText = isCompounding
    ? "Maximum effective balance of 2048 ETH"
    : "Maximum effective balance of 32 ETH";

  return (
    <div className="space-y-6 font-medium">
      {showAuditNotice && (
        <Alert variant="default" className="bg-gray-50 border-gray-400">
          <AlertDescription className="text-gray-800 text-sm leading-5">
            Please note that this tool is yet to be audited. Please refrain from
            using it on mainnet.
          </AlertDescription>
        </Alert>
      )}

      <div className="space-y-3">
        <Text className="text-gray-500 font-semibold">Prerequisite</Text>
        <Text variant="body-2-medium">
          <Button
            as="a"
            variant="link"
            href="https://docs.docker.com/engine/install/"
            target="_blank"
          >
            Docker installed
          </Button>{" "}
          on the machine hosting the DKG client
        </Text>
      </div>

      {offersCompounding && (
        <div className="space-y-3">
          <Tabs
            value={tab}
            onValueChange={(value) => setTab(value as Tab)}
            className="w-full"
          >
            <TabsList className="w-full h-14 rounded-xl bg-gray-200 border border-gray-300 p-1 gap-1">
              <Tooltip
                triggerProps={{
                  className: cn("flex-1", {
                    "cursor-not-allowed": !supportsCompounding,
                  }),
                }}
                content={!supportsCompounding ? COMPOUNDING_TOOLTIP : undefined}
              >
                <TabsTrigger
                  value="compounding"
                  disabled={!supportsCompounding}
                  className={cn(
                    "flex-1 h-full rounded-lg text-base font-semibold text-gray-500",
                    "data-[state=active]:bg-white data-[state=active]:text-gray-700 data-[state=active]:shadow-sm",
                    "disabled:opacity-50 disabled:pointer-events-none",
                  )}
                >
                  Compounding
                </TabsTrigger>
              </Tooltip>
              <TabsTrigger
                value="regular"
                className={cn(
                  "flex-1 h-full rounded-lg text-base font-semibold text-gray-500",
                  "data-[state=active]:bg-white data-[state=active]:text-gray-700 data-[state=active]:shadow-sm",
                )}
              >
                Regular Withdrawals
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <Text className="text-sm text-gray-700">{helperText}</Text>
        </div>
      )}

      <Form {...form}>
        <form onSubmit={submit} className="space-y-3">
          <div className="flex flex-col gap-4 p-5 rounded-2xl bg-gray-100">
            <div className="flex items-center gap-3">
              <StepBadge step={1} />
              <Text className="text-base font-semibold text-gray-700">
                Select how many validators to generate
              </Text>
            </div>
            <div className="flex items-start gap-3">
              <FormField
                control={form.control}
                name="validators"
                render={({ field }) => (
                  <FormItem className="flex-1">
                    {isCompounding && (
                      <Text className="text-xs font-semibold text-gray-500 leading-5">
                        Validators
                      </Text>
                    )}
                    <FormControl>
                      <NumberInput
                        max={100}
                        decimals={0}
                        className="bg-white"
                        value={field.value}
                        onChange={field.onChange}
                        onBlur={field.onBlur}
                        name={field.name}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              {isCompounding && (
                <FormField
                  control={form.control}
                  name="effectiveBalance"
                  render={({ field }) => (
                    <FormItem className="flex-1">
                      <Text className="text-xs font-semibold text-gray-500 leading-5">
                        Effective Balance
                      </Text>
                      <FormControl>
                        <BigNumberInput
                          max={MAX_EFFECTIVE_BALANCE_GWEI}
                          decimals={9}
                          displayDecimals={0}
                          className="bg-white"
                          value={field.value}
                          onChange={field.onChange}
                          onBlur={field.onBlur}
                          name={field.name}
                          rightSlot={
                            <div className="flex items-center gap-1 pr-2">
                              <img
                                alt="ETH"
                                src="/images/networks/dark.svg"
                                className="size-5"
                              />
                              <Text className="text-base font-medium text-gray-800">
                                ETH
                              </Text>
                            </div>
                          }
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              )}
            </div>
          </div>

          <div className="flex flex-col gap-4 p-5 rounded-2xl bg-gray-100">
            <div className="flex items-center gap-3">
              <StepBadge step={2} />
              <Text className="text-base font-semibold text-gray-700">
                Set Withdrawal Address
              </Text>
            </div>
            <FormField
              control={form.control}
              name="withdrawalAddress"
              render={({ field }) => (
                <FormItem>
                  <FormControl>
                    <Input
                      {...field}
                      onChange={(e) => {
                        form.setValue("hasConfirmed", false, {
                          shouldValidate: true,
                        });
                        field.onChange(e);
                      }}
                      className="pr-1.5 bg-white autofill:shadow-[inset_0_0_0_1000px_white] autofill:[-webkit-text-fill-color:inherit]"
                      rightSlot={
                        <Button
                          disabled={!isAddress(field.value)}
                          size="sm"
                          variant={hasConfirmed ? "success" : "secondary"}
                          onClick={() =>
                            form.setValue("hasConfirmed", true, {
                              shouldValidate: true,
                            })
                          }
                        >
                          {hasConfirmed && (
                            <LuCheck
                              className="size-4 text-inherit"
                              strokeWidth="3"
                            />
                          )}
                          {hasConfirmed ? "Confirmed" : "Confirm"}
                        </Button>
                      }
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          </div>

          {children}
          {command && (
            <div className="flex flex-col gap-4 p-5 rounded-2xl bg-gray-100">
              <div className="flex items-center gap-3">
                <StepBadge step={3} />
                <Text className="flex-1 text-base font-semibold text-gray-700">
                  Initiate the DKG ceremony with the following command
                </Text>
                <div className="flex gap-1">
                  <Button
                    size="sm"
                    onClick={() =>
                      (useRegisterValidatorContext.state.dkgCeremonyState.selectedOs =
                        "windows")
                    }
                    className="font-bold text-xs h-auto py-1 px-4"
                    variant={
                      dkgCeremonyState.selectedOs === "windows"
                        ? "secondary"
                        : "outline"
                    }
                  >
                    Windows
                  </Button>
                  <Button
                    size="sm"
                    className="font-bold text-xs h-auto py-1 px-4"
                    onClick={() =>
                      (useRegisterValidatorContext.state.dkgCeremonyState.selectedOs =
                        "mac")
                    }
                    variant={
                      dkgCeremonyState.selectedOs === "mac"
                        ? "secondary"
                        : "outline"
                    }
                  >
                    MacOS
                  </Button>
                  <Button
                    size="sm"
                    className="font-bold text-xs h-auto py-1 px-4"
                    onClick={() =>
                      (useRegisterValidatorContext.state.dkgCeremonyState.selectedOs =
                        "linux")
                    }
                    variant={
                      dkgCeremonyState.selectedOs === "linux"
                        ? "secondary"
                        : "outline"
                    }
                  >
                    Linux
                  </Button>
                </div>
              </div>
              <WindowsCommandLengthNotice
                command={command}
                os={dkgCeremonyState.selectedOs}
              />
              <div className="flex bg-gray-700 text-gray-50 text-sm p-4 py-2 pr-2 rounded-lg items-center gap-4 w-full overflow-hidden">
                <Text className="flex-1 overflow-hidden text-ellipsis whitespace-nowrap max-w-full">
                  {command}
                </Text>
                <Button
                  size="sm"
                  className="h-8"
                  variant={copied ? "success" : "secondary"}
                  onClick={onCopy}
                >
                  <Text>{copied ? "Copied" : "Copy"}</Text>
                  {copied ? (
                    <LuCheck className="size-3 text-inherit" strokeWidth="3" />
                  ) : (
                    <LuCopy className="size-3 text-inherit" strokeWidth="2.5" />
                  )}
                </Button>
              </div>
              <Text variant="body-3-medium">
                Experiencing issues initiating the ceremony? Explore solutions
                in the{" "}
                <Button
                  as="a"
                  href="https://docs.ssv.network/developers/tools/ssv-dkg-client/troubleshooting"
                  variant="link"
                  target="_blank"
                >
                  troubleshooting guide.
                </Button>
              </Text>
            </div>
          )}

          {checkingNext && (
            <Text variant="body-2-medium">
              Checking the selected operators&apos; DKG nodes and your account
              nonce…
            </Text>
          )}
          <Button
            size="xl"
            className="w-full mt-3"
            disabled={!copied || checkingNext}
            type="submit"
          >
            Next
          </Button>
        </form>
      </Form>
    </div>
  );
};
