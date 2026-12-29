/**
 * The highest registration nonce seen for an account, and when a lower one
 * is used after all. Expected values come from the rule as the owner is told
 * it: a nonce only goes up, so a lower read is behind, unless it stays the
 * only answer for ten minutes over three reads, and never below the nonce a
 * mined registration reached.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  LOWER_AFTER_MS,
  LOWER_READS,
  accountMarkKey,
  accountNonceMark,
  judgeAccountNonce,
  raiseAccountNonceMark,
  resetAccountNonceMarks,
} from "./account-mark";

const OWNER = "0x1111111111111111111111111111111111111111";
const REGISTRY = "0x80b1D93D1b27d0C2f6Bf11F8A29337537De575d2";
const KEY = accountMarkKey({
  chainId: 560048,
  registry: REGISTRY,
  owner: OWNER,
});
/** The time a lower nonce has to stay the only answer. */
const WAIT = LOWER_AFTER_MS;

describe("the highest nonce seen for an account", () => {
  beforeEach(() => resetAccountNonceMarks());

  it("is ten minutes over three reads for a lower nonce to be used", () => {
    expect(LOWER_READS).toBe(3);
    expect(LOWER_AFTER_MS).toBe(10 * 60_000);
  });

  it("uses the first read and every read at or above the highest one", () => {
    expect(accountNonceMark(KEY)).toBeNull();
    for (const nonce of [7, 7, 8, 8, 12]) {
      expect(judgeAccountNonce(KEY, nonce, 0)).toEqual({
        ok: true,
        lowerings: 0,
      });
      expect(accountNonceMark(KEY)).toBe(nonce);
    }
  });

  it("refuses a read below the highest one, and says what that is", () => {
    judgeAccountNonce(KEY, 8, 0);
    expect(judgeAccountNonce(KEY, 7, 1)).toEqual({ ok: false, highest: 8 });
    expect(judgeAccountNonce(KEY, 0, 2)).toEqual({ ok: false, highest: 8 });
    expect(accountNonceMark(KEY)).toBe(8);
    // the data caught up
    expect(judgeAccountNonce(KEY, 8, 3)).toEqual({ ok: true, lowerings: 0 });
  });

  it("is raised by a mined registration, never lowered by one", () => {
    raiseAccountNonceMark(KEY, 8);
    expect(judgeAccountNonce(KEY, 7, 0)).toEqual({ ok: false, highest: 8 });
    raiseAccountNonceMark(KEY, 6);
    expect(accountNonceMark(KEY)).toBe(8);
    raiseAccountNonceMark(KEY, 10);
    expect(judgeAccountNonce(KEY, 9, 0)).toEqual({ ok: false, highest: 10 });
  });

  it("keeps one mark per chain, registry and owner, in any letter case", () => {
    judgeAccountNonce(KEY, 8, 0);
    const same = accountMarkKey({
      chainId: 560048,
      registry: REGISTRY.toLowerCase() as typeof REGISTRY,
      owner: OWNER.toUpperCase().replace("0X", "0x") as typeof OWNER,
    });
    expect(judgeAccountNonce(same, 7, 0)).toEqual({ ok: false, highest: 8 });
    for (const other of [
      { chainId: 1, registry: REGISTRY, owner: OWNER },
      {
        chainId: 560048,
        registry: "0xA1563c18f5d95E82c5BA0512416722EA8243Ae27",
        owner: OWNER,
      },
      {
        chainId: 560048,
        registry: REGISTRY,
        owner: "0x2222222222222222222222222222222222222222",
      },
    ] as const) {
      expect(judgeAccountNonce(accountMarkKey(other), 7, 0)).toEqual({
        ok: true,
        lowerings: 0,
      });
    }
  });

  describe("a highest nonce that is wrong does not hold the account back for good", () => {
    it("uses a lower nonce once it was the only answer of three reads over the wait", () => {
      judgeAccountNonce(KEY, 8, 0);
      expect(judgeAccountNonce(KEY, 7, 1_000).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 7, 30_000).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 7, 1_000 + WAIT)).toEqual({
        ok: true,
        lowerings: 1,
      });
      expect(accountNonceMark(KEY)).toBe(7);
      // from here on 7 is the highest, and every read says that the mark
      // went down once, also after a mined registration
      expect(judgeAccountNonce(KEY, 7, 2 * WAIT)).toEqual({
        ok: true,
        lowerings: 1,
      });
      expect(judgeAccountNonce(KEY, 6, 2 * WAIT).ok).toBe(false);
      raiseAccountNonceMark(KEY, 9);
      expect(judgeAccountNonce(KEY, 9, 2 * WAIT)).toEqual({
        ok: true,
        lowerings: 1,
      });
    });

    it("does not use it before the wait has passed, however many reads", () => {
      judgeAccountNonce(KEY, 8, 0);
      for (let i = 0; i < 200; i += 1) {
        expect(judgeAccountNonce(KEY, 7, 1_000 + i * 200).ok).toBe(false);
      }
      expect(judgeAccountNonce(KEY, 7, 1_000 + WAIT - 1).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 7, 1_000 + WAIT).ok).toBe(true);
    });

    it("does not use it on fewer than three reads, however long they are apart", () => {
      judgeAccountNonce(KEY, 8, 0);
      expect(judgeAccountNonce(KEY, 7, 1_000).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 7, 10 * WAIT).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 7, 10 * WAIT + 1).ok).toBe(true);
    });

    it("starts again when the highest nonce is read in between", () => {
      judgeAccountNonce(KEY, 8, 0);
      judgeAccountNonce(KEY, 7, 1_000);
      judgeAccountNonce(KEY, 7, 2_000);
      // one reply is behind, another is not
      expect(judgeAccountNonce(KEY, 8, 3_000).ok).toBe(true);
      expect(judgeAccountNonce(KEY, 7, 2 * WAIT).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 7, 2 * WAIT + 1).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 7, 3 * WAIT - 1).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 7, 3 * WAIT)).toEqual({
        ok: true,
        lowerings: 1,
      });
    });

    it("starts again when another lower nonce is read in between", () => {
      judgeAccountNonce(KEY, 8, 0);
      judgeAccountNonce(KEY, 7, 1_000);
      judgeAccountNonce(KEY, 7, 2_000);
      expect(judgeAccountNonce(KEY, 6, 2 * WAIT).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 7, 2 * WAIT + 1).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 7, 2 * WAIT + 2).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 7, 3 * WAIT + 1).ok).toBe(true);
    });

    it("never goes below the nonce a mined registration reached", () => {
      raiseAccountNonceMark(KEY, 8);
      for (let i = 0; i < 10; i += 1) {
        expect(judgeAccountNonce(KEY, 7, i * WAIT)).toEqual({
          ok: false,
          highest: 8,
        });
      }
      expect(accountNonceMark(KEY)).toBe(8);
      // a read above the floor can still be lowered to, down to the floor
      judgeAccountNonce(KEY, 10, 20 * WAIT);
      judgeAccountNonce(KEY, 8, 21 * WAIT);
      judgeAccountNonce(KEY, 8, 21 * WAIT + 1);
      expect(judgeAccountNonce(KEY, 8, 22 * WAIT).ok).toBe(true);
      expect(judgeAccountNonce(KEY, 7, 40 * WAIT).ok).toBe(false);
    });

    /** Three reads of `nonce`, the last a full wait after the first. */
    const steady = (nonce: number, from: number) => {
      judgeAccountNonce(KEY, nonce, from);
      judgeAccountNonce(KEY, nonce, from + 1);
      return judgeAccountNonce(KEY, nonce, from + WAIT);
    };

    it("keeps the floor after a read at or above it", () => {
      raiseAccountNonceMark(KEY, 8);
      expect(judgeAccountNonce(KEY, 8, 0).ok).toBe(true);
      expect(steady(7, 1).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 9, 2 * WAIT).ok).toBe(true);
      expect(steady(7, 3 * WAIT).ok).toBe(false);
      expect(accountNonceMark(KEY)).toBe(9);
    });

    it("keeps the floor after the mark was lowered to it", () => {
      raiseAccountNonceMark(KEY, 8);
      judgeAccountNonce(KEY, 10, 0);
      expect(steady(8, 1).ok).toBe(true);
      expect(accountNonceMark(KEY)).toBe(8);
      expect(steady(7, 2 * WAIT).ok).toBe(false);
      expect(accountNonceMark(KEY)).toBe(8);
    });

    it("keeps the higher floor when a later registration was mined at a lower nonce", () => {
      raiseAccountNonceMark(KEY, 8);
      raiseAccountNonceMark(KEY, 6);
      expect(steady(7, 0).ok).toBe(false);
      expect(accountNonceMark(KEY)).toBe(8);
    });

    it("starts the count again on a read below the floor", () => {
      raiseAccountNonceMark(KEY, 50);
      judgeAccountNonce(KEY, 52, 0);
      expect(judgeAccountNonce(KEY, 50, 1).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 49, WAIT - 1).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 50, WAIT).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 50, WAIT + 1).ok).toBe(false);
      expect(accountNonceMark(KEY)).toBe(52);
      expect(judgeAccountNonce(KEY, 50, 2 * WAIT).ok).toBe(true);
    });

    it("keeps that floor when the mined nonce is not above the highest read", () => {
      judgeAccountNonce(KEY, 9, 0);
      raiseAccountNonceMark(KEY, 8);
      expect(accountNonceMark(KEY)).toBe(9);
      judgeAccountNonce(KEY, 7, 1);
      judgeAccountNonce(KEY, 7, 2);
      expect(judgeAccountNonce(KEY, 7, 5 * WAIT).ok).toBe(false);
    });

    it("starts again when a mined registration raises the mark in between", () => {
      judgeAccountNonce(KEY, 8, 0);
      judgeAccountNonce(KEY, 7, 1_000);
      judgeAccountNonce(KEY, 7, 2_000);
      raiseAccountNonceMark(KEY, 9);
      expect(judgeAccountNonce(KEY, 7, 2 * WAIT)).toEqual({
        ok: false,
        highest: 9,
      });
    });
  });
});
