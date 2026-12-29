/**
 * Which networks the cluster routes let the resign and reshare pages open
 * on. The cluster, its page parameters and the network are stand-ins; the
 * route guard and the router are the real ones.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { installDom } from "@/test/dom";
import { offersResignAndReshare } from "@/lib/utils/dkg";

const world = vi.hoisted(() => ({ networkId: 1 as number | undefined }));

vi.mock("@/hooks/use-ssv-network-details", () => ({
  useSSVNetworkDetails: () => ({ networkId: world.networkId }),
}));
vi.mock("@/hooks/cluster/use-cluster", () => ({
  useCluster: () => ({ isLoading: false, isError: false, data: {} }),
}));
vi.mock("@/hooks/cluster/use-cluster-page-params", () => ({
  useClusterPageParams: () => ({ clusterHash: "0xabc" }),
}));
vi.mock("@/guard/bulk-action-guard.tsx", () => ({
  useBulkActionContext: { resetState: () => undefined },
}));
vi.mock("@/guard/register-validator-guard.tsx", () => ({
  useRegisterValidatorContext: { resetState: () => undefined },
}));
vi.mock("@/lib/utils/router.ts", () => ({ isFrom: () => false }));

describe("the network a resign or reshare is offered on", () => {
  it("is every network but mainnet", () => {
    expect(offersResignAndReshare(1)).toBe(false);
    expect(offersResignAndReshare(560048)).toBe(true);
    expect(offersResignAndReshare(undefined)).toBe(true);
  });
});

describe("the cluster routes", () => {
  let restore: () => void;
  let open: (path: string) => void;
  let cleanup: () => void;

  beforeAll(async () => {
    const dom = await installDom();
    restore = dom.restore;
    const { createElement: h } = await import("react");
    const library = await import("@testing-library/react");
    const { MemoryRouter, Route, Routes, Outlet } = await import(
      "react-router-dom"
    );
    const { ProtectedClusterRoute } = await import("./protected-cluster-route");
    cleanup = library.cleanup;
    const page = (text: string) => h("p", null, text);
    open = (path) =>
      void library.render(
        h(
          MemoryRouter,
          { initialEntries: [path] },
          h(
            Routes,
            null,
            h(
              Route,
              {
                path: "/clusters/:clusterHash",
                element: h(ProtectedClusterRoute, null, h(Outlet)),
              },
              h(Route, { index: true, element: page("the cluster page") }),
              h(Route, { path: "reshare", element: page("upload proofs") }),
              h(Route, {
                path: "reshare/select-operators",
                element: page("select operators"),
              }),
              h(Route, { path: "reshare/summary", element: page("ceremony") }),
              h(Route, { path: "remove", element: page("remove validators") }),
            ),
          ),
        ),
      );
  }, 30_000);
  afterAll(() => restore());
  afterEach(() => cleanup());

  const shown = () => document.body.textContent ?? "";

  it.each([
    "reshare",
    "reshare/select-operators",
    "reshare/summary",
    "Reshare",
    "RESHARE/summary",
  ])("send /%s back to the cluster page on mainnet", (path) => {
    world.networkId = 1;
    open(`/clusters/0xabc/${path}`);
    expect(shown()).toBe("the cluster page");
  });

  it.each([
    ["reshare", "upload proofs"],
    ["reshare/select-operators", "select operators"],
    ["reshare/summary", "ceremony"],
  ])("open /%s on Hoodi", (path, text) => {
    world.networkId = 560048;
    open(`/clusters/0xabc/${path}`);
    expect(shown()).toBe(text);
  });

  it("open the other cluster pages on mainnet", () => {
    world.networkId = 1;
    open("/clusters/0xabc/remove");
    expect(shown()).toBe("remove validators");
  });
});
