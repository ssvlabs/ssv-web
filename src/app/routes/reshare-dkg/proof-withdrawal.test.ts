import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getValidatorsWithdrawCredentials } from "@/api/validators";
import { withdrawalErrors } from "@/hooks/operator/useGetWithdrawCredentials";
import { checkProofWithdrawal, proofWithdrawalQuery } from "./proof-withdrawal";

vi.mock("@/api/validators", () => ({
  getValidatorsWithdrawCredentials: vi.fn(),
}));
vi.mock("@/hooks/use-reshare-dkg", () => ({}));

const lookup = vi.mocked(getValidatorsWithdrawCredentials);
const address = "0xABaBaBaBABabABabAbAbABAbABabababaBaBABaB";
const regular = `0x01${"00".repeat(11)}${"ab".repeat(20)}` as const;
const compound = `0x02${regular.slice(4)}` as const;
const other = `0x01${"00".repeat(11)}${"cd".repeat(20)}`;
const context = { mode: "pop", deployment: "hoodi" } as const;
const observe = (keys: string[]) =>
  new QueryObserver(new QueryClient(), proofWithdrawalQuery(context, keys));

describe("proof resign and reshare withdrawal credentials", () => {
  beforeEach(() => {
    lookup.mockReset();
  });

  it.each([
    ["mixed types", regular, compound, withdrawalErrors.mixed],
    ["reversed types", compound, regular, withdrawalErrors.mixed],
    ["mixed addresses", regular, other, withdrawalErrors.mixed],
    ["empty second", regular, "", withdrawalErrors.unavailable],
    ["empty first", "", compound, withdrawalErrors.unavailable],
    [
      "unsupported prefix",
      regular,
      `0x03${regular.slice(4)}`,
      withdrawalErrors.unavailable,
    ],
    [
      "short credential",
      regular.slice(0, -2),
      regular,
      withdrawalErrors.unavailable,
    ],
    ["matching pair", regular, regular, null],
  ] as const)(
    "checks both validators for %s",
    async (_, first, second, error) => {
      for (const raw of [first, second]) {
        lookup.mockResolvedValueOnce({
          withdraw_credentials: raw as `0x${string}`,
        });
      }
      const query = observe(["first", "second"]);
      expect(checkProofWithdrawal(await query.refetch())).toEqual({
        withdrawal: error ? null : { address, compounding: false },
        error,
      });
      expect(lookup.mock.calls).toEqual([[["first"]], [["second"]]]);
    },
  );

  it("withholds a cached result during a failed lookup and rechecks every key on retry", async () => {
    const query = observe(["first", "second"]);
    lookup.mockResolvedValue({ withdraw_credentials: regular });
    expect(checkProofWithdrawal(await query.refetch()).withdrawal).toEqual({
      address,
      compounding: false,
    });
    lookup
      .mockResolvedValueOnce({ withdraw_credentials: regular })
      .mockRejectedValueOnce(new Error("unavailable"));
    const pending = query.refetch();
    // This observer has no mounted subscriber to refresh its snapshot.
    query.updateResult();
    expect(query.getCurrentResult().isFetching).toBe(true);
    expect(
      checkProofWithdrawal(query.getCurrentResult()).withdrawal,
    ).toBeNull();
    expect(checkProofWithdrawal(await pending)).toEqual({
      withdrawal: null,
      error: withdrawalErrors.unavailable,
    });
    lookup.mockResolvedValue({ withdraw_credentials: compound });
    expect(checkProofWithdrawal(await query.refetch())).toEqual({
      withdrawal: { address, compounding: true },
      error: null,
    });
    const pair = [[["first"]], [["second"]]];
    expect(lookup.mock.calls).toEqual([...pair, ...pair, ...pair]);
  });

  it.each([
    { raw: regular, compounding: false },
    { raw: compound, compounding: true },
  ])(
    "preserves a single validator with compounding=$compounding",
    async ({ raw, compounding }) => {
      lookup.mockResolvedValue({ withdraw_credentials: raw });
      const query = observe(["only"]);
      expect(checkProofWithdrawal(await query.refetch())).toEqual({
        withdrawal: { address, compounding },
        error: null,
      });
      expect(lookup.mock.calls).toEqual([[["only"]]]);
    },
  );
});
