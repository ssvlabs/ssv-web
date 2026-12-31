/**
 * The online key generation page on Hoodi in proof mode: which keystore and
 * which registration the real page makes shares for, and what it hands on.
 * The registration context, the wallet, the operators, the keystore's
 * validation, the wizard's store and the router are stand-ins, and the
 * keystore reader is the real one behind a gate; the page, its form, the
 * file uploader, the generation hook and the generation rules
 * (`src/lib/registration`) with the released SDK are the real ones.
 *
 * The keystores are disposable EIP-2335 files, as in
 * `src/lib/registration/generation.test.ts`.
 */
import {
  createCipheriv,
  createHash,
  generateKeyPairSync,
  scryptSync,
} from "node:crypto";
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
import { SSVKeys } from "@ssv-labs/ssv-sdk/keys";
import type { Hex } from "viem";
import { installDom } from "@/test/dom";
import type {
  ContextResult,
  RegistrationContext,
} from "@/lib/registration/context";
import type { AccountState } from "@/lib/registration/context-session";
import type { SharePayload } from "@/lib/registration/generate";
import type * as ExtractExports from "@/hooks/use-extract-keystore-data";

const HOODI_CHAIN_ID = 560048;
const OWNER_A = "0x1111111111111111111111111111111111111111";
const OWNER_B = "0x2222222222222222222222222222222222222222";
const OPERATOR_IDS = [11, 25, 37, 42];
const NONCE = 7;
const PASSWORD = "disposable-page-password";
/** Production Hoodi, whichever networks the build is configured with. */
const PROD_HOODI = {
  networkId: HOODI_CHAIN_ID,
  apiVersion: "v4",
  apiNetwork: "hoodi",
  api: "https://api.ssv.network/api",
  explorerUrl: "https://explorer.hoodi.ssv.network/",
  insufficientBalanceUrl: "https://faucet.ssv.network",
  googleTagSecret: "",
  tokenAddress: "0x9F5d4Ec84fC4785788aB44F9de973cF34F7A038e",
  setterContractAddress: "0x80b1D93D1b27d0C2f6Bf11F8A29337537De575d2",
  getterContractAddress: "0x1CF2b0faf2137CeEfC308D79b0f5ed5EF8025D64",
};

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
type Wizard = {
  keystoresFile: { files: File[] | null };
  shares: SharePayload<Hex>[];
  sharesBinding: { context: { key: string }; nonce: number } | null;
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
    /** The connected wallet, as wagmi reports it. */
    wallet: {} as { address?: string; chainId?: number },
    operators: [] as unknown[],
    wizard: null as unknown,
    requestAccount: vi.fn(async () => undefined),
    navigate: vi.fn(),
    /** Each keystore opened, and a gate the reader waits behind when set. */
    opened: [] as string[],
    gate: null as Promise<void> | null,
  };
});

vi.mock("@/hooks/use-registration-context", async () => {
  const { useSyncExternalStore } = await import("react");
  const { store } = world;
  return {
    useRegistrationContext: () =>
      useSyncExternalStore(store.subscribe, store.get) as Registration,
  };
});
vi.mock("wagmi", async (original) => ({
  ...(await original<object>()),
  useAccount: () => world.wallet,
}));
vi.mock("@/hooks/account/use-account", () => ({
  useAccount: () => world.wallet,
}));
vi.mock("@/hooks/use-extract-keystore-data", async (original) => {
  const real = await original<typeof ExtractExports>();
  return {
    ...real,
    extractKeys: async (
      input: Parameters<typeof real.extractKeys>[0],
    ): ReturnType<typeof real.extractKeys> => {
      world.opened.push(input.file.name);
      const keys = await real.extractKeys(input);
      await world.gate;
      return keys;
    },
  };
});
vi.mock("@/hooks/use-keystores-validation", () => ({
  useKeystoreValidation: (file: File | null) => ({
    status: file ? "validator-not-registered" : "no-file",
    isError: false,
    isLoading: false,
  }),
}));
vi.mock("@/hooks/operator/use-operators", () => ({
  useOperators: () => ({ data: world.operators, isPending: false }),
}));
vi.mock("@/guard/register-validator-guard", async () => {
  const { proxy, useSnapshot } = await import("valtio");
  const { createFileSetter } = await import("@/lib/utils/valtio");
  const state = proxy({
    keystoresFile: createFileSetter(),
    shares: [] as unknown,
    sharesBinding: null as unknown,
  });
  world.wizard = state;
  return {
    useRegisterValidatorContext: Object.assign(() => useSnapshot(state), {
      state,
    }),
    useSelectedOperatorIds: () => [11, 25, 37, 42],
  };
});
vi.mock("@/hooks/use-ssv-network-details", () => {
  const entry = { networkId: 560048 };
  return {
    useSSVNetworkDetails: () => entry,
    getSSVNetworkDetails: () => entry,
  };
});
vi.mock("react-router-dom", async (original) => ({
  ...(await original<object>()),
  useNavigate: () => world.navigate,
}));
vi.mock("@/components/ui/container", () => ({
  Container: ({ children }: { children: unknown }) => children,
}));
vi.mock("@/components/ui/navigate-back-btn", () => ({
  NavigateBackBtn: () => null,
}));

/** EIP-2335 keystore (scrypt, aes-128-ctr) for a disposable secret key. */
const disposableKeystore = (label: string) => {
  const secret = createHash("sha256").update(`online-page:${label}`).digest();
  secret[0] &= 0x3f; // below the BLS12-381 group order
  const salt = createHash("sha256").update(`salt:${label}`).digest();
  const iv = createHash("sha256")
    .update(`iv:${label}`)
    .digest()
    .subarray(0, 16);
  const key = scryptSync(Buffer.from(PASSWORD), salt, 32, {
    N: 1024,
    r: 8,
    p: 1,
  });
  const cipher = createCipheriv("aes-128-ctr", key.subarray(0, 16), iv);
  const message = Buffer.concat([cipher.update(secret), cipher.final()]);
  const checksum = createHash("sha256")
    .update(Buffer.concat([key.subarray(16, 32), message]))
    .digest("hex");
  return (pubkey: string) =>
    JSON.stringify({
      crypto: {
        kdf: {
          function: "scrypt",
          params: {
            dklen: 32,
            n: 1024,
            r: 8,
            p: 1,
            salt: salt.toString("hex"),
          },
          message: "",
        },
        checksum: { function: "sha256", params: {}, message: checksum },
        cipher: {
          function: "aes-128-ctr",
          params: { iv: iv.toString("hex") },
          message: message.toString("hex"),
        },
      },
      description: "",
      pubkey,
      path: "m/12381/3600/0/0/0",
      uuid: "00000000-0000-4000-8000-000000000000",
      version: 4,
    });
};

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

const loadPage = async () => {
  vi.resetModules();
  const { createElement, StrictMode } = await import("react");
  const testing = await import("@testing-library/react");
  const { createRegistrationContext, HOODI_PROOF_ACTIVATION } = await import(
    "@/lib/registration/context"
  );
  const { validateProofShares } = await import("@/lib/registration/sdk");
  const { GenerateKeySharesOnline } = await import(
    "./generate-key-shares-online"
  );
  /** The Hoodi context in proof mode for an owner, as the session builds it. */
  const contextFor = (owner: string) => {
    const head = HOODI_PROOF_ACTIVATION + 900;
    const result = createRegistrationContext({
      entry: PROD_HOODI as never,
      walletChainId: HOODI_CHAIN_ID,
      owner: owner as never,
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
    validateProofShares,
    open: () =>
      testing.render(
        createElement(StrictMode, null, createElement(GenerateKeySharesOnline)),
      ),
  };
};

describe("generating key shares online for a Hoodi registration", () => {
  let page: Awaited<ReturnType<typeof loadPage>>;
  let restore: () => void;
  let contextA: RegistrationContext;
  let contextB: RegistrationContext;
  /** Two keystores with their public keys, by file name. */
  const keystores: Record<string, { text: string; publicKey: string }> = {};
  const wizard = () => world.wizard as Wizard;

  beforeAll(async () => {
    for (const name of ["first.json", "second.json"]) {
      const json = disposableKeystore(name);
      const { publicKey } = await new SSVKeys().extractKeys(json(""), PASSWORD);
      keystores[name] = { text: json(publicKey.replace(/^0x/, "")), publicKey };
    }
    world.operators = OPERATOR_IDS.map((id) => ({
      id,
      public_key: Buffer.from(
        generateKeyPairSync("rsa", {
          modulusLength: 2048,
          publicKeyEncoding: { type: "pkcs1", format: "pem" },
          privateKeyEncoding: { type: "pkcs1", format: "pem" },
        }).publicKey,
      ).toString("base64"),
    }));
    const dom = await installDom();
    restore = dom.restore;
    page = await loadPage();
    contextA = page.contextFor(OWNER_A);
    contextB = page.contextFor(OWNER_B);
  }, 60_000);

  afterAll(() => {
    restore();
  });

  const ready = (
    context: RegistrationContext,
    nonce = NONCE,
  ): Registration => ({
    result: { ok: true, context },
    account: { status: "ready", contextKey: context.key, nonce, exists: true },
    ready: { context, nonce, exists: true },
    requestAccount: world.requestAccount,
  });
  const blocked = (reason: string): Registration => ({
    result: { ok: false, reason } as ContextResult,
    account: { status: "idle" },
    ready: null,
    requestAccount: world.requestAccount,
  });
  /** The context hook and the wallet report something else to the page. */
  const set = (registration: Registration, owner = OWNER_A) =>
    page.act(async () => {
      world.wallet = { address: owner, chainId: HOODI_CHAIN_ID };
      world.store.set(registration);
    });

  beforeEach(() => {
    world.wallet = { address: OWNER_A, chainId: HOODI_CHAIN_ID };
    world.store.now = ready(contextA);
    world.requestAccount.mockClear();
    world.navigate.mockReset();
    world.opened.length = 0;
    world.gate = null;
    const state = wizard();
    state.keystoresFile.files = null;
    state.shares = [];
    state.sharesBinding = null;
  });
  afterEach(() => page.cleanup());

  const shown = () => document.body.textContent ?? "";
  const eventually = (check: () => void) =>
    page.waitFor(check, { timeout: 30_000 });
  const quiet = async () => {
    for (let i = 0; i < 10; i += 1) {
      await page.act(() => new Promise((resolve) => setTimeout(resolve, 5)));
    }
  };
  const password = () =>
    page.screen.getByTestId<HTMLInputElement>(
      "create-cluster-generate-online-password-input",
    );
  const submitButton = () =>
    page.screen.getByTestId<HTMLButtonElement>(
      "create-cluster-generate-online-submit-btn",
    );
  /** Drops a keystore on the page's uploader. */
  const choose = (name: string) => {
    const file = new File([keystores[name].text], name, {
      type: "application/json",
    });
    const dropzone = page.screen.getByTestId("json-file-uploader-dropzone");
    page.fireEvent.drop(dropzone.firstElementChild!, {
      dataTransfer: { files: [file], types: ["Files"] },
    });
  };
  /** The owner chooses a keystore, types its password and generates. */
  const generate = async (name: string) => {
    choose(name);
    await eventually(() => expect(password().disabled).toBe(false));
    page.fireEvent.change(password(), { target: { value: PASSWORD } });
    await eventually(() => expect(submitButton().disabled).toBe(false));
    page.fireEvent.click(submitButton());
  };
  const nothingHandedOn = () => {
    expect(world.navigate).not.toHaveBeenCalled();
    expect(wizard().shares).toEqual([]);
    expect(wizard().sharesBinding).toBeNull();
  };
  /** The shares handed on are valid proof shares of `name` for the context. */
  const handedOnFor = async (name: string, context: RegistrationContext) => {
    expect(world.navigate).toHaveBeenCalledTimes(1);
    expect(world.navigate).toHaveBeenCalledWith("../effective-balance");
    const [payload] = wizard().shares;
    expect(wizard().shares).toHaveLength(1);
    expect(payload.publicKey).toBe(keystores[name].publicKey);
    expect(payload.operatorIds).toEqual(OPERATOR_IDS);
    expect(wizard().sharesBinding).toMatchObject({
      context: { key: context.key },
      nonce: NONCE,
    });
    expect(
      await page.validateProofShares(context, { ...payload, nonce: NONCE }),
    ).toEqual({ ok: true });
  };

  it("hands on proof shares of the chosen keystore for the registration shown", async () => {
    page.open();
    await generate("first.json");
    await eventually(() => expect(world.navigate).toHaveBeenCalled());
    await handedOnFor("first.json", contextA);
    expect(world.opened).toEqual(["first.json"]);
  }, 60_000);

  it.each(["no-chain-data", "stalled-head"])(
    "waits for the registration when the context is %s at the click, and generates for it",
    async (reason) => {
      world.store.now = blocked(reason);
      page.open();
      await generate("first.json");
      await quiet();
      expect(world.opened).toEqual([]);
      nothingHandedOn();
      // the network's latest data is in: the same wallet's registration
      await set(ready(contextA));
      await eventually(() => expect(world.navigate).toHaveBeenCalled());
      await handedOnFor("first.json", contextA);
      expect(shown()).not.toContain("Your wallet account or network changed");
    },
    60_000,
  );

  describe("an account read below a nonce seen before", () => {
    const BEHIND =
      "The account data we read is behind: its nonce is lower than one already seen for your account, so no key shares were generated.";
    /** A new result of the account read each time, as the hook gives. */
    const behind = (): Registration => ({
      result: { ok: true, context: contextA } as ContextResult,
      account: {
        status: "failed",
        contextKey: contextA.key,
        reason: "nonce-behind",
      },
      ready: null,
      requestAccount: world.requestAccount,
    });

    it("is read again once at the click, and only that read's answer is told", async () => {
      // the page already has the failure when the owner clicks
      world.store.now = behind();
      page.open();
      await generate("first.json");
      await eventually(() =>
        expect(world.requestAccount).toHaveBeenCalledTimes(1),
      );
      await quiet();
      expect(shown()).not.toContain(BEHIND);
      expect(world.requestAccount).toHaveBeenCalledTimes(1);
      // the click's own read is behind too
      await set(behind());
      await eventually(() => expect(shown()).toContain(BEHIND));
      await quiet();
      // that answer ended the click: no polling, and one read per result
      expect(world.requestAccount).toHaveBeenCalledTimes(1);
      expect(world.opened).toEqual([]);
      nothingHandedOn();
    }, 60_000);

    it("does not keep the owner out once the data has caught up", async () => {
      world.store.now = behind();
      page.open();
      await generate("first.json");
      await eventually(() =>
        expect(world.requestAccount).toHaveBeenCalledTimes(1),
      );
      await set(behind());
      await eventually(() => expect(shown()).toContain(BEHIND));
      // the next click reads again, and this time the account is current
      await generate("first.json");
      await eventually(() =>
        expect(world.requestAccount).toHaveBeenCalledTimes(2),
      );
      await set(ready(contextA));
      await eventually(() => expect(world.navigate).toHaveBeenCalled());
      await handedOnFor("first.json", contextA);
    }, 60_000);
  });

  it("refuses a registration that turns up for another wallet account than the one of the click", async () => {
    world.store.now = blocked("no-chain-data");
    page.open();
    await generate("first.json");
    await quiet();
    await set(ready(contextB), OWNER_B);
    await eventually(() =>
      expect(shown()).toContain("Your wallet account or network changed"),
    );
    await quiet();
    nothingHandedOn();
    expect(password().value).toBe("");
  }, 60_000);

  it("refuses when no wallet was connected at the click", async () => {
    world.wallet = {};
    world.store.now = blocked("disconnected");
    page.open();
    await generate("first.json");
    await quiet();
    await set(ready(contextA));
    await eventually(() =>
      expect(shown()).toContain("Your wallet account or network changed"),
    );
    await quiet();
    nothingHandedOn();
  }, 60_000);

  it("refuses when the wallet account changes while the keystore is opened", async () => {
    const gate = deferred();
    world.gate = gate.promise;
    page.open();
    await generate("first.json");
    await eventually(() => expect(world.opened).toEqual(["first.json"]));
    await set(ready(contextB), OWNER_B);
    await page.act(async () => gate.resolve());
    await eventually(() =>
      expect(shown()).toContain("Your wallet account or network changed"),
    );
    await quiet();
    nothingHandedOn();
  }, 60_000);

  it("hands on nothing for a keystore the owner replaced while it was opened", async () => {
    const gate = deferred();
    world.gate = gate.promise;
    page.open();
    await generate("first.json");
    await eventually(() => expect(world.opened).toEqual(["first.json"]));
    // the page now shows the second keystore
    choose("second.json");
    await eventually(() => expect(shown()).toContain("second.json"));
    await page.act(async () => gate.resolve());
    await eventually(() => expect(submitButton().disabled).toBe(false));
    await quiet();
    nothingHandedOn();
    expect(shown()).not.toContain("Your wallet account or network changed");
    // the second keystore is generated for with a click of its own
    world.gate = null;
    page.fireEvent.click(submitButton());
    await eventually(() => expect(world.navigate).toHaveBeenCalled());
    await handedOnFor("second.json", contextA);
    expect(world.opened).toEqual(["first.json", "second.json"]);
  }, 60_000);

  it("hands on nothing for a keystore the owner removed while it was opened", async () => {
    const gate = deferred();
    world.gate = gate.promise;
    page.open();
    await generate("first.json");
    await eventually(() => expect(world.opened).toEqual(["first.json"]));
    page.fireEvent.click(
      page.screen.getByTestId("json-file-uploader-remove-btn"),
    );
    await page.act(async () => gate.resolve());
    await quiet();
    await quiet();
    nothingHandedOn();
    expect(shown()).not.toContain("first.json");
  }, 60_000);
});
