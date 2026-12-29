import { describe, expect, it } from "vitest";
import type { Operator } from "@/types/api";
import { checkCeremonyOperators, leavingOperators } from "./ceremony-operators";

const VERSION = "4.0.0-hoodi.0";
const ops = (ids: number[]) =>
  ids.map((id) => ({
    id,
    public_key: `key${id}`,
    dkg_address: `https://operator-${id}:3030`,
  })) as unknown as Operator[];
type Row = {
  id: string;
  isHealthy: boolean;
  isMismatchId: boolean;
  isOutdated: boolean;
  isEthClientConnected: boolean;
  version: string;
};
const health = (ids: number[], changes: Record<number, Partial<Row>> = {}) =>
  ids.map(
    (id): Row => ({
      id: String(id),
      isHealthy: true,
      isMismatchId: false,
      isOutdated: false,
      isEthClientConnected: true,
      version: `v${VERSION}`,
      ...changes[id],
    }),
  );

describe("the operators a reshare can do without", () => {
  it("are the ones only the old cluster has, up to (n - 1) / 3 of them", () => {
    expect(leavingOperators(ops([1, 2, 3, 4]), ops([1, 2, 3, 5]))).toEqual({
      ids: [4],
      limit: 1,
    });
    expect(
      leavingOperators(ops([1, 2, 3, 4, 5, 6, 7]), ops([1, 2, 8, 9])),
    ).toEqual({ ids: [3, 4, 5, 6, 7], limit: 2 });
    expect(
      leavingOperators(ops([1, 2, 3, 4]), ops([5, 6, 7, 8, 9, 10, 11])),
    ).toEqual({ ids: [1, 2, 3, 4], limit: 1 });
    expect(
      leavingOperators(
        ops(Array.from({ length: 13 }, (_, i) => i + 1)),
        ops([1, 2, 3, 20]),
      ).limit,
    ).toBe(4);
  });

  it("are none in a resign", () => {
    expect(leavingOperators(ops([1, 2, 3, 4]), [])).toEqual({
      ids: [],
      limit: 0,
    });
  });
});

describe("whether the operators can run the ceremony", () => {
  const all = [1, 2, 3, 4, 5];
  const leaving = leavingOperators(ops([1, 2, 3, 4]), ops([1, 2, 3, 5]));
  const check = (changes: Record<number, Partial<Row>>, l = leaving) =>
    checkCeremonyOperators(ops(all), health(all, changes), l);

  it("passes with every operator on the proof release, without anyone left out", () => {
    expect(check({})).toEqual({ ok: true, version: VERSION, without: {} });
  });

  it.each<[string, Partial<Row>, string]>([
    ["is not reachable", { isHealthy: false }, "unhealthy"],
    ["is outdated", { isOutdated: true }, "outdated"],
    ["reports no version", { version: "" }, "version-missing"],
    [
      "runs the release before share proofs",
      { version: "3.1.1" },
      "version-old",
    ],
    ["runs another release", { version: "9.9.9" }, "version-other-release"],
    ["has no Ethereum client", { isEthClientConnected: false }, "eth-client"],
  ])(
    "goes on without a leaving operator that %s, and names it",
    (_, change, issue) => {
      expect(check({ 4: change })).toEqual({
        ok: true,
        version: VERSION,
        without: { 4: issue },
      });
    },
  );

  it("does not go on without a leaving operator that answers with another ID", () => {
    expect(check({ 4: { isMismatchId: true } })).toEqual({
      ok: false,
      reason: "operator-issue",
      issues: { 4: "id-mismatch" },
    });
  });

  it("does not go on without a leaving operator that has no endpoint", () => {
    const operators = ops(all).map((o) =>
      o.id === 4 ? { ...o, dkg_address: "" } : o,
    );
    expect(
      checkCeremonyOperators(operators, health(all), leaving),
    ).toMatchObject({ ok: false, issues: { 4: "no-address" } });
  });

  it.each([1, 2, 3])("needs operator %s, which stays in the cluster", (id) => {
    expect(check({ [id]: { isHealthy: false } })).toEqual({
      ok: false,
      reason: "operator-issue",
      issues: { [id]: "unhealthy" },
    });
  });

  it("needs every operator that joins the cluster", () => {
    expect(check({ 5: { version: "3.1.1" } })).toEqual({
      ok: false,
      reason: "operator-issue",
      issues: { 5: "version-old" },
    });
  });

  it("names both when a leaving and another operator cannot take part", () => {
    expect(check({ 4: { isHealthy: false }, 2: { isHealthy: false } })).toEqual(
      {
        ok: false,
        reason: "operator-issue",
        issues: { 2: "unhealthy", 4: "unhealthy" },
      },
    );
  });

  it("does not go on without more leaving operators than the old threshold allows", () => {
    const old = [1, 2, 3, 4];
    const fresh = [5, 6, 7, 8];
    const both = [...old, ...fresh];
    const l = leavingOperators(ops(old), ops(fresh));
    expect(
      checkCeremonyOperators(
        ops(both),
        health(both, { 1: { isHealthy: false } }),
        l,
      ),
    ).toMatchObject({ ok: true, without: { 1: "unhealthy" } });
    expect(
      checkCeremonyOperators(
        ops(both),
        health(both, { 1: { isHealthy: false }, 2: { isHealthy: false } }),
        l,
      ),
    ).toEqual({
      ok: false,
      reason: "operator-issue",
      issues: { 1: "unhealthy", 2: "unhealthy" },
    });
  });

  it("goes on without two of seven", () => {
    const old = [1, 2, 3, 4, 5, 6, 7];
    const fresh = [1, 2, 3, 8];
    const both = [1, 2, 3, 4, 5, 6, 7, 8];
    expect(
      checkCeremonyOperators(
        ops(both),
        health(both, { 6: { isHealthy: false }, 7: { version: "3.1.1" } }),
        leavingOperators(ops(old), ops(fresh)),
      ),
    ).toEqual({
      ok: true,
      version: VERSION,
      without: { 6: "unhealthy", 7: "version-old" },
    });
  });

  it("holds every operator to the full check in a resign", () => {
    expect(
      checkCeremonyOperators(
        ops([1, 2, 3, 4]),
        health([1, 2, 3, 4], { 4: { isHealthy: false } }),
      ),
    ).toEqual({
      ok: false,
      reason: "operator-issue",
      issues: { 4: "unhealthy" },
    });
  });

  it("keeps a reply that cannot be read as it is", () => {
    expect(checkCeremonyOperators(ops(all), undefined, leaving)).toEqual({
      ok: false,
      reason: "health-unavailable",
    });
    expect(
      checkCeremonyOperators(ops(all), health([1, 2, 3, 4]), leaving),
    ).toEqual({ ok: false, reason: "health-partial" });
  });
});
