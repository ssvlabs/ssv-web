import { isAddress, isAddressEqual, zeroAddress } from "viem";
import type { Withdrawal } from "@/hooks/operator/useGetWithdrawCredentials";
import type { Proof } from "@/hooks/use-validate-proofs";
import type { RegistrationContext } from "@/lib/registration/context";
import { createClusterHash } from "@/lib/utils/cluster";
import { parseCeremonyWithdrawal } from "@/lib/utils/dkg";
import { add0x } from "@/lib/utils/strings";

/*
 * TEMPORARY, for QA on Hoodi stage only: a tester may enter the withdrawal
 * credentials of one registered validator that the API returns none for yet.
 *
 * An empty reply does not say that the validator is not deposited (the index
 * may lag), so the tester attests to it. Everything else keeps the strict
 * lookup: another deployment, several validators, and any reply other than
 * the exact empty one.
 */

/** The one validator a manual entry is for, and all it was reviewed with. */
export type ManualScope = {
  key: string;
  clusterHash: string;
  publicKey: string;
};

const sameHex = (a: unknown, b: string) =>
  typeof a === "string" &&
  a.replace(/^0x/i, "").toLowerCase() === b.replace(/^0x/i, "").toLowerCase();

/**
 * The scope of a manual entry, or null where none may be offered: it takes
 * the stage deployment with share proofs, and a proofs file that holds one
 * validator of the owner's selected cluster and nothing else. A build is on
 * the stage deployment by its network settings (registry, views and API),
 * which only the stage build step in build_deploy.yml has.
 */
export const manualWithdrawalScope = ({
  context,
  clusterHash,
  operatorIds,
  newOperatorIds,
  proofs,
  proofsKey,
}: {
  context: Pick<
    RegistrationContext,
    "key" | "deployment" | "mode" | "owner"
  > | null;
  clusterHash: string | undefined;
  operatorIds: number[];
  newOperatorIds: number[];
  proofs:
    | {
        proofs: Proof[] | Proof[][];
        validators: { publicKey: string; proofs: Proof[] }[];
      }
    | undefined;
  /** Identity of the proofs file's content. */
  proofsKey: string;
}): ManualScope | null => {
  if (
    context?.deployment !== "hoodi-stage" ||
    context.mode !== "pop" ||
    !clusterHash ||
    proofs?.validators.length !== 1
  ) {
    return null;
  }
  // The cluster is this owner's, with the operators the proofs come from.
  if (!sameHex(clusterHash, createClusterHash(context.owner, operatorIds))) {
    return null;
  }
  // Loading a proofs file leaves out validators that are not in the cluster.
  // A file that named any other validator is not a request for this one.
  const [{ publicKey, proofs: selected }] = proofs.validators;
  const all = proofs.proofs.flat();
  if (
    all.length !== selected.length ||
    !all.every(
      ({ proof }) =>
        sameHex(proof.validator, publicKey) &&
        sameHex(proof.owner, context.owner),
    )
  ) {
    return null;
  }
  const hash = add0x(clusterHash);
  return {
    key: JSON.stringify([
      context.key,
      hash.toLowerCase(),
      publicKey.toLowerCase(),
      newOperatorIds,
      proofsKey,
    ]),
    clusterHash: hash,
    publicKey,
  };
};

/** The form's fields, for the scope they were entered in. Never stored. */
export type ManualDraft = {
  scope: string | null;
  address: string;
  type: "" | "0x01" | "0x02";
  acknowledged: boolean;
};

export const blankManualDraft = (scope: string | null): ManualDraft => ({
  scope,
  address: "",
  type: "",
  acknowledged: false,
});

/** The acknowledgment is for the values shown, so changing one withdraws it. */
export const editManualDraft = (
  draft: ManualDraft,
  change: Partial<Pick<ManualDraft, "address" | "type">>,
): ManualDraft => ({ ...draft, ...change, acknowledged: false });

/** The credentials entered, under the rules for the ones the API gives. */
export const manualDraftValues = ({
  address: entered,
  type,
}: ManualDraft): Withdrawal | null => {
  const address = entered.trim();
  // also refuses a mixed-case address with a wrong checksum
  if (!isAddress(address) || isAddressEqual(address, zeroAddress)) return null;
  return parseCeremonyWithdrawal(
    `${type}${"00".repeat(11)}${address.slice(2)}`,
  );
};

/** The credentials to sign with, once the tester has acknowledged them. */
export const manualWithdrawal = (
  draft: ManualDraft,
  scope: ManualScope | null,
) =>
  scope && draft.scope === scope.key && draft.acknowledged
    ? manualDraftValues(draft)
    : null;

/** Identity of a manual entry for the signed request; never equals the API's. */
export const manualDraftKey = (draft: ManualDraft) =>
  JSON.stringify([
    "manual",
    draft.scope,
    draft.type,
    draft.address.trim(),
    draft.acknowledged,
  ]);
