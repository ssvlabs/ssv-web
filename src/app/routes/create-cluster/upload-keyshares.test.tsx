/**
 * The keyshares upload page on Hoodi in proof mode: what the real page asks
 * of the API and of the account read for a chosen file, when it offers Next,
 * and what Next hands on. The registration context, the account read, the
 * operators' capacity, the wizard's store, the API (`fetch`) and the router
 * are stand-ins; the page, its handlers, the file uploader, the selection
 * table and the import rules (`src/lib/registration`) with the released SDK's
 * checks are the real ones.
 *
 * The files are written by the released SDK's own writer for disposable
 * operators and keys, as in `src/lib/registration/import.test.ts`.
 */
import { createHash, generateKeyPairSync } from "node:crypto";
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
import {
  createShares as releaseCreateShares,
  KeyShares as ReleaseKeyShares,
} from "ssv-sdk-hoodi/keys";
import { installDom } from "@/test/dom";
import type {
  ContextResult,
  RegistrationContext,
} from "@/lib/registration/context";
import type { AccountState } from "@/lib/registration/context-session";
import type { Capacity } from "@/lib/registration/selection";
import type * as SdkExports from "@/lib/registration/sdk";

const HOODI_CHAIN_ID = 560048;
/**
 * Production Hoodi, whichever networks the build is configured with
 * (`VITE_SSV_NETWORKS`): the files below are made for its registry, and the
 * page rightly refuses them on any other deployment.
 */
const PROD_HOODI = {
  networkId: HOODI_CHAIN_ID,
  apiVersion: "v4",
  apiNetwork: "hoodi",
  api: "https://api.hoodi.ssv.network/api",
  explorerUrl: "https://explorer.hoodi.ssv.network/",
  insufficientBalanceUrl: "https://faucet.ssv.network",
  googleTagSecret: "",
  tokenAddress: "0x9F5d4Ec84fC4785788aB44F9de973cF34F7A038e",
  setterContractAddress: "0x80b1D93D1b27d0C2f6Bf11F8A29337537De575d2",
  getterContractAddress: "0x1CF2b0faf2137CeEfC308D79b0f5ed5EF8025D64",
};
const OWNER_A = "0x1111111111111111111111111111111111111111";
const OWNER_B = "0x2222222222222222222222222222222222222222";
const OPERATOR_IDS = [11, 25, 37, 42];
/** The account's registration nonce the files continue. */
const NONCE = 7;

type Registration = {
  result: ContextResult;
  account: AccountState;
  ready: {
    context: RegistrationContext;
    nonce: number;
    exists: boolean;
  } | null;
  requestAccount: () => Promise<void>;
};
type World = { registration: Registration; capacity: Capacity };
type Wizard = {
  keysharesFile: { files: File[] | null };
  shares: unknown;
  sharesImport: unknown;
  sharesBinding: unknown;
  selectedValidatorsCount: number;
};

/** What the stand-ins answer, and what the page asked of them. */
const world = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const store = {
    now: null as unknown,
    get: () => store.now,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    set: (next: unknown) => {
      store.now = next;
      listeners.forEach((listener) => listener());
    },
  };
  return {
    store,
    owner: "",
    operatorIds: [] as number[],
    wizard: null as unknown,
    requestAccount: vi.fn(async () => undefined),
    capacityAsked: vi.fn(),
    capacityRetry: vi.fn(),
    /** The proof SDK's chunk does not load. */
    sdkFails: false,
    navigate: vi.fn(),
    fetch: vi.fn(),
  };
});

vi.mock("@/hooks/use-registration-context", async () => {
  const { useSyncExternalStore } = await import("react");
  const { store } = world;
  return {
    useRegistrationContext: () =>
      (useSyncExternalStore(store.subscribe, store.get) as World).registration,
  };
});
vi.mock("@/lib/registration/sdk", async (original) => {
  const real = await original<typeof SdkExports>();
  return {
    ...real,
    validateProofShares: (
      ...args: Parameters<typeof real.validateProofShares>
    ) =>
      world.sdkFails
        ? Promise.reject(
            new TypeError("Failed to fetch dynamically imported module"),
          )
        : real.validateProofShares(...args),
  };
});
vi.mock("@/hooks/keyshares/use-operators-usability", async () => {
  const { useSyncExternalStore } = await import("react");
  const { store, capacityAsked, capacityRetry } = world;
  return {
    useOperatorsUsability: () => ({ data: undefined }),
    // like the real one, it has no answer for a file that is not imported
    useImportCapacity: (input: { enabled: boolean }) => {
      capacityAsked(input);
      const { capacity } = useSyncExternalStore(
        store.subscribe,
        store.get,
      ) as World;
      return {
        ...(input.enabled ? capacity : { status: "loading" }),
        retry: capacityRetry,
      };
    },
  };
});
vi.mock("@/guard/register-validator-guard", async () => {
  const { proxy, useSnapshot } = await import("valtio");
  const { createFileSetter } = await import("@/lib/utils/valtio");
  const state = proxy({
    clusterSize: 4,
    keysharesFile: createFileSetter(),
    shares: [] as unknown,
    sharesImport: null as unknown,
    sharesBinding: null as unknown,
    selectedValidatorsCount: 0,
  });
  world.wizard = state;
  const useRegisterValidatorContext = Object.assign(() => useSnapshot(state), {
    state,
  });
  return {
    useRegisterValidatorContext,
    useSelectedOperatorIds: () => world.operatorIds,
  };
});
vi.mock("@/hooks/use-ssv-network-details", () => {
  const entry = { networkId: 560048 };
  return {
    useSSVNetworkDetails: () => entry,
    getSSVNetworkDetails: () => entry,
  };
});
vi.mock("@/hooks/account/use-account", () => ({
  useAccount: () => ({ address: world.owner }),
}));
vi.mock("react-router-dom", async (original) => ({
  ...(await original<object>()),
  useNavigate: () => world.navigate,
}));
// today's upload, which this page does not show in proof mode
vi.mock("@/hooks/cluster/use-cluster", () => ({
  useCluster: () => ({ data: undefined, isLoading: false }),
}));
vi.mock("@/hooks/keyshares/use-keyshares-validation", () => ({
  useKeysharesValidation: () => ({ data: undefined }),
}));
vi.mock("@/hooks/keyshares/use-keyshares-validators-state-validation", () => ({
  useKeysharesValidatorsList: () => ({ query: { data: undefined } }),
}));
vi.mock("@/components/keyshares/keyshares-error-alert", () => ({
  KeysharesErrorAlert: () => null,
}));
vi.mock("@/components/operator/operator-avatar", () => ({
  OperatorAvatar: () => null,
}));
vi.mock("@/components/ui/container", () => ({
  Container: ({ children }: { children: unknown }) => children,
}));
vi.mock("@/components/ui/navigate-back-btn", () => ({
  NavigateBackBtn: () => null,
}));

// ---------------------------------------------------------------------------
// Keyshares files from the released writer
// ---------------------------------------------------------------------------

/** Registered operator keys are base64 of a PKCS#1 PEM. */
const OPERATORS = OPERATOR_IDS.map((id) => ({
  id,
  operatorKey: Buffer.from(
    generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "pkcs1", format: "pem" },
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
    }).publicKey,
  ).toString("base64"),
}));

/** A disposable validator secret below the group order. */
const validatorSecret = (label: string) => {
  const secret = createHash("sha256").update(`upload-page:${label}`).digest();
  secret[0] &= 0x3f;
  return `0x${secret.toString("hex")}`;
};

type FileItem = {
  data: Record<string, unknown>;
  payload: { publicKey: string; operatorIds: number[]; sharesData: string };
};

/** One item from the released SDK's creation and writer. */
const releaseItem = async (
  label: string,
  network: "hoodi" | "hoodi-stage",
  nonce: number,
  owner = OWNER_A,
): Promise<FileItem> => {
  const item = await releaseCreateShares({
    validatorSecretKey: validatorSecret(label),
    operators: OPERATORS,
    ownerAddress: owner,
    nonce,
    network,
  });
  const file = JSON.parse(new ReleaseKeyShares([item]).toJson()) as {
    shares: FileItem[];
  };
  return file.shares[0];
};

const SIGNATURE_BYTES = 96;
const LEGACY_SHARE_BYTES = 48 + 256;

/** The same item without its proofs: the legacy layout. */
const withoutProofs = (item: FileItem): FileItem => {
  const copy = structuredClone(item);
  const length =
    SIGNATURE_BYTES + LEGACY_SHARE_BYTES * item.payload.operatorIds.length;
  copy.payload.sharesData = item.payload.sharesData.slice(0, 2 + 2 * length);
  delete copy.data.chainId;
  delete copy.data.contractAddress;
  return copy;
};

const bytesOf = (shares: FileItem[], version = "v2.0.0") =>
  new TextEncoder().encode(
    JSON.stringify(
      { version, createdAt: "2026-12-16T00:00:00.000Z", shares },
      null,
      2,
    ),
  );

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

const loadPage = async () => {
  vi.resetModules();
  const { createElement, StrictMode } = await import("react");
  const testing = await import("@testing-library/react");
  const { createRegistrationContext, HOODI_PROOF_ACTIVATION } = await import(
    "@/lib/registration/context"
  );
  const { UploadKeyshares } = await import("./upload-keyshares");
  /** The Hoodi context in proof mode for an owner, as the session builds it. */
  const contextFor = (owner: string) => {
    const head = HOODI_PROOF_ACTIVATION + 900;
    const result = createRegistrationContext({
      entry: PROD_HOODI as never,
      walletChainId: HOODI_CHAIN_ID,
      owner,
      isConnected: true,
      observation: {
        chainId: HOODI_CHAIN_ID,
        headNumber: 1_000_000n,
        headTimestamp: head,
        finalizedNumber: 999_925n,
        finalizedTimestamp: HOODI_PROOF_ACTIVATION,
      },
      chainReadFailed: false,
      hostNow: head + 5,
    });
    if (!result.ok || result.context.mode !== "pop")
      throw new Error("no proof mode context for the test");
    return result.context;
  };
  return {
    ...testing,
    contextFor,
    open: () =>
      testing.render(
        createElement(StrictMode, null, createElement(UploadKeyshares)),
      ),
  };
};

describe("uploading a keyshares file with proofs", () => {
  let page: Awaited<ReturnType<typeof loadPage>>;
  let restore: () => void;
  let context: RegistrationContext;
  /** Three validators for owner A on Hoodi, nonces 7, 8 and 9. */
  let items: FileItem[];
  let good: Uint8Array;
  /** Files the rules refuse, by what is wrong with them. */
  let refused: Record<"owner" | "deployment" | "legacy", Uint8Array>;
  const wizard = () => world.wizard as Wizard;

  beforeAll(async () => {
    items = await Promise.all(
      [0, 1, 2].map((i) => releaseItem(`good-${i}`, "hoodi", NONCE + i)),
    );
    good = bytesOf(items);
    refused = {
      owner: bytesOf([await releaseItem("other", "hoodi", NONCE, OWNER_B)]),
      deployment: bytesOf([await releaseItem("stage", "hoodi-stage", NONCE)]),
      legacy: bytesOf([withoutProofs(items[0])], "v1.1.0"),
    };
    const dom = await installDom();
    restore = dom.restore;
    vi.stubGlobal("fetch", (url: string, init: unknown) =>
      world.fetch(url, init),
    );
    page = await loadPage();
    context = page.contextFor(OWNER_A);
  }, 60_000);

  afterAll(() => {
    restore();
  });

  // ---- what the stand-ins answer ----

  const reply = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status });
  const operatorsReply = () =>
    reply(200, {
      operators: OPERATORS.map((o) => ({
        id: o.id,
        public_key: o.operatorKey,
        is_deleted: false,
        validators_count: 0,
        is_private: false,
      })),
    });
  /** The API's answers for a validator it has, and for one it does not. */
  const lookupReply = (url: string, registered: readonly string[] = []) => {
    const publicKey = url.split("/").pop()!;
    return registered.includes(publicKey)
      ? reply(200, { publicKey, network: "hoodi" })
      : reply(404, {
          statusCode: 404,
          message: { status: 404, message: "validator not found" },
        });
  };
  const isOperatorsRead = (url: string) => url.includes("/operators?");
  /** An API where the given validators are registered and the rest are not. */
  const apiWith = (registered: readonly string[] = []) =>
    world.fetch.mockImplementation(async (url: string) =>
      isOperatorsRead(url) ? operatorsReply() : lookupReply(url, registered),
    );

  const account = (
    nonce: number | null,
    of: RegistrationContext = context,
  ): Registration => ({
    result: { ok: true, context: of },
    account:
      nonce === null
        ? { status: "idle" }
        : { status: "ready", contextKey: of.key, nonce, exists: true },
    ready: nonce === null ? null : { context: of, nonce, exists: true },
    requestAccount: world.requestAccount,
  });
  const blocked = (reason: string): Registration => ({
    result: { ok: false, reason } as ContextResult,
    account: { status: "idle" },
    ready: null,
    requestAccount: world.requestAccount,
  });
  const room: Capacity = {
    status: "ok",
    maxAddable: 500,
    permissioned: false,
    deleted: false,
    exceeded: false,
  };
  const set = (change: Partial<World>) =>
    page.act(async () =>
      world.store.set({ ...(world.store.get() as World), ...change }),
    );

  beforeEach(() => {
    world.owner = OWNER_A;
    world.operatorIds = [];
    world.store.now = { registration: account(NONCE), capacity: room };
    world.requestAccount.mockClear();
    world.capacityAsked.mockClear();
    world.capacityRetry.mockClear();
    world.sdkFails = false;
    world.navigate.mockReset();
    world.fetch.mockReset();
    apiWith();
    const state = wizard();
    state.keysharesFile.files = null;
    state.shares = [];
    state.sharesImport = null;
    state.sharesBinding = "of an earlier step";
    state.selectedValidatorsCount = 0;
  });
  afterEach(() => page.cleanup());

  // ---- what the owner does and sees ----

  const button = (name: RegExp) =>
    page.screen.queryByRole<HTMLButtonElement>("button", { name });
  const click = (name: RegExp) => page.fireEvent.click(button(name)!);
  const shown = () => document.body.textContent ?? "";
  const eventually = (check: () => void) =>
    page.waitFor(check, { timeout: 15_000 });
  const quiet = async () => {
    for (let i = 0; i < 10; i += 1) {
      await page.act(() => new Promise((resolve) => setTimeout(resolve, 5)));
    }
  };
  /** Each row of the table: the validator's key and whether it is selected. */
  const rows = () =>
    [...document.querySelectorAll("[data-public-key]")].map((row) => [
      row.getAttribute("data-public-key"),
      row.getAttribute("data-selected") === "true",
    ]);
  const keyOf = (item: FileItem) => item.payload.publicKey.toLowerCase();
  /** The addresses the page read from the API, in order. */
  const asked = () => world.fetch.mock.calls.map(([url]) => String(url));
  const operatorsRead = () =>
    `${context.apiBase}/operators?id=11%2C25%2C37%2C42&perPage=4`;
  const lookupOf = (item: FileItem) =>
    `${context.apiBase}/validators/isRegisteredValidator/${keyOf(item)}`;

  /**
   * Drops a file on the page's uploader. `reads` counts how often the page
   * read its bytes; `next`, when set, answers the following reads.
   */
  const choose = (bytes: Uint8Array) => {
    const file = new File([bytes as BlobPart], "keyshares.json", {
      type: "application/json",
    });
    const disk = {
      reads: 0,
      next: null as (() => Promise<Uint8Array>) | null,
    };
    Object.defineProperty(file, "arrayBuffer", {
      value: async () => {
        disk.reads += 1;
        const now = disk.next ? await disk.next() : bytes;
        return now.slice().buffer;
      },
    });
    const dropzone = page.screen.getByTestId("json-file-uploader-dropzone");
    page.fireEvent.drop(dropzone.firstElementChild!, {
      dataTransfer: { files: [file], types: ["Files"] },
    });
    return disk;
  };
  const nextOffered = () =>
    eventually(() =>
      expect(button(/^Next$/)).toHaveProperty("disabled", false),
    );
  /** What the wizard holds for the following steps. */
  const handedOn = () => {
    const { shares, sharesImport, selectedValidatorsCount } = wizard();
    return JSON.parse(
      JSON.stringify({ shares, sharesImport, selectedValidatorsCount }),
    ) as Record<string, unknown>;
  };
  const nothingHandedOn = () => {
    expect(world.navigate).not.toHaveBeenCalled();
    expect(handedOn()).toEqual({
      shares: [],
      sharesImport: null,
      selectedValidatorsCount: 0,
    });
  };
  const payloadOf = (item: FileItem) => ({
    publicKey: keyOf(item),
    operatorIds: OPERATOR_IDS,
    sharesData: item.payload.sharesData,
  });

  it("reads the operators, then each validator, and offers Next only once the nonce and the capacity are in too", async () => {
    world.store.now = {
      registration: account(null),
      capacity: { status: "loading" },
    };
    const operators = deferred<void>();
    const lookups = deferred<void>();
    world.fetch.mockImplementation(async (url: string) => {
      if (isOperatorsRead(url)) {
        await operators.promise;
        return operatorsReply();
      }
      await lookups.promise;
      return lookupReply(url);
    });
    page.open();
    // the nonce is asked for as soon as the context takes proofs
    await eventually(() => expect(world.requestAccount).toHaveBeenCalled());
    expect(world.fetch).not.toHaveBeenCalled();

    choose(good);
    await eventually(() => expect(asked()).toEqual([operatorsRead()]));
    await quiet();
    expect(asked()).toEqual([operatorsRead()]);
    expect(shown()).toContain("Validating keyshares...");
    expect(button(/^Next$/)).toBeNull();

    operators.resolve();
    await eventually(() =>
      expect(asked()).toEqual([operatorsRead(), ...items.map(lookupOf)]),
    );
    await quiet();
    expect(button(/^Next$/)).toBeNull();

    lookups.resolve();
    await eventually(() =>
      expect(shown()).toContain("Reading the account's registration nonce"),
    );
    expect(button(/^Next$/)).toHaveProperty("disabled", true);
    // the capacity is read for the file's operators and the connected account
    expect(world.capacityAsked).toHaveBeenLastCalledWith({
      account: OWNER_A,
      operatorIds: OPERATOR_IDS,
      enabled: true,
    });

    await set({ registration: account(NONCE) });
    expect(shown()).toContain("Reading the operators' capacity");
    expect(rows()).toEqual(items.map((item) => [keyOf(item), false]));
    expect(button(/^Next$/)).toHaveProperty("disabled", true);

    await set({ capacity: room });
    expect(rows()).toEqual(items.map((item) => [keyOf(item), true]));
    expect(button(/^Next$/)).toHaveProperty("disabled", false);
    // nothing was read twice, and nothing is handed on before Next
    expect(asked()).toHaveLength(1 + items.length);
    nothingHandedOn();
  });

  it("hands on exactly the validators shown as selected, and moves on once", async () => {
    page.open();
    const disk = choose(good);
    await nextOffered();
    click(/^-$/);
    expect(rows()).toEqual([
      [keyOf(items[0]), true],
      [keyOf(items[1]), true],
      [keyOf(items[2]), false],
    ]);

    click(/^Next$/);
    click(/^Next$/);
    await eventually(() => expect(world.navigate).toHaveBeenCalled());
    await quiet();
    expect(world.navigate.mock.calls).toEqual([["../effective-balance"]]);
    expect(handedOn()).toEqual({
      shares: [payloadOf(items[0]), payloadOf(items[1])],
      sharesImport: {
        fileDigest: `0x${createHash("sha256").update(good).digest("hex")}`,
        contextKey: context.key,
        deployment: "hoodi",
        owner: OWNER_A,
        operatorIds: OPERATOR_IDS,
        accountNonce: NONCE,
        validators: [0, 1].map((index) => ({
          index,
          publicKey: keyOf(items[index]),
          ownerNonce: NONCE + index,
        })),
      },
      selectedValidatorsCount: 2,
    });
    expect(wizard().sharesBinding).toBeNull();
    // the file was read when it was chosen and again at the click
    expect(disk.reads).toBe(2);
  });

  it.each<[string, () => Uint8Array, RegExp, () => void]>([
    [
      "made for another owner",
      () => refused.owner,
      /made for another owner address/,
      () => undefined,
    ],
    [
      "bound to another contract",
      () => refused.deployment,
      /made for another deployment/,
      () => undefined,
    ],
    [
      "without proofs",
      () => refused.legacy,
      /has no proofs, which this network now requires/,
      () => undefined,
    ],
    [
      "made for other operators than the ones chosen",
      () => good,
      /made for other operators than the ones of this cluster/,
      () => (world.operatorIds = [42, 37, 25, 12]),
    ],
  ])(
    "refuses a file %s, says why and reads nothing from the API",
    async (_, bytes, why, setUp) => {
      setUp();
      page.open();
      choose(bytes());
      await eventually(() => expect(shown()).toMatch(why));
      await quiet();
      expect(world.fetch).not.toHaveBeenCalled();
      expect(button(/^Next$/)).toBeNull();
      expect(rows()).toEqual([]);
      nothingHandedOn();
    },
  );

  it("selects nothing when a validator's lookup fails, and checks the file again on Retry", async () => {
    world.fetch.mockImplementation(async (url: string) =>
      isOperatorsRead(url) ? operatorsReply() : reply(503, {}),
    );
    page.open();
    choose(good);
    await eventually(() =>
      expect(shown()).toContain("could not be checked, so none are selected"),
    );
    await quiet();
    expect(button(/^Next$/)).toBeNull();
    expect(rows()).toEqual([]);
    nothingHandedOn();

    const before = asked().length;
    apiWith();
    click(/^Retry$/);
    await nextOffered();
    expect(asked().slice(before)).toEqual([
      operatorsRead(),
      ...items.map(lookupOf),
    ]);
    expect(rows()).toEqual(items.map((item) => [keyOf(item), true]));
  });

  it("ends the check with a Retry when the proof SDK does not load, and checks the file again on Retry", async () => {
    world.sdkFails = true;
    page.open();
    choose(good);
    await eventually(() =>
      expect(shown()).toContain(
        "could not be checked, because a part of this app did not load",
      ),
    );
    await quiet();
    expect(shown()).not.toContain("Validating keyshares...");
    expect(button(/^Next$/)).toBeNull();
    expect(rows()).toEqual([]);
    expect(world.fetch).not.toHaveBeenCalled();
    nothingHandedOn();

    world.sdkFails = false;
    click(/^Retry$/);
    await nextOffered();
    expect(rows()).toEqual(items.map((item) => [keyOf(item), true]));
  });

  it("offers a Retry that reads the operators' capacity again when it could not be read", async () => {
    world.store.now = {
      registration: account(NONCE),
      capacity: { status: "failed" },
    };
    page.open();
    choose(good);
    await eventually(() =>
      expect(shown()).toContain(
        "The operators' remaining capacity could not be read",
      ),
    );
    expect(button(/^Next$/)).toHaveProperty("disabled", true);
    expect(world.capacityRetry).not.toHaveBeenCalled();
    click(/^Retry$/);
    expect(world.capacityRetry).toHaveBeenCalledTimes(1);
    // nothing is selected until the read is in
    expect(rows()).toEqual(items.map((item) => [keyOf(item), false]));
    await set({ capacity: room });
    expect(button(/^Retry$/)).toBeNull();
    expect(rows()).toEqual(items.map((item) => [keyOf(item), true]));
    expect(button(/^Next$/)).toHaveProperty("disabled", false);
  });

  it("skips a validator that is already registered and hands on only the others", async () => {
    apiWith([keyOf(items[0])]);
    world.store.now = { registration: account(NONCE + 1), capacity: room };
    page.open();
    choose(good);
    await nextOffered();
    expect(rows()).toEqual([
      [keyOf(items[0]), false],
      [keyOf(items[1]), true],
      [keyOf(items[2]), true],
    ]);
    expect(shown()).toContain("Registered");

    click(/^Next$/);
    await eventually(() => expect(world.navigate).toHaveBeenCalledTimes(1));
    expect(handedOn().shares).toEqual([
      payloadOf(items[1]),
      payloadOf(items[2]),
    ]);
  });

  it("offers nothing when every validator of the file is already registered", async () => {
    apiWith(items.map(keyOf));
    world.store.now = { registration: account(NONCE + 3), capacity: room };
    page.open();
    choose(good);
    await eventually(() =>
      expect(shown()).toContain(
        `No validator in this file continues your account's registration nonce ${NONCE + 3}`,
      ),
    );
    expect(rows()).toEqual(items.map((item) => [keyOf(item), false]));
    expect(button(/^Next$/)).toHaveProperty("disabled", true);
    click(/^Next$/);
    await quiet();
    nothingHandedOn();
  });

  it.each([
    ["the wallet disconnects", "disconnected", /Connect your wallet/],
    ["the wallet is on another chain", "wrong-chain", /Switch your wallet/],
    ["the chain data is missing", "no-chain-data", /Reading the network's/],
  ])(
    "stops a running import when %s, and checks the file again once the context is back",
    async (_, reason, notice) => {
      const operators = deferred<void>();
      world.fetch.mockImplementationOnce(async () => {
        await operators.promise;
        return operatorsReply();
      });
      page.open();
      choose(good);
      await eventually(() => expect(asked()).toEqual([operatorsRead()]));

      await set({ registration: blocked(reason) });
      expect(shown()).toMatch(notice);
      expect(button(/^Next$/)).toBeNull();
      // the answer of the run that was cut short starts no lookup
      operators.resolve();
      await quiet();
      expect(asked()).toEqual([operatorsRead()]);
      expect(button(/^Next$/)).toBeNull();
      expect(rows()).toEqual([]);
      nothingHandedOn();

      await set({ registration: account(NONCE) });
      await nextOffered();
      expect(asked()).toEqual([
        operatorsRead(),
        operatorsRead(),
        ...items.map(lookupOf),
      ]);
      expect(rows()).toEqual(items.map((item) => [keyOf(item), true]));
    },
  );

  it("checks the file for the new owner when the account changes while an import is running", async () => {
    const operators = deferred<void>();
    world.fetch.mockImplementationOnce(async () => {
      await operators.promise;
      return operatorsReply();
    });
    page.open();
    choose(good);
    await eventually(() => expect(asked()).toEqual([operatorsRead()]));

    world.owner = OWNER_B;
    await set({ registration: account(NONCE, page.contextFor(OWNER_B)) });
    await eventually(() =>
      expect(shown()).toMatch(/made for another owner address/),
    );
    operators.resolve();
    await quiet();
    // the first owner's run reads nothing more, and its result is not shown
    expect(asked()).toEqual([operatorsRead()]);
    expect(shown()).toMatch(/made for another owner address/);
    expect(button(/^Next$/)).toBeNull();
    expect(rows()).toEqual([]);
    nothingHandedOn();
  });

  it("does not move on when the file's bytes changed since they were checked", async () => {
    page.open();
    const disk = choose(good);
    await nextOffered();
    disk.next = async () => refused.owner;
    click(/^Next$/);
    await eventually(() =>
      expect(shown()).toContain(
        "The keyshares file changed since it was checked.",
      ),
    );
    await quiet();
    expect(disk.reads).toBe(2);
    nothingHandedOn();
  });

  it("no longer says the file changed once the owner removes it and chooses the file again", async () => {
    page.open();
    const disk = choose(good);
    await nextOffered();
    disk.next = async () => refused.owner;
    click(/^Next$/);
    await eventually(() =>
      expect(shown()).toContain(
        "The keyshares file changed since it was checked.",
      ),
    );
    page.fireEvent.click(
      page.screen.getByTestId("json-file-uploader-remove-btn"),
    );
    await eventually(() => expect(rows()).toEqual([]));
    choose(good);
    await nextOffered();
    expect(shown()).not.toContain("The keyshares file changed");
    expect(rows()).toEqual(items.map((item) => [keyOf(item), true]));
    click(/^Next$/);
    await eventually(() => expect(world.navigate).toHaveBeenCalledTimes(1));
  });

  it("does not move on when the account's nonce changes while Next is checking", async () => {
    page.open();
    const disk = choose(good);
    await nextOffered();
    const read = deferred<Uint8Array>();
    disk.next = () => read.promise;
    click(/^Next$/);
    await eventually(() => expect(disk.reads).toBe(2));
    // a second click while the first is checking does nothing
    expect(button(/^Next$/)).toHaveProperty("disabled", true);
    click(/^Next$/);

    await set({ registration: account(NONCE + 1) });
    read.resolve(good);
    await eventually(() =>
      expect(shown()).toContain("The selection changed before Next."),
    );
    await quiet();
    expect(disk.reads).toBe(2);
    nothingHandedOn();
    // what is shown now can be handed on with a new click
    expect(rows()).toEqual([
      [keyOf(items[0]), false],
      [keyOf(items[1]), true],
      [keyOf(items[2]), true],
    ]);
    disk.next = null;
    click(/^Next$/);
    await eventually(() => expect(world.navigate).toHaveBeenCalledTimes(1));
    expect(handedOn().shares).toEqual([
      payloadOf(items[1]),
      payloadOf(items[2]),
    ]);
  });
});
