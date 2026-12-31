import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { retryPromiseUntilSuccess } from "./promise";

describe("retryPromiseUntilSuccess", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries after the delay and clears the deadline on success", async () => {
    const poll = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const result = retryPromiseUntilSuccess(poll, { delay: 10, timeout: 100 });

    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(9);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBeUndefined();
    expect(poll).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears a scheduled retry when the deadline expires", async () => {
    const poll = vi.fn().mockResolvedValue(false);
    const result = retryPromiseUntilSuccess(poll, { delay: 10, timeout: 25 });

    await vi.advanceTimersByTimeAsync(25);
    await expect(result).resolves.toBeUndefined();
    expect(poll).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(100);
    expect(poll).toHaveBeenCalledTimes(3);
  });

  it("does not retry after an in-flight poll resolves past the deadline", async () => {
    let resolvePoll!: (value: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      resolvePoll = resolve;
    });
    const poll = vi.fn().mockReturnValue(pending);
    const result = retryPromiseUntilSuccess(poll, { delay: 10, timeout: 25 });

    await vi.advanceTimersByTimeAsync(25);
    await expect(result).resolves.toBeUndefined();

    resolvePoll(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(poll).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not retry after an in-flight poll rejects past the deadline", async () => {
    let rejectPoll!: (reason: Error) => void;
    const pending = new Promise<boolean>((_, reject) => {
      rejectPoll = reject;
    });
    const poll = vi.fn().mockReturnValue(pending);
    const result = retryPromiseUntilSuccess(poll, { delay: 10, timeout: 25 });

    await vi.advanceTimersByTimeAsync(25);
    await expect(result).resolves.toBeUndefined();

    rejectPoll(new Error("Poll failed"));
    await vi.advanceTimersByTimeAsync(100);
    expect(poll).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
