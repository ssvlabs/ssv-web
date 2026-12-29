/**
 * The highest registration nonce seen for an account, and when a lower one
 * is used after all. Expected values come from the rule as the owner is told
 * it: a nonce only goes up, so a lower read is behind, unless it stays the
 * only answer for a minute over three reads.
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
const MINUTE = 60_000;

describe("the highest nonce seen for an account", () => {
  beforeEach(() => resetAccountNonceMarks());

  it("is one minute over three reads for a lower nonce to be used", () => {
    expect(LOWER_READS).toBe(3);
    expect(LOWER_AFTER_MS).toBe(MINUTE);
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
    it("uses a lower nonce once it was the only answer of three reads over a minute", () => {
      judgeAccountNonce(KEY, 8, 0);
      expect(judgeAccountNonce(KEY, 7, 1_000).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 7, 30_000).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 7, 1_000 + MINUTE)).toEqual({
        ok: true,
        lowerings: 1,
      });
      expect(accountNonceMark(KEY)).toBe(7);
      // from here on 7 is the highest, and every read says that the mark
      // went down once, also after a mined registration
      expect(judgeAccountNonce(KEY, 7, 2 * MINUTE)).toEqual({
        ok: true,
        lowerings: 1,
      });
      expect(judgeAccountNonce(KEY, 6, 2 * MINUTE).ok).toBe(false);
      raiseAccountNonceMark(KEY, 9);
      expect(judgeAccountNonce(KEY, 9, 2 * MINUTE)).toEqual({
        ok: true,
        lowerings: 1,
      });
    });

    it("does not use it before the minute has passed, however many reads", () => {
      judgeAccountNonce(KEY, 8, 0);
      for (let i = 0; i < 200; i += 1) {
        expect(judgeAccountNonce(KEY, 7, 1_000 + i * 200).ok).toBe(false);
      }
      expect(judgeAccountNonce(KEY, 7, 1_000 + MINUTE - 1).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 7, 1_000 + MINUTE).ok).toBe(true);
    });

    it("does not use it on fewer than three reads, however long they are apart", () => {
      judgeAccountNonce(KEY, 8, 0);
      expect(judgeAccountNonce(KEY, 7, 1_000).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 7, 10 * MINUTE).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 7, 10 * MINUTE + 1).ok).toBe(true);
    });

    it("starts again when the highest nonce is read in between", () => {
      judgeAccountNonce(KEY, 8, 0);
      judgeAccountNonce(KEY, 7, 1_000);
      judgeAccountNonce(KEY, 7, 2_000);
      // one reply is behind, another is not
      expect(judgeAccountNonce(KEY, 8, 3_000).ok).toBe(true);
      expect(judgeAccountNonce(KEY, 7, 2 * MINUTE).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 7, 2 * MINUTE + 1).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 7, 3 * MINUTE - 1).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 7, 3 * MINUTE)).toEqual({
        ok: true,
        lowerings: 1,
      });
    });

    it("starts again when another lower nonce is read in between", () => {
      judgeAccountNonce(KEY, 8, 0);
      judgeAccountNonce(KEY, 7, 1_000);
      judgeAccountNonce(KEY, 7, 2_000);
      expect(judgeAccountNonce(KEY, 6, 2 * MINUTE).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 7, 2 * MINUTE + 1).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 7, 2 * MINUTE + 2).ok).toBe(false);
      expect(judgeAccountNonce(KEY, 7, 3 * MINUTE + 1).ok).toBe(true);
    });

    it("starts again when a mined registration raises the mark in between", () => {
      judgeAccountNonce(KEY, 8, 0);
      judgeAccountNonce(KEY, 7, 1_000);
      judgeAccountNonce(KEY, 7, 2_000);
      raiseAccountNonceMark(KEY, 9);
      expect(judgeAccountNonce(KEY, 7, 2 * MINUTE)).toEqual({
        ok: false,
        highest: 9,
      });
    });
  });
});
