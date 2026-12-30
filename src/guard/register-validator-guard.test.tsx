/**
 * What the registration wizard keeps when the wallet moves to another
 * network or account, and when the owner returns to the upload page. The
 * wallet and the cluster are stand-ins; the guard, its state and the router
 * are the real ones.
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

const world = vi.hoisted(() => ({
  chainId: 560048,
  address: undefined as string | undefined,
  clusterHash: undefined as string | undefined,
}));

vi.mock("wagmi", async (original) => ({
  ...(await original<object>()),
  useChainId: () => world.chainId,
}));
vi.mock("@/hooks/account/use-account", () => ({
  useAccount: () => ({ address: world.address }),
}));
vi.mock("@wagmi/core", () => ({
  getAccount: () => ({ address: world.address, isConnected: true }),
  getChainId: () => world.chainId,
}));
vi.mock("@/wagmi/config", () => ({ config: {} }));
vi.mock("@/hooks/use-ssv-network-details", () => ({
  getSSVNetworkDetails: () => ({ networkId: world.chainId }),
  useSSVNetworkDetails: () => ({ networkId: world.chainId }),
}));
vi.mock("@/hooks/cluster/use-cluster", () => ({
  useCluster: () => ({ data: undefined }),
}));
vi.mock("@/hooks/cluster/use-cluster-page-params", () => ({
  useClusterPageParams: () => ({ clusterHash: world.clusterHash }),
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
  let h: typeof React.createElement;
  let StrictMode: typeof React.StrictMode;

  beforeAll(async () => {
    const dom = await installDom();
    restore = dom.restore;
    ({ createElement: h, StrictMode } = await import("react"));
    library = await import("@testing-library/react");
    router = await import("react-router-dom");
    guard = await import("./register-validator-guard");
  }, 30_000);
  afterAll(() => restore());

  beforeEach(() => {
    world.chainId = HOODI;
    world.address = OWNER;
    world.clusterHash = undefined;
    guard.useRegisterValidatorContext.resetState();
  });
  afterEach(() => library.cleanup());

  const state = () => guard.useRegisterValidatorContext.state;
  const shown = () => document.body.textContent ?? "";
  /** The wizard as an owner on Hoodi left it mid-way, on `path`. */
  const tree = (path: string) => {
    const { MemoryRouter, Routes, Route, Outlet } = router;
    const page = (text: string) => h("p", null, text);
    return h(
      StrictMode,
      null,
      h(
        MemoryRouter,
        { initialEntries: [path] },
        h(
          Routes,
          null,
          h(
            Route,
            {
              path: "/join/validator",
              element: h(guard.RegisterValidatorGuard, null, h(Outlet)),
            },
            h(Route, { index: true, element: page("start") }),
            h(Route, { path: "online", element: page("enter key") }),
            h(Route, { path: "keyshares", element: page("upload") }),
            h(Route, {
              path: "confirmation",
              element: page("confirmation"),
            }),
            h(Route, {
              path: ":clusterHash/online",
              element: page("enter key in cluster"),
            }),
          ),
          h(Route, { path: "/clusters", element: page("my clusters") }),
        ),
      ),
    );
  };
  /**
   * Opens `path` and then fills the wizard: the guard resets its state when
   * it unmounts, which StrictMode's extra first mount also runs.
   */
  const open = (path: string, address: string | undefined = OWNER) => {
    world.address = address;
    const view = library.render(tree(path));
    library.act(() => midWizard());
    return view;
  };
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
    ["network", () => (world.chainId = MAINNET)],
    ["account", () => (world.address = OTHER)],
  ])(
    "starts over when the wallet moves to another %s, with nothing of the old selection",
    async (_, move) => {
      const view = open("/join/validator/online");
      expect(shown()).toBe("enter key");
      expect(state().shares).toHaveLength(1);

      move();
      view.rerender(tree("/join/validator/online"));
      // no page renders with the new wallet and the old operators and shares
      expect(shown()).not.toContain("enter key");
      await library.waitFor(() => expect(shown()).toBe("start"));
      empty();
      expect(state().selectedOperatorsIds).toEqual([]);
    },
  );

  it("leaves a cluster's wizard for the clusters list, since the cluster is the other network's", async () => {
    world.clusterHash = "0xabc";
    const view = open("/join/validator/0xabc/online");
    expect(shown()).toBe("enter key in cluster");

    world.chainId = MAINNET;
    view.rerender(tree("/join/validator/0xabc/online"));
    await library.waitFor(() => expect(shown()).toBe("my clusters"));
    empty();
  });

  it("keeps the wizard when the wallet connects, reconnects or stays where it is", async () => {
    const view = open("/join/validator/online", undefined);
    world.address = OWNER;
    view.rerender(tree("/join/validator/online"));
    // a wallet that drops out and comes back as the same account and network
    world.address = undefined;
    view.rerender(tree("/join/validator/online"));
    world.address = OWNER;
    view.rerender(tree("/join/validator/online"));
    await library.act(() => new Promise((r) => setTimeout(r, 20)));
    expect(shown()).toBe("enter key");
    expect(state().shares).toHaveLength(1);
    expect(state().selectedOperatorsIds).toEqual([1, 2, 3, 4]);
  });

  it("starts over when the wallet comes back as another account after dropping out", async () => {
    const view = open("/join/validator/online");
    world.address = undefined;
    view.rerender(tree("/join/validator/online"));
    world.address = OTHER;
    view.rerender(tree("/join/validator/online"));
    await library.waitFor(() => expect(shown()).toBe("start"));
    empty();
  });

  it("keeps nothing of an import on the upload page: Back, then Forward, leaves no shares without their binding", () => {
    // on the page after the upload, with an import selected
    const view = open("/join/validator/confirmation");
    expect(state().shares).toHaveLength(1);
    view.unmount();
    // the guard's own reset on leaving the wizard is not what is tested here
    midWizard();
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
