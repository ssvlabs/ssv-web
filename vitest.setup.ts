import { vi } from "vitest";
// Load react-use in Node mode so its CSS helper does not expect a DOM.
import "react-use";

// These unit tests import the browser cache and OS helpers through app modules.
const storage = new Map<string, string>();
vi.stubGlobal(
  "window",
  Object.assign(new EventTarget(), {
    navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64)" },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  }),
);

// Do not initialize wallet sessions when unit tests load the chain configuration.
vi.mock("@rainbow-me/rainbowkit", () => ({ connectorsForWallets: () => [] }));
