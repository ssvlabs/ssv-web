/**
 * What the registration wizard keeps when the wallet moves to another
 * network or account, and when the owner returns to the upload page. The
 * wallet, the cluster and the pending transaction are stand-ins; the guard,
 * its state and the router are the real ones, with the dashboard's block on
 * navigation while a transaction is pending.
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
import { installDom } from "@/test/dom";
import type * as React from "react";
import type * as Router from "react-router-dom";
import type * as Testing from "@testing-library/react";
import type * as GuardModule from "./register-validator-guard";

const MAINNET = 1;
const HOODI = 560048;
const OWNER = "0x00000000000000000000000000000000000000aa";
const OTHER = "0x00000000000000000000000000000000000000bb";
const proofShares = `0x${"01".repeat(96 + 400 * 4)}`;

const world = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const now = {
    chainId: 560048,
    address: undefined as string | undefined,
    /** A transaction of the page is with the wallet or waiting to be mined. */
    pending: false,
    clusterHash: undefined as string | undefined,
  };
  let version = 0;
  return {
    now,
    version: () => version,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Changes the wallet or the transaction, as the hooks then report it. */
    set: (patch: Partial<typeof now>) => {
      Object.assign(now, patch);
      version += 1;
      listeners.forEach((listener) => listener());
    },
  };
});

/** Hooks that follow `world`, so a change renders like the real ones. */
const follow = async () => {
  const { useSyncExternalStore } = await import("react");
  return () => useSyncExternalStore(world.subscribe, world.version);
};

vi.mock("wagmi", async (original) => {
  const useWorld = await follow();
  return {
    ...(await original<object>()),
    useChainId: () => (useWorld(), world.now.chainId),
  };
});
vi.mock("@/hooks/account/use-account", async () => {
  const useWorld = await follow();
  return { useAccount: () => (useWorld(), { address: world.now.address }) };
});
vi.mock("@/hooks/app/use-transaction-state", async () => {
  const useWorld = await follow();
  return {
    useActiveTransactionState: () => (
      useWorld(), { isPending: world.now.pending }
    ),
  };
});
vi.mock("@wagmi/core", () => ({
  getAccount: () => ({ address: world.now.address, isConnected: true }),
  getChainId: () => world.now.chainId,
}));
vi.mock("@/wagmi/config", () => ({ config: {} }));
vi.mock("@/hooks/use-ssv-network-details", () => ({
  getSSVNetworkDetails: () => ({ networkId: world.now.chainId }),
  useSSVNetworkDetails: () => ({ networkId: world.now.chainId }),
}));
vi.mock("@/hooks/cluster/use-cluster", () => ({
  useCluster: () => ({ data: undefined }),
}));
vi.mock("@/hooks/cluster/use-cluster-page-params", () => ({
  useClusterPageParams: () => ({ clusterHash: world.now.clusterHash }),
}));
vi.mock("@/lib/utils/router.ts", () => ({ isFrom: () => false }));
vi.mock("@/hooks/keyshares/use-keyshares-schema-validation", () => ({
  useKeysharesSchemaValidation: () => ({ data: undefined }),
}));

type Guard = typeof GuardModule;

describe("the registration wizard", () => {
  let restore: () => void;
  let guard: Guard;
  let library: typeof Testing;
  let router: typeof Router;
  let react: typeof React;
  let pending: () => { isPending: boolean };

  beforeAll(async () => {
    const dom = await installDom();
    restore = dom.restore;
    react = await import("react");
    library = await import("@testing-library/react");
    router = await import("react-router-dom");
    guard = await import("./register-validator-guard");
    ({ useActiveTransactionState: pending } = await import(
      "@/hooks/app/use-transaction-state"
    ));
  }, 30_000);
  afterAll(() => restore());

  beforeEach(() => {
    world.set({
      chainId: HOODI,
      address: OWNER,
      pending: false,
      clusterHash: undefined,
    });
    guard.useRegisterValidatorContext.resetState();
  });
  afterEach(() => library.cleanup());

  const state = () => guard.useRegisterValidatorContext.state;
  const shown = () => document.body.textContent ?? "";
  const set = (patch: Parameters<typeof world.set>[0]) =>
    library.act(() => world.set(patch));
  const settle = () =>
    library.act(() => new Promise((resolve) => setTimeout(resolve, 20)));

  /** The dashboard: no navigation while a transaction is pending. */
  const Dashboard = () => {
    router.useBlocker(pending().isPending);
    return react.createElement(router.Outlet);
  };
  const tree = (path: string) => {
    const h = react.createElement;
    const page = (text: string) => h("p", null, text);
    const routes = router.createMemoryRouter(
      [
        {
          element: h(Dashboard),
          children: [
            {
              path: "/join/validator",
              element: h(guard.RegisterValidatorGuard, null, h(router.Outlet)),
              children: [
                { index: true, element: page("start") },
                { path: "online", element: page("enter key") },
                { path: "keyshares", element: page("upload") },
                {
                  path: ":clusterHash/online",
                  element: page("enter key in cluster"),
                },
              ],
            },
            { path: "/clusters", element: page("my clusters") },
          ],
        },
      ],
      { initialEntries: [path] },
    );
    return h(
      react.StrictMode,
      null,
      h(router.RouterProvider, { router: routes }),
    );
  };
  /** The wizard as an owner on Hoodi left it mid-way. */
  const midWizard = () => {
    const s = state();
    s.started = true;
    s.selectedOperatorsIds = [1, 2, 3, 4];
    s.shares = [
      { publicKey: "0xab", operatorIds: [1, 2, 3, 4], sharesData: proofShares },
    ] as never;
    s.sharesImport = { contextKey: "hoodi" } as never;
    s.selectedValidatorsCount = 1;
    s.depositAmount = 10n ** 18n;
    s.effectiveBalance = 32n;
  };
  /**
   * Opens `path` and then fills the wizard: the guard resets its state when
   * it unmounts, which StrictMode's extra first mount also runs.
   */
  const open = (path: string, address: string | undefined = OWNER) => {
    world.set({ address });
    library.render(tree(path));
    library.act(() => midWizard());
  };
  const kept = () => {
    expect(state().shares).toHaveLength(1);
    expect(state().selectedOperatorsIds).toEqual([1, 2, 3, 4]);
  };
  const empty = () => {
    const s = state();
    expect(s.shares).toEqual([]);
    expect(s.sharesBinding).toBeNull();
    expect(s.sharesImport).toBeNull();
    expect(s.selectedValidatorsCount).toBe(0);
    expect(s.depositAmount).toBe(0n);
    expect(s.effectiveBalance).toBe(0n);
  };

  it.each<[string, () => void]>([
    ["network", () => set({ chainId: MAINNET })],
    ["account", () => set({ address: OTHER })],
  ])(
    "starts over when the wallet moves to another %s, with nothing of the old selection",
    async (_, move) => {
      open("/join/validator/online");
      expect(shown()).toBe("enter key");
      kept();

      move();
      // no page renders with the new wallet and the old operators and shares
      expect(shown()).not.toContain("enter key");
      await library.waitFor(() => expect(shown()).toBe("start"));
      empty();
      expect(state().selectedOperatorsIds).toEqual([]);
    },
  );

  it("leaves a cluster's wizard for the clusters list, since the cluster is the other network's", async () => {
    world.set({ clusterHash: "0xabc" });
    open("/join/validator/0xabc/online");
    expect(shown()).toBe("enter key in cluster");

    set({ chainId: MAINNET });
    await library.waitFor(() => expect(shown()).toBe("my clusters"));
    empty();
  });

  it("keeps the wizard when the wallet connects, reconnects or stays where it is", async () => {
    open("/join/validator/online", undefined);
    set({ address: OWNER });
    // a wallet that drops out and comes back as the same account and network
    set({ address: undefined });
    set({ address: OWNER });
    await settle();
    expect(shown()).toBe("enter key");
    kept();
  });

  it("starts over when the wallet comes back as another account after dropping out", async () => {
    open("/join/validator/online");
    set({ address: undefined });
    set({ address: OTHER });
    await library.waitFor(() => expect(shown()).toBe("start"));
    empty();
  });

  describe("while a transaction is pending", () => {
    it.each<[string, () => void]>([
      ["network", () => set({ chainId: MAINNET })],
      ["account", () => set({ address: OTHER })],
    ])(
      "keeps the page when the wallet moves to another %s, and starts over once the transaction settles",
      async (_, move) => {
        open("/join/validator/online");
        set({ pending: true });

        move();
        await settle();
        // the page that closes the transaction modal is still there
        expect(shown()).toBe("enter key");
        kept();

        set({ pending: false });
        await library.waitFor(() => expect(shown()).toBe("start"));
        empty();
      },
    );

    it("keeps the wizard when the wallet is back on its account before the transaction settles", async () => {
      open("/join/validator/online");
      set({ pending: true });
      set({ address: OTHER });
      set({ address: OWNER });
      set({ pending: false });
      await settle();
      expect(shown()).toBe("enter key");
      kept();
    });
  });

  it("keeps nothing of an import on the upload page: Back, then Forward, leaves no shares without their binding", () => {
    // what an import and the pages after it left in the wizard
    midWizard();
    const h = react.createElement;
    library.render(
      h(
        router.MemoryRouter,
        { initialEntries: ["/join/validator/keyshares"] },
        h(
          router.Routes,
          null,
          h(router.Route, {
            path: "/join/validator/keyshares",
            element: h(
              guard.RegisterValidatorGuard,
              null,
              h("p", null, "upload"),
            ),
          }),
        ),
      ),
    );
    expect(shown()).toBe("upload");
    empty();
    // the operators chosen before the upload stay
    expect(state().selectedOperatorsIds).toEqual([1, 2, 3, 4]);
  });
});
