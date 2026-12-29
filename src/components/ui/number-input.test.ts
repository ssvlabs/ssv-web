import { describe, expect, it } from "vitest";
import { formatNumber } from "./number-input";

describe("the text a number input shows for its value", () => {
  it("keeps the zeros of a whole number", () => {
    expect(formatNumber(10, 0)).toBe("10");
    expect(formatNumber(20, 0)).toBe("20");
    expect(formatNumber(100, 0)).toBe("100");
    expect(formatNumber(0, 0)).toBe("0");
    expect(formatNumber(10, 6)).toBe("10");
    expect(formatNumber(100, 2)).toBe("100");
  });

  it("drops only the zeros after the decimal point", () => {
    expect(formatNumber(1.5, 6)).toBe("1.5");
    expect(formatNumber(10.25, 2)).toBe("10.25");
    expect(formatNumber(0.1, 6)).toBe("0.1");
    expect(formatNumber(0, 6)).toBe("0");
    expect(formatNumber(NaN, 2)).toBe("0");
  });
});
