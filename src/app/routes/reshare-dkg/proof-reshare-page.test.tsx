/**
 * The resign and reshare pages with credentials the API gives: which page
 * the owner gets for which registration context, and what the page with
 * share proofs asks of the wallet, the account, the operators and the
 * clipboard on Sign, Copy and Next. The API, the wallet, the registration
 * context and the operators are stand-ins; the entry page, the proof page,
 * its handlers and the request and command code are the real ones.
 *
 * Credentials entered by hand have their own tests in
 * manual-withdrawal-page.test.tsx.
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
import type { Mock } from "vitest";
import type * as MarkExports from "@/lib/registration/account-mark";
import type * as AccountExports from "@/lib/registration/context-account";
import { createClusterHash } from "@/lib/utils/cluster";
import { installDom } from "@/test/dom";

const owner = "0x1111111111111111111111111111111111111111";
const address = "0x4444444444444444444444444444444444444444";
const publicKey = `0x${"ab".repeat(48)}`;
const operatorsOf = (ids: number[]) =>
  ids.map((id) => ({
    id,
    public_key: `key${id}`,
    dkg_address: `https://operator-${id}:3030`,
  }));
const operators = operatorsOf([11, 25, 37, 42]);
const others = operatorsOf([51, 52, 53, 54]);
const proofs = operators.map(() => ({
  proof: {
    validator: publicKey.slice(2),
    owner: owner.slice(2),
    encrypted_share: "01".repeat(256),
    share_pub: "02".repeat(48),
  },
  signature: "03".repeat(256),
}));
const validators = [{ publicKey, proofs }];
const context = {
  key: "context",
  deployment: "hoodi-stage",
  mode: "pop",
  chainId: 560048,
  registry: "0xA1563c18f5d95E82c5BA0512416722EA8243Ae27",
  owner,
};
const signature = `0x${"ab".repeat(65)}` as const;
const clusterHash = createClusterHash(owner, [11, 25, 37, 42]);
const LEGACY = "The resign page without share proofs";
const HOODI = 560048;

type Row = {
  id: string;
  isHealthy: boolean;
  isMismatchId: boolean;
  isOutdated: boolean;
  isEthClientConnected: boolean;
  version: string;
};
/** The operators' health reply, all on the proof release unless changed. */
const healthOf = (
  of: { id: number }[],
  change: Partial<Row> & { id?: string } = {},
): Row[] =>
  of.map(({ id }) => ({
    id: String(id),
    isHealthy: true,
    isMismatchId: false,
    isOutdated: false,
    isEthClientConnected: true,
    version: "v4.0.0-hoodi.0",
    ...(change.id === String(id) ? change : {}),
  }));

const api = vi.hoisted(() => ({
  credentials: vi.fn(),
  members: vi.fn(),
  account: vi.fn(),
  requestSignature: vi.fn(),
  checkSignature: vi.fn(),
  /** The health check a Copy or Next makes for itself. */
  freshHealth: vi.fn(),
  /** The operators the page asks the health of. */
  healthAsked: vi.fn(),
  requestAccount: vi.fn(),
  contractWallet: false,
  networkId: 0,
  /** What the registration context hook gives the entry page. */
  registration: undefined as unknown,
  /** The cluster's operators and the ones a reshare moves to. */
  selection: { operators: [], newOperators: [], selectedOs: "mac" } as {
    operators: object[];
    newOperators: object[];
    selectedOs: string;
  },
  /** The health reply the page has; undefined when it has none. */
  health: undefined as unknown,
}));
vi.mock("@/api/validators", () => ({
  getValidatorsWithdrawCredentials: api.credentials,
  getAllValidators: api.members,
}));
vi.mock("@/lib/registration/context-account", () => ({
  readRegistrationAccount: api.account,
}));
vi.mock("@/hooks/use-registration-context", () => ({
  useRegistrationContext: () => api.registration,
}));
vi.mock("@/hooks/use-ssv-network-details", () => {
  const details = () => ({ networkId: api.networkId });
  return { useSSVNetworkDetails: details, getSSVNetworkDetails: details };
});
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
  useClusterPageParams: () => ({ clusterHash }),
}));
vi.mock("@/hooks/use-reshare-dkg.ts", () => {
  const data = { proofs, validators };
  return {
    useReshareDkg: () => ({ proofsQuery: { isSuccess: true, data } }),
  };
});
vi.mock("@/guard/bulk-action-guard.tsx", () => ({
  useBulkActionContext: () => ({ dkgReshareState: api.selection }),
}));
vi.mock("@/hooks/operator/use-operator-dkg-health.ts", () => ({
  useOperatorsDKGHealth: (asked: object[]) => {
    api.healthAsked(asked);
    return {
      reply: api.health,
      data: api.health,
      isSuccess: api.health !== undefined,
      isLoading: false,
      isFetching: false,
      canUseAddresses: true,
      readFresh: api.freshHealth,
      refetch: async () => undefined,
    };
  },
}));
vi.mock("@/hooks/operator/useGetWithdrawCredentials", async (original) => ({
  ...(await original<object>()),
  // the legacy page's own lookup; that page is a stand-in here
  useGetWithdrawCredentials: () => ({ key: "legacy", error: null }),
}));
vi.mock("@/lib/utils/dkg.ts", async (original) => ({
  ...(await original<object>()),
  // the operators' own signatures, which have their tests elsewhere
  verifyCeremonyProofs: async () => ({ ok: true }),
}));
vi.mock("@/app/routes/reshare-dkg/reshare-dkg.tsx", () => ({
  default: () => LEGACY,
}));
vi.mock("@/app/routes/create-cluster/ceremony-summary.tsx", () => ({
  default: () => null,
}));
vi.mock("@/app/routes/reshare-dkg/remove-validators-section.tsx", async () => {
  const { createElement } = await import("react");
  type Props = { isEnabled: boolean; nextStep: () => void };
  return {
    // only the step's own button, shown while the step is the open one
    default: ({ isEnabled, nextStep }: Props) =>
      isEnabled
        ? createElement(
            "button",
            { type: "button", onClick: nextStep },
            "Validators Removed",
          )
        : null,
  };
});
vi.mock("@/components/ui/container.tsx", () => ({
  Container: ({ children }: { children: unknown }) => children,
}));

type Result =
  | { ok: true; context: typeof context }
  | { ok: false; reason: string };

const loadPage = async () => {
  vi.resetModules();
  const { createElement, StrictMode } = await import("react");
  const testing = await import("@testing-library/react");
  const { MemoryRouter } = await import("react-router-dom");
  const { QueryClient, QueryClientProvider, onlineManager } = await import(
    "@tanstack/react-query"
  );
  const dkg = await import("@/lib/utils/dkg.ts");
  const { default: Page } = await import("./reshare");
  const give = (result: Result, account: object) => {
    api.registration = {
      result,
      account,
      requestAccount: api.requestAccount,
    };
  };
  return {
    ...testing,
    dkg,
    /** The connection drops and comes back, which reads the credentials again. */
    reconnect: () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    },
    /** Opens the entry page for a context, or for a result without one. */
    open: (change: object = {}, result?: Result) => {
      const given = result ?? { ok: true, context: { ...context, ...change } };
      give(given, { status: "idle" });
      const client = new QueryClient();
      const tree = () =>
        createElement(
          StrictMode,
          null,
          createElement(
            QueryClientProvider,
            { client },
            createElement(MemoryRouter, null, createElement(Page)),
          ),
        );
      const view = testing.render(tree());
      return {
        ...view,
        /** The registration context hook gives the page something new. */
        learn: (next: { context?: object; account?: object }) => {
          give(
            { ok: true, context: { ...context, ...change, ...next.context } },
            next.account ?? { status: "idle" },
          );
          view.rerender(tree());
        },
        /** The hook has no context for a moment: the page is blocked. */
        lose: (reason: string) => {
          give({ ok: false, reason }, { status: "idle" });
          view.rerender(tree());
        },
      };
    },
  };
};

const credential = (type: string, to = address) => ({
  withdraw_credentials: `${type}${"00".repeat(11)}${to.slice(2)}`,
});
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};
/** When the stand-in was last called, among all calls of all stand-ins. */
const lastCall = (fn: Mock) => fn.mock.invocationCallOrder.at(-1) ?? 0;

const CHANGED = /request changed after it was signed/;

describe("resign and reshare with credentials from the API", () => {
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
    api.contractWallet = false;
    api.networkId = HOODI;
    api.selection = { operators, newOperators: [], selectedOs: "mac" };
    api.health = healthOf(operators);
    api.healthAsked.mockReset();
    api.requestAccount.mockReset().mockResolvedValue(undefined);
    api.credentials.mockReset().mockResolvedValue(credential("0x02"));
    api.members.mockReset().mockResolvedValue({ data: [publicKey] });
    api.account
      .mockReset()
      .mockResolvedValue({ ok: true, contextKey: "context", nonce: 7 });
    api.requestSignature.mockReset().mockResolvedValue(signature);
    api.checkSignature
      .mockReset()
      .mockResolvedValue({ ok: true, signer: "eoa" });
    api.freshHealth.mockReset().mockImplementation(async () => ({
      ok: true,
      reply: api.health,
      receivedAt: performance.now(),
    }));
  });
  afterEach(() => page.cleanup());

  const button = (name: RegExp) =>
    page.screen.queryByRole<HTMLButtonElement>("button", { name });
  const click = (name: RegExp) => page.fireEvent.click(button(name)!);
  const shown = () => document.body.textContent ?? "";
  /** The ceremony command as the page shows it, if it shows one. */
  const command = () =>
    [...document.querySelectorAll("*")].find(
      (el) =>
        el.children.length === 0 && el.textContent?.startsWith("docker pull"),
    )?.textContent ?? null;
  const quiet = async () => {
    for (let i = 0; i < 10; i += 1) {
      await page.act(() => new Promise((resolve) => setTimeout(resolve, 5)));
    }
  };
  const ready = () =>
    page.waitFor(() =>
      expect(button(/^Sign$/)).toHaveProperty("disabled", false),
    );
  const signed = async () => {
    await ready();
    click(/^Sign$/);
    await page.waitFor(() => expect(command()).toBeTruthy());
    return command()!;
  };
  const copied = async () => {
    click(/^Copy$/);
    await page.waitFor(() => expect(button(/^Copied$/)).toBeTruthy());
  };
  /** The text the wallet signs for a request with these values. */
  const messageFor = (
    kind: "resign" | "reshare",
    nonce: number,
    compounding: boolean,
  ) =>
    page.dkg.ceremonySigningMessage(
      page.dkg.buildCeremonyRequest({
        kind,
        network: "hoodi-stage",
        chainId: context.chainId,
        registry: context.registry,
        owner,
        nonce,
        withdrawalAddress: address,
        compounding,
        operators,
        ...(kind === "reshare" ? { newOperators: others } : {}),
        validators,
      } as never),
    );
  const reshare = () => {
    api.selection = { operators, newOperators: others, selectedOs: "mac" };
    api.health = healthOf([...operators, ...others]);
  };

  describe("which page the owner gets", () => {
    it.each<[string, number, object]>([
      ["mainnet, whatever the context says", 1, {}],
      ["a Hoodi context before share proofs", HOODI, { mode: "legacy" }],
      ["a context of the mainnet deployment", HOODI, { deployment: "mainnet" }],
    ])("gives today's page for %s", async (_, networkId, change) => {
      api.networkId = networkId;
      page.open(change);
      await quiet();
      expect(shown()).toContain(LEGACY);
      expect(button(/^Sign$/)).toBeNull();
      expect(api.credentials).not.toHaveBeenCalled();
      expect(api.account).not.toHaveBeenCalled();
    });

    it("gives the page with share proofs for a Hoodi context that requires them", async () => {
      page.open();
      await ready();
      expect(shown()).not.toContain(LEGACY);
      expect(shown()).toContain("Compounding (0x02)");
      expect(shown()).toContain(address);
      expect(api.credentials).toHaveBeenCalledWith([publicKey]);
      // nothing is asked of the wallet or the account before a click
      expect(api.account).not.toHaveBeenCalled();
      expect(api.requestSignature).not.toHaveBeenCalled();
    });

    it("says that resign is paused during the hold, and offers no Sign", async () => {
      page.open({ mode: "hold" });
      await quiet();
      expect(shown()).toMatch(/Resign and reshare are paused/);
      expect(shown()).not.toContain(LEGACY);
      expect(button(/^Sign$/)).toBeNull();
      expect(api.credentials).not.toHaveBeenCalled();
    });

    it.each([
      ["wrong-chain", /cannot be used for a resign or reshare right now/],
      ["no-chain-data", /Reading the network state/],
    ])(
      "offers neither page when there is no context (%s)",
      async (reason, text) => {
        page.open({}, { ok: false, reason });
        await quiet();
        expect(shown()).toMatch(text);
        expect(shown()).not.toContain(LEGACY);
        expect(button(/^Sign$/)).toBeNull();
        expect(api.credentials).not.toHaveBeenCalled();
      },
    );
  });

  describe("signing", () => {
    it("asks the wallet once, for the resign request read at the click", async () => {
      page.open();
      await ready();
      const lookups = api.credentials.mock.calls.length;
      const wallet = deferred<string>();
      api.requestSignature.mockReturnValue(wallet.promise);
      click(/^Sign$/);
      click(/^Sign$/);
      await page.waitFor(() =>
        expect(api.requestSignature).toHaveBeenCalledTimes(1),
      );
      // the credentials and the account were read again, before the wallet
      expect(api.credentials.mock.calls.length).toBeGreaterThan(lookups);
      expect(api.account).toHaveBeenCalledTimes(1);
      expect(api.account.mock.calls[0][0]).toMatchObject({ key: "context" });
      expect(lastCall(api.credentials)).toBeLessThan(lastCall(api.account));
      expect(lastCall(api.account)).toBeLessThan(
        lastCall(api.requestSignature),
      );
      const message = messageFor("resign", 7, true);
      expect(api.requestSignature).toHaveBeenCalledWith(message);
      // while the wallet is open the button cannot ask it again
      await page.waitFor(() =>
        expect(button(/^Waiting for Confirmation/)).toHaveProperty(
          "disabled",
          true,
        ),
      );
      expect(command()).toBeNull();
      wallet.resolve(signature);
      await page.waitFor(() => expect(command()).toBeTruthy());
      expect(api.requestSignature).toHaveBeenCalledTimes(1);
      expect(api.checkSignature).toHaveBeenCalledWith({
        message,
        owner,
        signature,
      });
      const text = command()!;
      expect(text).toContain(
        'docker pull ssvlabs/ssv-dkg:v4.0.0-hoodi.0 && docker run --rm -v "$(pwd)":/ssv-dkg/data -it "ssvlabs/ssv-dkg:v4.0.0-hoodi.0" resign ',
      );
      expect(text).toContain(" --operatorIDs 11,25,37,42 ");
      expect(text).not.toContain("--newOperatorIDs");
      expect(text).toContain(` --withdrawAddress ${address} `);
      expect(text).toContain(` --owner ${owner} `);
      expect(text).toContain(" --nonce 7 ");
      expect(text).toContain(" --network hoodi-stage ");
      expect(text).toContain(" --compounding ");
      expect(text).toContain(` --signatures ${signature.slice(2)} `);
    });

    it("signs a reshare for both operator sets and names them in the command", async () => {
      reshare();
      api.credentials.mockResolvedValue(credential("0x01"));
      api.account.mockResolvedValue({
        ok: true,
        contextKey: "context",
        nonce: 12,
      });
      page.open();
      await ready();
      expect(shown()).toContain("Regular Withdrawals (0x01)");
      // the health of every operator of both sets decides
      const ids = [11, 25, 37, 42, 51, 52, 53, 54];
      expect(
        api.healthAsked.mock.calls.at(-1)![0].map((o: { id: number }) => o.id),
      ).toEqual(ids);
      const text = await signed();
      expect(api.requestSignature).toHaveBeenCalledTimes(1);
      expect(api.requestSignature).toHaveBeenCalledWith(
        messageFor("reshare", 12, false),
      );
      expect(text).toContain('"ssvlabs/ssv-dkg:v4.0.0-hoodi.0" reshare ');
      expect(text).toContain(
        " --operatorIDs 11,25,37,42 --newOperatorIDs 51,52,53,54 ",
      );
      expect(text).toContain(` --owner ${owner} --nonce 12 `);
      expect(text).not.toContain("--compounding");
      for (const id of ids) {
        expect(text).toContain(`"ip":"https://operator-${id}:3030"`);
      }
      expect(text).toContain(` --signatures ${signature.slice(2)} `);
    });

    it("signs a reshare without one of the operators that leave, and says so", async () => {
      reshare();
      api.health = healthOf([...operators, ...others], {
        id: "42",
        isHealthy: false,
      });
      api.credentials.mockResolvedValue(credential("0x01"));
      api.account.mockResolvedValue({
        ok: true,
        contextKey: "context",
        nonce: 12,
      });
      page.open();
      await ready();
      expect(shown()).toMatch(
        /Operator 42 is not reachable\. The reshare can run without it, because it leaves the cluster\./,
      );
      expect(shown()).not.toMatch(/The proof DKG method is unavailable/);
      const text = await signed();
      expect(text).toContain(
        " --operatorIDs 11,25,37,42 --newOperatorIDs 51,52,53,54 ",
      );
      expect(text).toContain('"ip":"https://operator-42:3030"');
    });

    it.each<[string, { id: number }[], Partial<Row> & { id: string }]>([
      ["an operator that joins", others, { id: "52", isHealthy: false }],
      [
        "an operator that leaves and answers with another ID",
        operators,
        { id: "42", isMismatchId: true },
      ],
    ])(
      "offers no Sign for a reshare when %s cannot take part",
      async (_, __, change) => {
        reshare();
        api.health = healthOf([...operators, ...others], change);
        page.open();
        await quiet();
        expect(shown()).toMatch(/The proof DKG method is unavailable/);
        expect(shown()).not.toMatch(/can run without/);
        expect(button(/^Sign$/)).toBeNull();
      },
    );

    it("offers no Sign for a reshare when two of four leaving operators cannot take part", async () => {
      reshare();
      api.health = healthOf([...operators, ...others]).map((row) =>
        row.id === "37" || row.id === "42" ? { ...row, isHealthy: false } : row,
      );
      page.open();
      await quiet();
      expect(shown()).toMatch(
        /The proof DKG method is unavailable: operator 37 is not reachable; operator 42 is not reachable/,
      );
      expect(button(/^Sign$/)).toBeNull();
    });

    it.each<[string, () => void]>([
      [
        "the account read fails",
        () => api.account.mockRejectedValue(new Error("500")),
      ],
      [
        "the account read has no answer",
        () => api.account.mockResolvedValue({ ok: false, reason: "timeout" }),
      ],
    ])("does not ask the wallet when %s at the click", async (_, setUp) => {
      setUp();
      page.open();
      await ready();
      const asked = api.requestAccount.mock.calls.length;
      click(/^Sign$/);
      await page.waitFor(() =>
        expect(shown()).toMatch(
          /could not read your account nonce, so nothing was signed/,
        ),
      );
      await quiet();
      expect(api.requestSignature).not.toHaveBeenCalled();
      expect(command()).toBeNull();
      // the page asks for the account again, for the next try
      expect(api.requestAccount.mock.calls.length).toBeGreaterThan(asked);
    });

    it("does not ask the wallet when the API gives other credentials at the click", async () => {
      page.open();
      await ready();
      api.credentials.mockResolvedValue(credential("0x01", owner));
      click(/^Sign$/);
      await page.waitFor(() =>
        expect(shown()).toContain("Regular Withdrawals (0x01)"),
      );
      await quiet();
      expect(api.requestSignature).not.toHaveBeenCalled();
      expect(api.account).not.toHaveBeenCalled();
      expect(command()).toBeNull();
    });

    it.each<[string, Partial<Row>, RegExp]>([
      [
        "is not reachable",
        { isHealthy: false },
        /operator 25 is not reachable/,
      ],
      [
        "has no Ethereum client",
        { isEthClientConnected: false },
        /operator 25 has no connected Ethereum client/,
      ],
      [
        "runs a DKG release that was not reviewed",
        { version: "4.0.0-hoodi.1" },
        /operator 25 does not run a supported ssv-dkg release \(4\.0\.0-hoodi\.0\)/,
      ],
      [
        "runs the DKG release before share proofs",
        { version: "3.1.1" },
        /operator 25 runs a DKG version older than 4\.0\.0-hoodi\.0/,
      ],
    ])("offers no Sign when an operator %s", async (_, change, text) => {
      api.health = healthOf(operators, { id: "25", ...change });
      page.open();
      await quiet();
      expect(shown()).toMatch(/The proof DKG method is unavailable/);
      expect(shown()).toMatch(text);
      expect(button(/^Sign$/)).toBeNull();
      expect(
        page.screen.getByRole("link", { name: /Change Operators/ }),
      ).toBeTruthy();
      expect(api.requestSignature).not.toHaveBeenCalled();
    });

    it.each([
      ["0x00 credentials", { withdraw_credentials: `0x00${"11".repeat(31)}` }],
      ["no credentials", { withdraw_credentials: "" }],
    ])(
      "offers no Sign for %s, and does not say that a Retry helps",
      async (_, reply) => {
        // production Hoodi: no entry by hand
        api.credentials.mockResolvedValue(reply);
        page.open({ deployment: "hoodi" });
        await page.waitFor(() =>
          expect(shown()).toMatch(
            /found no 0x01 or 0x02 withdrawal credentials/,
          ),
        );
        await quiet();
        expect(shown()).toMatch(/Retry gives the same answer/);
        expect(shown()).not.toMatch(/Retry before signing/);
        expect(button(/^Sign$/)).toBeNull();
        expect(api.requestSignature).not.toHaveBeenCalled();
      },
    );

    it("asks for a Retry when the credentials could not be read", async () => {
      api.credentials.mockRejectedValue(new Error("500"));
      page.open();
      await page.waitFor(() => expect(shown()).toMatch(/Retry before signing/));
      expect(button(/^Sign$/)).toBeNull();
      api.credentials.mockResolvedValue(credential("0x02"));
      click(/^Retry$/);
      await ready();
    });

    it("offers no Sign while the operators' health is not known", async () => {
      api.health = undefined;
      page.open();
      await quiet();
      expect(shown()).toMatch(
        /could not check the operators' DKG nodes, so the request cannot be signed yet/,
      );
      expect(button(/^Sign$/)).toBeNull();
    });

    it("gives no command when the wallet refuses, and asks again on a new click", async () => {
      api.requestSignature.mockRejectedValueOnce(new Error("rejected"));
      page.open();
      await ready();
      click(/^Sign$/);
      await page.waitFor(() =>
        expect(shown()).toMatch(/signature was not given in your wallet/),
      );
      expect(command()).toBeNull();
      expect(api.checkSignature).not.toHaveBeenCalled();
      await signed();
      expect(api.requestSignature).toHaveBeenCalledTimes(2);
    });

    it("gives no command for a signature that is not the owner's", async () => {
      api.checkSignature.mockResolvedValue({
        ok: false,
        reason: "wrong-signer",
      });
      page.open();
      await ready();
      click(/^Sign$/);
      await page.waitFor(() =>
        expect(shown()).toMatch(/signature does not match this request/),
      );
      await quiet();
      expect(command()).toBeNull();
    });

    it("drops the signature when the page learns of another nonce or context", async () => {
      const view = page.open();
      await signed();
      // another nonce for the same context: the owner registered meanwhile
      view.learn({
        account: { status: "ready", contextKey: "context", nonce: 8 },
      });
      await page.waitFor(() => expect(shown()).toMatch(CHANGED));
      expect(command()).toBeNull();
      api.account.mockResolvedValue({
        ok: true,
        contextKey: "context",
        nonce: 8,
      });
      expect(await signed()).toContain(" --nonce 8 ");
      expect(api.requestSignature).toHaveBeenCalledTimes(2);
      // another context: the network or the wallet changed
      view.learn({ context: { key: "another" } });
      await page.waitFor(() => expect(shown()).toMatch(CHANGED));
      expect(command()).toBeNull();
      expect(button(/^Sign$/)).toBeTruthy();
    });

    it("keeps a signature made for a newer nonce than the page's own account read, and asks for the account again", async () => {
      const view = page.open();
      await ready();
      // the page read the account before the owner registered elsewhere
      const old = { status: "ready", contextKey: "context", nonce: 7 };
      view.learn({ account: old });
      api.account.mockResolvedValue({
        ok: true,
        contextKey: "context",
        nonce: 8,
      });
      const asked = api.requestAccount.mock.calls.length;
      const text = await signed();
      await quiet();
      expect(text).toContain(" --nonce 8 ");
      expect(command()).toBe(text);
      expect(shown()).not.toMatch(CHANGED);
      expect(api.requestSignature).toHaveBeenCalledTimes(1);
      // the old read is replaced, so that it is not held against the next one
      expect(api.requestAccount.mock.calls.length).toBeGreaterThan(asked);
      // the read that replaces it agrees with what was signed
      view.learn({
        account: { status: "ready", contextKey: "context", nonce: 8 },
      });
      await quiet();
      expect(command()).toBe(text);
      // a read made after the signature that disagrees still discards it
      view.learn({
        account: { status: "ready", contextKey: "context", nonce: 9 },
      });
      await page.waitFor(() => expect(shown()).toMatch(CHANGED));
      expect(command()).toBeNull();
    });

    it("drops a signature made for an older nonce than the page's own account read", async () => {
      const view = page.open();
      await ready();
      // the page already read nonce 8; the click's own read lags behind it
      view.learn({
        account: { status: "ready", contextKey: "context", nonce: 8 },
      });
      api.account.mockResolvedValue({
        ok: true,
        contextKey: "context",
        nonce: 7,
      });
      click(/^Sign$/);
      await page.waitFor(() => expect(shown()).toMatch(CHANGED));
      await quiet();
      // a nonce only goes up: the signed one is already used
      expect(command()).toBeNull();
      expect(button(/^Copy$/)).toBeNull();
      expect(button(/^Sign$/)).toBeTruthy();
      expect(writes).toEqual([]);
    });

    it("keeps the signature after one failed credentials read, and copies nothing until a good one", async () => {
      page.open();
      const text = await signed();
      const lookups = api.credentials.mock.calls.length;
      api.credentials.mockRejectedValue(new Error("offline"));
      page.reconnect();
      await page.waitFor(() =>
        expect(api.credentials.mock.calls.length).toBeGreaterThan(lookups),
      );
      await quiet();
      expect(shown()).not.toMatch(CHANGED);
      expect(command()).toBe(text);
      expect(button(/^Sign$/)).toBeNull();
      // the failed read says nothing about the credentials: no copy on it
      click(/^Copy$/);
      await quiet();
      expect(writes.filter(Boolean)).toEqual([]);
      expect(button(/^Copied$/)).toBeNull();
      expect(button(/^DKG Ceremony Initiated$/)).toHaveProperty(
        "disabled",
        true,
      );
      const UNREAD = /could not read the validators' withdrawal credentials/;
      expect(shown()).toMatch(UNREAD);
      expect(shown()).not.toMatch(CHANGED);
      api.credentials.mockResolvedValue(credential("0x02"));
      click(/^Retry$/);
      await page.waitFor(() => expect(shown()).not.toMatch(UNREAD));
      expect(command()).toBe(text);
      await copied();
      expect(writes.filter(Boolean)).toEqual([text]);
      expect(api.requestSignature).toHaveBeenCalledTimes(1);
    });

    it("keeps a request that is still open in the wallet after one failed credentials read, and takes its signature", async () => {
      page.open();
      await ready();
      const wallet = deferred<typeof signature>();
      api.requestSignature.mockReturnValue(wallet.promise);
      click(/^Sign$/);
      await page.waitFor(() =>
        expect(api.requestSignature).toHaveBeenCalledTimes(1),
      );
      // the connection drops while the wallet's prompt is open
      const lookups = api.credentials.mock.calls.length;
      api.credentials.mockRejectedValue(new Error("offline"));
      page.reconnect();
      await page.waitFor(() =>
        expect(api.credentials.mock.calls.length).toBeGreaterThan(lookups),
      );
      await quiet();
      // and comes back with the same credentials
      const failed = api.credentials.mock.calls.length;
      api.credentials.mockResolvedValue(credential("0x02"));
      page.reconnect();
      await page.waitFor(() =>
        expect(api.credentials.mock.calls.length).toBeGreaterThan(failed),
      );
      await quiet();
      expect(shown()).not.toMatch(CHANGED);
      // the owner approves the prompt: its signature is the request's
      await page.act(async () => wallet.resolve(signature));
      await page.waitFor(() => expect(command()).toBeTruthy());
      expect(command()).toContain(" --nonce 7 ");
      expect(shown()).not.toMatch(CHANGED);
      expect(api.requestSignature).toHaveBeenCalledTimes(1);
      await copied();
      expect(writes.filter(Boolean)).toEqual([command()]);
    });

    it("takes the signature of a request open in the wallet while the credentials cannot be read, and copies nothing until a good read", async () => {
      page.open();
      await ready();
      const wallet = deferred<typeof signature>();
      api.requestSignature.mockReturnValue(wallet.promise);
      click(/^Sign$/);
      await page.waitFor(() =>
        expect(api.requestSignature).toHaveBeenCalledTimes(1),
      );
      const lookups = api.credentials.mock.calls.length;
      api.credentials.mockRejectedValue(new Error("offline"));
      page.reconnect();
      await page.waitFor(() =>
        expect(api.credentials.mock.calls.length).toBeGreaterThan(lookups),
      );
      await quiet();
      await page.act(async () => wallet.resolve(signature));
      const text = await page.waitFor(() => {
        expect(command()).toBeTruthy();
        return command()!;
      });
      expect(api.requestSignature).toHaveBeenCalledTimes(1);
      // the failed read says nothing about the credentials: no copy on it
      click(/^Copy$/);
      const UNREAD = /could not read the validators' withdrawal credentials/;
      await page.waitFor(() => expect(shown()).toMatch(UNREAD));
      expect(writes.filter(Boolean)).toEqual([]);
      api.credentials.mockResolvedValue(credential("0x02"));
      click(/^Retry$/);
      await page.waitFor(() => expect(shown()).not.toMatch(UNREAD));
      expect(command()).toBe(text);
      await copied();
      expect(writes.filter(Boolean)).toEqual([text]);
    });

    it("says so when a signature arrives for a request that other credentials discarded while the wallet's prompt was open", async () => {
      page.open();
      await ready();
      const wallet = deferred<typeof signature>();
      api.requestSignature.mockReturnValue(wallet.promise);
      click(/^Sign$/);
      await page.waitFor(() =>
        expect(api.requestSignature).toHaveBeenCalledTimes(1),
      );
      // a failed read, then a good one that gives other credentials
      api.credentials.mockRejectedValue(new Error("offline"));
      page.reconnect();
      await quiet();
      const failed = api.credentials.mock.calls.length;
      api.credentials.mockResolvedValue(credential("0x01"));
      page.reconnect();
      await page.waitFor(() =>
        expect(api.credentials.mock.calls.length).toBeGreaterThan(failed),
      );
      await quiet();
      // Sign is offered for the request shown now, and the wallet still has
      // the earlier prompt open: the click says so
      await ready();
      click(/^Sign$/);
      await page.waitFor(() =>
        expect(shown()).toMatch(/wallet still has an earlier request open/),
      );
      expect(api.requestSignature).toHaveBeenCalledTimes(1);
      // the owner approves the earlier prompt: its signature is not used,
      // and the page says why
      await page.act(async () => wallet.resolve(signature));
      await page.waitFor(() => expect(shown()).toMatch(CHANGED));
      await quiet();
      expect(command()).toBeNull();
      expect(button(/^(Copy|Copied)$/)).toBeNull();
      // signing again asks the wallet for the request shown now
      api.requestSignature.mockResolvedValue(signature);
      expect(await signed()).not.toContain(" --compounding ");
      expect(api.requestSignature).toHaveBeenCalledTimes(2);
    });

    it.each([
      ["another type", credential("0x01")],
      ["another address", credential("0x02", owner)],
      ["none", { withdraw_credentials: `0x00${"11".repeat(31)}` }],
    ])(
      "drops the signature when the read after a failed one gives other credentials (%s)",
      async (_, other) => {
        page.open();
        await signed();
        api.credentials.mockRejectedValue(new Error("offline"));
        page.reconnect();
        await quiet();
        expect(command()).toBeTruthy();
        api.credentials.mockResolvedValue(other);
        page.reconnect();
        await page.waitFor(() => expect(command()).toBeNull());
        expect(shown()).toMatch(CHANGED);
        expect(button(/^(Copy|Copied)$/)).toBeNull();
      },
    );
  });

  describe("a contract wallet's signature", () => {
    const pasted = `0x${"cd".repeat(130)}`;
    const paste = async () => {
      click(/^I Already Have Signatures$/);
      const input = await page.waitFor(() => {
        const found = [...document.querySelectorAll("form")]
          .find((form) => form.textContent?.includes("Submit Signatures"))
          ?.querySelector("input");
        expect(found).toBeTruthy();
        return found!;
      });
      page.fireEvent.change(input, { target: { value: pasted } });
      click(/^Submit$/);
    };

    it("is checked against the request for the account read at the click", async () => {
      api.contractWallet = true;
      api.checkSignature.mockResolvedValue({ ok: true, signer: "contract" });
      page.open();
      await ready();
      await paste();
      await page.waitFor(() => expect(command()).toBeTruthy());
      expect(api.account).toHaveBeenCalledTimes(1);
      expect(api.checkSignature).toHaveBeenCalledWith({
        message: messageFor("resign", 7, true),
        owner,
        signature: pasted,
      });
      expect(lastCall(api.account)).toBeLessThan(lastCall(api.checkSignature));
      expect(command()).toContain(` --signatures ${pasted.slice(2)} `);
      expect(command()).toContain(" --nonce 7 ");
      expect(api.requestSignature).not.toHaveBeenCalled();
    });

    it("is refused when the wallet contract does not accept it", async () => {
      api.contractWallet = true;
      api.checkSignature.mockResolvedValue({
        ok: false,
        reason: "wrong-signer",
      });
      page.open();
      await ready();
      await paste();
      await page.waitFor(() =>
        expect(shown()).toMatch(/signature does not match this request/),
      );
      await quiet();
      expect(command()).toBeNull();
      expect(api.requestSignature).not.toHaveBeenCalled();
    });
  });

  describe("copying the command and going on", () => {
    it("copies exactly the command shown, after a new account read and a new health reply", async () => {
      reshare();
      page.open();
      const text = await signed();
      expect(api.freshHealth).not.toHaveBeenCalled();
      expect(button(/^DKG Ceremony Initiated$/)).toHaveProperty(
        "disabled",
        true,
      );
      await copied();
      expect(writes).toEqual([text]);
      expect(command()).toBe(text);
      // one account read for the signature, one for the copy
      expect(api.account).toHaveBeenCalledTimes(2);
      expect(api.freshHealth).toHaveBeenCalledTimes(1);
      expect(
        api.freshHealth.mock.calls[0][0].map((o: { id: number }) => o.id),
      ).toEqual([11, 25, 37, 42, 51, 52, 53, 54]);
      expect(lastCall(api.requestSignature)).toBeLessThan(
        lastCall(api.account),
      );
      expect(lastCall(api.account)).toBeLessThan(lastCall(api.freshHealth));
      expect(api.requestSignature).toHaveBeenCalledTimes(1);
      expect(button(/^DKG Ceremony Initiated$/)).toHaveProperty(
        "disabled",
        false,
      );
    });

    it.each<[string, object]>([
      ["the nonce moved", { nonce: 8 }],
      ["the account is of another context", { contextKey: "another" }],
    ])("copies nothing and asks to sign again when %s", async (_, change) => {
      page.open();
      await signed();
      api.account.mockResolvedValue({
        ok: true,
        contextKey: "context",
        nonce: 7,
        ...change,
      });
      click(/^Copy$/);
      await page.waitFor(() => expect(shown()).toMatch(CHANGED));
      await quiet();
      expect(writes.filter(Boolean)).toEqual([]);
      expect(command()).toBeNull();
      expect(button(/^Sign$/)).toBeTruthy();
      // the operators are not asked for a copy that already ended
      expect(api.freshHealth).not.toHaveBeenCalled();
    });

    it("copies nothing when the account cannot be read, and keeps the signature", async () => {
      page.open();
      const text = await signed();
      api.account.mockRejectedValue(new Error("500"));
      click(/^Copy$/);
      await page.waitFor(() =>
        expect(shown()).toMatch(
          /could not read your account nonce, so nothing was copied/,
        ),
      );
      await quiet();
      expect(writes.filter(Boolean)).toEqual([]);
      expect(command()).toBe(text);
      expect(button(/^Copied$/)).toBeNull();
    });

    it.each<[string, () => void, RegExp]>([
      [
        "has no answer",
        () => api.freshHealth.mockResolvedValue({ ok: false }),
        /could not check the operators' DKG nodes, so nothing was copied/,
      ],
      [
        "names an operator that is not reachable",
        () =>
          api.freshHealth.mockImplementation(async () => ({
            ok: true,
            reply: healthOf(operators, { id: "37", isHealthy: false }),
            receivedAt: performance.now(),
          })),
        /operator 37 is not reachable.*so nothing was copied/,
      ],
      [
        "names an operator on another DKG release",
        () =>
          api.freshHealth.mockImplementation(async () => ({
            ok: true,
            reply: healthOf(operators, { id: "37", version: "4.0.0-hoodi.1" }),
            receivedAt: performance.now(),
          })),
        /operator 37 does not run a supported ssv-dkg release.*so nothing was copied/,
      ],
    ])(
      "copies nothing when the new health reply %s",
      async (_, setUp, text) => {
        page.open();
        await signed();
        setUp();
        click(/^Copy$/);
        await page.waitFor(() => expect(shown()).toMatch(text));
        await quiet();
        expect(api.freshHealth).toHaveBeenCalledTimes(1);
        expect(writes.filter(Boolean)).toEqual([]);
        expect(button(/^Copied$/)).toBeNull();
        expect(button(/^DKG Ceremony Initiated$/)).toHaveProperty(
          "disabled",
          true,
        );
        expect(api.requestSignature).toHaveBeenCalledTimes(1);
      },
    );

    it.each<[string, () => void, string]>([
      ["resign", () => undefined, `/join/validator/${clusterHash}/keyshares`],
      ["reshare", reshare, "/join/validator/keyshares"],
    ])(
      "goes on to removing and registering after a copied %s command",
      async (_, setUp, registerPath) => {
        setUp();
        page.open();
        await signed();
        expect(button(/^Validators Removed$/)).toBeNull();
        await copied();
        click(/^DKG Ceremony Initiated$/);
        await page.waitFor(() =>
          expect(button(/^Validators Removed$/)).toBeTruthy(),
        );
        // Next made its own account read and health check, after the copy's
        expect(api.account).toHaveBeenCalledTimes(3);
        expect(api.freshHealth).toHaveBeenCalledTimes(2);
        expect(lastCall(api.account)).toBeLessThan(lastCall(api.freshHealth));
        expect(button(/^DKG Ceremony Initiated$/)).toBeNull();
        expect(writes).toHaveLength(1);
        expect(
          page.screen.queryByRole("link", { name: /Register Validator/ }),
        ).toBeNull();
        click(/^Validators Removed$/);
        const register = await page.screen.findByRole("link", {
          name: /Register Validator/,
        });
        expect(register.getAttribute("href")).toBe(registerPath);
        expect(api.requestSignature).toHaveBeenCalledTimes(1);
      },
    );

    it("does not go on when the nonce moved after the copy, and asks to sign again", async () => {
      page.open();
      await signed();
      await copied();
      api.account.mockResolvedValue({
        ok: true,
        contextKey: "context",
        nonce: 8,
      });
      click(/^DKG Ceremony Initiated$/);
      await page.waitFor(() => expect(shown()).toMatch(CHANGED));
      await quiet();
      expect(button(/^Validators Removed$/)).toBeNull();
      expect(command()).toBeNull();
      expect(button(/^Sign$/)).toBeTruthy();
      expect(api.freshHealth).toHaveBeenCalledTimes(1);
    });

    it("does not go on when the operators cannot be checked after the copy", async () => {
      page.open();
      const text = await signed();
      await copied();
      api.freshHealth.mockResolvedValue({ ok: false });
      click(/^DKG Ceremony Initiated$/);
      await page.waitFor(() =>
        expect(shown()).toMatch(
          /could not check the operators' DKG nodes, so you cannot continue yet/,
        ),
      );
      await quiet();
      expect(button(/^Validators Removed$/)).toBeNull();
      // the signed command stays, to try again
      expect(command()).toBe(text);
      expect(button(/^DKG Ceremony Initiated$/)).toBeTruthy();
    });
  });

  describe("an account reply behind the highest nonce seen for the account", () => {
    type AccountModule = typeof AccountExports;
    type MarkModule = typeof MarkExports;
    // the context as the account read needs it
    const read = { apiBase: "https://api.test/v4/hoodi", apiNetwork: "hoodi" };
    const BEHIND = /account data we read is behind/;
    let real: AccountModule;
    let marks: MarkModule;
    /** The nonce the API's replies give now. */
    let replies: number;
    const reply = (async () =>
      new Response(
        JSON.stringify({
          type: "account",
          data: { ownerAddress: owner, network: "hoodi", nonce: replies },
        }),
      )) as typeof fetch;

    beforeAll(async () => {
      real = await vi.importActual("@/lib/registration/context-account");
      marks = await vi.importActual("@/lib/registration/account-mark");
    });
    beforeEach(() => {
      // as on a newly loaded page: no nonce seen yet
      marks.resetAccountNonceMarks();
      replies = 7;
      // every click's read is the real one, answered by the API's reply
      api.account.mockImplementation(
        (
          ctx: Parameters<AccountModule["readRegistrationAccount"]>[0],
          options: Parameters<AccountModule["readRegistrationAccount"]>[1],
        ) => real.readRegistrationAccount(ctx, { ...options, fetch: reply }),
      );
    });
    afterEach(() => marks.resetAccountNonceMarks());

    /** The page's own account read, made by the registration context hook. */
    const pageReads = async (view: ReturnType<typeof page.open>) => {
      const result = await real.readRegistrationAccount(
        { ...context, ...read } as never,
        { isCurrent: () => true, fetch: reply },
      );
      view.learn({
        account: result.ok
          ? { status: "ready", contextKey: "context", nonce: result.nonce }
          : { status: "failed", contextKey: "context", reason: result.reason },
      });
      return result;
    };

    it("does not ask the wallet when the read at Sign is below the page's own read", async () => {
      const view = page.open(read);
      await ready();
      replies = 8;
      expect(await pageReads(view)).toMatchObject({ ok: true, nonce: 8 });
      // the reply at the click is behind
      replies = 7;
      click(/^Sign$/);
      await page.waitFor(() => expect(shown()).toMatch(BEHIND));
      await quiet();
      expect(shown()).toMatch(/so nothing was signed\. Try again in a minute/);
      expect(shown()).not.toMatch(CHANGED);
      expect(api.requestSignature).not.toHaveBeenCalled();
      expect(command()).toBeNull();
      // the page reads again and gets the same reply: still nothing to copy
      expect(await pageReads(view)).toMatchObject({
        ok: false,
        reason: "nonce-behind",
      });
      await quiet();
      expect(command()).toBeNull();
      expect(button(/^(Copy|Copied)$/)).toBeNull();
      expect(api.requestSignature).not.toHaveBeenCalled();
      // the replies caught up: the request is signed for the current nonce
      replies = 8;
      expect(await pageReads(view)).toMatchObject({ ok: true, nonce: 8 });
      expect(await signed()).toContain(" --nonce 8 ");
      expect(api.requestSignature).toHaveBeenCalledTimes(1);
    });

    it("does not ask the wallet while the replies do not show a registration mined on this page", async () => {
      page.open(read);
      await ready();
      // a registration at nonce 7 was mined: the account is at 8
      marks.raiseAccountNonceMark(marks.accountMarkKey(context as never), 8);
      click(/^Sign$/);
      await page.waitFor(() => expect(shown()).toMatch(BEHIND));
      await quiet();
      expect(api.requestSignature).not.toHaveBeenCalled();
      expect(command()).toBeNull();
      replies = 8;
      expect(await signed()).toContain(" --nonce 8 ");
    });

    it("does not go on with a nonce below one that a Next read during a failed credentials read", async () => {
      page.open(read);
      const text = await signed();
      expect(text).toContain(" --nonce 7 ");
      await copied();
      // the credentials cannot be read, and the account has moved on
      const lookups = api.credentials.mock.calls.length;
      api.credentials.mockRejectedValue(new Error("offline"));
      page.reconnect();
      await page.waitFor(() =>
        expect(api.credentials.mock.calls.length).toBeGreaterThan(lookups),
      );
      await quiet();
      replies = 8;
      const UNREAD = /could not read the validators' withdrawal credentials/;
      click(/^DKG Ceremony Initiated$/);
      await page.waitFor(() => expect(shown()).toMatch(UNREAD));
      expect(button(/^Validators Removed$/)).toBeNull();
      // the credentials are back, and the next reply is behind
      api.credentials.mockResolvedValue(credential("0x02"));
      click(/^Retry$/);
      await page.waitFor(() => expect(shown()).not.toMatch(UNREAD));
      replies = 7;
      click(/^DKG Ceremony Initiated$/);
      await page.waitFor(() => expect(shown()).toMatch(BEHIND));
      await quiet();
      expect(shown()).toMatch(
        /so you cannot continue yet\. Try again in a minute/,
      );
      expect(button(/^Validators Removed$/)).toBeNull();
      // nor is the command copied again
      writes.length = 0;
      click(/^(Copy|Copied)$/);
      await page.waitFor(() =>
        expect(shown()).toMatch(
          /so nothing was copied\. Try again in a minute/,
        ),
      );
      await quiet();
      expect(writes.filter(Boolean)).toEqual([]);
      // the replies caught up: the signature is for a used nonce
      replies = 8;
      click(/^(Copy|Copied)$/);
      await page.waitFor(() => expect(shown()).toMatch(CHANGED));
      expect(button(/^Validators Removed$/)).toBeNull();
      expect(command()).toBeNull();
      expect(button(/^Sign$/)).toBeTruthy();
    });
  });

  describe("after the ceremony started", () => {
    /** Signs, copies and goes on to the "remove" or the "register" step. */
    const startedAt = async (step: "remove" | "register") => {
      const text = await signed();
      await copied();
      click(/^DKG Ceremony Initiated$/);
      await page.waitFor(() =>
        expect(button(/^Validators Removed$/)).toBeTruthy(),
      );
      if (step === "register") {
        click(/^Validators Removed$/);
        await page.screen.findByRole("link", { name: /Register Validator/ });
      }
      return text;
    };
    const atStep = (step: "remove" | "register") =>
      step === "remove"
        ? button(/^Validators Removed$/)
        : page.screen.queryByRole("link", { name: /Register Validator/ });
    /** A click on the copy button, whatever it says, and what it wrote. */
    const copyAgain = async () => {
      const before = writes.length;
      click(/^(Copy|Copied)$/);
      await quiet();
      return writes.slice(before).filter(Boolean);
    };
    const STEPS = ["remove", "register"] as const;
    const BLOCKS = ["wrong-chain", "no-chain-data", "stalled-head"];

    describe.each(STEPS)("in the %s step", (step) => {
      it.each(BLOCKS)(
        "keeps the step when the context is lost for a moment (%s), and copies nothing meanwhile",
        async (reason) => {
          const view = page.open();
          const text = await startedAt(step);
          view.lose(reason);
          await quiet();
          expect(atStep(step)).toBeTruthy();
          expect(button(/^Sign$/)).toBeNull();
          // nothing that needs the context acts without it
          expect(await copyAgain()).toEqual([]);
          expect(api.requestSignature).toHaveBeenCalledTimes(1);
          // the same context comes back
          view.learn({});
          await quiet();
          expect(atStep(step)).toBeTruthy();
          expect(button(/^Sign$/)).toBeNull();
          expect(shown()).not.toMatch(CHANGED);
          expect(command()).toBe(text);
          expect(await copyAgain()).toEqual([text]);
          expect(api.requestSignature).toHaveBeenCalledTimes(1);
        },
      );

      it("keeps the step after one failed credentials read, and copies nothing until a good one", async () => {
        page.open();
        const text = await startedAt(step);
        const lookups = api.credentials.mock.calls.length;
        api.credentials.mockRejectedValue(new Error("offline"));
        page.reconnect();
        await page.waitFor(() =>
          expect(api.credentials.mock.calls.length).toBeGreaterThan(lookups),
        );
        await quiet();
        expect(atStep(step)).toBeTruthy();
        expect(button(/^Sign$/)).toBeNull();
        expect(await copyAgain()).toEqual([]);
        api.credentials.mockResolvedValue(credential("0x02"));
        page.reconnect();
        await quiet();
        expect(atStep(step)).toBeTruthy();
        expect(shown()).not.toMatch(CHANGED);
        expect(command()).toBe(text);
        expect(await copyAgain()).toEqual([text]);
        expect(api.requestSignature).toHaveBeenCalledTimes(1);
      });

      it("goes back to signing for another context", async () => {
        const view = page.open();
        await startedAt(step);
        view.lose("wrong-chain");
        await quiet();
        expect(atStep(step)).toBeTruthy();
        // another owner, network or mode
        view.learn({ context: { key: "another" } });
        await page.waitFor(() => expect(shown()).toMatch(CHANGED));
        expect(atStep(step)).toBeNull();
        expect(command()).toBeNull();
        expect(button(/^Sign$/)).toBeTruthy();
      });

      it.each([
        ["another type", credential("0x01")],
        ["another address", credential("0x02", owner)],
        ["none", { withdraw_credentials: `0x00${"11".repeat(31)}` }],
      ])(
        "goes back to signing when a good read gives other credentials (%s)",
        async (_, other) => {
          page.open();
          await startedAt(step);
          // a failed read first: it alone changes nothing
          api.credentials.mockRejectedValue(new Error("offline"));
          page.reconnect();
          await quiet();
          expect(atStep(step)).toBeTruthy();
          api.credentials.mockResolvedValue(other);
          page.reconnect();
          await page.waitFor(() => expect(atStep(step)).toBeNull());
          await quiet();
          expect(command()).toBeNull();
          expect(button(/^(Copy|Copied)$/)).toBeNull();
        },
      );
    });
  });
});
