import { Container } from "@/components/ui/container.tsx";
import { Card, CardHeader } from "@/components/ui/card.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Text } from "@/components/ui/text.tsx";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormMessage,
} from "@/components/ui/form.tsx";
import { useForm } from "react-hook-form";
import type { Address } from "viem";
import { getAddress, isAddress } from "viem";
import { Input } from "@/components/ui/input.tsx";
import { useRef, useState } from "react";
import {
  getReshareInputs,
  type ReshareInputs,
  useReshareSignaturePayload,
} from "@/hooks/operator/use-reshare-signature-payload.ts";
import { isContractWallet, useAccount } from "@/hooks/account/use-account.ts";
import { useClusterPageParams } from "@/hooks/cluster/use-cluster-page-params.ts";
import { useBulkActionContext } from "@/guard/bulk-action-guard.tsx";
import { z } from "zod";
import { zodResolver } from "@hookform/resolvers/zod";
import type { ReshareCredentials } from "@/hooks/operator/useGetWithdrawCredentials";
import { Link } from "react-router-dom";
import CeremonySection from "@/app/routes/reshare-dkg/ceremony-section.tsx";
import RemoveValidatorsSection from "@/app/routes/reshare-dkg/remove-validators-section.tsx";
import { useMultisigTransactionModal } from "@/signals/modal.ts";
import SignatureStep from "@/app/routes/reshare-dkg/SignatureStep.tsx";
import { ReshareSteps } from "@/lib/utils/dkg.ts";
import { useCopyToClipboard, useMountedState } from "react-use";
import { useRegisterValidatorContext } from "@/guard/register-validator-guard.tsx";
import type { ClusterSize } from "@/components/operator/operator-picker/operator-cluster-size-picker.tsx";
import {
  MAX_EFFECTIVE_BALANCE_GWEI,
  MIN_EFFECTIVE_BALANCE_GWEI,
} from "@/lib/utils/keyshares";

const nextStepToMapping: Record<ReshareSteps, ReshareSteps> = {
  [ReshareSteps.Signature]: ReshareSteps.Resign,
  [ReshareSteps.Resign]: ReshareSteps.Remove,
  [ReshareSteps.Remove]: ReshareSteps.Register,
  [ReshareSteps.Register]: ReshareSteps.Signature,
};

const ethereumSignatureRegex = /^(0x([0-9a-fA-F]{130,}))+$/;

const addressValidationSchema = z
  .string()
  .refine((value: string) => isAddress(value), {
    message: "Invalid Ethereum address",
  });

const schema = z.object({
  ownerAddress: addressValidationSchema,
  signature: z
    .string()
    .refine((value) => value === "" || ethereumSignatureRegex.test(value), {
      message: "Invalid format. Please enter a valid signature hash.",
    }),
  effectiveBalance: z
    .bigint()
    .min(MIN_EFFECTIVE_BALANCE_GWEI, {
      message: "Effective balance must be at least 32 ETH",
    })
    .max(MAX_EFFECTIVE_BALANCE_GWEI, {
      message: "Effective balance cannot exceed 2048 ETH",
    }),
});

const ReshareDkg = ({ credentials }: { credentials: ReshareCredentials }) => {
  const [currentStep, setCurrentStep] = useState(ReshareSteps.Signature);
  const context = useBulkActionContext();
  const isReshare = context.dkgReshareState.newOperators.length > 0;
  const account = useAccount();
  const [signedInputs, setSignedInputs] = useState<ReshareInputs>();
  const [copyState, copy] = useCopyToClipboard();
  const form = useForm<{
    ownerAddress: Address | string;
    signature: string;
    effectiveBalance: bigint;
  }>({
    mode: "all",
    defaultValues: {
      ownerAddress: account.address,
      signature: "",
      effectiveBalance: MIN_EFFECTIVE_BALANCE_GWEI,
    },
    resolver: zodResolver(schema),
  });

  const { clusterHash } = useClusterPageParams();

  const { getSignature, isLoading } = useReshareSignaturePayload(
    credentials.validators,
  );
  const isMultiSign = isContractWallet();

  const nextStep = () => {
    setCurrentStep(nextStepToMapping[currentStep]);
  };

  const [isOpenModal, setIsOpenModal] = useState(false);
  const isMounted = useMountedState();
  const signing = useRef(false);

  const openSignatureModal = async () => {
    if (await credentials.confirm()) setIsOpenModal(true);
  };

  const submit = form.handleSubmit(async (values) => {
    if (!credentials.withdrawal || currentStep !== ReshareSteps.Signature)
      return;
    // A multisig owner can paste the final signature while the wallet waits.
    const requestSignature = !values.signature;
    if (requestSignature && signing.current) return;
    if (requestSignature) signing.current = true;
    try {
      if (!(await credentials.confirm()) || !isMounted()) return;
      const inputs = getReshareInputs(
        credentials.withdrawal,
        values.effectiveBalance,
      );
      if (requestSignature) {
        isMultiSign && useMultisigTransactionModal.state.open();
        try {
          const signature = await getSignature(
            values.ownerAddress as Address,
            inputs,
            isMounted,
          );
          if (!signature || !isMounted() || form.getValues("signature")) return;
          form.setValue("signature", signature);
        } finally {
          isMultiSign && useMultisigTransactionModal.state.close();
        }
      }
      setSignedInputs(inputs);
      setIsOpenModal(false);
      copy("");
      nextStep();
    } finally {
      if (requestSignature) signing.current = false;
    }
  });

  const activateStep = (step: ReshareSteps, callBack?: () => void) => {
    currentStep > step && callBack && callBack();
    currentStep > step && setCurrentStep(step);
  };

  const isResignedOwnerAddress =
    currentStep > ReshareSteps.Signature &&
    account.address !== getAddress(form.watch().ownerAddress || "0x");

  return (
    <Container
      data-testid="reshare-dkg-page"
      variant="vertical"
      size="lg"
      className="py-5"
      backButtonLabel={"Pick Cluster"}
      navigateRoutePath={`/clusters/${clusterHash}/reshare/select-operators`}
      onBackButtonClick={() => {
        if (
          useRegisterValidatorContext.state.selectedOperatorsIds.length === 0
        ) {
          const operators = context.dkgReshareState.newOperators.length
            ? context.dkgReshareState.newOperators
            : context.dkgReshareState.operators;
          useRegisterValidatorContext.state.clusterSize =
            operators.length as ClusterSize;
          operators.forEach(({ id }) => {
            useRegisterValidatorContext.state.selectedOperatorsIds = [
              ...useRegisterValidatorContext.state.selectedOperatorsIds,
              id,
            ];
          });
        }
      }}
    >
      <SignatureStep
        activateStep={activateStep}
        currentStep={currentStep}
        form={form}
        isLoading={isLoading}
        isMultiSign={isMultiSign}
        isReshare={isReshare}
        openSignatureModal={openSignatureModal}
        submit={submit}
        credentials={credentials}
      />
      <CeremonySection
        copyState={copyState}
        copy={copy}
        activateStep={activateStep}
        isEnabled={currentStep === ReshareSteps.Resign}
        isCompletedStep={currentStep > ReshareSteps.Resign}
        isReshare={isReshare}
        selectedOs={context.dkgReshareState.selectedOs}
        ownerAddress={form.watch().ownerAddress as Address}
        inputs={signedInputs}
        validators={credentials.validators}
        signatures={form.watch().signature}
        nextStep={nextStep}
        // the page is kept after a failed credentials read, but not its Copy
        copyBlocked={!credentials.withdrawal}
        checkingCredentials={credentials.isLoading}
        retryCredentials={() => void credentials.retry()}
      />
      <RemoveValidatorsSection
        activateStep={() => {
          activateStep(ReshareSteps.Remove);
        }}
        clusterHash={clusterHash || ""}
        isCompletedStep={currentStep > ReshareSteps.Remove}
        isEnabled={currentStep === ReshareSteps.Remove}
        nextStep={nextStep}
        validators={credentials.validators}
      />
      <Card
        data-testid="reshare-dkg-step-4-card"
        className={`border ${currentStep === ReshareSteps.Register ? "border-primary-500" : ""} w-full`}
      >
        <CardHeader
          title={
            <div className="flex">
              <Text className="text-primary-500">Step 4:</Text>&nbsp;
              <Text>Register Validator</Text>
            </div>
          }
          description="Connect with new added owner address or send generated files to the owner to run the validator on the SSV Network by registering and distributing its key shares to your cluster operators."
        />
        {currentStep === ReshareSteps.Register && (
          <Button
            data-testid="reshare-dkg-step-4-register-btn"
            size="xl"
            as={Link}
            to={
              isResignedOwnerAddress
                ? "/clusters"
                : isReshare
                  ? `/join/validator/keyshares`
                  : `/join/validator/${clusterHash}/keyshares`
            }
          >
            {isResignedOwnerAddress ? "Go to My Account" : "Register Validator"}
          </Button>
        )}
      </Card>
      {isOpenModal && credentials.withdrawal && (
        <div
          style={{ backgroundColor: "rgba(11, 42, 60, 0.16)" }}
          className="fixed inset-0 z-50 flex items-center justify-center backdrop-blur-sm"
        >
          <div className="relative rounded-lg shadow-lg w-96">
            <Form {...form}>
              <Card as="form" onSubmit={submit}>
                <div className="flex flex-col gap-6">
                  <div className="flex flex-col gap-3">
                    <div className="flex flex-row justify-between items-center">
                      <Text className="font-bold text-xl">
                        Submit Signatures
                      </Text>
                      <button
                        type="button"
                        onClick={() => {
                          setIsOpenModal(false);
                          form.resetField("signature");
                        }}
                        className="text-gray-600 hover:text-gray-800"
                      >
                        &#10005;
                      </button>
                    </div>
                    <Text>Insert the prepared signature hash</Text>
                  </div>
                  <FormField
                    control={form.control}
                    name="signature"
                    render={({ field }) => (
                      <FormItem>
                        <FormControl>
                          <Input
                            data-testid="reshare-dkg-signature-modal-input"
                            {...field}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <Button
                    data-testid="reshare-dkg-signature-modal-submit-btn"
                    type="submit"
                    size="xl"
                    className={"w-full"}
                    disabled={
                      !form.formState.isValid || !form.watch().signature
                    }
                  >
                    Submit
                  </Button>
                </div>
              </Card>
            </Form>
          </div>
        </div>
      )}
    </Container>
  );
};

export default ReshareDkg;
