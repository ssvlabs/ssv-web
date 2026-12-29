import type { Operator } from "@/types/api";
import {
  checkPopDkgOperators,
  type PopDkgOperatorIssue,
} from "@/lib/utils/keyshares";

export type CeremonyOperatorIssue = PopDkgOperatorIssue | "eth-client";

export type OperatorsCheck =
  | {
      ok: true;
      version: string;
      /**
       * Operators that leave the cluster in this reshare and cannot take
       * part now; the ceremony runs without them.
       */
      without: Record<number, CeremonyOperatorIssue>;
    }
  | {
      ok: false;
      reason: "health-unavailable" | "health-malformed" | "health-partial";
    }
  | {
      ok: false;
      reason: "operator-issue";
      issues: Record<number, CeremonyOperatorIssue>;
    };

/**
 * The operators of a reshare that only the old cluster has, and how many of
 * them the ceremony can do without: the tool needs every operator of the new
 * cluster and a threshold of the old one (n - f of n, f = (n - 1) / 3).
 */
export type Leaving = { ids: readonly number[]; limit: number };

export const leavingOperators = (
  oldOperators: readonly Pick<Operator, "id">[],
  newOperators: readonly Pick<Operator, "id">[],
): Leaving => {
  if (newOperators.length === 0) return { ids: [], limit: 0 };
  const staying = new Set(newOperators.map(({ id }) => id));
  return {
    ids: oldOperators.map(({ id }) => id).filter((id) => !staying.has(id)),
    limit: Math.floor((oldOperators.length - 1) / 3),
  };
};

/**
 * What a leaving operator may fail on. An operator without an endpoint or
 * one that answers with another operator's ID is not among them: the command
 * would name an endpoint that is not that operator's.
 */
const MAY_MISS: ReadonlySet<CeremonyOperatorIssue> = new Set([
  "unhealthy",
  "outdated",
  "version-missing",
  "version-old",
  "version-other-release",
  "version-mixed",
  "eth-client",
]);

/** Every given operator on the proof release, with its Ethereum client. */
const checkAll = (operators: Operator[], reply: unknown): OperatorsCheck => {
  const check = checkPopDkgOperators(operators, reply);
  const issues: Record<number, CeremonyOperatorIssue> =
    !check.ok && check.reason === "operator-issue" ? { ...check.issues } : {};
  if (!check.ok && check.reason !== "operator-issue") return check;
  for (const row of reply as { id: string; isEthClientConnected?: unknown }[]) {
    if (row.isEthClientConnected !== true && !issues[Number(row.id)]) {
      issues[Number(row.id)] = "eth-client";
    }
  }
  return Object.keys(issues).length || !check.ok
    ? { ok: false, reason: "operator-issue", issues }
    : { ok: true, version: check.version, without: {} };
};

/**
 * Whether the ceremony can run: the proof release on each operator, and each
 * with its Ethereum client connected (the operators check the owner's
 * signature on chain for a contract wallet). In a reshare, up to
 * `leaving.limit` of the operators that leave the cluster may be unreachable
 * or on another release; every other operator is held to the full check.
 */
export const checkCeremonyOperators = (
  operators: Operator[],
  reply: unknown,
  leaving: Leaving = { ids: [], limit: 0 },
): OperatorsCheck => {
  const all = checkAll(operators, reply);
  if (all.ok || all.reason !== "operator-issue") return all;
  const missing = Object.keys(all.issues).map(Number);
  if (
    missing.length > leaving.limit ||
    !missing.every(
      (id) => leaving.ids.includes(id) && MAY_MISS.has(all.issues[id]),
    )
  ) {
    return all;
  }
  const rest = checkAll(
    operators.filter(({ id }) => !missing.includes(id)),
    (reply as { id: string }[]).filter(
      ({ id }) => !missing.includes(Number(id)),
    ),
  );
  if (rest.ok) return { ...rest, without: all.issues };
  return rest.reason === "operator-issue"
    ? {
        ok: false,
        reason: "operator-issue",
        issues: { ...all.issues, ...rest.issues },
      }
    : rest;
};
