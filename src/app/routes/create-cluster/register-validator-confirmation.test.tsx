/**
 * The confirmation page's Register Validator button: what the real page reads
 * at the click, in which order, and what it then asks of the wallet. The
 * API, the chain, the wallet and the wizard's selection are stand-ins; the
 * page, its handlers, the last check and the page session are the real ones.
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
import { getAddress, sha256 } from "viem";
import type { ContextInputs } from "@/lib/registration/context";
import {
  createRegistrationContext,
  HOODI_PROOF_ACTIVATION,
} from "@/lib/registration/context";
import type * as Submit from "@/lib/registration/submit";
import { installDom } from "@/test/dom";

const HOODI = 560048;
const REGISTRY = "0x80b1D93D1b27d0C2f6Bf11F8A29337537De575d2";
const API = "https://api.ssv.network/api/v4/hoodi";
const entry = {
  networkId: HOODI,
  apiVersion: "v4",
  apiNetwork: "hoodi",
  api: "https://api.ssv.network/api",
  explorerUrl: "https://explorer.hoodi.ssv.network/",
  insufficientBalanceUrl: "https://faucet.ssv.network",
  setterContractAddress: REGISTRY,
  getterContractAddress: "0x1CF2b0faf2137CeEfC308D79b0f5ed5EF8025D64",
};
const operatorIds = [11, 25, 37, 42];
const publicKey = `0x${"ab".repeat(48)}`;
const otherKey = `0x${"cd".repeat(48)}`;
/** Shares with proofs for four operators, and without them. */
const proofShares = (byte: string) => `0x${byte.repeat(96 + 400 * 4)}`;
const legacyShares = `0x${"05".repeat(96 + 304 * 4)}`;
const hash = `0x${"12".repeat(32)}`;
const blockHash = `0x${"34".repeat(32)}`;
const NONCE = 7;

type Reply = { status: number; body: unknown };
type Wizard = {
  shares: { publicKey: string; operatorIds: number[]; sharesData: string }[];
  sharesBinding: object | null;
  sharesImport: object | null;
  selectedValidatorsCount: number;
  depositAmount: bigint;
  fundingDays: number;
  effectiveBalance: bigint;
  keysharesFile: { files: { arrayBuffer: () => Promise<ArrayBuffer> }[] };
};

const world = vi.hoisted(() => ({
  /** Everything asked of the API, the chain and the wallet, in order. */
  log: [] as string[],
  entry: undefined as object | undefined,
  wallet: {
    address: "" as string,
    chainId: 0,
    isConnected: true,
    /** What the wallet itself answers when asked. */
    saysChain: "" as string,
    saysAccounts: [] as string[],
  },
  wizard: { state: {} as object, operatorIds: [] as number[] },
  registration: { result: {} as object },
  /** Seconds of the chain's head and finalized block. */
  chain: { head: 0, finalized: 0 },
  api: {
    account: vi.fn(),
    registered: vi.fn(),
    cluster: vi.fn(),
    operators: vi.fn(),
  },
  readChain: vi.fn(),
  limit: vi.fn(),
  /** The wallet's transaction request, in proof mode. */
  write: vi.fn(),
  /** Today's request (before the hold), through today's hooks. */
  todayWrite: vi.fn(),
  todayBulkWrite: vi.fn(),
  receipt: vi.fn(),
  block: vi.fn(),
  /** A stand-in for the click's whole check, when a test sets one. */
  check: null as ((...args: unknown[]) => unknown) | null,
}));

vi.mock("@wagmi/core", () => {
  const provider = {
    request: async ({ method }: { method: string }) => {
      world.log.push(`wallet ${method}`);
      if (method === "eth_chainId") return world.wallet.saysChain;
      if (method === "eth_accounts") return world.wallet.saysAccounts;
      throw new Error(`unexpected ${method}`);
    },
  };
  const connector = { uid: "connection", getProvider: async () => provider };
  const client = {
    getChainId: async () => world.wallet.chainId,
    getBlock: async (which: { blockTag?: string; blockNumber?: bigint }) => {
      if (which.blockNumber !== undefined) return world.block(which);
      await world.readChain();
      return which.blockTag === "latest"
        ? { number: 200n, timestamp: BigInt(world.chain.head) }
        : { number: 100n, timestamp: BigInt(world.chain.finalized) };
    },
    waitForTransactionReceipt: (args: object) => world.receipt(args),
    getTransactionReceipt: async () => null,
  };
  return {
    getAccount: () => ({
      address: world.wallet.address,
      chainId: world.wallet.chainId,
      isConnected: world.wallet.isConnected,
      connector,
    }),
    getChainId: () => world.wallet.chainId,
    getPublicClient: () => client,
    readContract: (_: unknown, call: { functionName: string }) => {
      world.log.push(`read ${call.functionName}`);
      return world.limit();
    },
  };
});
vi.mock("@/wagmi/config", () => ({ config: {} }));
vi.mock("@/hooks/use-ssv-network-details", () => ({
  getSSVNetworkDetails: () => world.entry,
  useSSVNetworkDetails: () => world.entry,
}));
vi.mock("@/hooks/use-registration-context", () => ({
  useRegistrationContext: () => ({ result: world.registration.result }),
}));
vi.mock("@/hooks/account/use-account", () => ({
  useAccount: () => ({
    address: world.wallet.address,
    chainId: world.wallet.chainId,
    isConnected: world.wallet.isConnected,
  }),
  isContractWallet: () => false,
}));
vi.mock("@/guard/register-validator-guard", () => ({
  // the wizard's store: a hook that also carries its current state
  useRegisterValidatorContext: Object.defineProperty(
    () => world.wizard.state,
    "state",
    { get: () => world.wizard.state },
  ),
  useSelectedOperatorIds: () => world.wizard.operatorIds,
}));
vi.mock("@/lib/contract-interactions/hooks/setter", () => {
  const hook = (today: (request: object) => unknown) => () => ({
    isPending: false,
    write: today,
    mutation: {
      writeContractAsync: (request: object) => {
        world.log.push("wallet request");
        return world.write(request);
      },
    },
  });
  const log = (write: (request: object) => unknown) => (request: object) => {
    world.log.push("wallet request");
    return write(request);
  };
  return {
    useRegisterValidator: hook(log(world.todayWrite)),
    useBulkRegisterValidator: hook(log(world.todayBulkWrite)),
  };
});
vi.mock("@/lib/registration/submit", async (original) => {
  const real = await original<typeof Submit>();
  type Check = typeof real.runRegistrationCheck;
  const runRegistrationCheck: Check = (...args) =>
    world.check
      ? (world.check(...args) as ReturnType<Check>)
      : real.runRegistrationCheck(...args);
  return { ...real, runRegistrationCheck };
});
vi.mock(
  "@/lib/contract-interactions/utils/useWaitForTransactionReceipt",
  () => ({ withTransactionModal: (options: object) => options }),
);
vi.mock("@/signals/modal", () => {
  const state = { open: () => undefined, close: () => undefined };
  return {
    useTransactionModal: { state },
    useMultisigTransactionModal: { state },
  };
});
vi.mock("@/lib/analytics/mixpanel", () => ({ track: () => undefined }));
vi.mock("@/lib/react-query", () => ({
  queryClient: { refetchQueries: async () => undefined },
}));
vi.mock("@/api/cluster", () => ({ getCluster: async () => null }));
vi.mock("@/hooks/cluster/use-cluster", () => ({
  useCluster: () => ({ data: undefined }),
  getClusterQueryOptions: () => ({ queryKey: ["cluster"] }),
}));
vi.mock("@/hooks/cluster/use-cluster-page-params", () => ({
  useClusterPageParams: () => ({}),
}));
vi.mock("@/hooks/cluster/use-cluster-runway", () => ({
  useClusterRunway: () => ({ data: undefined }),
}));
vi.mock("@/hooks/cluster/use-paginated-account-clusters", () => ({
  usePaginatedAccountClusters: () => ({ query: { refetch: () => undefined } }),
}));
vi.mock("@/hooks/operator/use-operators", () => ({
  useOperators: () => ({ data: [] }),
}));
vi.mock("@/components/cluster/cluster-funding-summary", () => ({
  ClusterFundingSummary: () => null,
}));
vi.mock("@/components/cluster/cluster-additional-funding-summary", () => ({
  ClusterAdditionalFundingSummary: () => null,
}));
vi.mock("@/components/operator/operator-details", () => ({
  OperatorDetails: () => null,
}));
vi.mock("@/components/ui/navigate-back-btn", () => ({
  NavigateBackBtn: () => null,
}));
vi.mock("@/components/ui/container", () => ({
  Container: ({ children }: { children: unknown }) => children,
}));

/** The context's API, by what each route is asked for. */
const fetchApi = async (input: unknown) => {
  const url = String(input);
  const routes: [string, string, () => Reply | Promise<Reply>][] = [
    ["/accounts/", "account", world.api.account],
    ["/validators/isRegisteredValidator/", "registered", world.api.registered],
    ["/clusters/", "cluster", world.api.cluster],
    ["/operators?", "operators", world.api.operators],
  ];
  const route = routes.find(([part]) => url.startsWith(`${API}${part}`));
  if (!route) throw new Error(`unexpected request: ${url}`);
  world.log.push(`read ${route[1]}`);
  const { status, body } = await route[2]();
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  };
};

const loadPage = async () => {
  vi.resetModules();
  const { createElement, StrictMode } = await import("react");
  const testing = await import("@testing-library/react");
  const { MemoryRouter, Route, Routes, useLocation } = await import(
    "react-router-dom"
  );
  const { RegisterValidatorConfirmation: Page } = await import(
    "./register-validator-confirmation"
  );
  const Success = () =>
    createElement(
      "p",
      null,
      `success page ${JSON.stringify(useLocation().state)}`,
    );
  return {
    ...testing,
    open: () =>
      testing.render(
        createElement(
          StrictMode,
          null,
          createElement(
            MemoryRouter,
            { initialEntries: ["/join/validator/confirmation"] },
            createElement(
              Routes,
              null,
              createElement(
                Route,
                { path: "/join/validator" },
                createElement(Route, {
                  path: "confirmation",
                  element: createElement(Page),
                }),
                createElement(Route, {
                  path: "success",
                  element: createElement(Success),
                }),
              ),
            ),
          ),
        ),
      ),
  };
};

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};
const never = () => new Promise<never>(() => undefined);

/** The owner's cluster of the four operators, as the API serves it. */
const clusterOf = (owner: string, validatorCount: number) => ({
  validatorCount,
  networkFeeIndex: "0",
  index: "0",
  balance: "0",
  active: true,
  ownerAddress: owner,
  operators: operatorIds,
});

describe("the Register Validator button", () => {
  let page: Awaited<ReturnType<typeof loadPage>>;
  let restore: () => void;
  let owners = 0;
  let owner = "";

  beforeAll(async () => {
    const dom = await installDom();
    restore = dom.restore;
    vi.stubGlobal("fetch", fetchApi);
    page = await loadPage();
  }, 30_000);

  afterAll(() => {
    restore();
  });

  /** The chain as it is read now: `mode` at the head, by the host's clock. */
  const chainIs = (mode: "legacy" | "hold" | "pop") => {
    const head = {
      legacy: HOODI_PROOF_ACTIVATION - 100_000,
      hold: HOODI_PROOF_ACTIVATION - 100,
      pop: HOODI_PROOF_ACTIVATION + 100_000,
    }[mode];
    world.chain = { head, finalized: head - 800 };
    vi.spyOn(Date, "now").mockReturnValue((head + 12) * 1000);
  };
  const inputs = (): ContextInputs => ({
    entry,
    walletChainId: world.wallet.chainId,
    owner: world.wallet.address,
    isConnected: true,
    observation: {
      chainId: HOODI,
      headNumber: 200n,
      headTimestamp: world.chain.head,
      finalizedNumber: 100n,
      finalizedTimestamp: world.chain.finalized,
    },
    chainReadFailed: false,
    hostNow: world.chain.head + 12,
  });
  /** The context the wizard's earlier steps and the page's render saw. */
  const contextNow = () => {
    const result = createRegistrationContext(inputs());
    if (!result.ok) throw new Error(result.reason);
    world.registration.result = result;
    return result.context;
  };
  const wizard = () => world.wizard.state as Wizard;
  const select = (state: Partial<Wizard>) => {
    world.wizard.operatorIds = operatorIds;
    world.wizard.state = {
      shares: [],
      sharesBinding: null,
      sharesImport: null,
      selectedValidatorsCount: 1,
      depositAmount: 10n ** 18n,
      fundingDays: 730,
      effectiveBalance: 32n,
      keysharesFile: { files: [] },
      ...state,
    } satisfies Wizard;
  };
  /** One validator whose shares were made in the browser, with proofs. */
  const generated = () => {
    chainIs("pop");
    const sharesData = proofShares("01");
    select({
      shares: [{ publicKey, operatorIds, sharesData }],
      sharesBinding: {
        context: contextNow(),
        mode: "pop",
        nonce: NONCE,
        publicKey,
        operatorIds,
        sharesData,
      },
    });
  };
  /** Two validators selected from a keyshares file with proofs. */
  const imported = () => {
    chainIs("pop");
    const shares = [publicKey, otherKey].map((key, i) => ({
      publicKey: key,
      operatorIds,
      sharesData: proofShares(`0${i + 1}`),
    }));
    const bytes = new TextEncoder().encode(
      JSON.stringify({ shares: shares.map((payload) => ({ payload })) }),
    );
    select({
      shares,
      selectedValidatorsCount: 2,
      sharesImport: {
        fileDigest: sha256(bytes, "hex"),
        contextKey: contextNow().key,
        deployment: "hoodi",
        owner,
        operatorIds,
        accountNonce: NONCE,
        validators: shares.map((share, index) => ({
          index,
          publicKey: share.publicKey,
          ownerNonce: NONCE + index,
        })),
      },
      keysharesFile: {
        files: [{ arrayBuffer: async () => bytes.buffer as ArrayBuffer }],
      },
    });
    return shares;
  };
  /** Shares without proofs from today's file, before the hold. */
  const today = () => {
    chainIs("legacy");
    contextNow();
    select({
      shares: [{ publicKey, operatorIds, sharesData: legacyShares }],
    });
  };

  beforeEach(() => {
    // each test has its own owner: the page session keeps every attempt
    owners += 1;
    owner = `0x${owners.toString(16).padStart(40, "0")}`;
    world.log.length = 0;
    world.entry = entry;
    world.wallet = {
      address: owner,
      chainId: HOODI,
      isConnected: true,
      saysChain: `0x${HOODI.toString(16)}`,
      saysAccounts: [owner],
    };
    world.check = null;
    world.readChain.mockReset().mockResolvedValue(undefined);
    world.limit.mockReset().mockResolvedValue(3000n);
    world.api.account
      .mockReset()
      .mockResolvedValue({ status: 200, body: { data: { nonce: NONCE } } });
    world.api.registered.mockReset().mockResolvedValue({
      status: 404,
      body: {
        statusCode: 404,
        message: { status: 404, message: "validator not found" },
      },
    });
    world.api.cluster
      .mockReset()
      .mockResolvedValue({ status: 200, body: { cluster: null } });
    world.api.operators.mockReset().mockResolvedValue({
      status: 200,
      body: {
        operators: operatorIds.map((id) => ({
          id,
          validators_count: 5,
          is_deleted: false,
          is_private: false,
        })),
      },
    });
    world.write.mockReset().mockResolvedValue(hash);
    world.todayWrite.mockReset().mockResolvedValue(undefined);
    world.todayBulkWrite.mockReset().mockResolvedValue(undefined);
    world.receipt.mockReset().mockImplementation(never);
    world.block.mockReset().mockResolvedValue({ hash: blockHash });
  });
  afterEach(() => {
    page.cleanup();
    vi.restoreAllMocks();
  });

  const button = () =>
    page.screen.getByRole<HTMLButtonElement>("button", {
      name: /Register Validator|Checking before|Waiting for Wallet/,
    });
  const click = () => page.fireEvent.click(button());
  const shown = () => document.body.textContent ?? "";
  const quiet = async () => {
    for (let i = 0; i < 10; i += 1) {
      await page.act(() => new Promise((resolve) => setTimeout(resolve, 5)));
    }
  };
  const sees = (text: RegExp) =>
    page.waitFor(() => expect(shown()).toMatch(text));
  const NOT_SENT = /Nothing was sent/;
  const SENT = /Your transaction was sent/;

  it("reads everything at the click, asks the wallet where it is, then sends one request to the registry", async () => {
    generated();
    page.open();
    await quiet();
    // nothing is read, and the wallet is not asked, before the click
    expect(world.log).toEqual([]);
    click();
    await sees(SENT);
    const request = world.log.indexOf("wallet request");
    expect(world.log.filter((e) => e === "wallet request")).toHaveLength(1);
    expect(request).toBe(world.log.length - 1);
    const reads = [
      "read account",
      "read registered",
      "read cluster",
      "read operators",
      "read getValidatorsPerOperatorLimit",
    ];
    const asked = world.log.indexOf("wallet eth_chainId");
    for (const read of reads) {
      expect(world.log).toContain(read);
      expect(world.log.indexOf(read)).toBeLessThan(asked);
    }
    expect(world.readChain).toHaveBeenCalled();
    // the wallet names its account once more right before the request
    expect(world.log[request - 1]).toBe("wallet eth_accounts");
    expect(world.log.filter((e) => e === "wallet eth_accounts")).toHaveLength(
      2,
    );
    expect(world.write).toHaveBeenCalledTimes(1);
    expect(world.write.mock.calls[0][0]).toMatchObject({
      address: REGISTRY,
      chainId: HOODI,
      account: getAddress(owner),
      functionName: "registerValidator",
      args: [
        publicKey,
        operatorIds.map(BigInt),
        proofShares("01"),
        {
          validatorCount: 0,
          networkFeeIndex: 0n,
          index: 0n,
          active: true,
          balance: 0n,
        },
      ],
      value: 10n ** 18n,
    });
  });

  it("sends one request for two clicks, and none for a click while the first is with the wallet", async () => {
    generated();
    page.open();
    const account = deferred<Reply>();
    world.api.account.mockReturnValue(account.promise);
    const wallet = deferred<string>();
    world.write.mockReturnValue(wallet.promise);
    // both clicks before the page shows the first one
    const register = button();
    page.act(() => {
      register.click();
      register.click();
    });
    await sees(/Checking your account/);
    expect(button().textContent).toContain("Checking before your wallet opens");
    click();
    await quiet();
    expect(world.api.account).toHaveBeenCalledTimes(1);
    expect(world.write).not.toHaveBeenCalled();
    account.resolve({ status: 200, body: { data: { nonce: NONCE } } });
    await sees(/Waiting for your wallet/);
    click();
    await quiet();
    wallet.resolve(hash);
    await sees(SENT);
    click();
    await quiet();
    expect(world.write).toHaveBeenCalledTimes(1);
    expect(world.api.account).toHaveBeenCalledTimes(1);
  });

  /** Each read of the click that can fail or bring another answer. */
  const REFUSALS: [string, () => void, RegExp][] = [
    [
      "the chain cannot be read",
      () => world.readChain.mockRejectedValue(new Error("rpc")),
      /latest data could not be confirmed/,
    ],
    [
      "the chain is on hold by now",
      () => {
        world.chain.head = Math.floor(Date.now() / 1000);
        world.chain.finalized = HOODI_PROOF_ACTIVATION - 1;
      },
      /registration is paused/,
    ],
    [
      "the account's nonce cannot be read",
      () => world.api.account.mockRejectedValue(new Error("offline")),
      /nonce could not be read/,
    ],
    [
      "the account's nonce moved",
      () =>
        world.api.account.mockResolvedValue({
          status: 200,
          body: { data: { nonce: NONCE + 1 } },
        }),
      /nonce is now 8, but these key shares were made for nonce 7/,
    ],
    [
      "the validator is registered by now",
      () =>
        world.api.registered.mockResolvedValue({
          status: 200,
          body: { publicKey, network: "hoodi" },
        }),
      /already registered/,
    ],
    [
      "the cluster cannot be read",
      () => world.api.cluster.mockResolvedValue({ status: 500, body: {} }),
      /cluster's details could not be read/,
    ],
    [
      "the cluster belongs to another owner",
      () =>
        world.api.cluster.mockResolvedValue({
          status: 200,
          body: { cluster: clusterOf(`0x${"9".repeat(40)}`, 3) },
        }),
      /cluster's details could not be read or do not match/,
    ],
    [
      "the operators cannot be read",
      () => world.api.operators.mockRejectedValue(new Error("offline")),
      /operators' details could not be read/,
    ],
    [
      "the operators' limit cannot be read",
      () => world.limit.mockRejectedValue(new Error("rpc")),
      /operators' details could not be read/,
    ],
    [
      "the operators have no room left",
      () => world.limit.mockResolvedValue(5n),
      /no room for this many validators/,
    ],
    [
      "the wallet says it is on another network",
      () => (world.wallet.saysChain = "0x1"),
      /wallet says it is on another network/,
    ],
    [
      "the wallet does not say which network it is on",
      () => (world.wallet.saysChain = ""),
      /did not say which network/,
    ],
    [
      "the wallet's current account is another one",
      () => (world.wallet.saysAccounts = [`0x${"8".repeat(40)}`]),
      /current account is not the account this registration is for/,
    ],
  ];

  it.each(REFUSALS)(
    "does not ask the wallet to send when %s",
    async (_, change, says) => {
      generated();
      page.open();
      change();
      click();
      await sees(says);
      await quiet();
      expect(world.write).not.toHaveBeenCalled();
      expect(world.log).not.toContain("wallet request");
      expect(shown()).not.toMatch(SENT);
      expect(button().disabled).toBe(false);
    },
  );

  it("reads everything again for a click after a refused one, and then sends once", async () => {
    generated();
    page.open();
    world.api.cluster.mockResolvedValueOnce({ status: 503, body: {} });
    click();
    await sees(/cluster's details could not be read/);
    expect(shown()).toMatch(NOT_SENT);
    expect(world.write).not.toHaveBeenCalled();
    click();
    await sees(SENT);
    expect(world.api.cluster).toHaveBeenCalledTimes(2);
    expect(world.api.account).toHaveBeenCalledTimes(2);
    expect(world.write).toHaveBeenCalledTimes(1);
  });

  it("sends nothing when the selection changes while the click is being checked", async () => {
    generated();
    page.open();
    const cluster = deferred<Reply>();
    world.api.cluster.mockReturnValue(cluster.promise);
    click();
    await sees(/Checking your account/);
    wizard().depositAmount = 2n * 10n ** 18n;
    cluster.resolve({ status: 200, body: { cluster: null } });
    await quiet();
    expect(world.write).not.toHaveBeenCalled();
    expect(world.log).not.toContain("wallet eth_chainId");
    // with the first selection back, the page says why nothing was sent
    wizard().depositAmount = 10n ** 18n;
    page.cleanup();
    page.open();
    await sees(/selection changed while it was being checked/);
    expect(shown()).toMatch(NOT_SENT);
  });

  it("sends nothing when the wallet's account changes while the click is being checked", async () => {
    generated();
    page.open();
    const cluster = deferred<Reply>();
    world.api.cluster.mockReturnValue(cluster.promise);
    click();
    await page.waitFor(() => expect(world.api.cluster).toHaveBeenCalled());
    const first = owner;
    world.wallet.address = `0x${"6".repeat(40)}`;
    cluster.resolve({ status: 200, body: { cluster: null } });
    await quiet();
    expect(world.write).not.toHaveBeenCalled();
    expect(world.log).not.toContain("wallet eth_chainId");
    // back on the first account, the page says why nothing was sent
    world.wallet.address = first;
    page.cleanup();
    page.open();
    await sees(/wallet account or network changed/);
    expect(shown()).toMatch(NOT_SENT);
  });

  it("sends nothing when a check allows a request without the click's cluster read", async () => {
    generated();
    page.open();
    // a check that decides without reading the cluster for a context: the
    // send has no confirmed chain or registry to name
    world.check = vi.fn(async () => ({
      ok: true,
      request: {
        functionName: "registerValidator",
        args: {
          publicKey,
          operatorIds: operatorIds.map(BigInt),
          sharesData: proofShares("01"),
          cluster: clusterOf(owner, 0),
        },
        value: 10n ** 18n,
      },
    }));
    click();
    await sees(NOT_SENT);
    await quiet();
    expect(world.check).toHaveBeenCalledTimes(1);
    expect(world.write).not.toHaveBeenCalled();
    expect(world.log).toEqual([]);
    expect(shown()).not.toMatch(SENT);
  });

  it("sends the request with the cluster the click read, and looks for the count's change in that same cluster", async () => {
    generated();
    page.open();
    world.api.cluster.mockResolvedValue({
      status: 200,
      body: { cluster: clusterOf(owner, 3) },
    });
    const receipt = deferred<object>();
    world.receipt.mockReturnValue(receipt.promise);
    click();
    await sees(SENT);
    expect(world.write.mock.calls[0][0].args[3]).toMatchObject({
      validatorCount: 3,
    });
    expect(world.receipt).toHaveBeenCalledWith(
      expect.objectContaining({ hash }),
    );
    expect(world.api.cluster).toHaveBeenCalledTimes(1);
    world.api.cluster.mockResolvedValue({
      status: 200,
      body: { cluster: clusterOf(owner, 4) },
    });
    receipt.resolve({ status: "success", blockNumber: 150n, blockHash });
    await sees(/success page \{"registration":\d+\}/);
    expect(world.block).toHaveBeenCalledWith({ blockNumber: 150n });
    expect(world.api.cluster).toHaveBeenCalledTimes(2);
    expect(world.write).toHaveBeenCalledTimes(1);
  });

  describe("after a registration of this page session was mined", () => {
    /** Another validator's shares, made in the browser for `nonce`. */
    const generatedNext = (nonce: number) => {
      const sharesData = proofShares("02");
      select({
        shares: [{ publicKey: otherKey, operatorIds, sharesData }],
        sharesBinding: {
          context: contextNow(),
          mode: "pop",
          nonce,
          publicKey: otherKey,
          operatorIds,
          sharesData,
        },
      });
    };
    /** The first validator is registered and its transaction mined. */
    const firstMined = async () => {
      generated();
      page.open();
      world.api.cluster.mockResolvedValue({
        status: 200,
        body: { cluster: clusterOf(owner, 3) },
      });
      const receipt = deferred<object>();
      world.receipt.mockReturnValue(receipt.promise);
      click();
      await sees(SENT);
      // the cluster shows the new validator; the account's nonce does not yet
      world.api.cluster.mockResolvedValue({
        status: 200,
        body: { cluster: clusterOf(owner, 4) },
      });
      receipt.resolve({ status: "success", blockNumber: 150n, blockHash });
      await sees(/success page \{"registration":\d+\}/);
      expect(world.write).toHaveBeenCalledTimes(1);
      page.cleanup();
      world.log.length = 0;
    };
    const NOT_SHOWN_YET =
      /was mined, and the network's data does not show it yet: your account's registration nonce was read as 7, and it is at least 8 by now/;

    it("sends no wallet request for a second registration while the API still reads the old nonce", async () => {
      await firstMined();
      // the indexer is late: the API still answers the nonce the first one used
      generatedNext(NONCE);
      page.open();
      click();
      await sees(NOT_SHOWN_YET);
      await quiet();
      expect(shown()).toMatch(NOT_SENT);
      expect(world.log).toContain("read account");
      expect(world.log).not.toContain("wallet request");
      expect(world.write).toHaveBeenCalledTimes(1);
      expect(button().disabled).toBe(false);
      // the same click again changes nothing while the API is behind
      click();
      await quiet();
      expect(world.write).toHaveBeenCalledTimes(1);

      // the API has caught up: these shares are for a used nonce
      world.api.account.mockResolvedValue({
        status: 200,
        body: { data: { nonce: NONCE + 1 } },
      });
      click();
      await sees(/nonce is now 8, but these key shares were made for nonce 7/);
      await quiet();
      expect(world.write).toHaveBeenCalledTimes(1);
    });

    it("sends a second registration made for the next nonce once the API reads it", async () => {
      await firstMined();
      world.api.account.mockResolvedValue({
        status: 200,
        body: { data: { nonce: NONCE + 1 } },
      });
      generatedNext(NONCE + 1);
      page.open();
      click();
      await sees(SENT);
      expect(world.write).toHaveBeenCalledTimes(2);
      expect(world.write.mock.calls[1][0].args[0]).toBe(otherKey);
    });

    it("does not hold back another owner, whose account the API reads at the same nonce", async () => {
      await firstMined();
      owners += 1;
      owner = `0x${owners.toString(16).padStart(40, "0")}`;
      world.wallet = { ...world.wallet, address: owner, saysAccounts: [owner] };
      world.api.cluster.mockResolvedValue({
        status: 200,
        body: { cluster: null },
      });
      generatedNext(NONCE);
      page.open();
      click();
      await sees(SENT);
      expect(world.write).toHaveBeenCalledTimes(2);
      expect(world.write.mock.calls[1][0].account).toBe(getAddress(owner));
    });
  });

  it("reads the chosen file again at the click and sends one request for all its selected validators", async () => {
    const shares = imported();
    page.open();
    click();
    await sees(SENT);
    expect(world.api.registered).toHaveBeenCalledTimes(2);
    expect(world.write).toHaveBeenCalledTimes(1);
    expect(world.write.mock.calls[0][0]).toMatchObject({
      address: REGISTRY,
      chainId: HOODI,
      account: getAddress(owner),
      functionName: "bulkRegisterValidator",
      args: [
        [publicKey, otherKey],
        operatorIds.map(BigInt),
        shares.map((share) => share.sharesData),
        { validatorCount: 0 },
      ],
    });
  });

  it("sends nothing when the chosen file changed since it was checked", async () => {
    imported();
    wizard().keysharesFile.files = [
      {
        arrayBuffer: async () =>
          new TextEncoder().encode(JSON.stringify({ shares: [] }))
            .buffer as ArrayBuffer,
      },
    ];
    page.open();
    click();
    await sees(/keyshares file could not be read again or has changed/);
    await quiet();
    expect(world.write).not.toHaveBeenCalled();
  });

  describe("before the hold", () => {
    it("reads the chain at the click and sends today's request once for two clicks", async () => {
      today();
      page.open();
      await quiet();
      const before = world.readChain.mock.calls.length;
      const read = deferred<void>();
      world.readChain.mockReturnValue(read.promise);
      const register = button();
      page.act(() => {
        register.click();
        register.click();
      });
      await page.waitFor(() =>
        expect(world.readChain.mock.calls.length).toBeGreaterThan(before),
      );
      await quiet();
      expect(world.todayWrite).not.toHaveBeenCalled();
      read.resolve();
      await page.waitFor(() =>
        expect(world.todayWrite).toHaveBeenCalledTimes(1),
      );
      await quiet();
      expect(world.todayWrite).toHaveBeenCalledTimes(1);
      expect(world.todayWrite.mock.calls[0][0]).toMatchObject({
        functionName: "registerValidator",
        args: {
          publicKey,
          operatorIds: operatorIds.map(BigInt),
          sharesData: legacyShares,
        },
        value: 10n ** 18n,
      });
      // today's request goes through today's hook: no account or cluster read
      expect(world.log).toEqual(["wallet request"]);
      expect(world.write).not.toHaveBeenCalled();
    });

    it.each<[string, () => void, RegExp]>([
      [
        "the hold started since the page opened",
        () => chainIs("hold"),
        /registration is paused/,
      ],
      [
        "the chain cannot be read",
        () => world.readChain.mockRejectedValue(new Error("rpc")),
        /latest data could not be confirmed/,
      ],
    ])("sends nothing when %s", async (_, change, says) => {
      today();
      page.open();
      change();
      click();
      await sees(says);
      await quiet();
      expect(world.todayWrite).not.toHaveBeenCalled();
      expect(world.todayBulkWrite).not.toHaveBeenCalled();
      expect(world.log).not.toContain("wallet request");
    });
  });

  describe("on mainnet, where the page sends the shares as they are", () => {
    const MAINNET = 1;
    const onMainnet = () => {
      world.entry = { ...entry, networkId: MAINNET, apiNetwork: "mainnet" };
      world.wallet.chainId = MAINNET;
      world.wallet.saysChain = "0x1";
    };

    it("sends shares without proofs from today's file", async () => {
      onMainnet();
      select({
        shares: [{ publicKey, operatorIds, sharesData: legacyShares }],
      });
      page.open();
      click();
      await page.waitFor(() =>
        expect(world.todayWrite).toHaveBeenCalledTimes(1),
      );
      expect(world.todayWrite.mock.calls[0][0]).toMatchObject({
        args: { publicKey, sharesData: legacyShares },
      });
    });

    it("sends nothing with no shares left, as after Back to the upload page and Forward", async () => {
      onMainnet();
      select({ shares: [], selectedValidatorsCount: 0, depositAmount: 0n });
      page.open();
      click();
      await sees(/No key shares are selected/);
      await quiet();
      expect(world.todayWrite).not.toHaveBeenCalled();
      expect(world.todayBulkWrite).not.toHaveBeenCalled();
      expect(world.log).not.toContain("wallet request");
    });

    it.each<[string, () => Wizard["shares"], number]>([
      [
        "one validator",
        () => [{ publicKey, operatorIds, sharesData: proofShares("01") }],
        1,
      ],
      [
        "two validators, one of them",
        () => [
          { publicKey, operatorIds, sharesData: legacyShares },
          { publicKey: otherKey, operatorIds, sharesData: proofShares("02") },
        ],
        2,
      ],
    ])(
      "sends nothing for shares with proofs that lost their binding (%s): what Back, then Forward, and a switch from Hoodi leave of an import",
      async (_, shares, count) => {
        onMainnet();
        select({ shares: shares(), selectedValidatorsCount: count });
        page.open();
        click();
        await sees(/no longer tied to the keyshares file/);
        await quiet();
        expect(world.todayWrite).not.toHaveBeenCalled();
        expect(world.todayBulkWrite).not.toHaveBeenCalled();
        expect(world.write).not.toHaveBeenCalled();
        expect(world.log).not.toContain("wallet request");
      },
    );
  });
});
