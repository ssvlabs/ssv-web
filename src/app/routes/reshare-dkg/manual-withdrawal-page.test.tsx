/**
 * The resign page with credentials entered by hand (Hoodi stage QA only):
 * what the real page asks of the wallet, accepts and copies. The API, the
 * wallet and the operators are stand-ins; the page, its handlers, the form
 * and the lookup are the real ones.
 */
import Module, { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { populateGlobal } from "vitest/environments";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createClusterHash } from "@/lib/utils/cluster";

const owner = "0x1111111111111111111111111111111111111111";
const address = "0x4444444444444444444444444444444444444444";
const publicKey = `0x${"ab".repeat(48)}`;
const operators = [11, 25, 37, 42].map((id) => ({
  id,
  public_key: `key${id}`,
  dkg_address: `https://operator-${id}:3030`,
}));
const proofs = operators.map(() => ({
  proof: {
    validator: publicKey.slice(2),
    owner: owner.slice(2),
    encrypted_share: "01".repeat(256),
    share_pub: "02".repeat(48),
  },
  signature: "03".repeat(256),
}));
const context = {
  key: "context",
  deployment: "hoodi-stage",
  mode: "pop",
  chainId: 560048,
  registry: "0xA1563c18f5d95E82c5BA0512416722EA8243Ae27",
  owner,
};
const signature = `0x${"ab".repeat(65)}` as const;

const api = vi.hoisted(() => ({
  credentials: vi.fn(),
  members: vi.fn(),
  account: vi.fn(),
  requestSignature: vi.fn(),
  checkSignature: vi.fn(),
  contractWallet: false,
}));
vi.mock("@/api/validators", () => ({
  getValidatorsWithdrawCredentials: api.credentials,
  getAllValidators: api.members,
}));
vi.mock("@/lib/registration/context-account", () => ({
  readRegistrationAccount: api.account,
}));
vi.mock("@/hooks/operator/use-reshare-signature-payload.ts", () => {
  const { requestSignature, checkSignature } = api;
  return {
    useCeremonySignature: () => ({ requestSignature, checkSignature }),
  };
});
vi.mock("@/hooks/account/use-account.ts", () => ({
  isContractWallet: () => api.contractWallet,
}));
vi.mock("@/hooks/cluster/use-cluster-page-params.ts", () => ({
  useClusterPageParams: () => ({
    clusterHash: createClusterHash(owner, [11, 25, 37, 42]),
  }),
}));
vi.mock("@/hooks/use-reshare-dkg.ts", () => {
  const data = { proofs, validators: [{ publicKey, proofs }] };
  return {
    useReshareDkg: () => ({ proofsQuery: { isSuccess: true, data } }),
  };
});
vi.mock("@/guard/bulk-action-guard.tsx", () => {
  const dkgReshareState = { operators, newOperators: [], selectedOs: "mac" };
  return { useBulkActionContext: () => ({ dkgReshareState }) };
});
vi.mock("@/hooks/operator/use-operator-dkg-health.ts", () => {
  const reply = operators.map(({ id }) => ({
    id: String(id),
    isHealthy: true,
    isMismatchId: false,
    isOutdated: false,
    isEthClientConnected: true,
    version: "v4.0.0-hoodi.0",
  }));
  const readFresh = async () => ({
    ok: true,
    reply,
    receivedAt: performance.now(),
  });
  const health = { reply, isSuccess: true, readFresh };
  return { useOperatorsDKGHealth: () => health };
});
vi.mock("@/lib/utils/dkg.ts", async (original) => ({
  ...(await original<object>()),
  // the operators' own signatures, which have their tests elsewhere
  verifyCeremonyProofs: async () => ({ ok: true }),
}));
vi.mock("@/app/routes/create-cluster/ceremony-summary.tsx", () => ({
  default: () => null,
}));
vi.mock("@/app/routes/reshare-dkg/remove-validators-section.tsx", () => ({
  default: () => null,
}));
vi.mock("@/components/ui/container.tsx", () => ({
  Container: ({ children }: { children: unknown }) => children,
}));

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

const loadPage = async () => {
  vi.resetModules();
  const { createElement, StrictMode } = await import("react");
  const testing = await import("@testing-library/react");
  const { MemoryRouter } = await import("react-router-dom");
  const { QueryClient, QueryClientProvider } = await import(
    "@tanstack/react-query"
  );
  const { default: Page } = await import("./proof-reshare");
  return {
    ...testing,
    open: (change: object = {}) => {
      const registration = {
        result: { ok: true, context: { ...context, ...change } },
        account: { status: "idle" },
        requestAccount: async () => undefined,
      };
      const client = new QueryClient();
      const view = testing.render(
        createElement(
          StrictMode,
          null,
          createElement(
            QueryClientProvider,
            { client },
            createElement(
              MemoryRouter,
              null,
              createElement(Page, { registration: registration as never }),
            ),
          ),
        ),
      );
      return { ...view, client };
    },
  };
};

const empty = { withdraw_credentials: "" };
const credential = (type: string, to = address) => ({
  withdraw_credentials: `${type}${"00".repeat(11)}${to.slice(2)}`,
});
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

/** The page's own words for an entry that ended. */
const ENDED = /could not be confirmed again/;

/** Each way the empty reply can end, by what the API says next. */
const ENDS: [string, () => void][] = [
  [
    "the same credentials appear",
    () => api.credentials.mockResolvedValue(credential("0x02")),
  ],
  [
    "other credentials appear",
    () => api.credentials.mockResolvedValue(credential("0x01", owner)),
  ],
  [
    "the lookup fails",
    () => api.credentials.mockRejectedValue(new Error("500")),
  ],
  ["the field is missing", () => api.credentials.mockResolvedValue({})],
  [
    "the validator left the cluster",
    () => api.members.mockResolvedValue({ data: [] }),
  ],
];

describe("signing with credentials entered by hand", () => {
  let page: Awaited<ReturnType<typeof loadPage>>;
  let restore: () => void;
  const writes: string[] = [];

  beforeAll(async () => {
    vi.unstubAllGlobals();
    const { originals, keys } = populateGlobal(globalThis, await loadDom(), {
      bindFunctions: true,
    });
    restore = () => {
      keys.forEach((key) => delete globalThis[key as never]);
      originals.forEach((value, key) => {
        Object.defineProperty(globalThis, key, { value, configurable: true });
      });
    };
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (text: string) => void writes.push(text) },
      configurable: true,
    });
    page = await loadPage();
  }, 30_000);

  afterAll(() => {
    restore();
  });

  beforeEach(() => {
    writes.length = 0;
    api.contractWallet = false;
    api.credentials.mockReset().mockResolvedValue(empty);
    api.members.mockReset().mockResolvedValue({ data: [publicKey] });
    api.account
      .mockReset()
      .mockResolvedValue({ ok: true, contextKey: "context", nonce: 7 });
    api.requestSignature.mockReset().mockResolvedValue(signature);
    api.checkSignature.mockReset().mockResolvedValue({ ok: true });
  });
  afterEach(() => page.cleanup());

  const button = (name: RegExp) => page.screen.queryByRole("button", { name });
  const click = (name: RegExp) => page.fireEvent.click(button(name)!);
  const shown = () => document.body.textContent ?? "";
  const quiet = async () => {
    for (let i = 0; i < 10; i += 1) {
      await page.act(() => new Promise((resolve) => setTimeout(resolve, 5)));
    }
  };
  const enter = async (type = "0x02") => {
    page.fireEvent.change(
      await page.screen.findByTestId("manual-withdrawal-address"),
      { target: { value: address } },
    );
    page.fireEvent.click(page.screen.getByTestId(`manual-withdrawal-${type}`));
    page.fireEvent.click(
      page.screen.getByTestId("manual-withdrawal-acknowledged"),
    );
    await page.waitFor(() =>
      expect(button(/^Sign$/)).toHaveProperty("disabled", false),
    );
  };
  const paste = async () => {
    click(/^I Already Have Signatures$/);
    const input = await page.waitFor(() => {
      const found = [...document.querySelectorAll("form")]
        .find((form) => form.textContent?.includes("Submit Signatures"))
        ?.querySelector("input");
      expect(found).toBeTruthy();
      return found!;
    });
    page.fireEvent.change(input, { target: { value: signature } });
  };
  const signed = async () => {
    click(/^Sign$/);
    await page.waitFor(() => expect(shown()).toContain("docker pull"));
  };

  it("asks for nothing until the entry is complete and acknowledged", async () => {
    page.open();
    const field = await page.screen.findByTestId("manual-withdrawal-address");
    const sign = () => button(/^Sign$/) as HTMLButtonElement;
    const agree = () =>
      page.screen.getByTestId<HTMLButtonElement>(
        "manual-withdrawal-acknowledged",
      );
    page.fireEvent.change(field, { target: { value: address } });
    expect([agree().disabled, sign().disabled]).toEqual([true, true]);
    page.fireEvent.click(page.screen.getByTestId("manual-withdrawal-0x01"));
    expect([agree().disabled, sign().disabled]).toEqual([false, true]);
    page.fireEvent.click(agree());
    expect(sign().disabled).toBe(false);
    page.fireEvent.change(field, { target: { value: owner } });
    expect(sign().disabled).toBe(true);
    click(/^Sign$/);
    await quiet();
    expect(api.requestSignature).not.toHaveBeenCalled();
  });

  it("asks the wallet once and gives the command for the values entered", async () => {
    page.open();
    await enter();
    const wallet = deferred<string>();
    api.requestSignature.mockReturnValue(wallet.promise);
    click(/^Sign$/);
    click(/^Sign$/);
    await page.waitFor(() =>
      expect(api.requestSignature).toHaveBeenCalledTimes(1),
    );
    wallet.resolve(signature);
    await page.waitFor(() => expect(shown()).toContain("docker pull"));
    expect(shown()).toContain(`--withdrawAddress ${address}`);
    expect(shown()).toContain("--compounding");
    expect(shown()).toContain("Entered manually for Hoodi stage QA");
    click(/^Copy$/);
    await page.waitFor(() => expect(button(/^Copied$/)).toBeTruthy());
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain(`--nonce 7`);
    expect(api.requestSignature).toHaveBeenCalledTimes(1);
  });

  it.each(ENDS)("does not ask the wallet when %s", async (_, change) => {
    page.open();
    await enter();
    change();
    click(/^Sign$/);
    await page.waitFor(() => expect(shown()).toMatch(ENDED));
    await quiet();
    expect(api.requestSignature).not.toHaveBeenCalled();
    expect(shown()).not.toContain("docker pull");
    expect(page.screen.queryByTestId("manual-withdrawal-form")).toBeNull();
  });

  it.each(ENDS)(
    "discards the wallet's late answer when %s",
    async (_, change) => {
      page.open();
      await enter();
      const wallet = deferred<string>();
      api.requestSignature.mockReturnValue(wallet.promise);
      click(/^Sign$/);
      await page.waitFor(() =>
        expect(api.requestSignature).toHaveBeenCalledTimes(1),
      );
      change();
      wallet.resolve(signature);
      await page.waitFor(() => expect(shown()).toMatch(ENDED));
      await quiet();
      expect(shown()).not.toContain("docker pull");
    },
  );

  it("accepts a pasted signature without asking the wallet", async () => {
    api.contractWallet = true;
    page.open();
    await enter();
    await paste();
    click(/^Submit$/);
    await page.waitFor(() => expect(shown()).toContain("docker pull"));
    expect(shown()).toContain(signature.slice(2));
    expect(api.requestSignature).not.toHaveBeenCalled();
  });

  it.each(ENDS)("refuses a pasted signature when %s", async (_, change) => {
    api.contractWallet = true;
    page.open();
    await enter();
    await paste();
    change();
    click(/^Submit$/);
    await page.waitFor(() => expect(shown()).toMatch(ENDED));
    await quiet();
    expect(shown()).not.toContain("docker pull");
    expect(api.requestSignature).not.toHaveBeenCalled();
  });

  it.each(ENDS)("copies nothing when %s", async (_, change) => {
    page.open();
    await enter();
    await signed();
    change();
    click(/^Copy$/);
    await page.waitFor(() => expect(shown()).not.toContain("docker pull"));
    await quiet();
    expect(writes.filter(Boolean)).toEqual([]);
    expect(shown()).toMatch(ENDED);
  });

  it("asks for nothing when the nonce changed while it was checking", async () => {
    page.open();
    await enter();
    const account = { ok: true, contextKey: "context" };
    api.account
      .mockResolvedValueOnce({ ...account, nonce: 7 })
      .mockResolvedValue({ ...account, nonce: 8 });
    click(/^Sign$/);
    await page.waitFor(() => expect(shown()).toContain("nonce changed"));
    expect(api.requestSignature).not.toHaveBeenCalled();
    await signed();
    expect(shown()).toContain("--nonce 8");
  });

  /**
   * What the page asks for right before the wallet, or before a signature
   * counts, with one of the two reads answered last: the account, or the
   * credentials. `during` runs while that read is still out.
   */
  const whileChecking = async (
    last: "account" | "credentials",
    start: () => void,
    during: () => unknown,
  ) => {
    const answer = deferred<void>();
    if (last === "account") {
      // the first account read is the one the request is prepared with
      const reply = { ok: true, contextKey: "context", nonce: 7 };
      api.account
        .mockResolvedValueOnce(reply)
        .mockImplementationOnce(() => answer.promise.then(() => reply));
    } else {
      api.credentials.mockImplementationOnce(() =>
        answer.promise.then(() => empty),
      );
    }
    const read = api[last];
    const before = read.mock.calls.length;
    start();
    await page.waitFor(() =>
      expect(read.mock.calls.length - before).toBe(last === "account" ? 2 : 1),
    );
    await quiet();
    expect(api.requestSignature).not.toHaveBeenCalled();
    await during();
    await quiet();
    expect(api.requestSignature).not.toHaveBeenCalled();
    answer.resolve();
    await quiet();
  };
  const edit = (to: string) =>
    page.fireEvent.change(
      page.screen.getByTestId("manual-withdrawal-address"),
      { target: { value: to } },
    );
  type View = ReturnType<typeof page.open>;
  /** The page's own lookup again, as on a reconnect. */
  const lookUp = (view: View) =>
    page.act(() => view.client.refetchQueries({}, { cancelRefetch: false }));

  it.each(["account", "credentials"] as const)(
    "asks the wallet once both checks are in, the %s last",
    async (last) => {
      page.open();
      await enter();
      await whileChecking(
        last,
        () => click(/^Sign$/),
        () => undefined,
      );
      expect(api.requestSignature).toHaveBeenCalledTimes(1);
      expect(shown()).toContain("docker pull");
    },
  );

  /** Each way an entry can end while only the account is still being read. */
  const DURING: [string, (view: View) => unknown][] = [
    ["the address is edited", () => edit(owner)],
    [
      "the address is edited and entered again",
      async () => {
        edit(owner);
        await enter();
      },
    ],
    [
      "the same credentials appear",
      async (view) => {
        api.credentials.mockResolvedValue(credential("0x02"));
        await lookUp(view);
      },
    ],
    [
      "the lookup fails",
      async (view) => {
        api.credentials.mockRejectedValue(new Error("500"));
        await lookUp(view);
      },
    ],
    [
      "credentials appear and a lookup is still running",
      (view) => {
        api.credentials
          .mockReturnValueOnce(new Promise(() => undefined))
          .mockResolvedValue(credential("0x02"));
        // not waited for: it is still running when the account is read
        page.act(() => void view.client.refetchQueries());
      },
    ],
    ["the page is left", (view) => view.unmount()],
  ];

  it.each(DURING)(
    "does not ask the wallet when %s before the account is read",
    async (_, during) => {
      const view = page.open();
      await enter();
      await whileChecking(
        "account",
        () => click(/^Sign$/),
        () => during(view),
      );
      expect(api.requestSignature).not.toHaveBeenCalled();
      expect(shown()).not.toContain("docker pull");
    },
  );

  it.each(DURING)(
    "refuses a pasted signature when %s before the account is read",
    async (_, during) => {
      api.contractWallet = true;
      const view = page.open();
      await enter();
      await paste();
      await whileChecking(
        "account",
        () => click(/^Submit$/),
        () => during(view),
      );
      expect(shown()).not.toContain("docker pull");
      expect(api.requestSignature).not.toHaveBeenCalled();
    },
  );

  it.each(["account", "credentials"] as const)(
    "does not ask the wallet when the owner is edited and restored, the %s last",
    async (last) => {
      page.open();
      await enter();
      await whileChecking(
        last,
        () => click(/^Sign$/),
        () => {
          click(/^Change$/);
          const field = page.screen.getByDisplayValue(owner);
          page.fireEvent.change(field, { target: { value: address } });
          page.fireEvent.change(field, { target: { value: owner } });
          click(/^Save$/);
        },
      );
      expect(api.requestSignature).not.toHaveBeenCalled();
      expect(shown()).not.toContain("docker pull");
      // the same entry can still be signed, with a new click
      await signed();
      expect(api.requestSignature).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps the notice of an entry that ended over a late wrong signature", async () => {
    const view = page.open();
    await enter();
    const check = deferred<object>();
    api.checkSignature.mockReturnValue(check.promise);
    click(/^Sign$/);
    await page.waitFor(() => expect(api.checkSignature).toHaveBeenCalled());
    api.credentials.mockResolvedValue(credential("0x02"));
    await lookUp(view);
    await page.waitFor(() => expect(shown()).toMatch(ENDED));
    check.resolve({ ok: false, reason: "mismatch" });
    await quiet();
    expect(shown()).toMatch(ENDED);
    expect(shown()).not.toContain("docker pull");
  });

  it("signs the API's own credentials with a new request, once they appear", async () => {
    page.open();
    await enter();
    api.credentials.mockResolvedValue(credential("0x02"));
    click(/^Sign$/);
    await page.waitFor(() => expect(shown()).toMatch(ENDED));
    await signed();
    expect(api.requestSignature).toHaveBeenCalledTimes(1);
    expect(shown()).not.toContain("Entered manually");
  });

  it.each<[string, object, () => void]>([
    ["the Hoodi deployment", { deployment: "hoodi" }, () => undefined],
    ["the hold", { mode: "hold" }, () => undefined],
    [
      "a validator outside the cluster",
      {},
      () => api.members.mockResolvedValue({ data: [] }),
    ],
    [
      "a reply without the field",
      {},
      () => api.credentials.mockResolvedValue({}),
    ],
  ])("offers no entry and no Sign for %s", async (_, change, setUp) => {
    setUp();
    page.open(change);
    await quiet();
    expect(page.screen.queryByTestId("manual-withdrawal-form")).toBeNull();
    expect(button(/^Sign$/)).toBeNull();
  });
});
