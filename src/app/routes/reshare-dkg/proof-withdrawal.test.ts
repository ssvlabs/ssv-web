import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAllValidators,
  getValidatorsWithdrawCredentials,
} from "@/api/validators";
import {
  confirmWithdrawal,
  withdrawalErrors,
  withdrawalForInputs,
} from "@/hooks/operator/useGetWithdrawCredentials";
import { ceremonyReducer, initialCeremonyState } from "@/lib/utils/dkg";
import {
  checkProofWithdrawal,
  confirmEmptyWithdrawal,
  isEmptyWithdrawal,
  proofWithdrawalKey,
  proofWithdrawalQuery,
} from "./proof-withdrawal";

vi.mock("@/api/validators", () => ({
  getAllValidators: vi.fn(),
  getValidatorsWithdrawCredentials: vi.fn(),
}));
vi.mock("@/hooks/use-reshare-dkg", () => ({}));

const lookup = vi.mocked(getValidatorsWithdrawCredentials);
const members = vi.mocked(getAllValidators);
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

  it("refuses a newly mixed batch before signing or accepting a pasted signature", async () => {
    lookup.mockResolvedValue({ withdraw_credentials: regular });
    const query = observe(["first", "second"]);
    const shown = await query.refetch();
    lookup
      .mockResolvedValueOnce({ withdraw_credentials: regular })
      .mockResolvedValueOnce({ withdraw_credentials: compound });
    expect(
      await confirmWithdrawal(checkProofWithdrawal(shown).withdrawal, shown),
    ).toBe(false);
    expect(checkProofWithdrawal(query.getCurrentResult()).error).toBe(
      withdrawalErrors.mixed,
    );
    expect(lookup).toHaveBeenCalledTimes(4);
  });

  it("discards the signed request used for the command when a later read changes", async () => {
    lookup.mockResolvedValue({ withdraw_credentials: regular });
    const query = observe(["only"]);
    const shown = await query.refetch();
    const inputs = proofWithdrawalKey(withdrawalForInputs(shown));
    expect(
      await confirmWithdrawal(checkProofWithdrawal(shown).withdrawal, shown),
    ).toBe(true);
    const prepared = ceremonyReducer(initialCeremonyState(inputs), {
      type: "prepare",
      inputs,
      contextKey: "hoodi",
      request: {
        kind: "resign",
        network: "hoodi",
        chainId: 560048,
        registry: address,
        fork: "0x10000910",
        owner: address,
        nonce: 7n,
        amount: 32_000_000_000n,
        withdrawalAddress: address,
        compounding: false,
        withdrawalCredentials: regular,
        operators: [],
        newOperators: null,
        oldThreshold: 3,
        newThreshold: null,
        validators: [],
      },
      message: "message",
    });
    const signed = ceremonyReducer(prepared, {
      type: "signature",
      id: 1,
      signature: "0x12",
    });
    expect(signed.step.status).toBe("signed");
    lookup.mockResolvedValue({ withdraw_credentials: compound });
    const next = await query.refetch();
    const changed = ceremonyReducer(signed, {
      type: "inputs",
      inputs: proofWithdrawalKey(withdrawalForInputs(next)),
    });
    expect(changed.step).toEqual({ status: "empty" });
    expect(
      ceremonyReducer(changed, { type: "inputs", inputs }).step.status,
    ).toBe("empty");
  });

  it.each([
    ["mixed types", regular, compound, withdrawalErrors.mixed],
    ["reversed types", compound, regular, withdrawalErrors.mixed],
    ["mixed addresses", regular, other, withdrawalErrors.mixed],
    ["empty second", regular, "", withdrawalErrors.missing],
    ["empty first", "", compound, withdrawalErrors.missing],
    [
      "unsupported prefix",
      regular,
      `0x03${regular.slice(4)}`,
      withdrawalErrors.missing,
    ],
    [
      "short credential",
      regular.slice(0, -2),
      regular,
      withdrawalErrors.missing,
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

describe("the lookup where a manual entry may be offered", () => {
  const publicKey = `0x${"ab".repeat(48)}`;
  const scope = { key: "scope", clusterHash: "0xc1", publicKey };
  const stage = { mode: "pop", deployment: "hoodi-stage" } as const;
  const options = proofWithdrawalQuery(stage, [publicKey], scope);
  const reply = (value: unknown) => value as { withdraw_credentials: "0x" };
  const empty = reply({ withdraw_credentials: "" });
  const cluster = (...data: string[]) => ({ type: "validators", data });
  // subscribed, as on the page: only a mounted read may count
  const mount = async (client = new QueryClient()) => {
    const query = new QueryObserver(client, options);
    const stop = query.subscribe(() => undefined);
    await vi.waitFor(() =>
      expect(query.getCurrentResult().isFetching).toBe(false),
    );
    return { query, stop, client };
  };

  beforeEach(() => {
    lookup.mockReset().mockResolvedValue(empty);
    members.mockReset().mockResolvedValue(cluster(publicKey.toUpperCase()));
  });

  it("tells the exact empty reply for a cluster member", async () => {
    const { query } = await mount();
    const result = query.getCurrentResult();
    expect(isEmptyWithdrawal(result)).toBe(true);
    expect(checkProofWithdrawal(result)).toEqual({
      withdrawal: null,
      error: null,
    });
    // never as credentials
    expect(withdrawalForInputs(result)).toBeNull();
    expect(await confirmWithdrawal(null, result)).toBe(false);
    expect(lookup.mock.calls).toEqual([[[publicKey]]]);
    expect(members.mock.calls).toEqual([["0xc1"]]);
    expect(await confirmEmptyWithdrawal(result)).toBe(true);
    expect(members).toHaveBeenCalledTimes(2);
  });

  it.each<[string, unknown]>([
    ["no field", {}],
    ["null", { withdraw_credentials: null }],
    ["whitespace", { withdraw_credentials: " " }],
    ["0x", { withdraw_credentials: "0x" }],
    ["a BLS credential", { withdraw_credentials: `0x00${regular.slice(4)}` }],
    ["another type", { withdraw_credentials: `0x03${regular.slice(4)}` }],
    ["another field too", { withdraw_credentials: "", error: "partial" }],
    ["no body", undefined],
    ["null body", null],
    ["text", ""],
    ["a list", [{ withdraw_credentials: "" }]],
  ])("does not take %s for the empty reply", async (_, body) => {
    lookup.mockResolvedValue(reply(body));
    const result = (await mount()).query.getCurrentResult();
    expect(isEmptyWithdrawal(result)).toBe(false);
    // a good read without usable credentials: the message does not offer a
    // Retry as the way out
    expect(checkProofWithdrawal(result)).toEqual({
      withdrawal: null,
      error: withdrawalErrors.missing,
    });
    expect(members).not.toHaveBeenCalled();
  });

  // a read that failed may be tried again; one that answered may not help
  it.each<[string, () => void, "unavailable" | "missing"]>([
    [
      "a failed lookup",
      () => lookup.mockRejectedValue(new Error("404")),
      "unavailable",
    ],
    [
      "a failed membership",
      () => members.mockRejectedValue(new Error("500")),
      "unavailable",
    ],
    [
      "another member only",
      () => members.mockResolvedValue(cluster(`0x${"cd".repeat(48)}`)),
      "missing",
    ],
    ["no member", () => members.mockResolvedValue(cluster()), "missing"],
    [
      "a malformed membership",
      () => members.mockResolvedValue({ type: "", data: publicKey } as never),
      "missing",
    ],
  ])("blocks on %s, also after an empty reply", async (_, change, error) => {
    const { query } = await mount();
    const shown = query.getCurrentResult();
    change();
    expect(await confirmEmptyWithdrawal(shown)).toBe(false);
    const result = query.getCurrentResult();
    expect(isEmptyWithdrawal(result)).toBe(false);
    expect(checkProofWithdrawal(result).error).toBe(withdrawalErrors[error]);
  });

  it("ends when credentials appear, and gives them as the API's", async () => {
    const { query } = await mount();
    lookup.mockResolvedValue({ withdraw_credentials: compound });
    expect(await confirmEmptyWithdrawal(query.getCurrentResult())).toBe(false);
    expect(checkProofWithdrawal(query.getCurrentResult())).toEqual({
      withdrawal: { address, compounding: true },
      error: null,
    });
  });

  it("does not take a cancelled read for a confirmation", async () => {
    const { query, client } = await mount();
    await new Promise((resolve) => setTimeout(resolve, 5));
    lookup.mockReturnValue(new Promise(() => undefined));
    const confirmed = confirmEmptyWithdrawal(query.getCurrentResult());
    await client.cancelQueries();
    expect(await confirmed).toBe(false);
  });

  it("does not take an empty reply kept from before for an answer", async () => {
    const client = new QueryClient();
    client.setQueryData(options.queryKey, "empty");
    lookup.mockReturnValue(new Promise(() => undefined));
    const query = new QueryObserver(client, options);
    const stop = query.subscribe(() => undefined);
    expect(query.getCurrentResult().data).toBe("empty");
    expect(isEmptyWithdrawal(query.getCurrentResult())).toBe(false);
    stop();
  });

  it("shares no result with the strict lookup, which takes empty for none", async () => {
    const strict = proofWithdrawalQuery(stage, [publicKey]);
    expect(strict.queryKey[0]).not.toBe(options.queryKey[0]);
    const query = new QueryObserver(new QueryClient(), strict);
    const result = await query.refetch();
    expect(result.data).toBeNull();
    expect(checkProofWithdrawal(result).error).toBe(withdrawalErrors.missing);
    expect(members).not.toHaveBeenCalled();
  });
});
