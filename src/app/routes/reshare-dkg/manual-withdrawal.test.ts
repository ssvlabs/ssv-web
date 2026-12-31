import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { Proof } from "@/hooks/use-validate-proofs";
import { createClusterHash } from "@/lib/utils/cluster";
import {
  blankManualDraft,
  editManualDraft,
  manualDraftKey,
  manualDraftValues,
  manualWithdrawal,
  manualWithdrawalScope,
} from "./manual-withdrawal";

vi.mock("@/api/validators", () => ({}));
vi.mock("@/hooks/use-reshare-dkg", () => ({}));

const owner = "0x1111111111111111111111111111111111111111";
const stranger = "0x2222222222222222222222222222222222222222";
const address = "0x52908400098527886E0F7030069857D2E4169EE7";
const operatorIds = [11, 25, 37, 42];
const validator = "ab".repeat(48);
const another = "cd".repeat(48);
const proofsOf = (key: string, proofOwner = owner) =>
  operatorIds.map(
    () =>
      ({
        proof: {
          validator: key,
          owner: proofOwner.slice(2),
          encrypted_share: "",
          share_pub: "",
        },
        signature: "",
      }) satisfies Proof,
  );
const single = proofsOf(validator);
const file = (proofs: Proof[] | Proof[][], selected = single) => ({
  proofs,
  validators: [{ publicKey: `0x${validator}`, proofs: selected }],
});
type Input = Parameters<typeof manualWithdrawalScope>[0];
const input: Input = {
  context: { key: "context", deployment: "hoodi-stage", mode: "pop", owner },
  clusterHash: createClusterHash(owner, operatorIds),
  operatorIds,
  newOperatorIds: [],
  proofs: file(single),
  proofsKey: "file",
};
const scopeOf = (change: Partial<Input> = {}) =>
  manualWithdrawalScope({ ...input, ...change });

describe("where a manual entry may be offered", () => {
  it("offers it on the stage deployment, for one validator", () => {
    expect(scopeOf()).toMatchObject({
      publicKey: `0x${validator}`,
      clusterHash: input.clusterHash,
    });
    expect(scopeOf({ proofs: file([single]) })).not.toBeNull();
    expect(
      scopeOf({ clusterHash: input.clusterHash?.slice(2).toUpperCase() }),
    ).not.toBeNull();
  });

  it.each(
    (["mainnet", "hoodi", "hoodi-stage"] as const).flatMap((deployment) =>
      (["legacy", "hold", "pop"] as const).map(
        (mode) => [deployment, mode] as const,
      ),
    ),
  )("%s, %s", (deployment, mode) => {
    const offered = scopeOf({
      context: { key: "context", deployment, mode, owner },
    });
    expect(offered !== null).toBe(
      deployment === "hoodi-stage" && mode === "pop",
    );
  });

  it.each<[string, Partial<Input>]>([
    ["no resolved context", { context: null }],
    ["no cluster", { clusterHash: undefined }],
    ["no proofs", { proofs: undefined }],
    [
      "another owner's cluster",
      { clusterHash: createClusterHash(stranger, operatorIds) },
    ],
    ["a cluster of other operators", { operatorIds: [11, 25, 37, 43] }],
    [
      "a bulk file filtered to one validator",
      { proofs: file([single, proofsOf(another)]) },
    ],
    ["a file naming the validator twice", { proofs: file([single, single]) }],
    [
      "a proof of another validator",
      { proofs: file([...single.slice(1), proofsOf(another)[0]]) },
    ],
    [
      "proofs of another owner",
      { proofs: file(proofsOf(validator, stranger)) },
    ],
    [
      "two validators",
      {
        proofs: {
          proofs: [single, proofsOf(another)],
          validators: [
            { publicKey: `0x${validator}`, proofs: single },
            { publicKey: `0x${another}`, proofs: proofsOf(another) },
          ],
        },
      },
    ],
    ["no validator", { proofs: { proofs: [], validators: [] } }],
  ])("offers none for %s", (_, change) => {
    expect(scopeOf(change)).toBeNull();
  });

  it("gives every reviewed input its own scope", () => {
    const keys = [
      scopeOf(),
      scopeOf({ context: { ...input.context!, key: "other" } }),
      scopeOf({ newOperatorIds: [1, 2, 3, 4] }),
      scopeOf({ proofsKey: "other" }),
    ].map((scope) => scope?.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  // compatibility.test.ts checks which deployment each of these settings is
  it("is within reach of the stage build only, by its networks", () => {
    const workflow = readFileSync(".github/workflows/build_deploy.yml", "utf8");
    const builds = workflow.split(/^ +- name: /m).flatMap((step) => {
      const networks = step.match(/^ +SSV_NETWORKS="(.*)"$/m);
      return networks ? [[step.split("\n")[0], networks[1]]] : [];
    });
    expect(builds).toEqual([
      ["Run stage webapp build", "$STAGE_SSV_NETWORKS"],
      ["Run prod webapp build", "${{ env.PROD_SSV_NETWORKS }}"],
      ["Run preview webapp build", "${{ env.PROD_SSV_NETWORKS }}"],
    ]);
  });
});

describe("what a manual entry signs with", () => {
  const scope = scopeOf()!;
  const filled = editManualDraft(blankManualDraft(scope.key), {
    address,
    type: "0x01",
  });
  const agreed = { ...filled, acknowledged: true };

  it("starts blank and takes no default type", () => {
    const blank = blankManualDraft(scope.key);
    expect(blank).toMatchObject({ address: "", type: "", acknowledged: false });
    expect(manualDraftValues({ ...blank, address })).toBeNull();
    expect(
      manualWithdrawal({ ...blank, address, acknowledged: true }, scope),
    ).toBeNull();
  });

  it.each([
    ["0x01", false],
    ["0x02", true],
  ] as const)("takes %s as entered", (type, compounding) => {
    expect(manualWithdrawal({ ...agreed, type }, scope)).toEqual({
      address,
      compounding,
    });
  });

  it("normalizes the address", () => {
    expect(
      manualDraftValues({ ...agreed, address: ` ${address.toLowerCase()} ` }),
    ).toEqual({ address, compounding: false });
  });

  it.each([
    "",
    "0x",
    address.slice(0, -1),
    `${address}0`,
    address.slice(2),
    address.replace("EE7", "Ee7"),
    `0x${"0".repeat(40)}`,
    "tester.eth",
    `0x01${"00".repeat(11)}${address.slice(2)}`,
  ])("refuses the address %j", (entered) => {
    expect(manualWithdrawal({ ...agreed, address: entered }, scope)).toBeNull();
  });

  it("needs the acknowledgment, and again after any edit", () => {
    expect(manualWithdrawal(filled, scope)).toBeNull();
    expect(manualWithdrawal(agreed, scope)).not.toBeNull();
    for (const change of [{ address }, { type: "0x02" as const }]) {
      expect(manualWithdrawal(editManualDraft(agreed, change), scope)).toBe(
        null,
      );
    }
  });

  it("counts for the scope it was entered in only", () => {
    expect(manualWithdrawal(agreed, null)).toBeNull();
    expect(manualWithdrawal(agreed, { ...scope, key: "other" })).toBeNull();
  });

  it("identifies the request by everything entered", () => {
    const keys = [
      agreed,
      filled,
      { ...agreed, type: "0x02" as const },
      { ...agreed, address: owner },
      { ...agreed, scope: "other" },
    ].map(manualDraftKey);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
