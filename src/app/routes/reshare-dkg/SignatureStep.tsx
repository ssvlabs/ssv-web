import { Card, CardHeader } from "@/components/ui/card.tsx";
import { Text } from "@/components/ui/text.tsx";
import { CompletedBadge } from "@/components/ui/completed-badge.tsx";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form.tsx";
import { Tooltip } from "@/components/ui/tooltip.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Alert, AlertDescription } from "@/components/ui/alert.tsx";
import { BigNumberInput } from "@/components/ui/number-input.tsx";
import { FaCircleInfo } from "react-icons/fa6";
import { DkgAddressInput } from "@/app/routes/reshare-dkg/dkg-address-input.tsx";
import { shortenAddress } from "@/lib/utils/strings.ts";
import type { UseFormReturn } from "react-hook-form";
import type { Address } from "abitype";
import React, { useState, type FC } from "react";
import { ReshareSteps } from "@/lib/utils/dkg.ts";
import {
  withdrawalErrors,
  type ReshareCredentials,
} from "@/hooks/operator/useGetWithdrawCredentials";
import { MAX_EFFECTIVE_BALANCE_GWEI } from "@/lib/utils/keyshares";

const StepBadge: FC<{ step: number }> = ({ step }) => (
  <div className="size-7 flex items-center justify-center rounded-lg bg-white border border-gray-300 shrink-0">
    <Text className="text-xs font-medium text-gray-600 leading-5">{step}</Text>
  </div>
);

type Props = {
  form: UseFormReturn<{
    ownerAddress: Address | string;
    signature: string;
    effectiveBalance: bigint;
  }>;
  submit: (e?: React.BaseSyntheticEvent) => Promise<void>;
  currentStep: ReshareSteps;
  isReshare: boolean;
  isMultiSign: boolean;
  isLoading: boolean;
  activateStep: (step: ReshareSteps, callback?: () => void) => void;
  setIsOpenModal: (isOpenModal: boolean) => void;
  credentials: ReshareCredentials;
};

const SignatureStep = ({
  form,
  submit,
  currentStep,
  isReshare,
  isMultiSign,
  activateStep,
  isLoading,
  setIsOpenModal,
  credentials,
}: Props) => {
  const {
    withdrawal,
    error,
    retry,
    isLoading: checkingCredentials,
  } = credentials;
  const [isOwnerInputDisabled, setIsOwnerInputDisabled] = useState(true);
  const [isSubmitted, setIsSubmitted] = useState(false);
  const isSubmitButtonDisabled = !isOwnerInputDisabled || !withdrawal;

  return (
    <Form {...form}>
      <Card
        onClick={() => activateStep(ReshareSteps.Signature, () => form.reset())}
        as="form"
        onSubmit={submit}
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
              To proceed with the {isReshare ? "reshare" : "resign"} ceremony,
              you must verify ownership by signing the requested changes using
              the wallet identified as your validator's owner address.
            </Text>
            {isMultiSign && (
              <Text>
                You will receive a request in your wallet to approve the changes
                for the DKG resign ceremony. Once all required signatories have
                signed the request, you will need to return to this process and
                provide the final prepared signature from your wallet to
                generate the command that will initiate the resign ceremony.
              </Text>
            )}
            {!isReshare && (
              <FormField
                control={form.control}
                name="ownerAddress"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className="flex gap-2 items-center">
                      Owner Address{" "}
                      <Tooltip
                        asChild
                        content={
                          <Button
                            as="a"
                            href="https://docs.ssv.network/developers/tools/ssv-dkg-client/update-owner-nonce-in-key-shares"
                            variant="link"
                            target="_blank"
                          >
                            Resign: Update owner address
                          </Button>
                        }
                      >
                        <div>
                          <FaCircleInfo className="size-3 text-gray-500" />
                        </div>
                      </Tooltip>
                    </FormLabel>
                    <FormControl>
                      <DkgAddressInput
                        data-testid="reshare-dkg-owner-address-input"
                        field={field}
                        isAcceptedButtonDisabled={
                          !withdrawal ||
                          !!form.formState.errors.ownerAddress ||
                          (!isMultiSign && isLoading) ||
                          !field.value
                        }
                        isInputDisabled={
                          isOwnerInputDisabled || (!isMultiSign && isLoading)
                        }
                        acceptedButtonLabel={
                          isOwnerInputDisabled ? "Change" : "Save"
                        }
                        setIsInputDisabled={setIsOwnerInputDisabled}
                        value={
                          isOwnerInputDisabled
                            ? shortenAddress(field.value)
                            : field.value
                        }
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            )}
            {checkingCredentials ? (
              <Text>Checking withdrawal credentials…</Text>
            ) : withdrawal ? (
              <div className="flex flex-col gap-1">
                <Text variant="body-3-medium">
                  {withdrawal.compounding
                    ? "Compounding (0x02)"
                    : "Regular Withdrawals (0x01)"}
                </Text>
                <Text className="break-all">{withdrawal.address}</Text>
                <Text variant="body-3-medium">
                  {withdrawal.compounding
                    ? "Maximum effective balance of 2048 ETH. Only whole numbers can be entered."
                    : "Maximum effective balance of 32 ETH"}
                </Text>
              </div>
            ) : (
              <Alert variant="error">
                <AlertDescription>
                  {withdrawalErrors[error]}{" "}
                  {error !== "unsupported" && (
                    <Button
                      type="button"
                      variant="link"
                      onClick={() => void retry()}
                    >
                      Retry
                    </Button>
                  )}
                </AlertDescription>
              </Alert>
            )}

            {withdrawal?.compounding && (
              <div className="flex flex-col gap-4 p-5 rounded-2xl bg-gray-100">
                <div className="flex items-center gap-3">
                  <StepBadge step={1} />
                  <Text className="text-sm font-semibold text-gray-700 leading-5">
                    Select how many validators to generate
                  </Text>
                </div>
                <FormField
                  control={form.control}
                  name="effectiveBalance"
                  render={({ field }) => (
                    <FormItem>
                      <Text className="text-xs font-semibold text-gray-500 leading-5">
                        Effective Balance
                      </Text>
                      <FormControl>
                        <BigNumberInput
                          data-testid="reshare-dkg-effective-balance-input"
                          max={MAX_EFFECTIVE_BALANCE_GWEI}
                          decimals={9}
                          displayDecimals={0}
                          className="bg-white"
                          value={field.value}
                          onChange={(value) =>
                            form.setValue("effectiveBalance", value)
                          }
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
              </div>
            )}
            <div className="flex flex-row justify-between gap-1.5 w-full">
              <Button
                data-testid="reshare-dkg-sign-btn"
                type="submit"
                size="xl"
                variant={isSubmitted && isMultiSign ? "secondary" : "default"}
                className={"w-full"}
                onClick={() => isMultiSign && setIsSubmitted(true)}
                disabled={isSubmitButtonDisabled}
                isLoading={checkingCredentials || (!isMultiSign && isLoading)}
              >
                {!isMultiSign && isLoading
                  ? "Waiting for Confirmation..."
                  : "Sign"}
              </Button>
              {isMultiSign && (
                <Button
                  data-testid="reshare-dkg-have-signatures-btn"
                  onClick={() => setIsOpenModal(true)}
                  className={"w-full"}
                  size="xl"
                  variant={isSubmitted ? "default" : "secondary"}
                  disabled={isSubmitButtonDisabled}
                  isLoading={checkingCredentials || (!isMultiSign && isLoading)}
                >
                  I Already Have Signatures
                </Button>
              )}
            </div>
          </div>
        )}
      </Card>
    </Form>
  );
};

export default SignatureStep;
