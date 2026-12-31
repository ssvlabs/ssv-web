import type { RegistrationContext } from "@/lib/registration/context";

/**
 * The highest registration nonce seen for an owner's account on one
 * deployment (chain, registry and owner): one mark, shared by every account
 * read of the app (`readRegistrationAccount`) and raised by every good read
 * and by every registration of this page session that was mined.
 *
 * An account's nonce only goes up, so a read below the mark comes from data
 * that is behind, and it is refused: the page that asked signs, copies,
 * generates and sends nothing for it.
 *
 * The mark itself can be wrong, though: the block that moved the nonce may
 * have been replaced by a reorganization, and the app has no other source
 * for the nonce than these reads. So the mark is lowered, and the read used,
 * once the same lower nonce was the only answer of `LOWER_READS` reads in a
 * row, the first of them at least `LOWER_AFTER_MS` before the last. Any
 * other answer in between (the mark again, or another lower nonce) starts
 * the count again. Data that is merely behind catches up well within that
 * time; data that stays lower for that long is taken as the account's.
 *
 * A registration that this page session saw mined is a firmer fact than a
 * read, and the API can stay behind it for minutes. So the nonce it brought
 * the account to is a floor: reads never lower the mark below it.
 *
 * The marks are kept in memory only: a reload starts without them, and
 * another tab has its own.
 */

export const LOWER_READS = 3;
export const LOWER_AFTER_MS = 10 * 60_000;

interface Mark {
  nonce: number;
  /** The nonce reached by a mined registration; reads never go below it. */
  floor: number;
  /** The reads below the mark since the last other answer. */
  lower: { nonce: number; reads: number; since: number } | null;
  /** How many times the mark was lowered. */
  lowerings: number;
}

const marks = new Map<string, Mark>();

/** An owner's account on one deployment: chain, registry and owner. */
export const accountMarkKey = (
  context: Pick<RegistrationContext, "chainId" | "registry" | "owner">,
) =>
  [
    context.chainId,
    context.registry.toLowerCase(),
    context.owner.toLowerCase(),
  ].join("|");

export type NonceVerdict =
  /**
   * `lowerings`: how many times the account's mark was lowered so far, this
   * read included. A holder of an earlier, higher nonce of the account can
   * tell by it that a lower one is not behind.
   */
  | { ok: true; lowerings: number }
  /** The read is behind `highest`, the mark. */
  | { ok: false; highest: number };

/** Judges the nonce of a good account read against the account's mark. */
export const judgeAccountNonce = (
  key: string,
  nonce: number,
  now: number = Date.now(),
): NonceVerdict => {
  const mark = marks.get(key);
  if (!mark || nonce >= mark.nonce) {
    const lowerings = mark?.lowerings ?? 0;
    marks.set(key, { nonce, floor: mark?.floor ?? 0, lower: null, lowerings });
    return { ok: true, lowerings };
  }
  if (nonce < mark.floor) {
    // another answer than the one being counted: the count starts again
    marks.set(key, { ...mark, lower: null });
    return { ok: false, highest: mark.nonce };
  }
  const lower =
    mark.lower?.nonce === nonce
      ? { ...mark.lower, reads: mark.lower.reads + 1 }
      : { nonce, reads: 1, since: now };
  if (lower.reads >= LOWER_READS && now - lower.since >= LOWER_AFTER_MS) {
    const lowerings = mark.lowerings + 1;
    marks.set(key, { ...mark, nonce, lower: null, lowerings });
    return { ok: true, lowerings };
  }
  marks.set(key, { ...mark, lower });
  return { ok: false, highest: mark.nonce };
};

/**
 * Raises the mark to the nonce an account has reached with a registration
 * that was mined, and keeps that nonce as the floor reads cannot lower.
 */
export const raiseAccountNonceMark = (key: string, nonce: number) => {
  const mark = marks.get(key);
  const floor = Math.max(mark?.floor ?? 0, nonce);
  if (!mark || nonce > mark.nonce) {
    marks.set(key, {
      nonce,
      floor,
      lower: null,
      lowerings: mark?.lowerings ?? 0,
    });
  } else {
    marks.set(key, { ...mark, floor });
  }
};

/** The mark of an account, or null when nothing was seen for it. */
export const accountNonceMark = (key: string): number | null =>
  marks.get(key)?.nonce ?? null;

/** Forgets every mark, as a reload does. */
export const resetAccountNonceMarks = () => marks.clear();
