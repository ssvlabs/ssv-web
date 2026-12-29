/**
 * The offline DKG page on mainnet: which ceremony command the real page shows
 * the owner, and what it asks for before Next goes on. The wallet, the
 * account read, the operators and the health service's reply are stand-ins;
 * the page, its instructions, the health hook and the command builder are the
 * real ones.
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

const withdrawal = "0x4444444444444444444444444444444444444444";
const ids = [11, 25, 37, 42];
const operators = ids.map((id) =>
  createDefaultOperator({
    id,
    public_key: Buffer.from(`key of operator ${id}`).toString("base64"),
    dkg_address: `https://operator-${id}.example:3030`,
  }),
);
const health = ids.map((id) => ({
  id: String(id),
  isHealthy: true,
  isMultiSig: false,
  isMismatchId: false,
  isOutdated: false,
  isEthClientConnected: true,
  version: "v3.1.1",
}));

const owner = vi.hoisted(() => "0x1111111111111111111111111111111111111111");
const stage = vi.hoisted(() => ({
  ceremony: {
    dkgCeremonyState: {
      validatorsAmount: 1,
      withdrawalAddress: "",
      selectedOs: "mac",
    },
  },
}));
vi.mock("@/api/operator", async (original) => ({
  ...(await original<object>()),
  checkOperatorDKGHealth: async () => health,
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
  useSSVNetworkDetails: () => ({ networkId: 1 }),
}));
vi.mock("@/hooks/use-ssv-account", () => {
  const found = { data: { nonce: 7 } };
  return { useSSVAccount: () => found };
});
vi.mock("@/hooks/account/use-account", () => {
  const found = { address: owner, chainId: 1 };
  return { useAccount: () => found };
});
vi.mock("wagmi", async (original) => ({
  ...(await original<object>()),
  useChainId: () => 1,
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
  const { DistributeOffline } = await import("./distribute-offline");
  return {
    ...testing,
    /** Opens the page with DKG selected. */
    open: () => {
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const page = createElement(NuqsTestingAdapter, {
        searchParams: { method: "new" },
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
                ),
              ),
            ),
          ),
        ),
      );
    },
  };
};

describe("the offline DKG command on mainnet", () => {
  let page: Awaited<ReturnType<typeof loadPage>>;
  let restore: () => void;
  /** Every text the page copied, in order. */
  const writes: string[] = [];

  beforeAll(async () => {
    const dom = await installDom();
    restore = dom.restore;
    // the copy this page makes goes through the document, not the clipboard
    document.execCommand = () => {
      writes.push(
        document.querySelector("span[style*='pre']")?.textContent ?? "",
      );
      return true;
    };
    page = await loadPage();
  }, 30_000);

  afterAll(() => {
    restore();
  });

  beforeEach(() => {
    writes.length = 0;
    stage.ceremony.dkgCeremonyState.validatorsAmount = 1;
    stage.ceremony.dkgCeremonyState.withdrawalAddress = "";
  });
  afterEach(() => page.cleanup());

  const button = (name: RegExp) =>
    page.screen.queryByRole<HTMLButtonElement>("button", { name });
  const click = (name: RegExp) => page.fireEvent.click(button(name)!);
  const tab = (name: RegExp) =>
    page.screen.getByRole<HTMLButtonElement>("tab", { name });
  const select = (name: RegExp) => page.fireEvent.mouseDown(tab(name));
  const shown = () => document.body.textContent ?? "";
  /** The command as the page shows it, if it shows one. */
  const command = () =>
    [...document.querySelectorAll("p, span, div")]
      .filter((element) => element.children.length === 0)
      .map((element) => element.textContent ?? "")
      .find((text) => text.startsWith("docker pull"));
  const quiet = async () => {
    for (let i = 0; i < 10; i += 1) {
      await page.act(() => new Promise((resolve) => setTimeout(resolve, 5)));
    }
  };
  /** The command the page shows once it shows one that passes `test`. */
  const commandWhere = (test: (text: string) => boolean) =>
    page.waitFor(() => {
      const text = command();
      expect(text && test(text)).toBe(true);
      return text!;
    });
  /** The page with the owner's withdrawal address entered and confirmed. */
  const withCommand = async () => {
    page.open();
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
    return commandWhere(() => true);
  };
  const copied = async () => {
    click(/^Copy$/);
    await page.waitFor(() => expect(button(/^Copied$/)).toBeTruthy());
  };
  const next = () => {
    page.fireEvent.submit(document.querySelector("form")!);
    return quiet();
  };
  const COMPOUNDING = "--compounding --amount";

  it("opens on regular withdrawals, with today's command and no notice", async () => {
    const text = await withCommand();
    expect(tab(/^Regular Withdrawals$/).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(tab(/^Compounding$/).getAttribute("aria-selected")).toBe("false");
    expect(text).toBe(
      'docker pull ssvlabs/ssv-dkg:v3.1.1 && docker run --rm -v "$(pwd)":/ssv-dkg/data' +
        ' -it "ssvlabs/ssv-dkg:v3.1.1" init' +
        ` --owner ${owner} --nonce 7 --withdrawAddress ${withdrawal}` +
        " --operatorIDs 11,25,37,42" +
        ` --operatorsInfo '${JSON.stringify(
          operators.map(({ id, public_key, dkg_address }) => ({
            id,
            public_key,
            ip: dkg_address,
          })),
        )}'` +
        " --network mainnet --validators 1" +
        " --logFilePath ./data/debug.log --outputPath ./data --tlsInsecure",
    );
    expect(shown()).not.toContain("yet to be audited");
    expect(shown()).toContain("Maximum effective balance of 32 ETH");
  });

  it("makes a compounding command only when the owner picks Compounding, with the notice", async () => {
    await withCommand();
    select(/^Compounding$/);
    const text = await commandWhere((found) => found.includes(COMPOUNDING));
    expect(text).toContain(`${COMPOUNDING} 32000000000 `);
    expect(shown()).toContain("yet to be audited");
    select(/^Regular Withdrawals$/);
    await commandWhere((found) => !found.includes(COMPOUNDING));
    expect(shown()).not.toContain("yet to be audited");
  });

  it("counts a copy only for the command now shown", async () => {
    const regular = await withCommand();
    await copied();
    expect(writes).toEqual([regular]);
    expect(button(/^Next$/)!.disabled).toBe(false);

    select(/^Compounding$/);
    const compounding = await commandWhere((text) =>
      text.includes(COMPOUNDING),
    );
    expect(button(/^Copied$/)).toBeNull();
    expect(button(/^Copy$/)).toBeTruthy();
    expect(button(/^Next$/)!.disabled).toBe(true);
    await next();
    expect(shown()).not.toContain("the ceremony summary page");

    // back on the command that was copied, the copy counts again
    select(/^Regular Withdrawals$/);
    await commandWhere((text) => text === regular);
    expect(button(/^Copied$/)).toBeTruthy();

    select(/^Compounding$/);
    await commandWhere((text) => text === compounding);
    await copied();
    expect(writes).toEqual([regular, compounding]);
    await next();
    expect(shown()).toContain("the ceremony summary page");
  });

  it("does not count a copy after the number of validators changes", async () => {
    await withCommand();
    await copied();
    page.fireEvent.input(
      document.querySelector<HTMLInputElement>('input[name="validators"]')!,
      { target: { value: "2" } },
    );
    await commandWhere((text) => text.includes("--validators 2 "));
    expect(button(/^Copied$/)).toBeNull();
    expect(button(/^Next$/)!.disabled).toBe(true);
    await next();
    expect(shown()).not.toContain("the ceremony summary page");
  });

  it("goes on from regular withdrawals whatever the hidden compounding balance is", async () => {
    await withCommand();
    select(/^Compounding$/);
    const balance = await page.waitFor(() => {
      const found = document.querySelector<HTMLInputElement>(
        'input[name="effectiveBalance"]',
      );
      expect(found).toBeTruthy();
      return found!;
    });
    page.fireEvent.input(balance, { target: { value: "1" } });
    await page.waitFor(() =>
      expect(shown()).toContain("Effective balance must be at least 32 ETH"),
    );
    expect(command()).toBeUndefined();

    select(/^Regular Withdrawals$/);
    await commandWhere((text) => !text.includes(COMPOUNDING));
    await copied();
    await next();
    expect(shown()).toContain("the ceremony summary page");
  });
});
