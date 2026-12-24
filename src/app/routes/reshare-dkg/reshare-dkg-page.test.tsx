/**
 * The resign and reshare page that mainnet uses (today's flow, without share
 * proofs): what it asks of the API and the wallet on Sign, which command it
 * shows for what was signed, and what a changed or a failed credentials read
 * does to it. The API, the wallet, the operators' health and the browser's
 * copy command are stand-ins; the entry page, the page, its steps, the credentials
 * lookup, the message the wallet signs and the command builder are the real
 * ones.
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
const signature = `0x${"ab".repeat(65)}`;
const clusterHash = createClusterHash(owner, [11, 25, 37, 42]);
const PROOF_PAGE = "The resign page with share proofs";

const api = vi.hoisted(() => ({
  credentials: vi.fn(),
  nonce: vi.fn(),
  /** The wallet's answer to a request to sign a message. */
  sign: vi.fn(),
  /** Every text the page copied, in order. */
  copies: [] as string[],
  contractWallet: false,
  /** The cluster's operators and the ones a reshare moves to. */
  selection: { operators: [], newOperators: [], selectedOs: "mac" } as {
    operators: object[];
    newOperators: object[];
    selectedOs: string;
  },
  health: [] as object[],
}));
vi.mock("@/api/validators", () => ({
  getValidatorsWithdrawCredentials: api.credentials,
}));
vi.mock("@/api/account.ts", () => ({ getOwnerNonce: api.nonce }));
vi.mock("wagmi", async (original) => ({
  ...(await original<object>()),
  useChainId: () => 1,
  useSignMessage: () => ({ signMessageAsync: api.sign, isPending: false }),
}));
vi.mock("@wagmi/core", async (original) => ({
  ...(await original<object>()),
  getChainId: () => 1,
}));
vi.mock("@/hooks/account/use-account.ts", () => {
  const account = { address: "0x1111111111111111111111111111111111111111" };
  return {
    useAccount: () => ({ ...account, chainId: 1 }),
    isContractWallet: () => api.contractWallet,
  };
});
vi.mock("@/hooks/use-ssv-account.ts", () => ({
  useSSVAccount: () => ({ data: undefined }),
}));
vi.mock("@/hooks/use-ssv-network-details", () => {
  const details = () => ({ networkId: 1 });
  return { useSSVNetworkDetails: details, getSSVNetworkDetails: details };
});
vi.mock("@/hooks/use-registration-context", () => ({
  // mainnet does not ask for it
  useRegistrationContext: () => ({
    result: { ok: false, reason: "wrong-chain" },
  }),
}));
vi.mock("@/hooks/cluster/use-cluster-page-params.ts", () => ({
  useClusterPageParams: () => ({ clusterHash }),
}));
vi.mock("@/hooks/use-reshare-dkg.ts", () => {
  const data = { proofs, validators };
  return {
    useReshareDkg: () => ({
      proofsQuery: { isSuccess: true, isLoading: false, data },
    }),
  };
});
vi.mock("@/guard/bulk-action-guard.tsx", () => {
  const state = { dkgReshareState: api.selection };
  return {
    useBulkActionContext: Object.assign(
      () => ({ dkgReshareState: api.selection }),
      { state },
    ),
  };
});
vi.mock("@/guard/register-validator-guard.tsx", () => ({
  useRegisterValidatorContext: {
    state: { selectedOperatorsIds: [1], clusterSize: 4 },
  },
}));
vi.mock("@/hooks/operator/use-operator-dkg-health.ts", () => ({
  useOperatorsDKGHealth: () => ({
    data: api.health,
    isLoading: false,
    canUseAddresses: true,
  }),
}));
vi.mock("@/signals/modal.ts", () => ({
  useMultisigTransactionModal: { state: { open: () => {}, close: () => {} } },
}));
vi.mock("@/app/routes/reshare-dkg/proof-reshare.tsx", () => ({
  default: () => PROOF_PAGE,
}));
vi.mock("@/app/routes/create-cluster/ceremony-summary.tsx", () => ({
  default: () => null,
}));
vi.mock("@/components/ui/container.tsx", () => ({
  Container: ({ children }: { children: unknown }) => children,
}));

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
  return {
    ...testing,
    dkg,
    /** The connection drops and comes back, which reads the credentials again. */
    reconnect: () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    },
    open: () =>
      testing.render(
        createElement(
          StrictMode,
          null,
          createElement(
            QueryClientProvider,
            { client: new QueryClient() },
            createElement(MemoryRouter, null, createElement(Page)),
          ),
        ),
      ),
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

const UNCONFIRMED = /could not confirm 0x01 or 0x02 withdrawal credentials/;
const COPY_BLOCKED = /so the command cannot be copied yet/;

describe("resign and reshare on mainnet", () => {
  let page: Awaited<ReturnType<typeof loadPage>>;
  let restore: () => void;

  beforeAll(async () => {
    const dom = await installDom();
    restore = dom.restore;
    // the page copies with the browser's "copy" command, on the text selected
    document.execCommand = () => {
      api.copies.push(String(document.getSelection()));
      return true;
    };
    page = await loadPage();
  }, 30_000);

  afterAll(() => {
    restore();
  });

  beforeEach(() => {
    api.copies.length = 0;
    api.contractWallet = false;
    Object.assign(api.selection, {
      operators,
      newOperators: [],
      selectedOs: "mac",
    });
    api.health = [...operators, ...others].map(({ id }) => ({
      id: String(id),
      isEthClientConnected: true,
      version: "v3.1.1",
    }));
    api.credentials.mockReset().mockResolvedValue(credential("0x02"));
    api.nonce.mockReset().mockResolvedValue(7);
    api.sign.mockReset().mockResolvedValue(signature);
  });
  afterEach(() => page.cleanup());

  const byTestId = <T extends HTMLElement>(id: string) =>
    document.querySelector<T>(`[data-testid="${id}"]`);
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
  const balance = () =>
    byTestId<HTMLInputElement>("reshare-dkg-effective-balance-input");
  const enterBalance = (eth: string) =>
    page.fireEvent.input(balance()!, { target: { value: eth } });
  const signed = async () => {
    await ready();
    click(/^Sign$/);
    await page.waitFor(() => expect(command()).toBeTruthy());
    return command()!;
  };
  /** Signs, copies the command and opens the "remove validators" step. */
  const started = async () => {
    const text = await signed();
    click(/^Copy$/);
    await page.waitFor(() => expect(button(/^Copied$/)).toBeTruthy());
    click(/^DKG Ceremony Initiated$/);
    await page.waitFor(() =>
      expect(button(/^My Validator Has Been Removed$/)).toBeTruthy(),
    );
    return text;
  };
  /** The message the wallet signs for a request with these values. */
  const messageFor = (
    type: "0x01" | "0x02",
    amount: number,
    nonce = 7,
    newOperators?: object[],
  ) =>
    page.dkg.getSignaturePayload([
      {
        messageData: {
          publicKey,
          oldOperators: operators,
          chainId: "0x00000000",
          withdrawalCredentials: credential(type).withdraw_credentials,
          ownerAddress: owner,
          nonce,
          amount,
          ...(newOperators ? { newOperators } : {}),
        } as never,
        proofs: proofs as never,
      },
    ]);
  const reshare = () => {
    Object.assign(api.selection, { newOperators: others });
  };

  it("gives mainnet today's page, whatever the registration context says", async () => {
    page.open();
    await ready();
    expect(shown()).not.toContain(PROOF_PAGE);
    expect(shown()).toContain("Compounding (0x02)");
    expect(shown()).toContain(address);
    expect(api.credentials).toHaveBeenCalledWith([publicKey]);
    // nothing is asked of the wallet before a click
    expect(api.sign).not.toHaveBeenCalled();
    expect(command()).toBeNull();
  });

  describe("signing with the connected wallet", () => {
    it("asks the wallet once, for the credentials read at the click and the amount entered", async () => {
      page.open();
      await ready();
      enterBalance("64");
      const lookups = api.credentials.mock.calls.length;
      const wallet = deferred<string>();
      api.sign.mockReturnValue(wallet.promise);
      click(/^Sign$/);
      click(/^Sign$/);
      await page.waitFor(() => expect(api.sign).toHaveBeenCalledTimes(1));
      // the credentials were read again, before the wallet was asked
      expect(api.credentials.mock.calls.length).toBeGreaterThan(lookups);
      expect(lastCall(api.credentials)).toBeLessThan(lastCall(api.sign));
      expect(api.nonce).toHaveBeenCalledWith(owner);
      expect(api.sign).toHaveBeenCalledWith({
        message: messageFor("0x02", 64_000_000_000),
      });
      expect(command()).toBeNull();
      wallet.resolve(signature);
      await page.waitFor(() => expect(command()).toBeTruthy());
      await quiet();
      expect(api.sign).toHaveBeenCalledTimes(1);
      // the command names what was signed
      const text = command()!;
      expect(text).toContain(
        'docker pull ssvlabs/ssv-dkg:v3.1.1 && docker run --rm -v "$(pwd)":/ssv-dkg/data -it "ssvlabs/ssv-dkg:v3.1.1" resign ',
      );
      expect(text).toContain(` --withdrawAddress ${address} `);
      expect(text).toContain(` --owner ${owner} `);
      expect(text).toContain(" --nonce 7 ");
      expect(text).toContain(" --network mainnet ");
      expect(text).toContain(" --operatorIDs 11,25,37,42 ");
      expect(text).not.toContain("--newOperatorIDs");
      expect(text).toContain(" --compounding --amount 64000000000 ");
      expect(text).toContain(` --signatures ${signature.slice(2)} `);
      for (const { id } of operators) {
        expect(text).toContain(`"ip":"https://operator-${id}:3030"`);
      }
    });

    it("signs 32 ETH and gives no compounding flags for 0x01 credentials", async () => {
      api.credentials.mockResolvedValue(credential("0x01"));
      page.open();
      await ready();
      expect(shown()).toContain("Regular Withdrawals (0x01)");
      expect(balance()).toBeNull();
      const text = await signed();
      expect(api.sign).toHaveBeenCalledWith({
        message: messageFor("0x01", 32_000_000_000),
      });
      expect(text).toContain(` --withdrawAddress ${address} `);
      expect(text).not.toMatch(/--compounding|--amount/);
    });

    it("signs a reshare for both operator sets and names them in the command", async () => {
      reshare();
      api.nonce.mockResolvedValue(12);
      page.open();
      const text = await signed();
      expect(api.sign).toHaveBeenCalledTimes(1);
      expect(api.sign).toHaveBeenCalledWith({
        message: messageFor("0x02", 32_000_000_000, 12, others),
      });
      expect(text).toContain('"ssvlabs/ssv-dkg:v3.1.1" reshare ');
      expect(text).toContain(` --owner ${owner} --nonce 12 `);
      expect(text).toContain(" --operatorIDs 11,25,37,42 ");
      expect(text).toContain(" --newOperatorIDs 51,52,53,54 ");
      expect(text).toContain(" --compounding --amount 32000000000 ");
      for (const { id } of [...operators, ...others]) {
        expect(text).toContain(`"ip":"https://operator-${id}:3030"`);
      }
    });

    it("copies exactly the command shown, and goes on to removing and registering", async () => {
      page.open();
      const text = await signed();
      expect(button(/^DKG Ceremony Initiated$/)).toHaveProperty(
        "disabled",
        true,
      );
      click(/^Copy$/);
      await page.waitFor(() => expect(button(/^Copied$/)).toBeTruthy());
      expect(api.copies.filter(Boolean)).toEqual([text]);
      click(/^DKG Ceremony Initiated$/);
      await page.waitFor(() =>
        expect(button(/^My Validator Has Been Removed$/)).toBeTruthy(),
      );
      click(/^My Validator Has Been Removed$/);
      const register = await page.waitFor(() => {
        const link = byTestId("reshare-dkg-step-4-register-btn");
        expect(link).toBeTruthy();
        return link!;
      });
      expect(register.getAttribute("href")).toBe(
        `/join/validator/${clusterHash}/keyshares`,
      );
      expect(api.sign).toHaveBeenCalledTimes(1);
    });
  });

  describe("a contract wallet's signature", () => {
    const pasted = `0x${"cd".repeat(130)}`;
    const openPaste = async () => {
      click(/^I Already Have Signatures$/);
      return page.waitFor(() => {
        const input = byTestId<HTMLInputElement>(
          "reshare-dkg-signature-modal-input",
        );
        expect(input).toBeTruthy();
        return input!;
      });
    };

    it("is taken as pasted, for the credentials read at the click", async () => {
      api.contractWallet = true;
      page.open();
      await ready();
      enterBalance("64");
      const lookups = api.credentials.mock.calls.length;
      const input = await openPaste();
      // opening the form read the credentials again
      expect(api.credentials.mock.calls.length).toBeGreaterThan(lookups);
      const opened = api.credentials.mock.calls.length;
      page.fireEvent.change(input, { target: { value: pasted } });
      await page.waitFor(() =>
        expect(button(/^Submit$/)).toHaveProperty("disabled", false),
      );
      click(/^Submit$/);
      await page.waitFor(() => expect(command()).toBeTruthy());
      // and so did Submit
      expect(api.credentials.mock.calls.length).toBeGreaterThan(opened);
      expect(api.sign).not.toHaveBeenCalled();
      const text = command()!;
      expect(text).toContain(` --signatures ${pasted.slice(2)} `);
      expect(text).toContain(` --withdrawAddress ${address} `);
      expect(text).toContain(" --compounding --amount 64000000000 ");
      expect(text).toContain(" --nonce 7 ");
      expect(text).toContain(" --operatorIDs 11,25,37,42 ");
    });

    it("is not taken when the API gives other credentials at Submit", async () => {
      api.contractWallet = true;
      page.open();
      await ready();
      const input = await openPaste();
      page.fireEvent.change(input, { target: { value: pasted } });
      await page.waitFor(() =>
        expect(button(/^Submit$/)).toHaveProperty("disabled", false),
      );
      api.credentials.mockResolvedValue(credential("0x01", owner));
      click(/^Submit$/);
      await page.waitFor(() =>
        expect(shown()).toContain("Regular Withdrawals (0x01)"),
      );
      await quiet();
      expect(command()).toBeNull();
      expect(api.sign).not.toHaveBeenCalled();
    });

    it("asks the wallet for the request on Sign, without a command until the signature is pasted", async () => {
      api.contractWallet = true;
      // a multisig's wallet answers with the hash of its own transaction
      api.sign.mockReturnValue(new Promise(() => {}));
      page.open();
      await ready();
      click(/^Sign$/);
      await page.waitFor(() => expect(api.sign).toHaveBeenCalledTimes(1));
      expect(api.sign).toHaveBeenCalledWith({
        message: messageFor("0x02", 32_000_000_000),
      });
      await quiet();
      expect(command()).toBeNull();
    });
  });

  describe("a changed credentials read", () => {
    it("does not ask the wallet when the API gives other credentials at the click", async () => {
      page.open();
      await ready();
      api.credentials.mockResolvedValue(credential("0x01", owner));
      click(/^Sign$/);
      await page.waitFor(() =>
        expect(shown()).toContain("Regular Withdrawals (0x01)"),
      );
      await quiet();
      expect(api.sign).not.toHaveBeenCalled();
      expect(command()).toBeNull();
      // the next signature is for the credentials shown now
      const text = await signed();
      expect(api.sign).toHaveBeenCalledWith({
        message: page.dkg.getSignaturePayload([
          {
            messageData: {
              publicKey,
              oldOperators: operators,
              chainId: "0x00000000",
              withdrawalCredentials: credential("0x01", owner)
                .withdraw_credentials,
              ownerAddress: owner,
              nonce: 7,
              amount: 32_000_000_000,
            } as never,
            proofs: proofs as never,
          },
        ]),
      });
      expect(text).toContain(` --withdrawAddress ${owner} `);
      expect(text).not.toContain("--compounding");
    });

    it.each([
      ["another type", credential("0x01")],
      ["another address", credential("0x02", owner)],
    ])(
      "discards the signature and the command for %s, also after the ceremony started",
      async (_, other) => {
        page.open();
        await started();
        api.credentials.mockResolvedValue(other);
        page.reconnect();
        await page.waitFor(() => expect(button(/^Sign$/)).toBeTruthy());
        await ready();
        expect(command()).toBeNull();
        expect(button(/^My Validator Has Been Removed$/)).toBeNull();
        expect(api.sign).toHaveBeenCalledTimes(1);
      },
    );
  });

  describe("credentials that are not 0x01 or 0x02", () => {
    it.each([
      ["0x00 credentials", { withdraw_credentials: `0x00${"11".repeat(31)}` }],
      ["no credentials", { withdraw_credentials: "" }],
    ])(
      "offers no Sign for %s, and does not say that a Retry helps",
      async (_, reply) => {
        api.credentials.mockResolvedValue(reply);
        page.open();
        await page.waitFor(() =>
          expect(shown()).toMatch(
            /found no 0x01 or 0x02 withdrawal credentials/,
          ),
        );
        await quiet();
        expect(shown()).toMatch(/Retry gives the same answer/);
        expect(shown()).not.toMatch(/Retry before signing/);
        expect(button(/^Sign$/)).toHaveProperty("disabled", true);
        click(/^Sign$/);
        await quiet();
        expect(api.sign).not.toHaveBeenCalled();
        expect(command()).toBeNull();
      },
    );
  });

  describe("a failed credentials read", () => {
    const fail = () => api.credentials.mockRejectedValue(new Error("offline"));
    const recover = () => api.credentials.mockResolvedValue(credential("0x02"));

    it("at the click, asks the wallet nothing and keeps what the owner entered", async () => {
      page.open();
      await ready();
      enterBalance("64");
      fail();
      click(/^Sign$/);
      await page.waitFor(() => expect(shown()).toMatch(UNCONFIRMED));
      await quiet();
      expect(shown()).toMatch(/Retry before signing/);
      expect(api.sign).not.toHaveBeenCalled();
      expect(command()).toBeNull();
      expect(button(/^Sign$/)).toHaveProperty("disabled", true);
      // a click that gets through all the same signs nothing
      click(/^Sign$/);
      await quiet();
      expect(api.sign).not.toHaveBeenCalled();
      recover();
      click(/^Retry$/);
      await ready();
      expect(balance()!.value).toBe("64");
      const text = await signed();
      expect(api.sign).toHaveBeenCalledWith({
        message: messageFor("0x02", 64_000_000_000),
      });
      expect(text).toContain(" --compounding --amount 64000000000 ");
    });

    it("keeps the signature and the command, and copies nothing until the next good read", async () => {
      page.open();
      await ready();
      enterBalance("64");
      const text = await signed();
      fail();
      page.reconnect();
      await page.waitFor(() => expect(shown()).toMatch(COPY_BLOCKED));
      await quiet();
      expect(command()).toBe(text);
      expect(button(/^Sign$/)).toBeNull();
      expect(button(/^Copy$/)).toHaveProperty("disabled", true);
      click(/^Copy$/);
      await quiet();
      expect(api.copies.filter(Boolean)).toEqual([]);
      expect(button(/^Copied$/)).toBeNull();
      expect(button(/^DKG Ceremony Initiated$/)).toHaveProperty(
        "disabled",
        true,
      );
      recover();
      click(/^Retry$/);
      await page.waitFor(() =>
        expect(button(/^Copy$/)).toHaveProperty("disabled", false),
      );
      expect(shown()).not.toMatch(COPY_BLOCKED);
      expect(command()).toBe(text);
      click(/^Copy$/);
      await page.waitFor(() => expect(button(/^Copied$/)).toBeTruthy());
      expect(api.copies.filter(Boolean)).toEqual([text]);
      // the same signature all along
      expect(api.sign).toHaveBeenCalledTimes(1);
    });

    it("keeps the open step after the ceremony started", async () => {
      page.open();
      const text = await started();
      fail();
      page.reconnect();
      await page.waitFor(() =>
        expect(button(/^Copied$/)).toHaveProperty("disabled", true),
      );
      await quiet();
      expect(button(/^My Validator Has Been Removed$/)).toBeTruthy();
      expect(button(/^Sign$/)).toBeNull();
      expect(command()).toBe(text);
      recover();
      page.reconnect();
      await page.waitFor(() =>
        expect(button(/^Copied$/)).toHaveProperty("disabled", false),
      );
      expect(button(/^My Validator Has Been Removed$/)).toBeTruthy();
      expect(command()).toBe(text);
      expect(api.sign).toHaveBeenCalledTimes(1);
    });

    it("starts again when the next good read gives other credentials", async () => {
      page.open();
      await started();
      fail();
      page.reconnect();
      await page.waitFor(() =>
        expect(button(/^Copied$/)).toHaveProperty("disabled", true),
      );
      api.credentials.mockResolvedValue(credential("0x01"));
      page.reconnect();
      await page.waitFor(() =>
        expect(shown()).toContain("Regular Withdrawals (0x01)"),
      );
      await ready();
      expect(command()).toBeNull();
      expect(button(/^My Validator Has Been Removed$/)).toBeNull();
    });
  });
});
