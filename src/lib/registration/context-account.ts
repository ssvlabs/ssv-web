import type { Address } from "viem";
import { isAddress, isAddressEqual } from "viem";
import type { GetAccountResponse } from "@/api/account";
import type { RegistrationContext } from "@/lib/registration/context";
import { accountMarkKey, judgeAccountNonce } from "./account-mark";

/**
 * Reads the owner's registration nonce for one registration context.
 *
 * The request goes straight to the context's own API base, outside the app's
 * query cache and with the browser HTTP cache bypassed, so the reply belongs to
 * the deployment the context was built for. The reply is used only if the
 * selection is still the same context when it arrives, and only if it names
 * the same owner and network.
 *
 * For an owner it has no account for yet, the API answers 200 with only a
 * nonce (`{"type":"account","data":{"nonce":0}}`): that reply is read as "no
 * account yet" with that nonce. A reply that names only one of the owner and
 * the network is refused, and so is every other status: the API never answers
 * 404 for an unknown owner, so a 404 means the route is not served.
 *
 * A reply whose nonce is below the highest one seen for the account is
 * behind, and is refused as "nonce-behind" (see `account-mark.ts`, also for
 * when such a nonce is used after all).
 */

export type AccountReadFailure =
  | "context-changed"
  | "unavailable"
  | "malformed"
  | "owner-mismatch"
  | "network-mismatch"
  | "invalid-nonce";

export type AccountReadResult =
  | {
      ok: true;
      /** Key of the context the reply was read for. */
      contextKey: string;
      owner: Address;
      /** The full registration nonce, never reduced. */
      nonce: number;
      /** False when the API has no account for the owner yet (its reply holds only a nonce). */
      exists: boolean;
      /**
       * How many times a nonce below the highest one seen for the account
       * was used after all, because it stayed the account's only answer (see
       * `account-mark.ts`); absent when never. A holder of an earlier, higher
       * nonce can tell by a higher count that this one is not behind.
       */
      lowerings?: number;
    }
  | { ok: false; reason: AccountReadFailure }
  | {
      ok: false;
      /** The reply is behind: its nonce is below the highest one seen. */
      reason: "nonce-behind";
      nonce: number;
      highest: number;
    };

export interface AccountReadOptions {
  /** Whether `context` is still the current selection. */
  isCurrent: (context: RegistrationContext) => boolean;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;

export const registrationAccountUrl = (context: RegistrationContext) =>
  `${context.apiBase}/accounts/${context.owner}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A full registration nonce: a safe, non-negative integer. */
const isNonce = (nonce: unknown): nonce is number =>
  typeof nonce === "number" && Number.isSafeInteger(nonce) && nonce >= 0;

const fail = (reason: AccountReadFailure): AccountReadResult => ({
  ok: false,
  reason,
});

/** A well-formed reply, judged against the highest nonce seen for the account. */
const judged = (
  context: RegistrationContext,
  nonce: number,
  exists: boolean,
): AccountReadResult => {
  const verdict = judgeAccountNonce(accountMarkKey(context), nonce);
  if (!verdict.ok) {
    return {
      ok: false,
      reason: "nonce-behind",
      nonce,
      highest: verdict.highest,
    };
  }
  return {
    ok: true,
    contextKey: context.key,
    owner: context.owner,
    nonce,
    exists,
    ...(verdict.lowerings ? { lowerings: verdict.lowerings } : {}),
  };
};

export const readRegistrationAccount = async (
  context: RegistrationContext,
  options: AccountReadOptions,
): Promise<AccountReadResult> => {
  if (!options.isCurrent(context)) return fail("context-changed");

  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  const onAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onAbort);

  let status: number;
  let text: string;
  try {
    const response = await doFetch(registrationAccountUrl(context), {
      method: "GET",
      cache: "no-store",
      credentials: "omit",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    status = response.status;
    text = await response.text();
  } catch {
    return fail("unavailable");
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }

  // A reply for a context that is no longer selected is never used.
  if (!options.isCurrent(context)) return fail("context-changed");

  if (status < 200 || status >= 300) return fail("unavailable");

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return fail("malformed");
  }
  if (!isRecord(body) || !isRecord(body.data)) return fail("malformed");
  const data = body.data as Partial<GetAccountResponse["data"]> &
    Record<string, unknown>;
  if (data.ownerAddress === undefined && data.network === undefined) {
    // no account for this owner yet: the reply holds only the nonce
    if (!isNonce(data.nonce)) return fail("invalid-nonce");
    return judged(context, data.nonce, false);
  }
  if (
    typeof data.ownerAddress !== "string" ||
    typeof data.network !== "string"
  ) {
    return fail("malformed");
  }
  if (
    !isAddress(data.ownerAddress, { strict: false }) ||
    !isAddressEqual(data.ownerAddress, context.owner)
  ) {
    return fail("owner-mismatch");
  }
  if (data.network !== context.apiNetwork) return fail("network-mismatch");
  if (!isNonce(data.nonce)) return fail("invalid-nonce");
  return judged(context, data.nonce, true);
};
