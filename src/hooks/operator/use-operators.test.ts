/**
 * Operator and cluster records when the wallet moves between networks.
 * Operator IDs overlap between mainnet and Hoodi, so a record read for one
 * network must never be served, requested or filed for the other. The API
 * and the wallet are stand-ins; the query options, the cache and the
 * seeding are the real ones.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { installDom } from "@/test/dom";
import type * as OperatorsModule from "./use-operators";
import type * as OperatorModule from "./use-operator";
import type * as SeedModule from "@/hooks/cluster/seed-cluster-cache";
import type * as ClustersModule from "@/hooks/cluster/use-paginated-account-clusters";
import type * as ClusterModule from "@/hooks/cluster/use-cluster";
import type * as QueryModule from "@/lib/react-query";

const MAINNET = 1;
const HOODI = 560048;
const ids = [1, 2, 3, 4];

const world = vi.hoisted(() => ({
  chainId: 560048,
  /** Every URL asked of the API, in order. */
  asked: [] as string[],
  /** Holds the API's answers back until a test lets them go. */
  gate: null as Promise<void> | null,
}));

vi.mock("@/config/networks", () => {
  const network = (networkId: number, apiNetwork: string) => ({
    networkId,
    api: "https://api.example/api",
    apiVersion: "v4",
    apiNetwork,
    explorerUrl: "",
    insufficientBalanceUrl: "",
  });
  return { networks: [network(1, "mainnet"), network(560048, "hoodi")] };
});
vi.mock("@/wagmi/config", () => ({ config: {} }));
vi.mock("@wagmi/core", () => ({
  getChainId: () => world.chainId,
  getAccount: () => ({ isConnected: true }),
}));
vi.mock("@/lib/api-client", () => {
  const networkOf = (url: string) =>
    url.includes("/v4/hoodi/") ? "hoodi" : "mainnet";
  const operator = (id: number, network: string) => ({
    id,
    public_key: `${network}-key-${id}`,
  });
  return {
    api: {
      get: async (url: string) => {
        world.asked.push(url);
        await world.gate;
        const network = networkOf(url);
        if (url.includes("/clusters/owner/"))
          return {
            pagination: { page: 1, pages: 1 },
            clusters: [
              {
                clusterId: "0xC1",
                operators: [1, 2, 3, 4].map((id) => operator(id, network)),
              },
            ],
          };
        return { operators: [1, 2, 3, 4].map((id) => operator(id, network)) };
      },
    },
  };
});

type Operators = typeof OperatorsModule;
type Seed = typeof SeedModule;
type Clusters = typeof ClustersModule;
type Cluster = typeof ClusterModule;
type Operator = typeof OperatorModule;
type Query = typeof QueryModule;

const OLD_VERSION = "hoodi-contracts-redeployed-2026-12-10";
const CACHE = "ssv:query-client-offline-cache";

describe("operator and cluster records across networks", () => {
  let restore: () => void;
  let operators: Operators;
  let seed: Seed;
  let clusters: Clusters;
  let cluster: Cluster;
  let operator: Operator;
  let query: Query;

  beforeAll(async () => {
    const dom = await installDom();
    restore = dom.restore;
    // what a build before this change left behind
    window.localStorage.setItem("ssv:web-app-version", OLD_VERSION);
    window.localStorage.setItem(CACHE, "entries keyed without a network");
    query = await import("@/lib/react-query");
    operators = await import("./use-operators");
    seed = await import("@/hooks/cluster/seed-cluster-cache");
    clusters = await import("@/hooks/cluster/use-paginated-account-clusters");
    cluster = await import("@/hooks/cluster/use-cluster");
    operator = await import("./use-operator");
  }, 30_000);
  afterAll(() => restore());

  beforeEach(() => {
    query.queryClient.clear();
    world.asked.length = 0;
    world.gate = null;
    world.chainId = HOODI;
  });

  const keysOf = (list: { public_key: string }[] | undefined) =>
    list?.map((o) => o.public_key);
  const cached = (chainId: number) =>
    query.queryClient.getQueryData(
      operators.operatorsQueryOptions(ids, chainId).queryKey,
    ) as { public_key: string }[] | undefined;

  it("drops the cache an earlier build persisted, whose operator lists carried no network", () => {
    expect(window.localStorage.getItem(CACHE)).toBeNull();
    expect(window.localStorage.getItem("ssv:web-app-version")).not.toBe(
      OLD_VERSION,
    );
  });

  it("reads the operators again after a switch from Hoodi to mainnet, though the Hoodi list is fresh", async () => {
    const onHoodi = await operators.queryFetchOperators(ids);
    expect(keysOf(onHoodi)).toEqual(ids.map((id) => `hoodi-key-${id}`));

    world.chainId = MAINNET;
    const onMainnet = await operators.queryFetchOperators(ids);
    expect(keysOf(onMainnet)).toEqual(ids.map((id) => `mainnet-key-${id}`));
    expect(world.asked.map((url) => url.split("/operators")[0])).toEqual([
      "https://api.example/api/v4/hoodi",
      "https://api.example/api/v4/mainnet",
    ]);
    // and each network keeps its own
    expect(keysOf(cached(HOODI))).toEqual(ids.map((id) => `hoodi-key-${id}`));
  });

  it("keeps a request made for Hoodi on Hoodi's API when the wallet has moved before it is sent", async () => {
    const forHoodi = operators.operatorsQueryOptions(ids, HOODI);
    world.chainId = MAINNET;
    const list = await query.queryClient.fetchQuery(forHoodi);
    expect(world.asked).toHaveLength(1);
    expect(world.asked[0]).toContain("/v4/hoodi/operators");
    expect(keysOf(list)).toEqual(ids.map((id) => `hoodi-key-${id}`));
    expect(cached(MAINNET)).toBeUndefined();
  });

  it("the key shares check reads the operators of the network it was started on", async () => {
    world.chainId = MAINNET;
    const list = await operators.queryFetchOperators(ids, HOODI);
    expect(keysOf(list)).toEqual(ids.map((id) => `hoodi-key-${id}`));
    expect(cached(MAINNET)).toBeUndefined();
  });

  it("files a cluster under the network it was read for, not the active one", () => {
    world.chainId = MAINNET;
    const hoodiCluster = {
      clusterId: "0xC1",
      operators: ids.map((id) => ({ id, public_key: `hoodi-key-${id}` })),
    } as never;
    seed.seedClusterCache(hoodiCluster, HOODI);

    const client = query.queryClient;
    expect(cached(MAINNET)).toBeUndefined();
    expect(keysOf(cached(HOODI))).toEqual(ids.map((id) => `hoodi-key-${id}`));
    const clusterKey = (chainId: number) =>
      cluster.getClusterQueryOptions("0xC1", { chainId }).queryKey;
    expect(client.getQueryData(clusterKey(MAINNET))).toBeUndefined();
    expect(client.getQueryData(clusterKey(HOODI))).toBeDefined();
    const operatorKey = (chainId: number) =>
      operator.getOperatorQueryOptions(1, { chainId }).queryKey;
    expect(client.getQueryData(operatorKey(MAINNET))).toBeUndefined();
    expect(client.getQueryData(operatorKey(HOODI))).toBeDefined();
  });

  it("a clusters list that answers after the switch to mainnet leaves no Hoodi operators under mainnet", async () => {
    let release!: () => void;
    world.gate = new Promise<void>((resolve) => (release = resolve));
    const owner = "0x00000000000000000000000000000000000000aa";
    const pending = query.queryClient.fetchQuery(
      clusters.getPaginatedAccountClustersQueryOptions(owner, 1, 10, "id:asc", {
        chainId: HOODI,
      }),
    );
    await vi.waitFor(() => expect(world.asked).toHaveLength(1));
    world.chainId = MAINNET;
    release();
    await pending;

    expect(world.asked[0]).toContain("/v4/hoodi/clusters/owner/");
    expect(cached(MAINNET)).toBeUndefined();
    expect(keysOf(cached(HOODI))).toEqual(ids.map((id) => `hoodi-key-${id}`));

    // so the mainnet page asks mainnet, and gets mainnet's keys
    world.gate = null;
    const onMainnet = await operators.queryFetchOperators(ids);
    expect(keysOf(onMainnet)).toEqual(ids.map((id) => `mainnet-key-${id}`));
  });

  it("a clusters list asked for on Hoodi goes to Hoodi's API when the wallet moved before it was sent", async () => {
    const owner = "0x00000000000000000000000000000000000000aa";
    const options = clusters.getPaginatedAccountClustersQueryOptions(
      owner,
      1,
      10,
      "id:asc",
      { chainId: HOODI },
    );
    world.chainId = MAINNET;
    await query.queryClient.fetchQuery(options);
    expect(world.asked[0]).toContain("/v4/hoodi/clusters/owner/");
    expect(cached(MAINNET)).toBeUndefined();
  });
});
