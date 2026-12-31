import { WindowsCommandLengthNotice } from "@/components/offline-generation/windows-command-length-notice";
import { Card, CardHeader } from "@/components/ui/card.tsx";
import { Text } from "@/components/ui/text.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Alert, AlertDescription } from "@/components/ui/alert.tsx";
import { LuCheck, LuCopy } from "react-icons/lu";
import CeremonySummary from "@/app/routes/create-cluster/ceremony-summary.tsx";
import { useChainedQuery } from "@/hooks/react-query/use-chained-query";
import { stringifyBigints } from "@/lib/utils/bigint.ts";
import {
  DKG_VERSIONS,
  generateSSVKeysDockerCMD,
} from "@/lib/utils/keyshares.ts";
import type { ReshareInputs } from "@/hooks/operator/use-reshare-signature-payload";
import type { Address } from "viem";
import { useAccount } from "@/hooks/account/use-account.ts";
import { useSSVAccount } from "@/hooks/use-ssv-account.ts";
import { useBulkActionContext } from "@/guard/bulk-action-guard.tsx";
import { CompletedBadge } from "@/components/ui/completed-badge.tsx";
import { getOwnerNonce } from "@/api/account.ts";
import { Spinner } from "@/components/ui/spinner.tsx";
import { type CeremonyValidator, ReshareSteps } from "@/lib/utils/dkg.ts";
import type { CopyToClipboardState } from "react-use/lib/useCopyToClipboard";

const VALIDATOR_COUNT_THRESHOLD = 0;

const CeremonySection = ({
  isEnabled,
  isCompletedStep,
  isReshare,
  selectedOs,
  ownerAddress,
  inputs,
  validators,
  signatures,
  nextStep,
  activateStep,
  copyState,
  copy,
  copyBlocked,
  checkingCredentials,
  retryCredentials,
}: {
  isEnabled: boolean;
  isCompletedStep: boolean;
  isReshare: boolean;
  selectedOs: string;
  ownerAddress: Address;
  inputs?: ReshareInputs;
  validators: CeremonyValidator[];
  signatures: string;
  nextStep: () => void;
  activateStep: (step: ReshareSteps, callback?: () => void) => void;
  copyState: CopyToClipboardState;
  copy: (value: string) => void;
  /** The withdrawal credentials are not confirmed now: nothing is copied. */
  copyBlocked: boolean;
  checkingCredentials: boolean;
  retryCredentials: () => void;
}) => {
  const account = useAccount();
  const ssvAccount = useSSVAccount();
  const context = useBulkActionContext();

  const cmd = useChainedQuery({
    queryKey: stringifyBigints([
      "docker-cmd",
      ssvAccount.data,
      account.address,
      account.chainId,
      context.dkgReshareState.selectedOs,
      context.dkgReshareState.operators,
      context.dkgReshareState.newOperators,
      signatures,
      isReshare,
      DKG_VERSIONS.NEW,
      ownerAddress,
      inputs,
    ]),
    queryFn: async () => {
      if (!inputs) throw new Error("Missing withdrawal credentials");
      const { withdrawalAddress, compounding, effectiveBalanceGwei } = inputs;
      const proofsString =
        validators.length > VALIDATOR_COUNT_THRESHOLD
          ? undefined
          : JSON.stringify(validators.map(({ proofs }) => proofs));
      const nonce = await getOwnerNonce(ownerAddress);
      return generateSSVKeysDockerCMD(
        stringifyBigints({
          operators: context.dkgReshareState.operators,
          newOperators: context.dkgReshareState.newOperators,
          nonce,
          account: ownerAddress,
          withdrawalAddress,
          signatures,
          isReshare,
          os: context.dkgReshareState.selectedOs,
          proofsString,
          compounding,
          effectiveBalanceGwei,
        }),
      );
    },
    enabled: isEnabled && !!inputs,
  });

  return (
    <Card
      onClick={() => activateStep(ReshareSteps.Resign, () => copy(""))}
      className={`border ${isEnabled ? "border-primary-500" : ""} w-full`}
    >
      <CardHeader
        title={
          <div className="flex w-full">
            <div className="flex w-full">
              <Text className="text-primary-500">Step 2:</Text>&nbsp;
              <Text>{isReshare ? "Reshare" : "Resign"} Validator</Text>
            </div>
            {isCompletedStep && <CompletedBadge />}
          </div>
        }
        description={
          <div className="flex flex-col gap-6">
            <Text>
              Redistribute your validator's keyshares to a new set of cluster
              operators by starting the {isReshare ? "resharing" : "resigning"}{" "}
              ceremony.
            </Text>
            {(isEnabled || isCompletedStep) && (
              <div className="flex flex-col gap-6">
                {isEnabled && (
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
                      on the machine hosting the DKG client
                    </Text>
                    {validators.length > VALIDATOR_COUNT_THRESHOLD && (
                      <Alert variant="warning">
                        <AlertDescription>
                          Please ensure you run the provided command from the
                          directory containing the proofs.json file you wish to
                          reshare. For additional details, refer to our{" "}
                          <Button
                            as="a"
                            href="https://docs.ssv.network/developers/tools/ssv-dkg-client/dkg-tool-commands-and-configuration#additional-flag-for-generate-resign-msg-option"
                            variant="link"
                            size="xl"
                            target="_blank"
                          >
                            documentation
                          </Button>{" "}
                          .
                        </AlertDescription>
                      </Alert>
                    )}
                    {copyBlocked && !checkingCredentials && (
                      <Alert variant="error">
                        <AlertDescription>
                          We could not confirm the withdrawal credentials again,
                          so the command cannot be copied yet.{" "}
                          <Button
                            type="button"
                            variant="link"
                            onClick={retryCredentials}
                          >
                            Retry
                          </Button>
                        </AlertDescription>
                      </Alert>
                    )}
                  </div>
                )}
                <div>
                  <div className="flex justify-between pb-2">
                    <Text className="text-gray-500 text-[14px]">
                      Ceremony Command
                    </Text>
                    <div className="flex gap-1">
                      <Button
                        data-testid="reshare-dkg-ceremony-os-windows-btn"
                        size="sm"
                        onClick={() =>
                          (useBulkActionContext.state.dkgReshareState.selectedOs =
                            "windows")
                        }
                        className="font-bold text-xs h-auto py-1 px-4"
                        variant={
                          selectedOs === "windows" ? "secondary" : "outline"
                        }
                      >
                        Windows
                      </Button>
                      <Button
                        data-testid="reshare-dkg-ceremony-os-mac-btn"
                        size="sm"
                        className="font-bold text-xs h-auto py-1 px-4"
                        onClick={() =>
                          (useBulkActionContext.state.dkgReshareState.selectedOs =
                            "mac")
                        }
                        variant={selectedOs === "mac" ? "secondary" : "outline"}
                      >
                        MacOS
                      </Button>
                      <Button
                        data-testid="reshare-dkg-ceremony-os-linux-btn"
                        size="sm"
                        className="font-bold text-xs h-auto py-1 px-4"
                        onClick={() =>
                          (useBulkActionContext.state.dkgReshareState.selectedOs =
                            "linux")
                        }
                        variant={
                          selectedOs === "linux" ? "secondary" : "outline"
                        }
                      >
                        Linux
                      </Button>
                    </div>
                  </div>
                  <WindowsCommandLengthNotice
                    command={cmd.data}
                    os={selectedOs}
                  />
                  <div className="flex bg-gray-700 text-gray-50 text-sm p-4 py-2 pr-2 rounded-lg items-center gap-4 w-full overflow-hidden">
                    <Text className="flex-1 overflow-hidden text-ellipsis whitespace-nowrap max-w-full">
                      {cmd.isLoading ? <Spinner /> : cmd.data}
                    </Text>
                    <Button
                      data-testid="reshare-dkg-ceremony-copy-cmd-btn"
                      size="sm"
                      className="h-8"
                      variant={copyState.value ? "success" : "secondary"}
                      disabled={copyBlocked}
                      onClick={() => copy(cmd.data ?? "")}
                    >
                      <Text>{copyState.value ? "Copied" : "Copy"}</Text>
                      {copyState.value ? (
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
                {isEnabled && (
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
      {isEnabled && (
        <Button
          data-testid="reshare-dkg-ceremony-initiated-btn"
          size="xl"
          disabled={!copyState.value}
          onClick={nextStep}
        >
          DKG Ceremony Initiated
        </Button>
      )}
    </Card>
  );
};

export default CeremonySection;
