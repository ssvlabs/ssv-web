import { describe, it, expect, vi, beforeEach, assert } from "vitest";
import { getValidatorsWithdrawCredentials } from "@/api/validators";
import { useBulkActionContext } from "@/guard/bulk-action-guard";
import { generateSSVKeysDockerCMD } from "@/lib/utils/keyshares";
import type { Operator } from "@/types/api";
import {
  checkWithdrawal,
  getSharedWithdrawal,
} from "./useGetWithdrawCredentials";
import { getReshareInputs } from "./use-reshare-signature-payload";

vi.mock("@/api/validators", () => ({
  getValidatorsWithdrawCredentials: vi.fn(),
}));
vi.mock("@/lib/utils/router", () => ({ isFrom: () => false }));
vi.mock("@/hooks/use-reshare-dkg", () => ({}));

const lookup = vi.mocked(getValidatorsWithdrawCredentials);
const regular = `0x01${"00".repeat(11)}${"ab".repeat(20)}` as const;
const compound = `0x02${regular.slice(4)}` as const;
const operators = [1, 2, 3, 4].map(
  (id) =>
    ({
      id,
      public_key: `key${id}`,
      dkg_address: `https://op-${id}.example`,
      version: "v3.1.1",
    }) as Operator,
);

describe("legacy resign and reshare withdrawal credentials", () => {
  beforeEach(() => {
    lookup.mockReset();
  });

  it("has no default withdrawal type before lookup", () => {
    expect(useBulkActionContext.state.dkgReshareState).not.toHaveProperty(
      "compounding",
    );
    expect(checkWithdrawal(undefined, operators).withdrawal).toBeNull();
  });

  it.each([
    { raw: regular, balance: 64n, compounding: false, amount: 32_000_000_000n },
    { raw: compound, balance: 32n, compounding: true, amount: 32_000_000_000n },
    { raw: compound, balance: 64n, compounding: true, amount: 64_000_000_000n },
  ])(
    "keeps the payload and command in sync for compounding=$compounding and $balance ETH",
    async ({ raw, balance, compounding, amount }) => {
      lookup.mockResolvedValue({ withdraw_credentials: raw });
      const { withdrawal } = checkWithdrawal(
        await getSharedWithdrawal(["first"]),
        operators,
      );
      assert(withdrawal);
      const inputs = getReshareInputs(withdrawal, balance * 1_000_000_000n);
      expect(inputs.withdrawalCredentials).toBe(raw);
      expect(inputs.effectiveBalanceGwei).toBe(amount);
      for (const isReshare of [false, true]) {
        const command = generateSSVKeysDockerCMD({
          ...inputs,
          operators,
          isReshare,
          newOperators: isReshare ? operators : [],
          chainId: 1,
          nonce: 7,
          account: "0x1111111111111111111111111111111111111111",
          signatures: "0x1234",
        });
        expect(command.toLowerCase()).toContain(
          `--withdrawaddress 0x${"ab".repeat(20)} `,
        );
        if (compounding)
          expect(command).toContain(`--compounding --amount ${amount} `);
        else expect(command).not.toMatch(/--compounding|--amount/);
      }
    },
  );

  it.each([
    undefined,
    "",
    `0x03${regular.slice(4)}`,
    regular.slice(0, -2),
    `${compound}00`,
    `0x01ff${regular.slice(6)}`,
    `${regular.slice(0, -1)}g`,
  ])("blocks missing or malformed credentials (%#)", async (value) => {
    lookup.mockResolvedValue({ withdraw_credentials: value as `0x${string}` });
    const result = checkWithdrawal(
      await getSharedWithdrawal(["first"]),
      operators,
    );
    expect(result.withdrawal).toBeNull();
    expect(result.error).toBe("unavailable");
  });

  it("checks each distinct validator and accepts equal bytes with different casing", async () => {
    lookup
      .mockResolvedValueOnce({ withdraw_credentials: regular })
      .mockResolvedValueOnce({
        withdraw_credentials: `0x${regular.slice(2).toUpperCase()}`,
      });
    const result = await getSharedWithdrawal(["first", "second", "first"]);
    expect(lookup.mock.calls).toEqual([[["first"]], [["second"]]]);
    expect(result).toMatchObject({ compounding: false });
  });

  it.each([compound, `0x01${"00".repeat(11)}${"cd".repeat(20)}`] as const)(
    "blocks a different type or address in the selection (%#)",
    async (other) => {
      lookup
        .mockResolvedValueOnce({ withdraw_credentials: regular })
        .mockResolvedValueOnce({ withdraw_credentials: other });
      const result = checkWithdrawal(
        await getSharedWithdrawal(["first", "second"]),
        operators,
      );
      expect(result.withdrawal).toBeNull();
      expect(result.error).toBe("mixed");
    },
  );

  it("blocks an empty selection and an incomplete reply", async () => {
    expect(await getSharedWithdrawal([])).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
    lookup
      .mockResolvedValueOnce({ withdraw_credentials: regular })
      .mockResolvedValueOnce({});
    expect(await getSharedWithdrawal(["first", "second"])).toBeNull();
  });

  it("rejects a partial lookup and can retry the whole selection", async () => {
    lookup
      .mockResolvedValue({ withdraw_credentials: regular })
      .mockResolvedValueOnce({ withdraw_credentials: regular })
      .mockRejectedValueOnce(new Error("unavailable"));
    const keys = ["first", "second"];
    await expect(getSharedWithdrawal(keys)).rejects.toThrow("unavailable");
    expect(checkWithdrawal(undefined, operators).withdrawal).toBeNull();
    expect(await getSharedWithdrawal(keys)).toMatchObject({
      compounding: false,
    });
    expect(lookup).toHaveBeenCalledTimes(4);
  });

  it("blocks compounding when even one DKG client is too old", async () => {
    lookup.mockResolvedValue({ withdraw_credentials: compound });
    const result = checkWithdrawal(await getSharedWithdrawal(["first"]), [
      ...operators,
      { version: "v3.0.3" },
    ]);
    expect(result).toEqual({ withdrawal: null, error: "unsupported" });
  });
});
