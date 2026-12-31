import { ms } from "@/lib/utils/number";

export const wait = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

export const retryPromiseUntilSuccess = async (
  promise: () => Promise<boolean | null | undefined>,
  { delay = ms(1, "seconds"), timeout = ms(1, "minutes") } = {},
): Promise<void> => {
  return new Promise((resolve) => {
    let finished = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timeoutTimer);
      clearTimeout(retryTimer);
      resolve();
    };

    const timeoutTimer = setTimeout(finish, timeout);
    const retry = async () => {
      try {
        if (await promise()) {
          finish();
          return;
        }
      } catch (error) {
        if (finished) return;
        console.error("Error in promise:", error);
      }

      if (!finished) retryTimer = setTimeout(retry, delay);
    };

    void retry();
  });
};
