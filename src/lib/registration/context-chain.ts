import type { PublicClient } from "viem";
import type { ChainObservation } from "@/lib/registration/context";

/**
 * Reads the chain state the registration mode is derived from: the RPC's own
 * chain id, the latest block and the finalized block. Any failure or
 * incomplete block fails closed; the caller then holds registrations.
 */

export type ChainReadResult =
  | { ok: true; observation: ChainObservation }
  | { ok: false; reason: "unavailable" | "malformed" };

type ChainClient = Pick<PublicClient, "getChainId" | "getBlock">;

const DEFAULT_TIMEOUT_MS = 10_000;

const withTimeout = <T>(promise: Promise<T>, ms: number) =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

const blockFields = (block: unknown) => {
  if (typeof block !== "object" || block === null) return null;
  const { number, timestamp } = block as {
    number?: unknown;
    timestamp?: unknown;
  };
  if (typeof number !== "bigint" || typeof timestamp !== "bigint") return null;
  if (number < 0n || timestamp <= 0n) return null;
  if (timestamp > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return { number, timestamp: Number(timestamp) };
};

export const readChainObservation = async (
  client: ChainClient,
  { timeoutMs = DEFAULT_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<ChainReadResult> => {
  let chainId: unknown;
  let latest: unknown;
  let finalized: unknown;
  try {
    [chainId, latest, finalized] = await withTimeout(
      Promise.all([
        client.getChainId(),
        client.getBlock({ blockTag: "latest" }),
        client.getBlock({ blockTag: "finalized" }),
      ]),
      timeoutMs,
    );
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  const head = blockFields(latest);
  const final = blockFields(finalized);
  if (
    !head ||
    !final ||
    typeof chainId !== "number" ||
    !Number.isSafeInteger(chainId)
  ) {
    return { ok: false, reason: "malformed" };
  }
  return {
    ok: true,
    observation: {
      chainId,
      headNumber: head.number,
      headTimestamp: head.timestamp,
      finalizedNumber: final.number,
      finalizedTimestamp: final.timestamp,
    },
  };
};
