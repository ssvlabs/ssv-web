/**
 * The offline command page for a Hoodi registration: which command the real
 * page shows the owner, and what it asks for before a Copy or a Next counts.
 * The registration context, the account read, the operators and the health
 * service's reply are stand-ins; the page, its instructions, the health hook,
 * the copier and the command builders are the real ones.
 */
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
import { createDefaultOperator } from "@/lib/utils/operator";
import { installDom } from "@/test/dom";

const owner = "0x1111111111111111111111111111111111111111";
const withdrawal = "0x4444444444444444444444444444444444444444";
const ids = [11, 25, 37, 42];
const operators = ids.map((id) =>
  createDefaultOperator({
    id,
    public_key: Buffer.from(`key of operator ${id}`).toString("base64"),
    dkg_address: `https://operator-${id}.example:3030`,
  }),
);
const context = {
  key: "context",
  deployment: "hoodi",
  mode: "pop",
  chainId: 560048,
  registry: "0x80b1D93D1b27d0C2f6Bf11F8A29337537De575d2",
  apiBase: "https://api.example/api/v4/hoodi",
  owner,
};
const POP_VERSION = "v4.0.0-hoodi.0";
/** The health service's reply, with a change for some operators. */
const health = (change: Record<number, object> = {}) =>
  ids.map((id) => ({
    id: String(id),
    isHealthy: true,
    isMultiSig: false,
    isMismatchId: false,
    isOutdated: false,
    isEthClientConnected: true,
    version: POP_VERSION,
    ...change[id],
  }));
const accountRead = (nonce = 7) => ({
  ok: true,
  contextKey: context.key,
  owner,
  nonce,
  exists: true,
});

const api = vi.hoisted(() => ({
  /** The account read a click makes (`readRegistrationAccount`). */
  account: vi.fn(),
  /** The health service (`checkOperatorDKGHealth`). */
  health: vi.fn(),
  /** The page's own account read, for the context it shows. */
  requestAccount: vi.fn(),
}));
/** What the registration context hook gives the page. */
const stage = vi.hoisted(() => ({
  result: {} as object,
  account: {} as object,
  /** Renders the open page again with the values above. */
  renders: new Set<() => void>(),
  ceremony: {
    dkgCeremonyState: {
      validatorsAmount: 1,
      withdrawalAddress: "",
      selectedOs: "mac",
    },
  },
}));
vi.mock("@/hooks/use-registration-context", async () => {
  const { useEffect, useReducer } = await import("react");
  return {
    useRegistrationContext: () => {
      // lets a test change the context or the account under an open page
      const [, render] = useReducer((count: number) => count + 1, 0);
      useEffect(() => {
        stage.renders.add(render);
        return () => void stage.renders.delete(render);
      }, []);
      return {
        result: stage.result,
        account: stage.account,
        requestAccount: api.requestAccount,
      };
    },
  };
});
vi.mock("@/lib/registration/context-account", () => ({
  readRegistrationAccount: api.account,
}));
vi.mock("@/api/operator", async (original) => ({
  ...(await original<object>()),
  checkOperatorDKGHealth: api.health,
}));
vi.mock("@/hooks/operator/use-operators", () => {
  const found = { data: operators, isLoading: false, isSuccess: true };
  return { useOperators: () => found };
});
vi.mock("@/guard/register-validator-guard", () => ({
  useSelectedOperatorIds: () => ids,
  useRegisterValidatorContext: Object.assign(() => stage.ceremony, {
    state: stage.ceremony,
  }),
}));
vi.mock("@/hooks/cluster/use-cluster-page-params", () => ({
  useClusterPageParams: () => ({}),
}));
vi.mock("@/hooks/use-ssv-network-details", async (original) => ({
  ...(await original<object>()),
  useSSVNetworkDetails: () => ({ networkId: 560048 }),
}));
vi.mock("wagmi", async (original) => ({
  ...(await original<object>()),
  useChainId: () => 560048,
}));
// pictures, which only the app's own build turns into components
vi.mock("@/assets/images/cmd.svg?react", () => ({ default: () => null }));
vi.mock("@/assets/images/dkg.svg?react", () => ({ default: () => null }));
vi.mock("@/assets/images/verified.svg?react", () => ({ default: () => null }));
vi.mock("@/assets/images/operator-avatar.svg?react", () => ({
  default: () => null,
}));
vi.mock("@/components/ui/container.tsx", () => ({
  Container: ({ children }: { children: unknown }) => children,
}));

const loadPage = async () => {
  vi.resetModules();
  const { createElement, StrictMode } = await import("react");
  const testing = await import("@testing-library/react");
  const { MemoryRouter, Route, Routes } = await import("react-router-dom");
  // the app's own adapter reads the browser's address, not the router's
  const { NuqsTestingAdapter } = await import("nuqs/adapters/testing");
  const { QueryClient, QueryClientProvider } = await import(
    "@tanstack/react-query"
  );
  const { focusManager } = await import("@tanstack/react-query");
  const { DistributeOffline } = await import("./distribute-offline");
  return {
    ...testing,
    /** The owner comes back to the tab, which asks again for stale replies. */
    comeBack: () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    },
    /** Opens the page with DKG ("new") or ssv-keys ("existing") selected. */
    open: (method: "new" | "existing" = "new") => {
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const page = createElement(NuqsTestingAdapter, {
        searchParams: { method },
        children: createElement(DistributeOffline),
      });
      return testing.render(
        createElement(
          StrictMode,
          null,
          createElement(
            QueryClientProvider,
            { client },
            createElement(
              MemoryRouter,
              { initialEntries: ["/join/offline"] },
              createElement(
                Routes,
                null,
                createElement(
                  Route,
                  { path: "/join" },
                  createElement(Route, { path: "offline", element: page }),
                  createElement(Route, {
                    path: "ceremony-summary",
                    element: "the ceremony summary page",
                  }),
                  createElement(Route, {
                    path: "keyshares",
                    element: "the keyshares upload page",
                  }),
                ),
              ),
            ),
          ),
        ),
      );
    },
  };
};

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

/** The ways the checks made at a click can end with the command not current. */
const NOT_CURRENT: [string, () => void, RegExp][] = [
  [
    "the account read fails",
    () => api.account.mockRejectedValue(new Error("500")),
    /could not confirm your account nonce/,
  ],
  [
    "the account read is refused",
    () => api.account.mockResolvedValue({ ok: false, reason: "malformed" }),
    /could not confirm your account nonce/,
  ],
  [
    "the account has another nonce",
    () => api.account.mockResolvedValue(accountRead(8)),
    /Your account nonce changed/,
  ],
  [
    "the health service does not answer",
    () => api.health.mockRejectedValue(new Error("503")),
    /could not check the selected operators' DKG nodes/,
  ],
  [
    "an operator is no longer healthy",
    () => api.health.mockResolvedValue(health({ 25: { isHealthy: false } })),
    /Operator 25.*DKG Disabled/,
  ],
  [
    "an operator moved to another release",
    () =>
      api.health.mockResolvedValue(health({ 37: { version: "v4.0.0-rc.1" } })),
    /Operator 37.*DKG Version Not Supported/,
  ],
];

/** Each state with no command, as the context hook reports it. */
const idle = { status: "idle" };
const BLOCKED: [string, object, object, RegExp][] = [
  [
    "the hold",
    { ok: true, context: { ...context, mode: "hold" } },
    idle,
    /Hoodi registrations are paused/,
  ],
  [
    "a nonce still being read",
    { ok: true, context },
    { status: "loading", contextKey: context.key },
    /Loading your account nonce/,
  ],
  [
    "a nonce that could not be read",
    { ok: true, context },
    { status: "failed", contextKey: context.key, reason: "unavailable" },
    /could not read your account nonce/,
  ],
  [
    "a nonce read from data that is behind",
    { ok: true, context },
    { status: "failed", contextKey: context.key, reason: "nonce-behind" },
    /account data we read is behind: its nonce is lower.*retry in a minute/,
  ],
  [
    "no block read yet",
    { ok: false, reason: "no-chain-data" },
    idle,
    /Reading the network's latest block/,
  ],
  [
    "a head that stopped advancing",
    { ok: false, reason: "stalled-head" },
    idle,
    /latest block of the network looks too old/,
  ],
  [
    "blocks that could not be read",
    { ok: false, reason: "chain-data-invalid" },
    idle,
    /latest blocks could not be read/,
  ],
  [
    "a disconnected wallet",
    { ok: false, reason: "disconnected" },
    idle,
    /Connect your wallet to the network of this app/,
  ],
  [
    "a wallet on another chain",
    { ok: false, reason: "wrong-chain" },
    idle,
    /Connect your wallet to the network of this app/,
  ],
  [
    "a deployment that could not be confirmed",
    { ok: false, reason: "registry-mismatch" },
    idle,
    /network's details could not be confirmed/,
  ],
];

describe("the offline command for a Hoodi registration", () => {
  let page: Awaited<ReturnType<typeof loadPage>>;
  let restore: () => void;
  let writes: string[] = [];

  beforeAll(async () => {
    const dom = await installDom();
    restore = dom.restore;
    writes = dom.clipboardWrites;
    page = await loadPage();
  }, 30_000);

  afterAll(() => {
    restore();
  });

  beforeEach(() => {
    writes.length = 0;
    stage.result = { ok: true, context };
    stage.account = { status: "ready", contextKey: context.key, nonce: 7 };
    stage.ceremony.dkgCeremonyState.validatorsAmount = 1;
    stage.ceremony.dkgCeremonyState.withdrawalAddress = "";
    api.account.mockReset().mockResolvedValue(accountRead());
    api.health.mockReset().mockResolvedValue(health());
    api.requestAccount.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => page.cleanup());

  const button = (name: RegExp) =>
    page.screen.queryByRole<HTMLButtonElement>("button", { name });
  const click = (name: RegExp) => page.fireEvent.click(button(name)!);
  const shown = () => document.body.textContent ?? "";
  /** The command as the page shows it, if it shows one. */
  const command = () =>
    [...document.querySelectorAll("p, span, div")]
      .filter((element) => element.children.length === 0)
      .map((element) => element.textContent ?? "")
      // the ssv-keys executable is named after the system the tests run on
      .find((text) => /^(docker pull|(\.\/)?ssv-keys)/.test(text));
  const quiet = async () => {
    for (let i = 0; i < 10; i += 1) {
      await page.act(() => new Promise((resolve) => setTimeout(resolve, 5)));
    }
  };
  /** The owner's withdrawal address, entered and confirmed. */
  const enter = async () => {
    const field = await page.waitFor(() => {
      const found = document.querySelector<HTMLInputElement>(
        'input[name="withdrawalAddress"]',
      );
      expect(found).toBeTruthy();
      return found!;
    });
    page.fireEvent.change(field, { target: { value: withdrawal } });
    click(/^Confirm$/);
    await page.waitFor(() => expect(button(/^Confirmed$/)).toBeTruthy());
  };
  /** The page with the ceremony command on it. */
  const withCommand = async () => {
    page.open();
    await enter();
    return page.waitFor(() => {
      const text = command();
      expect(text).toBeTruthy();
      return text!;
    });
  };
  const copied = async () => {
    click(/^Copy$/);
    await page.waitFor(() => expect(button(/^Copied$/)).toBeTruthy());
  };
  /** The context hook reports something else to the open page. */
  const report = (change: { result?: object; account?: object }) =>
    page.act(() => {
      Object.assign(stage, change);
      stage.renders.forEach((render) => render());
    });
  const input = (name: string) =>
    document.querySelector<HTMLInputElement>(`input[name="${name}"]`);
  const tab = (name: RegExp) => page.screen.getByRole("tab", { name });
  const selectTab = (name: RegExp) => page.fireEvent.mouseDown(tab(name));
  const selected = (name: RegExp) =>
    tab(name).getAttribute("data-state") === "active";
  /** What the health service was asked: exactly the selected operators. */
  const asked = [
    operators.map(({ id, dkg_address }) => ({
      id: String(id),
      address: dkg_address,
    })),
  ];

  it.each(["hoodi", "hoodi-stage"])(
    "shows the ceremony command for the owner, the nonce read and the operators' release on %s",
    async (deployment) => {
      stage.result = { ok: true, context: { ...context, deployment } };
      const text = await withCommand();
      expect(text).toContain(
        `docker pull ssvlabs/ssv-dkg:${POP_VERSION} && docker run`,
      );
      expect(text).toContain(`-it "ssvlabs/ssv-dkg:${POP_VERSION}" init`);
      expect(text).toContain(`--owner ${owner} `);
      expect(text).toContain("--nonce 7 ");
      expect(text).toContain(`--withdrawAddress ${withdrawal} `);
      expect(text).toContain("--operatorIDs 11,25,37,42 ");
      for (const { dkg_address } of operators) {
        expect(text).toContain(dkg_address);
      }
      expect(text).toContain(`--network ${deployment} `);
      expect(text).toContain("--validators 1 ");
      // the account is read for the context shown, and the operators' health
      // asked for, before any command
      expect(api.requestAccount).toHaveBeenCalled();
      expect(api.health.mock.calls[0]).toEqual(asked);
      expect(api.account).not.toHaveBeenCalled();
      expect(writes).toEqual([]);
    },
  );

  it("reads the account, then the operators' health, and only then copies the shown command", async () => {
    const text = await withCommand();
    const account = deferred<object>();
    const reply = deferred<object>();
    api.account.mockReturnValueOnce(account.promise);
    api.health.mockReturnValueOnce(reply.promise);
    const before = api.health.mock.calls.length;
    click(/^Copy$/);
    await page.waitFor(() => expect(api.account).toHaveBeenCalledTimes(1));
    await quiet();
    expect(api.account.mock.calls[0][0]).toBe(context);
    expect(api.health).toHaveBeenCalledTimes(before);
    expect(writes).toEqual([]);
    account.resolve(accountRead());
    await page.waitFor(() =>
      expect(api.health).toHaveBeenCalledTimes(before + 1),
    );
    await quiet();
    expect(api.health.mock.calls[before]).toEqual(asked);
    expect(writes).toEqual([]);
    expect(button(/^Copied$/)).toBeNull();
    reply.resolve(health());
    await page.waitFor(() => expect(button(/^Copied$/)).toBeTruthy());
    expect(writes).toEqual([text]);
    expect(api.account).toHaveBeenCalledTimes(1);
  });

  describe("the values the owner entered", () => {
    /** The command's validator count and withdrawal type, as written. */
    const tail = (text: string) =>
      text.slice(text.indexOf("--validators ")).split(" --logFilePath")[0];

    it("makes a compounding command with the count and the amount entered", async () => {
      page.open();
      await page.waitFor(() => expect(input("validators")).toBeTruthy());
      expect(selected(/^Compounding$/)).toBe(true);
      page.fireEvent.input(input("validators")!, { target: { value: "5" } });
      page.fireEvent.input(input("effectiveBalance")!, {
        target: { value: "100" },
      });
      await enter();
      const text = await page.waitFor(() => {
        expect(command()).toBeTruthy();
        return command()!;
      });
      // 100 ETH in Gwei
      expect(tail(text)).toBe(
        "--validators 5 --compounding --amount 100000000000",
      );
      expect(text).toContain(`--withdrawAddress ${withdrawal} `);
      // and the copy is that command
      await copied();
      expect(writes).toEqual([text]);
    });

    it("makes a regular command with the count entered, and no amount", async () => {
      page.open();
      await page.waitFor(() => expect(input("validators")).toBeTruthy());
      // an amount entered on the other tab is not used
      page.fireEvent.input(input("effectiveBalance")!, {
        target: { value: "100" },
      });
      selectTab(/^Regular Withdrawals$/);
      await page.waitFor(() =>
        expect(selected(/^Regular Withdrawals$/)).toBe(true),
      );
      expect(input("effectiveBalance")).toBeNull();
      page.fireEvent.input(input("validators")!, { target: { value: "12" } });
      await enter();
      const text = await page.waitFor(() => {
        expect(command()).toBeTruthy();
        return command()!;
      });
      expect(tail(text)).toBe("--validators 12");
      expect(text).not.toContain("--compounding");
      expect(text).not.toContain("--amount");
      await copied();
      expect(writes).toEqual([text]);
      // back on the first tab, the command is the compounding one again
      selectTab(/^Compounding$/);
      await page.waitFor(() =>
        expect(command() && tail(command()!)).toBe(
          "--validators 12 --compounding --amount 100000000000",
        ),
      );
      expect(button(/^Copied$/)).toBeNull();
    });
  });

  describe("while the account is read again for the page", () => {
    const loading = {
      status: "loading",
      requestId: 2,
      contextKey: context.key,
    };
    /** The owner returns to the window, which starts an account read. */
    const returnToWindow = () => {
      const reads = api.requestAccount.mock.calls.length;
      page.act(() => void window.dispatchEvent(new Event("focus")));
      expect(api.requestAccount.mock.calls.length).toBeGreaterThan(reads);
      report({ account: loading });
    };

    it("keeps the command and its copy, and the first Next click goes on after its own account read", async () => {
      const text = await withCommand();
      await copied();
      returnToWindow();
      expect(command()).toBe(text);
      expect(button(/^Copied$/)).toBeTruthy();
      expect(button(/^Next$/)).toHaveProperty("disabled", false);
      const account = deferred<object>();
      api.account.mockReturnValueOnce(account.promise);
      click(/^Next$/);
      // the click reads the account itself and waits for that read
      await page.waitFor(() => expect(api.account).toHaveBeenCalledTimes(2));
      await quiet();
      expect(shown()).not.toContain("the ceremony summary page");
      account.resolve(accountRead());
      await page.waitFor(() =>
        expect(shown()).toContain("the ceremony summary page"),
      );
      expect(writes).toEqual([text]);
    });

    it("copies at the first click, after the click's own account read", async () => {
      const text = await withCommand();
      returnToWindow();
      expect(command()).toBe(text);
      await copied();
      expect(api.account).toHaveBeenCalledTimes(1);
      expect(writes).toEqual([text]);
    });

    it("copies nothing when the click's own read finds another nonce", async () => {
      const text = await withCommand();
      returnToWindow();
      api.account.mockResolvedValue(accountRead(8));
      click(/^Copy$/);
      await page.waitFor(() =>
        expect(shown()).toContain("Your account nonce changed"),
      );
      expect(writes).toEqual([]);
      expect(button(/^Copied$/)).toBeNull();
      // and the page's read brings the command for the new nonce
      report({
        account: { status: "ready", contextKey: context.key, nonce: 8 },
      });
      expect(command()).toBe(text.replace("--nonce 7 ", "--nonce 8 "));
    });

    it("shows the new nonce's command, not copied, once the read is in", async () => {
      const text = await withCommand();
      await copied();
      returnToWindow();
      report({
        account: { status: "ready", contextKey: context.key, nonce: 8 },
      });
      expect(command()).toBe(text.replace("--nonce 7 ", "--nonce 8 "));
      expect(button(/^Copied$/)).toBeNull();
      expect(button(/^Next$/)).toHaveProperty("disabled", true);
    });

    it.each([
      [
        "fails",
        { status: "failed", contextKey: context.key, reason: "unavailable" },
        /could not read your account nonce/,
      ],
      [
        "is for another context",
        { status: "loading", requestId: 3, contextKey: "another context" },
        /Loading your account nonce/,
      ],
      ["is discarded", idle, /Loading your account nonce/],
    ])("shows no command when the read %s", async (_, account, notice) => {
      await withCommand();
      await copied();
      returnToWindow();
      report({ account });
      expect(command()).toBeUndefined();
      expect(shown()).toMatch(notice);
      expect(button(/^Next$/)).toHaveProperty("disabled", true);
      // a later read does not bring the old account back
      report({ account: loading });
      expect(command()).toBeUndefined();
    });
  });

  it.each(NOT_CURRENT)(
    "copies nothing and says why when %s at the click",
    async (_, change, why) => {
      await withCommand();
      const reads = api.requestAccount.mock.calls.length;
      change();
      click(/^Copy$/);
      await page.waitFor(() => expect(shown()).toMatch(why));
      await quiet();
      expect(writes).toEqual([]);
      expect(button(/^Copied$/)).toBeNull();
      // no Next at all once the operators' list replaces the instructions
      expect(button(/^Next$/)?.disabled ?? true).toBe(true);
      // a failed or changed account is read again for the page
      const accountAgain = /account nonce/.test(why.source);
      expect(api.requestAccount.mock.calls.length > reads).toBe(accountAgain);
      // operators that are not ready are shown in place of the command
      if (!accountAgain) expect(command()).toBeUndefined();
    },
  );

  it("shows the command again once a Retry finds the operators healthy", async () => {
    const text = await withCommand();
    api.health.mockRejectedValueOnce(new Error("503"));
    click(/^Copy$/);
    await page.waitFor(() => expect(button(/^Retry$/)).toBeTruthy());
    expect(command()).toBeUndefined();
    const before = api.health.mock.calls.length;
    click(/^Retry$/);
    await page.waitFor(() => expect(command()).toBe(text));
    expect(api.health.mock.calls.slice(before)).toEqual([asked]);
    expect(writes).toEqual([]);
    await copied();
    expect(writes).toEqual([text]);
  });

  describe("when the owner comes back to the tab after the health reply went stale", () => {
    const field = () =>
      document.querySelector<HTMLInputElement>(
        'input[name="withdrawalAddress"]',
      );
    /** The page with the form filled in, and its health reply stale. */
    const stale = async () => {
      const text = await withCommand();
      const now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now + 60_000);
      return text;
    };
    afterEach(() => vi.restoreAllMocks());

    it("keeps what the owner entered, and the command, while the health is asked again", async () => {
      const text = await stale();
      const again = deferred<object>();
      api.health.mockReturnValueOnce(again.promise);
      const before = api.health.mock.calls.length;
      page.act(() => page.comeBack());
      await page.waitFor(() =>
        expect(api.health.mock.calls.length).toBe(before + 1),
      );
      await quiet();
      // asked again and not answered yet: nothing on the page is reset
      expect(shown()).not.toMatch(/Checking the selected operators/);
      expect(field()?.value).toBe(withdrawal);
      expect(button(/^Confirmed$/)).toBeTruthy();
      expect(command()).toBe(text);
      await page.act(async () => {
        again.resolve(health());
        await again.promise;
      });
      await quiet();
      expect(field()?.value).toBe(withdrawal);
      expect(button(/^Confirmed$/)).toBeTruthy();
      expect(command()).toBe(text);
    });

    it("keeps what the owner entered when asking again fails, and a Copy still needs a fresh reply", async () => {
      const text = await stale();
      api.health.mockRejectedValue(new Error("503"));
      const before = api.health.mock.calls.length;
      page.act(() => page.comeBack());
      await page.waitFor(() =>
        expect(api.health.mock.calls.length).toBe(before + 1),
      );
      await quiet();
      expect(field()?.value).toBe(withdrawal);
      expect(button(/^Confirmed$/)).toBeTruthy();
      expect(command()).toBe(text);
      // the old reply shows the command, and is not enough to copy it
      click(/^Copy$/);
      await page.waitFor(() => expect(button(/^Retry$/)).toBeTruthy());
      expect(shown()).toMatch(
        /could not check the selected operators' DKG nodes/,
      );
      expect(writes).toEqual([]);
      expect(field()?.value).toBe(withdrawal);
    });

    it("keeps what the owner entered, and the selected tab, when one reply names an operator that the next finds healthy", async () => {
      page.open();
      await page.waitFor(() => expect(input("validators")).toBeTruthy());
      selectTab(/^Regular Withdrawals$/);
      page.fireEvent.input(input("validators")!, { target: { value: "3" } });
      await enter();
      const text = await page.waitFor(() => {
        expect(command()).toBeTruthy();
        return command()!;
      });
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now + 60_000);
      api.health.mockResolvedValueOnce(health({ 25: { isHealthy: false } }));
      page.act(() => page.comeBack());
      await page.waitFor(() => expect(shown()).toMatch(/DKG Disabled/));
      expect(document.querySelector("form")).toBeNull();
      clock.mockReturnValue(now + 120_000);
      page.act(() => page.comeBack());
      await page.waitFor(() => expect(command()).toBe(text));
      expect(text).toContain("--validators 3");
      expect(text).not.toContain("--compounding");
      expect(selected(/^Regular Withdrawals$/)).toBe(true);
      expect(input("validators")?.value).toBe("3");
      expect(field()?.value).toBe(withdrawal);
      expect(button(/^Confirmed$/)).toBeTruthy();
    });

    it("shows the operators that are not ready when the new reply names one", async () => {
      await stale();
      api.health.mockResolvedValue(health({ 25: { isHealthy: false } }));
      page.act(() => page.comeBack());
      await page.waitFor(() => expect(shown()).toMatch(/DKG Disabled/));
      expect(command()).toBeUndefined();
    });
  });

  it("keeps what the owner entered, and the selected tab, when the context gives no command for a moment", async () => {
    page.open();
    await page.waitFor(() => expect(input("validators")).toBeTruthy());
    selectTab(/^Regular Withdrawals$/);
    page.fireEvent.input(input("validators")!, { target: { value: "3" } });
    await enter();
    const text = await page.waitFor(() => {
      expect(command()).toBeTruthy();
      return command()!;
    });
    await copied();
    // the first chain read after a long sleep fails: the head looks too old
    report({ result: { ok: false, reason: "stalled-head" }, account: idle });
    expect(shown()).toMatch(/latest block of the network looks too old/);
    expect(command()).toBeUndefined();
    expect(document.querySelector("form")).toBeNull();
    // the same context is back; its account is read again
    report({
      result: { ok: true, context },
      account: { status: "loading", requestId: 2, contextKey: context.key },
    });
    expect(command()).toBeUndefined();
    expect(button(/^Next$/)).toHaveProperty("disabled", true);
    report({ account: { status: "ready", contextKey: context.key, nonce: 7 } });
    expect(command()).toBe(text);
    expect(text).toContain("--validators 3");
    expect(text).not.toContain("--compounding");
    expect(selected(/^Regular Withdrawals$/)).toBe(true);
    expect(input("validators")?.value).toBe("3");
    expect(input("withdrawalAddress")?.value).toBe(withdrawal);
    expect(button(/^Confirmed$/)).toBeTruthy();
  });

  describe("when the context comes back for another owner", () => {
    const other = "0x2222222222222222222222222222222222222222";
    const theirs = { ...context, key: "their context", owner: other };
    const theirAccount = {
      status: "ready",
      contextKey: theirs.key,
      nonce: 3,
    };

    it("asks the new owner to confirm the withdrawal address, after a moment with no command", async () => {
      await withCommand();
      await copied();
      // the wallet passes through another chain, then another owner connects
      report({ result: { ok: false, reason: "wrong-chain" }, account: idle });
      expect(document.querySelector("form")).toBeNull();
      report({ result: { ok: true, context: theirs }, account: theirAccount });
      expect(input("withdrawalAddress")?.value).toBe(withdrawal);
      expect(button(/^Confirmed$/)).toBeNull();
      expect(button(/^Confirm$/)).toBeTruthy();
      expect(command()).toBeUndefined();
      expect(button(/^Copy$/)).toBeNull();
      expect(button(/^Next$/)).toHaveProperty("disabled", true);
      // their own confirmation brings the command, for them
      click(/^Confirm$/);
      const text = await page.waitFor(() => {
        expect(command()).toBeTruthy();
        return command()!;
      });
      expect(text).toContain(`--owner ${other} `);
      expect(text).toContain("--nonce 3 ");
    });

    it("asks the new owner to confirm it when the wallet switches account on the page", async () => {
      await withCommand();
      report({ result: { ok: true, context: theirs }, account: theirAccount });
      expect(button(/^Confirmed$/)).toBeNull();
      expect(button(/^Confirm$/)).toBeTruthy();
      expect(command()).toBeUndefined();
    });

    it("asks for it again on another deployment of the same owner", async () => {
      await withCommand();
      const stageContext = {
        ...context,
        key: "stage context",
        deployment: "hoodi-stage",
        registry: "0xA1563c18f5d95E82c5BA0512416722EA8243Ae27",
      };
      report({ result: { ok: false, reason: "no-chain-data" }, account: idle });
      report({
        result: { ok: true, context: stageContext },
        account: { status: "ready", contextKey: stageContext.key, nonce: 7 },
      });
      expect(button(/^Confirmed$/)).toBeNull();
      expect(command()).toBeUndefined();
    });
  });

  it("does not go on before the shown command is copied", async () => {
    await withCommand();
    expect(button(/^Next$/)).toHaveProperty("disabled", true);
    // the form sent another way, such as with Enter
    page.fireEvent.submit(document.querySelector("form")!);
    await quiet();
    expect(shown()).not.toContain("the ceremony summary page");
    expect(api.account).not.toHaveBeenCalled();
  });

  it("goes on after a copy, once the account and the operators' health are read again", async () => {
    const text = await withCommand();
    await copied();
    const account = deferred<object>();
    const reply = deferred<object>();
    api.account.mockReturnValueOnce(account.promise);
    api.health.mockReturnValueOnce(reply.promise);
    const before = api.health.mock.calls.length;
    click(/^Next$/);
    await page.waitFor(() => expect(api.account).toHaveBeenCalledTimes(2));
    await quiet();
    expect(api.health).toHaveBeenCalledTimes(before);
    expect(shown()).not.toContain("the ceremony summary page");
    account.resolve(accountRead());
    await page.waitFor(() =>
      expect(api.health).toHaveBeenCalledTimes(before + 1),
    );
    await quiet();
    expect(api.health.mock.calls[before]).toEqual(asked);
    expect(shown()).not.toContain("the ceremony summary page");
    reply.resolve(health());
    await page.waitFor(() =>
      expect(shown()).toContain("the ceremony summary page"),
    );
    // the summary is for what the command was made with
    expect(stage.ceremony.dkgCeremonyState).toMatchObject({
      validatorsAmount: 1,
      withdrawalAddress: withdrawal,
    });
    expect(writes).toEqual([text]);
  });

  it.each(NOT_CURRENT)(
    "does not go on and says why when %s at the Next click",
    async (_, change, why) => {
      const text = await withCommand();
      await copied();
      change();
      click(/^Next$/);
      await page.waitFor(() => expect(shown()).toMatch(why));
      await quiet();
      expect(shown()).not.toContain("the ceremony summary page");
      expect(stage.ceremony.dkgCeremonyState.withdrawalAddress).toBe("");
      expect(writes).toEqual([text]);
    },
  );

  it.each([
    ["4.0.0-hoodi.1", "DKG Version Not Supported"],
    ["v3.1.1", "DKG Outdated"],
    [null, "DKG Version Unknown"],
  ])(
    "shows no command and names the operator whose DKG version is %s",
    async (version, issue) => {
      api.health.mockResolvedValue(health({ 25: { version } }));
      page.open();
      await page.waitFor(() =>
        expect(shown()).toContain("DKG method is unavailable"),
      );
      await quiet();
      expect(shown()).toMatch(
        new RegExp(`Operator 25.*?${issue}.*Operator 37`),
      );
      for (const id of [11, 37, 42]) {
        expect(shown()).toMatch(new RegExp(`Operator ${id}.*?DKG Enabled`));
      }
      expect(shown()).not.toContain("docker");
      expect(document.querySelector("form")).toBeNull();
      expect(button(/^Copy$/)).toBeNull();
    },
  );

  it.each(BLOCKED)(
    "shows no ceremony command for %s, and says so",
    async (_, result, account, notice) => {
      stage.result = result;
      stage.account = account;
      page.open();
      // a context that will have a command takes the owner's entries first
      if ("context" in result && notice.source.includes("nonce")) await enter();
      await page.waitFor(() => expect(shown()).toMatch(notice));
      await quiet();
      expect(command()).toBeUndefined();
      expect(button(/^Copy$/)).toBeNull();
      expect(button(/^Next$/)?.disabled ?? true).toBe(true);
      expect(writes).toEqual([]);
    },
  );

  it.each(BLOCKED)(
    "shows no ssv-keys command for %s, and says so",
    async (_, result, account, notice) => {
      stage.result = result;
      stage.account = account;
      page.open("existing");
      await page.waitFor(() => expect(shown()).toMatch(notice));
      await quiet();
      expect(command()).toBeUndefined();
      expect(button(/^Copy$/)).toBeNull();
      expect(api.health).not.toHaveBeenCalled();
    },
  );

  it("reads the account again when its read is discarded while the context stays", async () => {
    const text = await withCommand();
    const reads = api.requestAccount.mock.calls.length;
    // a chain poll saw a lower or another head: the read no longer counts
    report({ account: idle });
    expect(command()).toBeUndefined();
    expect(api.requestAccount.mock.calls.length).toBeGreaterThan(reads);
    report({
      account: { status: "loading", requestId: 2, contextKey: context.key },
    });
    report({ account: { status: "ready", contextKey: context.key, nonce: 7 } });
    expect(command()).toBe(text);
  });

  it("asks for no account read while there is no context", async () => {
    await withCommand();
    const reads = api.requestAccount.mock.calls.length;
    report({ result: { ok: false, reason: "stalled-head" }, account: idle });
    expect(api.requestAccount).toHaveBeenCalledTimes(reads);
  });

  it("reads the account again when the owner asks, after a nonce that could not be read", async () => {
    stage.account = {
      status: "failed",
      contextKey: context.key,
      reason: "unavailable",
    };
    page.open("existing");
    await page.waitFor(() => expect(button(/^Retry$/)).toBeTruthy());
    const reads = api.requestAccount.mock.calls.length;
    click(/^Retry$/);
    expect(api.requestAccount).toHaveBeenCalledTimes(reads + 1);
  });

  it("copies the ssv-keys command after an account read alone, with no health asked", async () => {
    page.open("existing");
    const text = await page.waitFor(() => {
      const found = command();
      expect(found).toBeTruthy();
      return found!;
    });
    expect(text).toContain("--network=hoodi ");
    expect(text).toContain("--operator-ids=11,25,37,42 ");
    expect(text).toContain(
      `--operator-keys=${operators.map((o) => o.public_key).join(",")} `,
    );
    expect(text).toContain(`--owner-address=${owner} `);
    expect(text).toMatch(/--owner-nonce=7$/);
    const account = deferred<object>();
    api.account.mockReturnValueOnce(account.promise);
    click(/^Copy$/);
    await page.waitFor(() => expect(api.account).toHaveBeenCalledTimes(1));
    await quiet();
    expect(writes).toEqual([]);
    account.resolve(accountRead());
    await page.waitFor(() => expect(button(/^Copied$/)).toBeTruthy());
    expect(writes).toEqual([text]);
    expect(api.health).not.toHaveBeenCalled();
  });

  it("copies no ssv-keys command when the click's account read is behind a nonce seen before, and says so", async () => {
    page.open("existing");
    await page.waitFor(() => expect(command()).toBeTruthy());
    // the reply gives the nonce of the shown command, after a higher one
    api.account.mockResolvedValue({
      ok: false,
      reason: "nonce-behind",
      nonce: 7,
      highest: 8,
    });
    const reads = api.requestAccount.mock.calls.length;
    click(/^Copy$/);
    await page.waitFor(() =>
      expect(shown()).toMatch(
        /account data we read is behind.*nothing was copied\. Try again in a minute/,
      ),
    );
    expect(writes).toEqual([]);
    expect(button(/^Copied$/)).toBeNull();
    // the page reads the account again
    expect(api.requestAccount.mock.calls.length).toBeGreaterThan(reads);
  });

  it("copies no ssv-keys command when the account has another nonce at the click", async () => {
    page.open("existing");
    await page.waitFor(() => expect(command()).toBeTruthy());
    api.account.mockResolvedValue(accountRead(8));
    click(/^Copy$/);
    await page.waitFor(() =>
      expect(shown()).toContain("Your account nonce changed"),
    );
    await quiet();
    expect(writes).toEqual([]);
    expect(button(/^Copied$/)).toBeNull();
  });
});
