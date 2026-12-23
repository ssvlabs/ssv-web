/**
 * A browser document for the page tests (`*.test.tsx`), which run in
 * vitest's `node` environment like every other test here.
 *
 * In `beforeAll`:
 *
 *   const dom = await installDom();
 *   // ... import the page and @testing-library/react after this
 *
 * and `dom.restore()` in `afterAll`.
 */
import Module, { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { vi } from "vitest";
import { populateGlobal } from "vitest/environments";

/** jsdom, whose ES modules older Node versions do not `require`. */
const loadDom = async () => {
  const require = createRequire(import.meta.url);
  const loader = Module as unknown as {
    _load: (request: string, ...rest: unknown[]) => unknown;
    _resolveFilename: (request: string, parent: unknown) => string;
  };
  const load = loader._load;
  const modules = new Map<string, unknown>();
  loader._load = (request, ...rest) => {
    try {
      return load(request, ...rest);
    } catch (error) {
      const { code, file: known } = error as { code?: string; file?: string };
      // a module already named by the failed `require` inside this one
      if (code !== "ERR_REQUIRE_ESM" || known) throw error;
      const file = loader._resolveFilename(request, rest[0]);
      if (modules.has(file)) return modules.get(file);
      throw Object.assign(error as Error, { file });
    }
  };
  try {
    for (;;) {
      try {
        const { JSDOM } = require("jsdom") as {
          JSDOM: new (html: string, options: object) => { window: Window };
        };
        return new JSDOM("<!doctype html>", {
          url: "http://localhost/",
          pretendToBeVisual: true,
        }).window;
      } catch (error) {
        const { file } = error as { file?: string };
        if (!file || modules.has(file)) throw error;
        modules.set(file, await import(pathToFileURL(file).href));
        // start again without the modules left half loaded
        for (const key of Object.keys(require.cache)) {
          if (/[\\/]jsdom[\\/]lib[\\/]/.test(key)) delete require.cache[key];
        }
      }
    }
  } finally {
    loader._load = load;
  }
};

export type InstalledDom = {
  /** Every text written to the clipboard with `writeText`, in order. */
  clipboardWrites: string[];
  /** Puts back the globals the document replaced. */
  restore: () => void;
};

/**
 * Makes a jsdom document the global one, with the pieces the pages need
 * that jsdom lacks: `ResizeObserver` and a clipboard that records.
 */
export const installDom = async (): Promise<InstalledDom> => {
  vi.unstubAllGlobals();
  const { originals, keys } = populateGlobal(globalThis, await loadDom(), {
    bindFunctions: true,
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const clipboardWrites: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    value: {
      writeText: async (text: string) => void clipboardWrites.push(text),
    },
    configurable: true,
  });
  return {
    clipboardWrites,
    restore: () => {
      keys.forEach((key) => delete globalThis[key as never]);
      originals.forEach((value, key) => {
        Object.defineProperty(globalThis, key, { value, configurable: true });
      });
    },
  };
};
