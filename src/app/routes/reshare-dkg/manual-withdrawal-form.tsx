import type { FC } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert.tsx";
import { Checkbox } from "@/components/ui/checkbox.tsx";
import { Input } from "@/components/ui/input.tsx";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group.tsx";
import { Text } from "@/components/ui/text.tsx";
import type { Withdrawal } from "@/hooks/operator/useGetWithdrawCredentials";
import {
  editManualDraft,
  manualDraftValues,
  type ManualDraft,
} from "./manual-withdrawal";

const TYPES = [
  ["0x01", "Regular Withdrawals (0x01)"],
  ["0x02", "Compounding (0x02)"],
] as const;

/** The values a manual request is signed with, and where they come from. */
export const ManualWithdrawalValues: FC<{
  withdrawal: Withdrawal;
  publicKey: string;
}> = ({ withdrawal, publicKey }) => (
  <Alert variant="warning" data-testid="manual-withdrawal-values">
    <AlertDescription className="flex flex-col gap-1 break-all">
      <span>
        Entered manually for Hoodi stage QA. The API did not confirm these
        withdrawal credentials.
      </span>
      <span>Validator: {publicKey}</span>
      <span>Type: {TYPES[withdrawal.compounding ? 1 : 0][1]}</span>
      <span>Withdrawal address: {withdrawal.address}</span>
    </AlertDescription>
  </Alert>
);

/** TEMPORARY, Hoodi stage QA only: see manual-withdrawal.ts. */
export const ManualWithdrawalForm: FC<{
  publicKey: string;
  draft: ManualDraft;
  onChange: (draft: ManualDraft) => void;
  disabled: boolean;
}> = ({ publicKey, draft, onChange, disabled }) => {
  const values = manualDraftValues(draft);
  const badAddress =
    draft.address.trim() !== "" &&
    !manualDraftValues({ ...draft, type: "0x01" });
  return (
    <fieldset
      data-testid="manual-withdrawal-form"
      className="flex flex-col gap-4"
      disabled={disabled}
    >
      <div className="flex flex-col gap-1">
        <Text variant="body-3-medium">Validator</Text>
        <Text className="break-all">{publicKey}</Text>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="manual-withdrawal-address">
          <Text variant="body-3-medium">Withdrawal Address</Text>
        </label>
        <Input
          id="manual-withdrawal-address"
          data-testid="manual-withdrawal-address"
          autoComplete="off"
          spellCheck={false}
          value={draft.address}
          onChange={(e) =>
            onChange(editManualDraft(draft, { address: e.target.value }))
          }
        />
        {badAddress && (
          <Text variant="body-3-medium" className="text-error-500">
            The withdrawal address is not valid.
          </Text>
        )}
      </div>
      <RadioGroup
        aria-label="Withdrawal type"
        value={draft.type}
        onValueChange={(type) =>
          onChange(
            editManualDraft(draft, { type: type as ManualDraft["type"] }),
          )
        }
      >
        {TYPES.map(([type, label]) => (
          <label
            key={type}
            htmlFor={`manual-withdrawal-${type}`}
            className="flex items-center gap-3"
          >
            <RadioGroupItem
              value={type}
              id={`manual-withdrawal-${type}`}
              data-testid={`manual-withdrawal-${type}`}
            />
            <Text variant="body-2-medium">{label}</Text>
          </label>
        ))}
      </RadioGroup>
      {values && (
        <ManualWithdrawalValues withdrawal={values} publicKey={publicKey} />
      )}
      <label htmlFor="manual-withdrawal-acknowledged" className="flex gap-3">
        <Checkbox
          id="manual-withdrawal-acknowledged"
          data-testid="manual-withdrawal-acknowledged"
          className="mt-1"
          checked={draft.acknowledged}
          // it is about the values shown above, so there must be some
          disabled={!values}
          onCheckedChange={(checked) =>
            onChange({ ...draft, acknowledged: checked === true })
          }
        />
        <Text variant="body-2-medium">
          Hoodi stage QA only. The API returned no withdrawal credentials. I
          confirm this is my undeposited test validator and I verified the
          withdrawal address and type.
        </Text>
      </label>
    </fieldset>
  );
};
