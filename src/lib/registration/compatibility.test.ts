/**
 * Registration context: the SSV deployment, signing mode and owner that a
 * validator registration is bound to, and the legacy registration path that
 * must keep working unchanged.
 *
 * Expected values come from outside the code under test:
 * - the reviewed deployment addresses (production Hoodi registry and views,
 *   stage Hoodi registry and views, and the previous Hoodi contracts that
 *   must no longer be accepted),
 * - the build configuration in the deployment workflow, read from the file,
 * - the node's fork schedule: the share proof of possession activates at the
 *   start of Hoodi epoch 143616 (genesis 1742213400, 32 slots of 12 seconds),
 *   placed by the block timestamp of the registration,
 * - the legacy SDK output and ABI measured on the base revision.
 *
 * Tests named "legacy: ..." use only modules that already exist before the
 * registration context, so the same file also measures the base revision.
 * The registration modules are imported dynamically for that reason.
 */
import {
  createCipheriv,
  createHash,
  generateKeyPairSync,
  pbkdf2Sync,
} from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { afterAll, afterEach, beforeAll, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { KeyShares, KeySharesItem, SSVKeys } from "@ssv-labs/ssv-sdk/keys";
import { keysharesSchema } from "@/lib/zod/keyshares";
import { SetterABI } from "@/lib/abi/setter";
import {
  getAddress,
  toFunctionSelector,
  type AbiFunction,
  type Address,
} from "viem";

// Type-only: erased at runtime, the modules are loaded in the suites below.
import type * as ContextExports from "./context";
import type * as AccountExports from "./context-account";
import type * as SessionExports from "./context-session";
import type * as ChainExports from "./context-chain";
import type * as SdkExports from "./sdk";
import type * as ReactExports from "react";
import type * as ReactDomClientExports from "react-dom/client";
import type * as HookExports from "@/hooks/use-registration-context";

type ContextModule = typeof ContextExports;
type AccountModule = typeof AccountExports;
type SessionModule = typeof SessionExports;
type ChainModule = typeof ChainExports;
type SdkModule = typeof SdkExports;
type ReactModule = typeof ReactExports;
type ReactDomClientModule = typeof ReactDomClientExports;
type HookModule = typeof HookExports;

const repoFile = (relative: string) =>
  fileURLToPath(new URL(`../../../${relative}`, import.meta.url));

const sha256Hex = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");

// ---------------------------------------------------------------------------
// Independent expectations
// ---------------------------------------------------------------------------

const HOODI_CHAIN_ID = 560048;
const PROD_API = "https://api.ssv.network/api";
const PROD_REGISTRY = "0x80b1D93D1b27d0C2f6Bf11F8A29337537De575d2";
const PROD_VIEWS = "0x1CF2b0faf2137CeEfC308D79b0f5ed5EF8025D64";
const STAGE_REGISTRY = "0xA1563c18f5d95E82c5BA0512416722EA8243Ae27";
const STAGE_VIEWS = "0xC3FB0e84883C0634E5B34186880F697a969DF58D";
// Previous Hoodi contracts: a build still pointing at them must not resolve.
const OLD_PROD_REGISTRY = "0x58410Bef803ECd7E63B23664C586A6DB72DAf59c";
const OLD_PROD_VIEWS = "0x5AdDb3f1529C5ec70D77400499eE4bbF328368fe";
const OLD_STAGE_REGISTRY = "0xc07B3E9671f884FDa67E1e7D43d952E0e1369fd8";
const OLD_STAGE_VIEWS = "0x3234e84b7d1eE1AF8b586E26814d4e268336D142";

const HOODI_GENESIS = 1742213400;
const SECONDS_PER_EPOCH = 32 * 12;
const FORK_EPOCH = 143616;
const ACTIVATION = HOODI_GENESIS + FORK_EPOCH * SECONDS_PER_EPOCH;
const HOLD_START = ACTIVATION - 2 * SECONDS_PER_EPOCH;
const MAX_HEAD_AGE = 120;

const OWNER_A = getAddress("0x1111111111111111111111111111111111111111");
const OWNER_B = getAddress("0x2222222222222222222222222222222222222222");

type Entry = {
  networkId: number;
  api: string;
  apiVersion: string;
  apiNetwork: string;
  setterContractAddress?: string;
  getterContractAddress?: string;
  [key: string]: unknown;
};

/**
 * Reads the network arrays the deployment workflow builds for production and
 * stage. Secrets become a placeholder; the stage addresses come from the
 * workflow's own variables.
 */
const readWorkflowNetworks = () => {
  const text = readFileSync(repoFile(".github/workflows/build_deploy.yml"), {
    encoding: "utf8",
  });
  const variable = (name: string) => {
    const match = text.match(new RegExp(`${name}:\\s*"(0x[0-9a-fA-F]{40})"`));
    if (!match) throw new Error(`workflow variable ${name} not found`);
    return match[1];
  };
  const substitute = (json: string) =>
    json
      .replace(/\$\{\{\s*env\.(\w+)\s*\}\}/g, (_, name: string) =>
        variable(name),
      )
      .replace(/\$\{\{[^}]*\}\}/g, "placeholder");

  const prodBlock = text.match(/PROD_SSV_NETWORKS: >\n([\s\S]*?\])\n/);
  if (!prodBlock) throw new Error("production network array not found");
  const prod = JSON.parse(
    substitute(prodBlock[1].replace(/\\"/g, '"').replace(/\s+/g, " ")),
  ) as Entry[];

  const stageLine = text.match(/STAGE_SSV_NETWORKS=(\[.*\])' >> \$GITHUB_ENV/);
  if (!stageLine) throw new Error("stage network array not found");
  const stage = JSON.parse(substitute(stageLine[1])) as Entry[];
  return { prod, stage };
};

const workflow = readWorkflowNetworks();
const PROD_HOODI = workflow.prod.find((n) => n.networkId === HOODI_CHAIN_ID)!;
const PROD_MAINNET = workflow.prod.find((n) => n.networkId === 1)!;
const STAGE_HOODI = workflow.stage.find((n) => n.networkId === HOODI_CHAIN_ID)!;

const apiBase = (entry: Entry) =>
  `${entry.api.replace(/\/+$/, "")}/${entry.apiVersion}/${entry.apiNetwork}`;

const observation = (
  headTimestamp: number,
  finalizedTimestamp: number,
  chainId = HOODI_CHAIN_ID,
) => ({
  chainId,
  headNumber: BigInt(headTimestamp - HOODI_GENESIS) / 12n,
  headTimestamp,
  finalizedNumber: BigInt(finalizedTimestamp - HOODI_GENESIS) / 12n,
  finalizedTimestamp,
});

const inputsFor = (
  entry: Entry | undefined,
  overrides: Record<string, unknown> = {},
) => ({
  entry,
  walletChainId: entry?.networkId,
  owner: OWNER_A as Address | undefined,
  isConnected: true,
  observation: observation(HOLD_START - 1000, HOLD_START - 1100),
  chainReadFailed: false,
  hostNow: HOLD_START - 1000 + 5,
  ...overrides,
});

// ---------------------------------------------------------------------------
// Legacy path, measured identically on the base revision
// ---------------------------------------------------------------------------

const DISPOSABLE_PASSWORD = "disposable-keystore-password";

/** EIP-2335 keystore (pbkdf2, aes-128-ctr) for a disposable secret key. */
const disposableKeystore = (label: string) => {
  const secret = createHash("sha256").update(`validator:${label}`).digest();
  secret[0] &= 0x3f; // below the BLS12-381 group order
  const salt = createHash("sha256").update(`salt:${label}`).digest();
  const iv = createHash("sha256")
    .update(`iv:${label}`)
    .digest()
    .subarray(0, 16);
  const key = pbkdf2Sync(
    Buffer.from(DISPOSABLE_PASSWORD),
    salt,
    1024,
    32,
    "sha256",
  );
  const cipher = createCipheriv("aes-128-ctr", key.subarray(0, 16), iv);
  const message = Buffer.concat([cipher.update(secret), cipher.final()]);
  const checksum = sha256Hex(Buffer.concat([key.subarray(16, 32), message]));
  return {
    secretHex: `0x${secret.toString("hex")}`,
    json: JSON.stringify({
      crypto: {
        kdf: {
          function: "pbkdf2",
          params: {
            dklen: 32,
            c: 1024,
            prf: "hmac-sha256",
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
      pubkey: "",
      path: "m/12381/3600/0/0/0",
      uuid: "00000000-0000-4000-8000-000000000000",
      version: 4,
    }),
  };
};

const disposableOperators = (count: number, firstId = 1) =>
  Array.from({ length: count }, (_, i) => {
    const { publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "pkcs1", format: "pem" },
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
    });
    return {
      id: firstId + i, // ascending, as the wizard supplies them
      operatorKey: Buffer.from(publicKey).toString("base64"),
    };
  });

const legacySplit = async (label: string, operatorCount: number, nonce = 7) => {
  const keystore = disposableKeystore(label);
  const ssvKeys = new SSVKeys();
  const { privateKey, publicKey } = await ssvKeys.extractKeys(
    keystore.json,
    DISPOSABLE_PASSWORD,
  );
  const operators = disposableOperators(operatorCount, 100);
  const threshold = await ssvKeys.createThreshold(privateKey, operators);
  const encryptedShares = await ssvKeys.encryptShares(
    operators,
    threshold.shares,
  );
  const item = new KeySharesItem();
  const payload = (await item.buildPayload(
    { publicKey: threshold.publicKey, operators, encryptedShares },
    { ownerAddress: OWNER_A, ownerNonce: nonce, privateKey },
  )) as { sharesData: string; publicKey: string; operatorIds: number[] };
  return {
    keystore,
    privateKey,
    publicKey,
    threshold,
    operators,
    item,
    payload,
  };
};

describe("legacy registration path", () => {
  it("legacy: existing call sites keep the legacy SDK pinned at 0.1.3", () => {
    const pkg = JSON.parse(readFileSync(repoFile("package.json"), "utf8"));
    expect(pkg.dependencies["@ssv-labs/ssv-sdk"]).toBe("0.1.3");
    const installed = JSON.parse(
      readFileSync(
        repoFile("node_modules/@ssv-labs/ssv-sdk/package.json"),
        "utf8",
      ),
    );
    expect(installed.version).toBe("0.1.3");
  });

  it("legacy: a mainnet keystore splits into the legacy shares layout for 4, 7, 10 and 13 operators", async () => {
    for (const count of [4, 7, 10, 13]) {
      const split = await legacySplit(`mainnet-${count}`, count);
      expect(split.privateKey).toBe(split.keystore.secretHex);
      expect(split.payload.publicKey).toBe(split.publicKey);
      expect(split.payload.operatorIds).toEqual(
        split.operators.map((o) => o.id).sort((a, b) => a - b),
      );
      // signature ‖ share public keys ‖ encrypted shares, no proofs
      expect(split.payload.sharesData).toMatch(/^0x[0-9a-f]+$/);
      expect((split.payload.sharesData.length - 2) / 2).toBe(
        96 + (48 + 256) * count,
      );
    }
  }, 120_000);

  it("legacy: the registration signature binds the owner and the full nonce", async () => {
    for (const nonce of [0, 1, 65535]) {
      const split = await legacySplit(`nonce-${nonce}`, 4, nonce);
      const check = (ownerAddress: string, ownerNonce: number) =>
        split.item.validateSingleShares(split.payload.sharesData, {
          ownerAddress,
          ownerNonce,
          publicKey: split.publicKey,
        });
      await expect(check(OWNER_A, nonce)).resolves.toBeUndefined();
      await expect(
        check(OWNER_A.toLowerCase(), nonce),
      ).resolves.toBeUndefined();
      await expect(check(OWNER_A, nonce + 1)).rejects.toThrow();
      await expect(check(OWNER_A, nonce + 65536)).rejects.toThrow();
      await expect(check(OWNER_B, nonce)).rejects.toThrow();
    }
  }, 120_000);

  it("legacy: a keyshares file written by the legacy SDK reads back through the file schema", async () => {
    const split = await legacySplit("file", 4, 3);
    split.item.update({
      ownerAddress: OWNER_A,
      ownerNonce: 3,
      operators: split.operators,
      publicKey: split.publicKey,
    });
    const share = JSON.parse(split.item.toJson());
    for (const version of ["v1.1.0", "v1.2.0"]) {
      const file = {
        version,
        createdAt: "2026-01-01T00:00:00.000Z",
        shares: [share],
      };
      expect(keysharesSchema.safeParse(file).success).toBe(true);
      const items = (await KeyShares.fromJson(file)).list();
      expect(items).toHaveLength(1);
      expect(items[0].payload.sharesData).toBe(split.payload.sharesData);
      expect(items[0].data.ownerNonce).toBe(3);
      expect(getAddress(items[0].data.ownerAddress!)).toBe(OWNER_A);
    }
    expect(
      keysharesSchema.safeParse({ version: "v1.1.0", shares: [share] }).success,
    ).toBe(false);
  }, 120_000);

  it("legacy: registration ABI files and call selectors are unchanged", () => {
    expect(sha256Hex(readFileSync(repoFile("src/lib/abi/setter.ts")))).toBe(
      "c26d1e0e874da43eba2ca99991c99c6dccf5e11889d48e36ae69b60ea406c02f",
    );
    expect(sha256Hex(readFileSync(repoFile("src/lib/abi/getter.ts")))).toBe(
      "b96ab99c1cb7dac9de59c847dc4b734258144dc9d772549b96c19c02eda8328b",
    );
    expect(sha256Hex(readFileSync(repoFile("src/lib/abi/token.ts")))).toBe(
      "4672ba873e1a62dc119eaa95fd7e30194228e98cd57fe379217540dcd7454bb2",
    );
    const fn = (name: string) =>
      SetterABI.find(
        (item) => item.type === "function" && item.name === name,
      ) as AbiFunction;
    expect(toFunctionSelector(fn("registerValidator"))).toBe("0xb84319fd");
    expect(toFunctionSelector(fn("bulkRegisterValidator"))).toBe("0xa1b483ca");
  });
});

// ---------------------------------------------------------------------------
// Deployment resolution
// ---------------------------------------------------------------------------

describe("registration deployment", () => {
  let ctx: ContextModule;
  beforeEach(async () => {
    ctx = await import("./context");
  });

  it("reads the expected tuples from the deployment workflow", () => {
    expect(PROD_HOODI).toMatchObject({
      api: PROD_API,
      apiNetwork: "hoodi",
      explorerUrl: "https://explorer.hoodi.ssv.network/",
      setterContractAddress: PROD_REGISTRY,
      getterContractAddress: PROD_VIEWS,
    });
    expect(STAGE_HOODI).toMatchObject({
      apiNetwork: "hoodi",
      apiVersion: PROD_HOODI.apiVersion,
      explorerUrl: "https://explorer.stage.ssv.network",
      setterContractAddress: STAGE_REGISTRY,
      getterContractAddress: STAGE_VIEWS,
    });
    expect(STAGE_HOODI.api).not.toBe(PROD_API);
    expect(PROD_MAINNET.api).toBe(PROD_API);
    expect(PROD_MAINNET.explorerUrl).toBe("https://explorer.ssv.network");
  });

  it("resolves the production and stage builds to distinct deployments on the same chain and API label", () => {
    const prod = ctx.resolveDeployment(PROD_HOODI);
    const stage = ctx.resolveDeployment(STAGE_HOODI);
    expect(prod).toMatchObject({
      ok: true,
      deployment: {
        name: "hoodi",
        chainId: HOODI_CHAIN_ID,
        registry: PROD_REGISTRY,
        views: PROD_VIEWS,
        activationTimestamp: ACTIVATION,
      },
    });
    expect(stage).toMatchObject({
      ok: true,
      deployment: {
        name: "hoodi-stage",
        chainId: HOODI_CHAIN_ID,
        registry: STAGE_REGISTRY,
        views: STAGE_VIEWS,
        activationTimestamp: ACTIVATION,
      },
    });
  });

  it("rejects a build whose views contract belongs to the other deployment", () => {
    expect(
      ctx.resolveDeployment({
        ...PROD_HOODI,
        getterContractAddress: STAGE_VIEWS,
      }),
    ).toEqual({ ok: false, reason: "views-mismatch" });
    expect(
      ctx.resolveDeployment({
        ...STAGE_HOODI,
        getterContractAddress: PROD_VIEWS,
      }),
    ).toEqual({ ok: false, reason: "views-mismatch" });
  });

  it("rejects a build whose API belongs to the other deployment", () => {
    expect(
      ctx.resolveDeployment({ ...PROD_HOODI, api: STAGE_HOODI.api }),
    ).toEqual({ ok: false, reason: "api-mismatch" });
    expect(ctx.resolveDeployment({ ...STAGE_HOODI, api: PROD_API })).toEqual({
      ok: false,
      reason: "api-mismatch",
    });
    expect(
      ctx.resolveDeployment({ ...PROD_HOODI, apiNetwork: "mainnet" }),
    ).toEqual({ ok: false, reason: "api-mismatch" });
    expect(ctx.resolveDeployment({ ...PROD_HOODI, apiVersion: "v3" })).toEqual({
      ok: false,
      reason: "api-mismatch",
    });
  });

  it("rejects a build whose registry belongs to the other or a previous deployment", () => {
    const cases: [Entry, string][] = [
      [
        { ...PROD_HOODI, setterContractAddress: STAGE_REGISTRY },
        "views-mismatch",
      ],
      [
        { ...STAGE_HOODI, setterContractAddress: PROD_REGISTRY },
        "views-mismatch",
      ],
      [
        {
          ...PROD_HOODI,
          setterContractAddress: OLD_PROD_REGISTRY,
          getterContractAddress: OLD_PROD_VIEWS,
        },
        "registry-mismatch",
      ],
      [
        {
          ...STAGE_HOODI,
          setterContractAddress: OLD_STAGE_REGISTRY,
          getterContractAddress: OLD_STAGE_VIEWS,
        },
        "registry-mismatch",
      ],
    ];
    for (const [entry, reason] of cases) {
      expect(ctx.resolveDeployment(entry)).toEqual({ ok: false, reason });
    }
  });

  it("rejects missing addresses, unknown chains and an absent build entry", () => {
    expect(
      ctx.resolveDeployment({
        ...PROD_HOODI,
        setterContractAddress: undefined,
      }),
    ).toEqual({ ok: false, reason: "registry-mismatch" });
    expect(
      ctx.resolveDeployment({
        ...PROD_HOODI,
        getterContractAddress: undefined,
      }),
    ).toEqual({ ok: false, reason: "views-mismatch" });
    expect(ctx.resolveDeployment({ ...PROD_HOODI, networkId: 17000 })).toEqual({
      ok: false,
      reason: "unknown-network",
    });
    expect(ctx.resolveDeployment(undefined)).toEqual({
      ok: false,
      reason: "unknown-network",
    });
  });

  it("compares addresses by value, not by letter case", () => {
    const lower = ctx.resolveDeployment({
      ...STAGE_HOODI,
      setterContractAddress: STAGE_REGISTRY.toLowerCase(),
      getterContractAddress: STAGE_VIEWS.toLowerCase(),
    });
    expect(lower).toMatchObject({
      ok: true,
      deployment: { name: "hoodi-stage", registry: STAGE_REGISTRY },
    });
  });

  it("keeps mainnet on the legacy mode with its existing build entry", () => {
    const result = ctx.createRegistrationContext(
      inputsFor(PROD_MAINNET, { observation: undefined }),
    );
    expect(result).toMatchObject({
      ok: true,
      context: { deployment: "mainnet", chainId: 1, mode: "legacy" },
    });
    if (!result.ok) throw new Error("unreachable");
    expect(ctx.canRequestWallet(result.context)).toBe(true);
    expect(ctx.popSdkNetwork(result.context)).toBeNull();
  });

  it("names the proof SDK network only for an active proof deployment", () => {
    const at = (entry: Entry, head: number, finalized: number) => {
      const result = ctx.createRegistrationContext(
        inputsFor(entry, {
          observation: observation(head, finalized),
          hostNow: head,
        }),
      );
      if (!result.ok) throw new Error(result.reason);
      return ctx.popSdkNetwork(result.context);
    };
    expect(at(PROD_HOODI, ACTIVATION + 900, ACTIVATION)).toBe("hoodi");
    expect(at(STAGE_HOODI, ACTIVATION + 900, ACTIVATION)).toBe("hoodi-stage");
    expect(at(PROD_HOODI, HOLD_START - 1, HOLD_START - 800)).toBeNull();
    expect(at(STAGE_HOODI, ACTIVATION + 10, ACTIVATION - 1)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Activation timing
// ---------------------------------------------------------------------------

describe("activation timing", () => {
  let ctx: ContextModule;
  beforeEach(async () => {
    ctx = await import("./context");
  });

  const modeAt = (
    entry: Entry,
    head: number,
    finalized: number,
    hostNow = head,
  ) => {
    const result = ctx.createRegistrationContext(
      inputsFor(entry, { observation: observation(head, finalized), hostNow }),
    );
    return result.ok ? result.context.mode : `blocked:${result.reason}`;
  };

  it("activates at the start of Hoodi epoch 143616", () => {
    expect(ACTIVATION).toBe(1797361944);
    expect(new Date(ACTIVATION * 1000).toISOString()).toBe(
      "2026-12-15T19:12:24.000Z",
    );
  });

  it("enters the hold two epochs before activation, by the observed head", () => {
    for (const entry of [PROD_HOODI, STAGE_HOODI]) {
      expect(modeAt(entry, HOLD_START - 1, HOLD_START - 400)).toBe("legacy");
      expect(modeAt(entry, HOLD_START, HOLD_START - 400)).toBe("hold");
      expect(modeAt(entry, HOLD_START + 1, HOLD_START - 400)).toBe("hold");
    }
  });

  it("leaves the hold at the first finalized block at or after activation", () => {
    for (const entry of [PROD_HOODI, STAGE_HOODI]) {
      expect(modeAt(entry, ACTIVATION + 800, ACTIVATION - 1)).toBe("hold");
      expect(modeAt(entry, ACTIVATION + 800, ACTIVATION)).toBe("pop");
      expect(modeAt(entry, ACTIVATION + 800, ACTIVATION + 1)).toBe("pop");
      // head one second before, at and after activation, finality behind
      expect(modeAt(entry, ACTIVATION - 1, ACTIVATION - 800)).toBe("hold");
      expect(modeAt(entry, ACTIVATION, ACTIVATION - 800)).toBe("hold");
      expect(modeAt(entry, ACTIVATION + 1, ACTIVATION - 800)).toBe("hold");
    }
  });

  it("keeps the hold while finality is delayed after the fork epoch", () => {
    expect(modeAt(PROD_HOODI, ACTIVATION + 6 * 3600, ACTIVATION - 12)).toBe(
      "hold",
    );
  });

  it("blocks on a stalled head instead of using the host clock", () => {
    const head = HOLD_START - 600;
    expect(modeAt(PROD_HOODI, head, head - 800, head + MAX_HEAD_AGE)).toBe(
      "legacy",
    );
    expect(modeAt(PROD_HOODI, head, head - 800, head + MAX_HEAD_AGE + 1)).toBe(
      "blocked:stalled-head",
    );
    // host clock past activation with a legacy head: blocked, never legacy
    expect(modeAt(PROD_HOODI, head, head - 800, ACTIVATION + 10)).toBe(
      "blocked:stalled-head",
    );
  });

  it("never lets the host clock select the mode", () => {
    // host clock far behind the chain: the chain still decides
    expect(
      modeAt(PROD_HOODI, ACTIVATION + 800, ACTIVATION, HOODI_GENESIS),
    ).toBe("pop");
    expect(
      modeAt(PROD_HOODI, HOLD_START + 5, HOLD_START - 400, HOODI_GENESIS),
    ).toBe("hold");
    // host clock past the hold start, chain fresh and still before it
    expect(
      modeAt(
        PROD_HOODI,
        HOLD_START - 2,
        HOLD_START - 400,
        HOLD_START - 2 + MAX_HEAD_AGE,
      ),
    ).toBe("legacy");
  });

  it("blocks on missing, failed, contradictory or foreign chain data", () => {
    const blocked = (overrides: Record<string, unknown>) => {
      const result = ctx.createRegistrationContext(
        inputsFor(PROD_HOODI, overrides),
      );
      return result.ok ? "ok" : result.reason;
    };
    expect(blocked({ observation: undefined })).toBe("no-chain-data");
    expect(blocked({ chainReadFailed: true })).toBe("chain-data-invalid");
    expect(
      blocked({
        observation: observation(HOLD_START - 100, HOLD_START - 50),
        hostNow: HOLD_START - 100,
      }),
    ).toBe("chain-data-invalid");
    expect(
      blocked({
        observation: {
          ...observation(HOLD_START - 100, HOLD_START - 400),
          headTimestamp: 1.5,
        },
      }),
    ).toBe("chain-data-invalid");
    expect(
      blocked({
        observation: observation(HOLD_START - 100, HOLD_START - 400, 1),
        hostNow: HOLD_START - 100,
      }),
    ).toBe("chain-data-other-chain");
  });

  it("allows no wallet request during the hold", () => {
    const hold = ctx.createRegistrationContext(
      inputsFor(PROD_HOODI, {
        observation: observation(HOLD_START, HOLD_START - 400),
        hostNow: HOLD_START,
      }),
    );
    if (!hold.ok) throw new Error(hold.reason);
    expect(hold.context.mode).toBe("hold");
    expect(ctx.canRequestWallet(hold.context)).toBe(false);
  });

  it("keeps the highest observed head and finality so a reorg or a late reply cannot leave the hold", () => {
    const newer = observation(HOLD_START + 30, HOLD_START - 300);
    const older = observation(HOLD_START - 30, HOLD_START - 500);
    const merged = ctx.mergeObservation(newer, older);
    expect(merged.headTimestamp).toBe(HOLD_START + 30);
    expect(merged.finalizedTimestamp).toBe(HOLD_START - 300);
    const reverse = ctx.mergeObservation(older, newer);
    expect(reverse).toEqual(merged);
    // another chain replaces the observation instead of mixing
    const other = observation(HOLD_START - 30, HOLD_START - 500, 1);
    expect(ctx.mergeObservation(newer, other)).toEqual(other);
  });
});

// ---------------------------------------------------------------------------
// Chain observation
// ---------------------------------------------------------------------------

describe("chain observation", () => {
  let chain: ChainModule;
  beforeEach(async () => {
    chain = await import("./context-chain");
  });

  const block = (timestamp: number) => ({
    number: BigInt(timestamp - HOODI_GENESIS) / 12n,
    timestamp: BigInt(timestamp),
  });

  const client = (
    overrides: {
      chainId?: () => Promise<number>;
      latest?: () => Promise<unknown>;
      finalized?: () => Promise<unknown>;
    } = {},
  ) => ({
    getChainId: overrides.chainId ?? (async () => HOODI_CHAIN_ID),
    getBlock: async ({ blockTag }: { blockTag: "latest" | "finalized" }) =>
      blockTag === "latest"
        ? (overrides.latest ?? (async () => block(HOLD_START - 10)))()
        : (overrides.finalized ?? (async () => block(HOLD_START - 400)))(),
  });

  it("reads the RPC chain id, head and finalized block into one observation", async () => {
    const result = await chain.readChainObservation(client() as never);
    expect(result).toEqual({
      ok: true,
      observation: observation(HOLD_START - 10, HOLD_START - 400),
    });
  });

  it("reports the RPC chain id rather than the wallet's", async () => {
    const result = await chain.readChainObservation(
      client({ chainId: async () => 1 }) as never,
    );
    expect(result).toMatchObject({ ok: true, observation: { chainId: 1 } });
  });

  it("fails closed when the RPC fails, stalls or returns incomplete blocks", async () => {
    const failing = [
      client({ latest: () => Promise.reject(new Error("rpc down")) }),
      client({ chainId: () => Promise.reject(new Error("rpc down")) }),
      client({ finalized: () => new Promise(() => undefined) }),
    ];
    for (const c of failing) {
      expect(
        await chain.readChainObservation(c as never, { timeoutMs: 50 }),
      ).toEqual({ ok: false, reason: "unavailable" });
    }
    const malformed = [
      client({ finalized: async () => null }),
      client({ latest: async () => ({ number: 5n }) }),
      client({ latest: async () => ({ number: null, timestamp: 5n }) }),
      client({ latest: async () => ({ number: 5n, timestamp: 2n ** 60n }) }),
    ];
    for (const c of malformed) {
      expect(await chain.readChainObservation(c as never)).toEqual({
        ok: false,
        reason: "malformed",
      });
    }
  });
});

// ---------------------------------------------------------------------------
// Context snapshot
// ---------------------------------------------------------------------------

describe("registration context snapshot", () => {
  let ctx: ContextModule;
  beforeEach(async () => {
    ctx = await import("./context");
  });

  it("blocks when disconnected or without an owner even though the chain is known", () => {
    for (const overrides of [
      { isConnected: false },
      { owner: undefined },
      { owner: "0x1234" },
    ]) {
      const result = ctx.createRegistrationContext(
        inputsFor(PROD_HOODI, overrides),
      );
      expect(result).toEqual({ ok: false, reason: "disconnected" });
    }
  });

  it("blocks when the wallet chain differs from the build entry", () => {
    expect(
      ctx.createRegistrationContext(
        inputsFor(PROD_HOODI, { walletChainId: 1 }),
      ),
    ).toEqual({ ok: false, reason: "wrong-chain" });
  });

  it("binds deployment, mode, owner and request destination in one frozen snapshot", () => {
    const result = ctx.createRegistrationContext(inputsFor(STAGE_HOODI));
    if (!result.ok) throw new Error(result.reason);
    const context = result.context;
    expect(context).toMatchObject({
      deployment: "hoodi-stage",
      chainId: HOODI_CHAIN_ID,
      registry: STAGE_REGISTRY,
      views: STAGE_VIEWS,
      owner: OWNER_A,
      mode: "legacy",
      apiBase: apiBase(STAGE_HOODI),
      apiNetwork: "hoodi",
    });
    expect(Object.isFrozen(context)).toBe(true);
    expect(Object.isFrozen(context.observation)).toBe(true);
    expect(() => {
      (context as { registry: string }).registry = PROD_REGISTRY;
    }).toThrow();
  });

  it("gives the production and stage snapshots different identities", () => {
    const prod = ctx.createRegistrationContext(inputsFor(PROD_HOODI));
    const stage = ctx.createRegistrationContext(inputsFor(STAGE_HOODI));
    if (!prod.ok || !stage.ok) throw new Error("expected both to resolve");
    expect(prod.context.key).not.toBe(stage.context.key);
  });

  it("rechecks a snapshot against the current selection", () => {
    const first = ctx.createRegistrationContext(inputsFor(PROD_HOODI));
    if (!first.ok) throw new Error(first.reason);
    const snapshot = first.context;
    expect(ctx.recheckContext(snapshot, inputsFor(PROD_HOODI))).toMatchObject({
      ok: true,
    });
    const changes: Record<string, unknown>[] = [
      { owner: OWNER_B },
      { entry: STAGE_HOODI },
      {
        observation: observation(HOLD_START, HOLD_START - 400),
        hostNow: HOLD_START,
      },
    ];
    for (const change of changes) {
      expect(
        ctx.recheckContext(snapshot, inputsFor(PROD_HOODI, change)),
      ).toEqual({ ok: false, reason: "context-changed" });
    }
    expect(
      ctx.recheckContext(
        snapshot,
        inputsFor(PROD_HOODI, { isConnected: false }),
      ),
    ).toEqual({ ok: false, reason: "disconnected" });
  });
});

// ---------------------------------------------------------------------------
// Account request
// ---------------------------------------------------------------------------

type FetchCall = { url: string; init: RequestInit | undefined };

const fakeFetch = (
  respond: (url: string) => Promise<Response> | Response,
  calls: FetchCall[] = [],
) => {
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return respond(url);
  }) as typeof fetch;
  return { fn, calls };
};

const accountBody = (overrides: Record<string, unknown> = {}) => ({
  type: "account",
  data: {
    id: 1,
    ownerAddress: OWNER_A,
    recipientAddress: OWNER_A,
    network: "hoodi",
    version: "v4",
    nonce: 0,
    ...overrides,
  },
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("account request", () => {
  let ctx: ContextModule;
  let account: AccountModule;
  beforeEach(async () => {
    ctx = await import("./context");
    account = await import("./context-account");
    // each test starts as a newly loaded page does: no nonce seen yet
    (await import("./account-mark")).resetAccountNonceMarks();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const contextFor = (entry: Entry, owner: Address = OWNER_A) => {
    const result = ctx.createRegistrationContext(inputsFor(entry, { owner }));
    if (!result.ok) throw new Error(result.reason);
    return result.context;
  };

  describe("a reply below the highest nonce seen for the account", () => {
    const readAs = (
      nonce: number,
      entry: Entry = PROD_HOODI,
      owner: Address = OWNER_A,
    ) =>
      account.readRegistrationAccount(contextFor(entry, owner), {
        fetch: fakeFetch(() =>
          jsonResponse(
            accountBody({
              nonce,
              ownerAddress: owner,
              network: entry.apiNetwork,
            }),
          ),
        ).fn,
        isCurrent: () => true,
      });

    it("is refused as behind, with both nonces, until the replies catch up", async () => {
      expect(await readAs(8)).toMatchObject({ ok: true, nonce: 8 });
      expect(await readAs(7)).toEqual({
        ok: false,
        reason: "nonce-behind",
        nonce: 7,
        highest: 8,
      });
      expect(await readAs(8)).toMatchObject({ ok: true, nonce: 8 });
      expect(await readAs(9)).toMatchObject({ ok: true, nonce: 9 });
      expect(await readAs(8)).toMatchObject({ ok: false, highest: 9 });
    });

    it("is refused for an owner without an account as well", async () => {
      expect(await readAs(3)).toMatchObject({ ok: true, nonce: 3 });
      const context = contextFor(PROD_HOODI);
      const bare = await account.readRegistrationAccount(context, {
        fetch: fakeFetch(() =>
          jsonResponse({ type: "account", data: { nonce: 0 } }),
        ).fn,
        isCurrent: () => true,
      });
      expect(bare).toEqual({
        ok: false,
        reason: "nonce-behind",
        nonce: 0,
        highest: 3,
      });
    });

    it("does not hold back another owner or another deployment", async () => {
      expect(await readAs(8)).toMatchObject({ ok: true });
      expect(await readAs(7, PROD_HOODI, OWNER_B)).toMatchObject({
        ok: true,
        nonce: 7,
      });
      expect(await readAs(7, STAGE_HOODI)).toMatchObject({
        ok: true,
        nonce: 7,
      });
      expect(await readAs(7)).toMatchObject({ ok: false, highest: 8 });
    });

    it("is not raised by a reply that is refused for another reason", async () => {
      expect(await readAs(7)).toMatchObject({ ok: true });
      const context = contextFor(PROD_HOODI);
      // a reply for another owner, and one for a selection that has changed
      for (const [body, isCurrent] of [
        [accountBody({ nonce: 9, ownerAddress: OWNER_B }), () => true],
        [accountBody({ nonce: 9 }), () => false],
      ] as const) {
        const refused = await account.readRegistrationAccount(context, {
          fetch: fakeFetch(() => jsonResponse(body)).fn,
          isCurrent,
        });
        expect(refused.ok).toBe(false);
      }
      expect(await readAs(7)).toMatchObject({ ok: true, nonce: 7 });
    });

    it("is used once it was the only answer of three reads over ten minutes, and marked as such", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1_000_000);
      expect(await readAs(8)).toMatchObject({ ok: true, nonce: 8 });
      expect(await readAs(7)).toMatchObject({ ok: false });
      vi.setSystemTime(1_300_000);
      expect(await readAs(7)).toMatchObject({ ok: false });
      vi.setSystemTime(1_599_999);
      expect(await readAs(7)).toMatchObject({ ok: false });
      vi.setSystemTime(1_600_000);
      expect(await readAs(7)).toEqual({
        ok: true,
        contextKey: contextFor(PROD_HOODI).key,
        owner: OWNER_A,
        nonce: 7,
        exists: true,
        lowerings: 1,
      });
      // 7 is the account's nonce from here on
      expect(await readAs(7)).toMatchObject({
        ok: true,
        nonce: 7,
        lowerings: 1,
      });
      expect(await readAs(6)).toMatchObject({ ok: false, highest: 7 });
    });
  });

  it("requests the snapshot's account directly from the deployment API, bypassing the HTTP cache", async () => {
    for (const entry of [PROD_HOODI, STAGE_HOODI]) {
      const context = contextFor(entry);
      const { fn, calls } = fakeFetch(() => jsonResponse(accountBody()));
      const result = await account.readRegistrationAccount(context, {
        fetch: fn,
        isCurrent: () => true,
      });
      expect(result).toEqual({
        ok: true,
        contextKey: context.key,
        owner: OWNER_A,
        nonce: 0,
        exists: true,
      });
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe(`${apiBase(entry)}/accounts/${OWNER_A}`);
      expect(calls[0].init?.cache).toBe("no-store");
      expect(calls[0].init?.credentials).toBe("omit");
    }
    expect(account.registrationAccountUrl(contextFor(PROD_HOODI))).toBe(
      `${PROD_API}/v4/hoodi/accounts/${OWNER_A}`,
    );
  });

  it("returns the full nonce without wrapping", async () => {
    for (const nonce of [0, 1, 65535, 65536, 65537]) {
      const { fn } = fakeFetch(() => jsonResponse(accountBody({ nonce })));
      const result = await account.readRegistrationAccount(
        contextFor(PROD_HOODI),
        { fetch: fn, isCurrent: () => true },
      );
      expect(result).toMatchObject({ ok: true, nonce });
    }
  });

  it("rejects unsafe or malformed nonces", async () => {
    for (const nonce of [-1, 1.5, "5", 2 ** 53, null, undefined]) {
      const { fn } = fakeFetch(() => jsonResponse(accountBody({ nonce })));
      const result = await account.readRegistrationAccount(
        contextFor(PROD_HOODI),
        { fetch: fn, isCurrent: () => true },
      );
      expect(result).toEqual({ ok: false, reason: "invalid-nonce" });
    }
    const { fn } = fakeFetch(
      () =>
        new Response(
          `{"type":"account","data":{"id":1,"ownerAddress":"${OWNER_A}","recipientAddress":"${OWNER_A}","network":"hoodi","version":"x","nonce":9007199254740993}}`,
          { status: 200 },
        ),
    );
    expect(
      await account.readRegistrationAccount(contextFor(PROD_HOODI), {
        fetch: fn,
        isCurrent: () => true,
      }),
    ).toEqual({ ok: false, reason: "invalid-nonce" });
  });

  it("rejects a reply for another owner or network", async () => {
    const owner = await account.readRegistrationAccount(
      contextFor(PROD_HOODI),
      {
        fetch: fakeFetch(() =>
          jsonResponse(accountBody({ ownerAddress: OWNER_B })),
        ).fn,
        isCurrent: () => true,
      },
    );
    expect(owner).toEqual({ ok: false, reason: "owner-mismatch" });
    const network = await account.readRegistrationAccount(
      contextFor(PROD_HOODI),
      {
        fetch: fakeFetch(() =>
          jsonResponse(accountBody({ network: "mainnet" })),
        ).fn,
        isCurrent: () => true,
      },
    );
    expect(network).toEqual({ ok: false, reason: "network-mismatch" });
  });

  it("accepts the owner address in any letter case", async () => {
    const result = await account.readRegistrationAccount(
      contextFor(PROD_HOODI),
      {
        fetch: fakeFetch(() =>
          jsonResponse(
            accountBody({ ownerAddress: OWNER_A.toLowerCase(), nonce: 4 }),
          ),
        ).fn,
        isCurrent: () => true,
      },
    );
    expect(result).toMatchObject({ ok: true, nonce: 4 });
  });

  it("reports an owner without an account as nonce zero and no account", async () => {
    const result = await account.readRegistrationAccount(
      contextFor(PROD_HOODI),
      {
        fetch: fakeFetch(() =>
          jsonResponse({ type: "account", data: { nonce: 0 } }),
        ).fn,
        isCurrent: () => true,
      },
    );
    expect(result).toMatchObject({ ok: true, nonce: 0, exists: false });
  });

  it("fails closed on server errors, timeouts, network errors and malformed bodies", async () => {
    const run = (respond: (url: string) => Promise<Response> | Response) =>
      account.readRegistrationAccount(contextFor(PROD_HOODI), {
        fetch: fakeFetch(respond).fn,
        isCurrent: () => true,
        timeoutMs: 50,
      });
    expect(await run(() => jsonResponse({}, 500))).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(await run(() => new Response("not json", { status: 200 }))).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(await run(() => jsonResponse({ type: "account" }))).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(await run(() => jsonResponse([]))).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(
      await run(() => Promise.reject(new TypeError("Failed to fetch"))),
    ).toEqual({ ok: false, reason: "unavailable" });
    const hanging = await account.readRegistrationAccount(
      contextFor(PROD_HOODI),
      {
        fetch: ((_: RequestInfo | URL, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")),
            );
          })) as typeof fetch,
        isCurrent: () => true,
        timeoutMs: 50,
      },
    );
    expect(hanging).toEqual({ ok: false, reason: "unavailable" });
  });

  it("rejects the reply when the selection changed before or during the request", async () => {
    const context = contextFor(PROD_HOODI);
    const before = fakeFetch(() => jsonResponse(accountBody()));
    expect(
      await account.readRegistrationAccount(context, {
        fetch: before.fn,
        isCurrent: () => false,
      }),
    ).toEqual({ ok: false, reason: "context-changed" });
    expect(before.calls).toHaveLength(0);

    let current = true;
    const during = fakeFetch(() => {
      current = false; // the user switches account while the reply travels
      return jsonResponse(accountBody({ nonce: 9 }));
    });
    expect(
      await account.readRegistrationAccount(context, {
        fetch: during.fn,
        isCurrent: () => current,
      }),
    ).toEqual({ ok: false, reason: "context-changed" });
  });

  it("never requests an account for a build with a swapped API or views contract", () => {
    for (const entry of [
      { ...PROD_HOODI, api: STAGE_HOODI.api },
      { ...STAGE_HOODI, api: PROD_API },
      { ...PROD_HOODI, getterContractAddress: STAGE_VIEWS },
      { ...STAGE_HOODI, getterContractAddress: PROD_VIEWS },
    ]) {
      expect(ctx.createRegistrationContext(inputsFor(entry)).ok).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Session transitions: exhaustive pairs and seeded traces
// ---------------------------------------------------------------------------

type Target = "hoodi" | "hoodi-stage" | "mainnet";
type BuildVariant =
  | "reviewed"
  | "swapped-api"
  | "swapped-views"
  | "previous-registry";

type Action =
  | { kind: "owner"; owner: Address | undefined }
  | { kind: "connect"; connected: boolean }
  | { kind: "wallet-chain"; chainId: number }
  | { kind: "build"; variant: BuildVariant }
  | { kind: "observe"; head: number; finalized: number; chainId: number }
  | { kind: "chain-failed" }
  | { kind: "clock"; hostNow: number }
  | { kind: "request" }
  | { kind: "reply"; which: "latest" | "oldest"; nonce: number; ok: boolean };

const TARGET_ENTRY: Record<Target, Entry> = {
  hoodi: PROD_HOODI,
  "hoodi-stage": STAGE_HOODI,
  mainnet: PROD_MAINNET,
};

const variantEntry = (target: Target, variant: BuildVariant): Entry => {
  const base = TARGET_ENTRY[target];
  if (target === "mainnet" || variant === "reviewed") return base;
  const other = target === "hoodi" ? STAGE_HOODI : PROD_HOODI;
  if (variant === "swapped-api") return { ...base, api: other.api };
  if (variant === "swapped-views")
    return { ...base, getterContractAddress: other.getterContractAddress };
  return target === "hoodi"
    ? {
        ...base,
        setterContractAddress: OLD_PROD_REGISTRY,
        getterContractAddress: OLD_PROD_VIEWS,
      }
    : {
        ...base,
        setterContractAddress: OLD_STAGE_REGISTRY,
        getterContractAddress: OLD_STAGE_VIEWS,
      };
};

/**
 * Reference model, written from the rules rather than from the
 * implementation: which deployment and mode a registration may use, and
 * whether an account reply may be shown, after any sequence of actions.
 */
class ReferenceModel {
  owner: Address | undefined = OWNER_A;
  connected = true;
  walletChain: number;
  variant: BuildVariant = "reviewed";
  // highest head and finalized timestamp observed, per chain
  marks = new Map<number, { head: number; final: number }>();
  clockChain: number | undefined;
  failed = false;
  hostNow: number;
  pending: { id: number; identity: string } | undefined;
  ready: { identity: string; nonce: number } | undefined;
  // highest nonce read, per deployment and owner
  nonceMarks = new Map<string, number>();
  identityAtLastChange: string;

  constructor(
    readonly target: Target,
    start: { head: number; finalized: number },
  ) {
    this.walletChain = TARGET_ENTRY[target].networkId;
    this.observe(start.head, start.finalized, HOODI_CHAIN_ID);
    this.hostNow = start.head;
    this.identityAtLastChange = this.identity();
  }

  get maxHead() {
    return this.marks.get(this.clockChain!)?.head;
  }

  get maxFinal() {
    return this.marks.get(this.clockChain!)?.final;
  }

  observe(head: number, finalized: number, chainId: number) {
    if (finalized > head) {
      this.failed = true;
      return;
    }
    const mark = this.marks.get(chainId);
    // A lower head or finality than already seen on this chain, or another
    // block at an already seen height, is lag or a reorg: an account read
    // made before it is not used, a fresh one is needed.
    const blockAt = (t: number) => Math.floor((t - HOODI_GENESIS) / 12);
    if (
      mark &&
      (head < mark.head ||
        finalized < mark.final ||
        (blockAt(head) === blockAt(mark.head) && head !== mark.head) ||
        (blockAt(finalized) === blockAt(mark.final) &&
          finalized !== mark.final))
    ) {
      this.pending = undefined;
      this.ready = undefined;
    }
    // Each chain keeps its own highest head and finality; observing another
    // chain in between does not lower them.
    this.marks.set(chainId, {
      head: Math.max(mark?.head ?? head, head),
      final: Math.max(mark?.final ?? finalized, finalized),
    });
    this.clockChain = chainId;
    this.failed = false;
  }

  /**
   * A read that got no answer: the last good observation stays in use, and
   * its age alone decides when it no longer counts. Only a session that has
   * never observed the chain is blocked by it.
   */
  readFailed() {
    if (this.clockChain === undefined) this.failed = true;
  }

  /** "blocked" or "<deployment>|<owner>|<mode>" */
  identity(): string {
    const entry = variantEntry(this.target, this.variant);
    if (!this.connected || !this.owner) return "blocked";
    if (this.walletChain !== entry.networkId) return "blocked";
    if (this.target === "mainnet") return `mainnet|${this.owner}|legacy`;
    if (this.variant !== "reviewed") return "blocked";
    if (this.failed || this.maxHead === undefined) return "blocked";
    if (this.clockChain !== HOODI_CHAIN_ID) return "blocked";
    if (this.hostNow - this.maxHead > MAX_HEAD_AGE) return "blocked";
    const mode =
      this.maxFinal! >= ACTIVATION
        ? "pop"
        : this.maxHead >= HOLD_START
          ? "hold"
          : "legacy";
    return `${this.target}|${this.owner}|${mode}`;
  }

  settle() {
    const now = this.identity();
    if (now !== this.identityAtLastChange) {
      this.pending = undefined;
      this.ready = undefined;
      this.identityAtLastChange = now;
    }
  }

  request(id: number) {
    const now = this.identity();
    if (now === "blocked") return false;
    this.pending = { id, identity: now };
    this.ready = undefined;
    return true;
  }

  reply(id: number, nonce: number, ok: boolean) {
    if (!this.pending || this.pending.id !== id) return;
    if (this.pending.identity !== this.identity()) return;
    this.pending = undefined;
    this.ready = undefined;
    if (!ok) return;
    // deployment and owner, without the mode
    const account = this.identity().split("|").slice(0, 2).join("|");
    const highest = this.nonceMarks.get(account);
    // a nonce below one already read is a lagging reply: hold
    if (highest !== undefined && nonce < highest) return;
    this.nonceMarks.set(account, nonce);
    this.ready = { identity: this.identity(), nonce };
  }

  expectedReady() {
    const now = this.identity();
    if (!this.ready || now.endsWith("|hold") || now === "blocked") return null;
    return { identity: now, nonce: this.ready.nonce };
  }
}

const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const SWEEP_SEED = 560048;
const TIMES = [
  HOLD_START - 1000,
  HOLD_START - 1,
  HOLD_START,
  HOLD_START + 1,
  ACTIVATION - 1,
  ACTIVATION,
  ACTIVATION + 1,
  ACTIVATION + 700,
];
const NONCES = [0, 1, 65535, 65536, 65537];

const randomAction = (rand: () => number, target: Target): Action => {
  const pick = <T>(values: readonly T[]) =>
    values[Math.floor(rand() * values.length)];
  switch (Math.floor(rand() * 9)) {
    case 0:
      return { kind: "owner", owner: pick([OWNER_A, OWNER_B, undefined]) };
    case 1:
      return { kind: "connect", connected: rand() < 0.7 };
    case 2:
      return {
        kind: "wallet-chain",
        chainId: pick([TARGET_ENTRY[target].networkId, 1, HOODI_CHAIN_ID]),
      };
    case 3:
      return {
        kind: "build",
        variant: pick([
          "reviewed",
          "reviewed",
          "swapped-api",
          "swapped-views",
          "previous-registry",
        ] as const),
      };
    case 4: {
      const head = pick(TIMES);
      const finalized =
        rand() < 0.15 ? head + 12 : head - pick([0, 1, 384, 768, 900]);
      return {
        kind: "observe",
        head,
        finalized,
        chainId: rand() < 0.1 ? 1 : HOODI_CHAIN_ID,
      };
    }
    case 5:
      return { kind: "chain-failed" };
    case 6:
      return {
        kind: "clock",
        hostNow: pick(TIMES) + pick([0, 60, 120, 121, 600]),
      };
    case 7:
      return { kind: "request" };
    default:
      return {
        kind: "reply",
        which: rand() < 0.7 ? "latest" : "oldest",
        nonce: pick(NONCES),
        ok: rand() < 0.85,
      };
  }
};

describe("registration session", () => {
  let ctx: ContextModule;
  let session: SessionModule;
  beforeEach(async () => {
    ctx = await import("./context");
    session = await import("./context-session");
  });

  const runTrace = (
    target: Target,
    start: { head: number; finalized: number },
    actions: Action[],
    label: string,
  ) => {
    const ref = new ReferenceModel(target, start);
    const entry0 = TARGET_ENTRY[target];
    let state = session.initialSession({
      entry: entry0,
      walletChainId: entry0.networkId,
      owner: OWNER_A,
      isConnected: true,
      observation: observation(start.head, start.finalized),
      chainReadFailed: false,
      hostNow: start.head,
    });
    let requestId = 0;
    const issued: { id: number; contextKey: string }[] = [];

    const check = (step: number, action: Action | undefined) => {
      const where = `${label} step ${step} ${JSON.stringify(action ?? "start")}`;
      const expectedIdentity = ref.identity();
      const result = state.result;
      if (expectedIdentity === "blocked") {
        expect(result.ok, where).toBe(false);
      } else {
        expect(result.ok, where).toBe(true);
        if (!result.ok) return;
        const c = result.context;
        expect(`${c.deployment}|${c.owner}|${c.mode}`, where).toBe(
          expectedIdentity,
        );
        // the snapshot always equals a fresh derivation from current inputs
        const fresh = ctx.createRegistrationContext(state.inputs);
        expect(fresh.ok && fresh.context.key === c.key, where).toBe(true);
        // matrix invariants
        if (c.mode === "pop") {
          expect(
            c.observation!.finalizedTimestamp,
            where,
          ).toBeGreaterThanOrEqual(ACTIVATION);
        }
        if (c.deployment !== "mainnet" && c.mode === "legacy") {
          expect(c.observation!.headTimestamp, where).toBeLessThan(HOLD_START);
        }
        expect(ctx.canRequestWallet(c), where).toBe(c.mode !== "hold");
      }
      const ready = session.sessionReady(state);
      const expected = ref.expectedReady();
      if (expected === null) {
        expect(ready, where).toBeNull();
      } else {
        expect(ready, where).not.toBeNull();
        expect(ready!.nonce, where).toBe(expected.nonce);
        expect(
          result.ok && ready!.context.key === result.context.key,
          where,
        ).toBe(true);
      }
    };

    check(0, undefined);
    actions.forEach((action, index) => {
      switch (action.kind) {
        case "owner":
          ref.owner = action.owner;
          state = session.sessionReducer(state, {
            type: "inputs",
            inputs: { owner: action.owner },
          });
          break;
        case "connect":
          ref.connected = action.connected;
          state = session.sessionReducer(state, {
            type: "inputs",
            inputs: { isConnected: action.connected },
          });
          break;
        case "wallet-chain":
          ref.walletChain = action.chainId;
          state = session.sessionReducer(state, {
            type: "inputs",
            inputs: { walletChainId: action.chainId },
          });
          break;
        case "build":
          ref.variant = action.variant;
          state = session.sessionReducer(state, {
            type: "inputs",
            inputs: { entry: variantEntry(target, action.variant) },
          });
          break;
        case "observe":
          ref.observe(action.head, action.finalized, action.chainId);
          state = session.sessionReducer(state, {
            type: "observe",
            observation: observation(
              action.head,
              action.finalized,
              action.chainId,
            ),
          });
          break;
        case "chain-failed":
          ref.readFailed();
          state = session.sessionReducer(state, { type: "chain-failed" });
          break;
        case "clock":
          ref.hostNow = action.hostNow;
          state = session.sessionReducer(state, {
            type: "inputs",
            inputs: { hostNow: action.hostNow },
          });
          break;
        case "request": {
          ref.settle();
          requestId += 1;
          const accepted = ref.request(requestId);
          const contextKey = state.result.ok
            ? state.result.context.key
            : "none";
          issued.push({ id: requestId, contextKey });
          state = session.sessionReducer(state, {
            type: "account-requested",
            requestId,
            contextKey,
          });
          if (!accepted) expect(state.account.status).not.toBe("loading");
          break;
        }
        case "reply": {
          const target =
            action.which === "latest" ? issued.at(-1) : issued.at(0);
          if (!target) break;
          ref.settle();
          ref.reply(target.id, action.nonce, action.ok);
          state = session.sessionReducer(state, {
            type: "account-result",
            requestId: target.id,
            result: action.ok
              ? {
                  ok: true,
                  contextKey: target.contextKey,
                  owner: OWNER_A,
                  nonce: action.nonce,
                  exists: true,
                }
              : { ok: false, reason: "unavailable" },
          });
          break;
        }
      }
      ref.settle();
      check(index + 1, action);
    });
  };

  it("keeps the context invariants for every applicable state and event pair", () => {
    // states: blocked, legacy, hold and active proof context, each with no
    // account, an outstanding request and a received account
    const starts = [
      { head: HOLD_START - 1000, finalized: HOLD_START - 1800 },
      { head: HOLD_START + 10, finalized: HOLD_START - 700 },
      { head: ACTIVATION + 800, finalized: ACTIVATION },
    ];
    const prefixes: Action[][] = [
      [],
      [{ kind: "request" }],
      [
        { kind: "request" },
        { kind: "reply", which: "latest", nonce: 65536, ok: true },
      ],
      [{ kind: "connect", connected: false }],
    ];
    const events: Action[] = [
      { kind: "owner", owner: OWNER_B },
      { kind: "owner", owner: undefined },
      { kind: "connect", connected: false },
      { kind: "wallet-chain", chainId: 1 },
      { kind: "build", variant: "swapped-api" },
      { kind: "build", variant: "swapped-views" },
      { kind: "build", variant: "previous-registry" },
      {
        kind: "observe",
        head: HOLD_START,
        finalized: HOLD_START - 800,
        chainId: HOODI_CHAIN_ID,
      },
      {
        kind: "observe",
        head: ACTIVATION + 1,
        finalized: ACTIVATION,
        chainId: HOODI_CHAIN_ID,
      },
      {
        kind: "observe",
        head: HOLD_START - 1000,
        finalized: HOLD_START - 1800,
        chainId: HOODI_CHAIN_ID,
      },
      {
        kind: "observe",
        head: HOLD_START - 10,
        finalized: HOLD_START + 2,
        chainId: HOODI_CHAIN_ID,
      },
      {
        kind: "observe",
        head: HOLD_START - 1000,
        finalized: HOLD_START - 1800,
        chainId: 1,
      },
      { kind: "chain-failed" },
      { kind: "clock", hostNow: ACTIVATION + 3600 },
      { kind: "request" },
      { kind: "reply", which: "latest", nonce: 1, ok: true },
      { kind: "reply", which: "oldest", nonce: 65537, ok: true },
      { kind: "reply", which: "latest", nonce: 0, ok: false },
    ];
    let pairs = 0;
    for (const target of ["hoodi", "hoodi-stage", "mainnet"] as const) {
      starts.forEach((start, s) =>
        prefixes.forEach((prefix, p) =>
          events.forEach((event, e) => {
            runTrace(
              target,
              start,
              [...prefix, event],
              `${target} s${s} p${p} e${e}`,
            );
            // the event followed by a fresh request and reply
            runTrace(
              target,
              start,
              [
                ...prefix,
                event,
                { kind: "request" },
                { kind: "reply", which: "latest", nonce: 65535, ok: true },
              ],
              `${target} s${s} p${p} e${e} then request`,
            );
            pairs += 1;
          }),
        ),
      );
    }
    expect(pairs).toBe(3 * starts.length * prefixes.length * events.length);
  });

  it("keeps the context invariants over 32 seeded traces per deployment (seed 560048)", () => {
    let traces = 0;
    (["hoodi", "hoodi-stage", "mainnet"] as const).forEach((target, t) => {
      const rand = mulberry32(SWEEP_SEED + t);
      for (let trace = 0; trace < 32; trace += 1) {
        const length = 1 + Math.floor(rand() * 12);
        const head = TIMES[Math.floor(rand() * TIMES.length)];
        const start = { head, finalized: head - 800 };
        const actions = Array.from({ length }, () =>
          randomAction(rand, target),
        );
        runTrace(
          target,
          start,
          actions,
          `seed ${SWEEP_SEED + t} ${target} trace ${trace}`,
        );
        traces += 1;
      }
    });
    expect(traces).toBe(96);
  });

  // Observed lag or a reorg before finality: the account read made before it
  // is not used, a fresh read is needed, and the mode never moves back.
  type Session = ReturnType<SessionModule["initialSession"]>;
  type Observed = ReturnType<typeof observation>;
  const SESSION_TARGETS = [
    ["hoodi", PROD_HOODI],
    ["hoodi-stage", STAGE_HOODI],
  ] as const;

  const sessionAt = (entry: Entry, seen: Observed) =>
    session.initialSession({
      entry,
      walletChainId: entry.networkId,
      owner: OWNER_A,
      isConnected: true,
      observation: seen,
      chainReadFailed: false,
      hostNow: seen.headTimestamp,
    });
  const keyOf = (state: Session) =>
    state.result.ok ? state.result.context.key : "none";
  const read = (state: Session, requestId: number, nonce: number) => {
    const contextKey = keyOf(state);
    const loading = session.sessionReducer(state, {
      type: "account-requested",
      requestId,
      contextKey,
    });
    return session.sessionReducer(loading, {
      type: "account-result",
      requestId,
      result: { ok: true, contextKey, owner: OWNER_A, nonce, exists: true },
    });
  };
  const observe = (state: Session, seen: Observed) =>
    session.sessionReducer(state, {
      type: "observe",
      observation: seen,
      hostNow: seen.headTimestamp,
    });
  const modeOf = (state: Session) =>
    state.result.ok ? state.result.context.mode : state.result.reason;

  it("keeps the context and the account read through failed chain reads, until the last observation is too old", () => {
    for (const [name, entry] of SESSION_TARGETS) {
      const seen = observation(ACTIVATION + 800, ACTIVATION);
      const ready = read(sessionAt(entry, seen), 1, 7);
      const key = keyOf(ready);
      const failAt = (state: Session, age: number) =>
        session.sessionReducer(state, {
          type: "chain-failed",
          hostNow: seen.headTimestamp + age,
        });

      // failed polls within the allowed age change nothing
      let state = ready;
      for (const age of [12, 24, 60, MAX_HEAD_AGE]) {
        state = failAt(state, age);
        expect(keyOf(state), `${name} ${age}`).toBe(key);
        expect(session.sessionReady(state)?.nonce, `${name} ${age}`).toBe(7);
        expect(state.inputs.observation, `${name} ${age}`).toEqual(seen);
      }

      // once the observation is too old the context is blocked as stalled
      const stale = failAt(state, MAX_HEAD_AGE + 1);
      expect(modeOf(stale), name).toBe("stalled-head");
      expect(session.sessionReady(stale), name).toBeNull();

      // and the next good read brings the same context back
      const next = observation(ACTIVATION + 800 + 144, ACTIVATION);
      expect(keyOf(observe(stale, next)), name).toBe(key);
    }
  });

  it("blocks on a failed chain read when the chain was never observed, and on inconsistent data even after a good read", () => {
    for (const [name, entry] of SESSION_TARGETS) {
      const fresh = session.initialSession({
        entry,
        walletChainId: entry.networkId,
        owner: OWNER_A,
        isConnected: true,
        observation: undefined,
        chainReadFailed: false,
        hostNow: ACTIVATION + 800,
      });
      expect(modeOf(fresh), name).toBe("no-chain-data");
      const failed = session.sessionReducer(fresh, { type: "chain-failed" });
      expect(modeOf(failed), name).toBe("chain-data-invalid");

      const seen = observation(ACTIVATION + 800, ACTIVATION);
      const good = sessionAt(entry, seen);
      // finality ahead of the head
      const inconsistent = observe(
        good,
        observation(ACTIVATION + 812, ACTIVATION + 824),
      );
      expect(modeOf(inconsistent), name).toBe("chain-data-invalid");
      // a failed read after it does not clear the block
      expect(
        modeOf(
          session.sessionReducer(inconsistent, {
            type: "chain-failed",
            hostNow: ACTIVATION + 824,
          }),
        ),
        name,
      ).toBe("chain-data-invalid");
      expect(
        modeOf(
          observe(inconsistent, observation(ACTIVATION + 824, ACTIVATION)),
        ),
        name,
      ).toBe("pop");
    }
  });

  it("needs a fresh account read after a lower head, lower finality or another block at a seen height", () => {
    const starts = [
      { head: HOLD_START - 1000, finalized: HOLD_START - 1800, mode: "legacy" },
      { head: HOLD_START + 10, finalized: HOLD_START - 700, mode: "hold" },
      { head: ACTIVATION + 800, finalized: ACTIVATION, mode: "pop" },
    ];
    for (const [name, entry] of SESSION_TARGETS) {
      for (const start of starts) {
        const seen = observation(start.head, start.finalized);
        const regressions: [string, Observed][] = [
          ["lower head", observation(start.head - 12, start.finalized)],
          ["lower finality", observation(start.head, start.finalized - 12)],
          [
            "another head block at the same height",
            { ...seen, headTimestamp: seen.headTimestamp + 1 },
          ],
          [
            "another finalized block at the same height",
            { ...seen, finalizedTimestamp: seen.finalizedTimestamp + 1 },
          ],
        ];
        for (const [what, lower] of regressions) {
          const where = `${name} ${start.mode} ${what}`;
          const ready = read(sessionAt(entry, seen), 1, 7);
          expect(modeOf(ready), where).toBe(start.mode);
          if (start.mode !== "hold") {
            expect(session.sessionReady(ready)?.nonce, where).toBe(7);
          }
          const after = observe(ready, lower);
          expect(modeOf(after), where).toBe(start.mode);
          expect(session.sessionReady(after), where).toBeNull();
          expect(after.account.status, where).toBe("idle");

          // a reply to a request made before the observation is not used
          const asked = session.sessionReducer(ready, {
            type: "account-requested",
            requestId: 2,
            contextKey: keyOf(ready),
          });
          const late = session.sessionReducer(observe(asked, lower), {
            type: "account-result",
            requestId: 2,
            result: {
              ok: true,
              contextKey: keyOf(ready),
              owner: OWNER_A,
              nonce: 7,
              exists: true,
            },
          });
          expect(session.sessionReady(late), where).toBeNull();

          // a fresh read after it is used, outside the hold
          const fresh = read(after, 3, 7);
          expect(session.sessionReady(fresh)?.nonce ?? null, where).toBe(
            start.mode === "hold" ? null : 7,
          );
        }

        // an advancing or repeated observation keeps the account read
        const where = `${name} ${start.mode} advancing`;
        const ready = read(sessionAt(entry, seen), 1, 7);
        const same = observe(ready, seen);
        const ahead = observe(
          same,
          observation(start.head + 12, start.finalized + 12),
        );
        if (start.mode !== "hold" && modeOf(ahead) === start.mode) {
          expect(session.sessionReady(same)?.nonce, where).toBe(7);
          expect(session.sessionReady(ahead)?.nonce, where).toBe(7);
        }
      }
    }
  });

  it("keeps the hold when another chain was observed between two observations of Hoodi", () => {
    for (const [name, entry] of SESSION_TARGETS) {
      const hold = sessionAt(
        entry,
        observation(HOLD_START + 10, HOLD_START - 700),
      );
      expect(modeOf(hold), name).toBe("hold");
      const foreign = observe(
        hold,
        observation(HOLD_START - 1000, HOLD_START - 1800, 1),
      );
      expect(modeOf(foreign), name).toBe("chain-data-other-chain");
      const back = session.sessionReducer(foreign, {
        type: "observe",
        observation: observation(HOLD_START - 1000, HOLD_START - 1800),
        hostNow: HOLD_START - 1000 + 5,
      });
      expect(modeOf(back), name).toBe("hold");
      expect(session.sessionReady(read(back, 1, 7)), name).toBeNull();
    }
  });

  it("holds an account read whose nonce is below one already read for the same owner and deployment", () => {
    for (const [name, entry] of SESSION_TARGETS) {
      const start = sessionAt(
        entry,
        observation(HOLD_START - 1000, HOLD_START - 1800),
      );
      const seven = read(start, 1, 7);
      expect(session.sessionReady(seven)?.nonce, name).toBe(7);
      const lagging = read(seven, 2, 6);
      expect(session.sessionReady(lagging), name).toBeNull();
      expect(lagging.account.status, name).toBe("failed");
      const again = read(lagging, 3, 7);
      expect(session.sessionReady(again)?.nonce, name).toBe(7);
      // an advanced nonce replaces the earlier one
      const advanced = read(again, 4, 8);
      expect(session.sessionReady(advanced)?.nonce, name).toBe(8);
      // A lower nonce is used once a read says that one was taken as the
      // account's since: the read that did, or any later one.
      const replyTo = (
        state: Session,
        requestId: number,
        nonce: number,
        lowerings?: number,
      ) => {
        const contextKey = keyOf(state);
        const asked = session.sessionReducer(state, {
          type: "account-requested",
          requestId,
          contextKey,
        });
        return session.sessionReducer(asked, {
          type: "account-result",
          requestId,
          result: {
            ok: true,
            contextKey,
            owner: OWNER_A,
            nonce,
            exists: true,
            ...(lowerings ? { lowerings } : {}),
          },
        });
      };
      expect(replyTo(advanced, 40, 7).account, name).toMatchObject({
        status: "failed",
        reason: "nonce-behind",
      });
      const lowered = replyTo(advanced, 40, 7, 1);
      expect(session.sessionReady(lowered)?.nonce, name).toBe(7);
      // and is the highest one from then on, for reads that know no more
      expect(session.sessionReady(replyTo(lowered, 41, 6, 1)), name).toBeNull();
      expect(
        session.sessionReady(replyTo(lowered, 41, 7, 1))?.nonce,
        name,
      ).toBe(7);
      expect(
        session.sessionReady(replyTo(lowered, 41, 8, 1))?.nonce,
        name,
      ).toBe(8);
      // lowered once more since
      expect(
        session.sessionReady(replyTo(lowered, 41, 6, 2))?.nonce,
        name,
      ).toBe(6);
      const asked = session.sessionReducer(advanced, {
        type: "account-requested",
        requestId: 40,
        contextKey: keyOf(advanced),
      });
      // the read's own refusal is the session's as well
      const refused = session.sessionReducer(asked, {
        type: "account-result",
        requestId: 40,
        result: { ok: false, reason: "nonce-behind", nonce: 7, highest: 8 },
      });
      expect(refused.account, name).toMatchObject({
        status: "failed",
        reason: "nonce-behind",
      });
      // another owner has its own nonce
      const other = session.sessionReducer(advanced, {
        type: "inputs",
        inputs: { owner: OWNER_B },
      });
      const otherKey = keyOf(other);
      const otherAsked = session.sessionReducer(other, {
        type: "account-requested",
        requestId: 5,
        contextKey: otherKey,
      });
      const otherRead = session.sessionReducer(otherAsked, {
        type: "account-result",
        requestId: 5,
        result: {
          ok: true,
          contextKey: otherKey,
          owner: OWNER_B,
          nonce: 0,
          exists: false,
        },
      });
      expect(session.sessionReady(otherRead)?.nonce, name).toBe(0);
      // and the first owner's highest read still applies on return
      const back = session.sessionReducer(otherRead, {
        type: "inputs",
        inputs: { owner: OWNER_A },
      });
      expect(session.sessionReady(read(back, 6, 7)), name).toBeNull();
      expect(session.sessionReady(read(back, 7, 8))?.nonce, name).toBe(8);
    }
  });

  it("uses only the reply to the latest account request", () => {
    for (const [name, entry] of SESSION_TARGETS) {
      const start = sessionAt(
        entry,
        observation(HOLD_START - 1000, HOLD_START - 1800),
      );
      const contextKey = keyOf(start);
      let state = session.sessionReducer(start, {
        type: "account-requested",
        requestId: 1,
        contextKey,
      });
      state = session.sessionReducer(state, {
        type: "account-requested",
        requestId: 2,
        contextKey,
      });
      const reply = (requestId: number, nonce: number) => ({
        type: "account-result" as const,
        requestId,
        result: {
          ok: true as const,
          contextKey,
          owner: OWNER_A,
          nonce,
          exists: true,
        },
      });
      state = session.sessionReducer(state, reply(1, 5));
      expect(session.sessionReady(state), name).toBeNull();
      state = session.sessionReducer(state, reply(2, 9));
      expect(session.sessionReady(state)?.nonce, name).toBe(9);
    }
  });
});

// ---------------------------------------------------------------------------
// Proof shares SDK, beside the legacy SDK
// ---------------------------------------------------------------------------

/**
 * The proof SDK is the Hoodi pre-release, installed under its own name so
 * that the legacy SDK keeps serving every existing call site. Its expected
 * proof domain is the node's: chain 560048 with the production or the stage
 * registry. The SDK modules are loaded dynamically, as above.
 */
const PROOF_SDK_ALIAS = "ssv-sdk-hoodi";
const PROOF_SDK_SPECIFIER = "npm:@ssv-labs/ssv-sdk@2.0.0-hoodi.0";
const PROOF_DOMAIN: Record<"hoodi" | "hoodi-stage", [number, string]> = {
  hoodi: [HOODI_CHAIN_ID, PROD_REGISTRY],
  "hoodi-stage": [HOODI_CHAIN_ID, STAGE_REGISTRY],
};
const PROOF_TARGETS = [
  ["hoodi", PROD_HOODI],
  ["hoodi-stage", STAGE_HOODI],
] as const;

const contextAt = (
  ctx: ContextModule,
  entry: Entry,
  head: number,
  finalized: number,
  owner: Address = OWNER_A,
) => {
  const result = ctx.createRegistrationContext(
    inputsFor(entry, {
      owner,
      observation: observation(head, finalized),
      hostNow: head,
    }),
  );
  if (!result.ok) throw new Error(`context blocked: ${result.reason}`);
  return result.context;
};
const proofContext = (ctx: ContextModule, entry: Entry, owner?: Address) =>
  contextAt(ctx, entry, ACTIVATION + 900, ACTIVATION, owner);

const sourceFiles = (dir: string): string[] =>
  readdirSync(repoFile(dir)).flatMap((name) => {
    const rel = `${dir}/${name}`;
    return statSync(repoFile(rel)).isDirectory()
      ? sourceFiles(rel)
      : /\.(ts|tsx)$/.test(name)
        ? [rel]
        : [];
  });

/** Flips one bit inside the last share proof (the payload's final bytes). */
const flipLastProofBit = (sharesData: string): `0x${string}` =>
  `0x${sharesData.slice(2, -2)}${(parseInt(sharesData.slice(-2), 16) ^ 1)
    .toString(16)
    .padStart(2, "0")}`;

describe("proof shares SDK", () => {
  let ctx: ContextModule;
  let sdk: SdkModule;
  beforeEach(async () => {
    ctx = await import("./context");
    sdk = await import("./sdk");
  });

  it("is installed under its own name beside the legacy SDK, which every existing call site keeps", () => {
    const pkg = JSON.parse(readFileSync(repoFile("package.json"), "utf8"));
    expect(pkg.dependencies["@ssv-labs/ssv-sdk"]).toBe("0.1.3");
    expect(pkg.dependencies[PROOF_SDK_ALIAS]).toBe(PROOF_SDK_SPECIFIER);
    const installed = JSON.parse(
      readFileSync(
        repoFile(`node_modules/${PROOF_SDK_ALIAS}/package.json`),
        "utf8",
      ),
    );
    expect([installed.name, installed.version]).toEqual([
      "@ssv-labs/ssv-sdk",
      "2.0.0-hoodi.0",
    ]);
    // The lockfile carries only what a public publish gives: name, version
    // and integrity, with no tarball location. Every other resolution is a
    // registry integrity or a public GitHub tarball, and every specifier a
    // registry range, a registry alias or a GitHub shorthand, so no local
    // path, link or private registry reaches the delivered metadata.
    const lock = readFileSync(repoFile("pnpm-lock.yaml"), "utf8");
    const entry = lock.match(
      /\n {2}'@ssv-labs\/ssv-sdk@2\.0\.0-hoodi\.0':\n {4}resolution: \{([^}]*)\}/,
    );
    expect(entry?.[1]).toMatch(/^integrity: sha512-[A-Za-z0-9+/=]+$/);
    const resolutions = [...lock.matchAll(/resolution: \{([^}]*)\}/g)].map(
      (m) => m[1],
    );
    expect(resolutions.length).toBeGreaterThan(1000);
    expect(
      resolutions.filter(
        (r) =>
          !/^integrity: sha512-[A-Za-z0-9+/=]+$/.test(r) &&
          !/^tarball: https:\/\/codeload\.github\.com\/[\w.-]+\/[\w.-]+\/tar\.gz\/[0-9a-f]{40}$/.test(
            r,
          ),
      ),
    ).toEqual([]);
    const registrySpecifier =
      /^(npm:(@[\w.-]+\/)?[\w.-]+@)?[~^]?\d+(\.\d+){0,2}([-+][\w.-]+)?$|^github:[\w.-]+\/[\w.-]+$/;
    const specifiers = [
      ...Object.values<string>(pkg.dependencies),
      ...Object.values<string>(pkg.devDependencies),
      ...[...lock.matchAll(/^ +specifier: (.+)$/gm)].map((m) =>
        m[1].replace(/^['"]|['"]$/g, ""),
      ),
    ];
    expect(specifiers.filter((s) => !registrySpecifier.test(s))).toEqual([]);

    // Only the proof adapter imports the proof SDK, and it does not import
    // the legacy SDK; the legacy SDK's importers are unchanged in kind.
    const files = sourceFiles("src").filter((f) => !/\.test\.tsx?$/.test(f));
    const importing = (name: string) =>
      files.filter((f) =>
        new RegExp(
          `from\\s+["']${name}(/[^"']*)?["']|import\\(\\s*["']${name}(/[^"']*)?["']`,
        ).test(readFileSync(repoFile(f), "utf8")),
      );
    const proofImporters = importing(PROOF_SDK_ALIAS);
    expect(proofImporters.length).toBeGreaterThan(0);
    for (const f of proofImporters)
      expect(f).toMatch(/^src\/lib\/registration\/sdk[^/]*\.ts$/);
    const legacyImporters = importing("@ssv-labs/ssv-sdk");
    expect(legacyImporters.length).toBeGreaterThanOrEqual(10);
    for (const f of legacyImporters)
      expect(f).not.toMatch(/^src\/lib\/registration\//);
  });

  it("creates proof shares in the node's layout for both deployments and 4, 7, 10 and 13 operators", async () => {
    const legacy = new SSVKeys();
    for (const [name, entry] of PROOF_TARGETS) {
      const context = proofContext(ctx, entry);
      for (const count of [4, 7, 10, 13]) {
        const keystore = disposableKeystore(`proof-${name}-${count}`);
        const { publicKey } = await legacy.extractKeys(
          keystore.json,
          DISPOSABLE_PASSWORD,
        );
        // supplied out of order; the payload uses ascending IDs
        const operators = disposableOperators(count, 200).reverse();
        const nonce = count === 13 ? 65536 : count;
        const shares = await sdk.createProofShares(context, {
          validatorSecretKey: keystore.secretHex,
          operators,
          nonce,
        });
        expect(shares.contextKey).toBe(context.key);
        expect(shares.deployment).toBe(name);
        expect([shares.chainId, shares.registry]).toEqual(PROOF_DOMAIN[name]);
        expect(shares.owner).toBe(OWNER_A);
        expect(shares.nonce).toBe(nonce);
        expect(shares.publicKey).toBe(publicKey);
        expect(shares.operatorIds).toEqual(
          operators.map((o) => o.id).sort((a, b) => a - b),
        );
        // signature ‖ share public keys ‖ encrypted shares ‖ share proofs
        expect((shares.sharesData.length - 2) / 2).toBe(
          96 + (48 + 256 + 96) * count,
        );
        await expect(sdk.validateProofShares(context, shares)).resolves.toEqual(
          { ok: true },
        );
      }
    }
  }, 300_000);

  it("binds the proofs to the deployment's own domain: the other deployment rejects them", async () => {
    const keystore = disposableKeystore("proof-domain");
    const operators = disposableOperators(4, 300);
    const made = {} as Record<
      string,
      Awaited<ReturnType<SdkModule["createProofShares"]>>
    >;
    for (const [name, entry] of PROOF_TARGETS) {
      made[name] = await sdk.createProofShares(proofContext(ctx, entry), {
        validatorSecretKey: keystore.secretHex,
        operators,
        nonce: 5,
      });
      expect([made[name].chainId, made[name].registry]).toEqual(
        PROOF_DOMAIN[name],
      );
    }
    expect(made.hoodi.sharesData).not.toBe(made["hoodi-stage"].sharesData);
    const prod = proofContext(ctx, PROD_HOODI);
    const stage = proofContext(ctx, STAGE_HOODI);
    expect(await sdk.validateProofShares(prod, made.hoodi)).toEqual({
      ok: true,
    });
    expect(await sdk.validateProofShares(stage, made["hoodi-stage"])).toEqual({
      ok: true,
    });
    expect((await sdk.validateProofShares(stage, made.hoodi)).ok).toBe(false);
    expect((await sdk.validateProofShares(prod, made["hoodi-stage"])).ok).toBe(
      false,
    );
  }, 120_000);

  it("validates a matching fixture and rejects another owner, nonce, operator order, a damaged proof or the legacy layout", async () => {
    const keystore = disposableKeystore("proof-validate");
    const operators = disposableOperators(4, 400);
    const context = proofContext(ctx, PROD_HOODI);
    const shares = await sdk.createProofShares(context, {
      validatorSecretKey: keystore.secretHex,
      operators,
      nonce: 9,
    });
    const check = (c: typeof context, overrides: Partial<typeof shares> = {}) =>
      sdk.validateProofShares(c, { ...shares, ...overrides });
    expect(await check(context)).toEqual({ ok: true });
    expect((await check(proofContext(ctx, PROD_HOODI, OWNER_B))).ok).toBe(
      false,
    );
    expect((await check(context, { nonce: 10 })).ok).toBe(false);
    // the node reads the registry nonce modulo 65536, and so do the proofs
    expect(await check(context, { nonce: 9 + 65536 })).toEqual({ ok: true });
    expect(
      (await check(context, { operatorIds: [...shares.operatorIds].reverse() }))
        .ok,
    ).toBe(false);
    expect(
      (
        await check(context, {
          sharesData: flipLastProofBit(shares.sharesData),
        })
      ).ok,
    ).toBe(false);
    const legacyLayout = await legacySplit("proof-validate-legacy", 4, 9);
    expect(
      (
        await check(context, {
          sharesData: legacyLayout.payload.sharesData as `0x${string}`,
          publicKey: legacyLayout.payload.publicKey as `0x${string}`,
          operatorIds: legacyLayout.payload.operatorIds,
        })
      ).ok,
    ).toBe(false);
  }, 120_000);

  it("refuses mainnet, the legacy period, the hold and a context outside the reviewed deployments", async () => {
    const keystore = disposableKeystore("proof-refuse");
    const operators = disposableOperators(4, 500);
    const input = {
      validatorSecretKey: keystore.secretHex,
      operators,
      nonce: 1,
    };
    const reference = await sdk.createProofShares(
      proofContext(ctx, PROD_HOODI),
      input,
    );
    const mainnetResult = ctx.createRegistrationContext(
      inputsFor(PROD_MAINNET, { observation: undefined }),
    );
    if (!mainnetResult.ok) throw new Error(mainnetResult.reason);
    const pop = proofContext(ctx, PROD_HOODI);
    const refused = {
      mainnet: mainnetResult.context,
      "before the hold": contextAt(
        ctx,
        PROD_HOODI,
        HOLD_START - 1,
        HOLD_START - 800,
      ),
      "at the hold start": contextAt(
        ctx,
        STAGE_HOODI,
        HOLD_START,
        HOLD_START - 800,
      ),
      "after the fork, before finality": contextAt(
        ctx,
        PROD_HOODI,
        ACTIVATION + 60,
        ACTIVATION - 1,
      ),
      "previous registry": Object.freeze({
        ...pop,
        registry: OLD_PROD_REGISTRY as Address,
      }),
      "stage registry under the production name": Object.freeze({
        ...pop,
        registry: STAGE_REGISTRY as Address,
      }),
      "other chain": Object.freeze({ ...pop, chainId: 1 }),
    };
    expect(refused.mainnet.mode).toBe("legacy");
    expect(refused["before the hold"].mode).toBe("legacy");
    expect(refused["at the hold start"].mode).toBe("hold");
    expect(refused["after the fork, before finality"].mode).toBe("hold");
    for (const [label, context] of Object.entries(refused)) {
      await expect(
        sdk.createProofShares(context, input),
        label,
      ).rejects.toBeInstanceOf(sdk.ProofSharesError);
      expect(
        (await sdk.validateProofShares(context, reference)).ok,
        label,
      ).toBe(false);
    }
  }, 120_000);

  it("returns nothing for a context that changed while the shares were made", async () => {
    const keystore = disposableKeystore("proof-current");
    const operators = disposableOperators(4, 600);
    const context = proofContext(ctx, STAGE_HOODI);
    let calls = 0;
    await expect(
      sdk.createProofShares(
        context,
        { validatorSecretKey: keystore.secretHex, operators, nonce: 2 },
        { isCurrent: () => (calls += 1) === 1 },
      ),
    ).rejects.toMatchObject({ reason: "context-changed" });
    expect(calls).toBeGreaterThanOrEqual(2);
    await expect(
      sdk.createProofShares(
        context,
        { validatorSecretKey: keystore.secretHex, operators, nonce: 2 },
        { isCurrent: () => false },
      ),
    ).rejects.toMatchObject({ reason: "context-changed" });
  }, 120_000);

  it("leaves the legacy path working in the same process after the proof SDK ran", async () => {
    const context = proofContext(ctx, PROD_HOODI);
    await sdk.createProofShares(context, {
      validatorSecretKey: disposableKeystore("proof-then-legacy").secretHex,
      operators: disposableOperators(4, 700),
      nonce: 0,
    });
    expect(typeof new SSVKeys().createThreshold).toBe("function");
    const split = await legacySplit("legacy-after-proof", 7, 4);
    expect((split.payload.sharesData.length - 2) / 2).toBe(96 + 304 * 7);
    await expect(
      split.item.validateSingleShares(split.payload.sharesData, {
        ownerAddress: OWNER_A,
        ownerNonce: 4,
        publicKey: split.publicKey,
      }),
    ).resolves.toBeUndefined();
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Mounted hook
// ---------------------------------------------------------------------------

/**
 * The registration hook mounted in React, with the wallet, the build's
 * network entry and the chain client replaced by plain values. Every commit
 * is recorded together with the inputs of the render that produced it, so a
 * value built from earlier inputs is visible even when the next commit
 * corrects it. React needs no document for a component that renders nothing;
 * the window stub only answers React's own focus bookkeeping.
 */
describe("registration hook", () => {
  type Wallet = {
    address: Address | undefined;
    chainId: number | undefined;
    isConnected: boolean;
  };
  type Seen = { wallet: Wallet; entry: Entry | undefined };
  type HookValue = ReturnType<HookModule["useRegistrationContext"]>;
  type Commit = { seen: Seen; value: HookValue };
  type PendingFetch = {
    url: string;
    reply: (body: unknown, status?: number) => void;
  };
  type Read = {
    owner: string;
    key: string;
    result: Awaited<ReturnType<AccountModule["readRegistrationAccount"]>>;
  };

  const NOW = HOLD_START - 1000;
  const CONNECTED_A: Wallet = {
    address: OWNER_A,
    chainId: HOODI_CHAIN_ID,
    isConnected: true,
  };

  let React: ReactModule;
  let createRoot: ReactDomClientModule["createRoot"];
  let useRegistrationContext: HookModule["useRegistrationContext"];
  let wallet: Wallet;
  let entry: Entry | undefined;
  let commits: Commit[];
  let onCommit: ((value: HookValue) => void) | undefined;
  let fetches: PendingFetch[];
  let reads: Read[];
  const clients = new Map<number, unknown>();
  const realFetch = globalThis.fetch;
  const realWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

  const block = (timestamp: number) => ({
    number: BigInt(timestamp - HOODI_GENESIS) / 12n,
    timestamp: BigInt(timestamp),
  });
  const clientFor = (chainId: number) => {
    if (!clients.has(chainId)) {
      clients.set(chainId, {
        getChainId: async () => chainId,
        getBlock: async ({ blockTag }: { blockTag: string }) =>
          block(blockTag === "latest" ? NOW : NOW - 400),
      });
    }
    return clients.get(chainId);
  };

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime((NOW + 5) * 1000);
    Object.assign(globalThis, {
      IS_REACT_ACT_ENVIRONMENT: true,
      window: {
        event: undefined,
        HTMLIFrameElement: class {},
        document: { activeElement: null },
      },
    });
    vi.resetModules();
    vi.doMock("wagmi", () => ({
      useAccount: () => wallet,
      usePublicClient: ({ chainId }: { chainId?: number } = {}) =>
        chainId === undefined ? undefined : clientFor(chainId),
    }));
    vi.doMock("@/hooks/use-ssv-network-details", () => ({
      useSSVNetworkDetails: () => entry,
    }));
    vi.doMock(
      "@/lib/registration/context-account",
      async (importOriginal: () => Promise<AccountModule>) => {
        const real = await importOriginal();
        return {
          ...real,
          readRegistrationAccount: async (
            ...args: Parameters<AccountModule["readRegistrationAccount"]>
          ) => {
            const result = await real.readRegistrationAccount(...args);
            reads.push({ owner: args[0].owner, key: args[0].key, result });
            return result;
          },
        };
      },
    );
    React = await import("react");
    ({ createRoot } = await import("react-dom/client"));
    ({ useRegistrationContext } = await import(
      "@/hooks/use-registration-context"
    ));
  });

  afterAll(() => {
    vi.doUnmock("wagmi");
    vi.doUnmock("@/hooks/use-ssv-network-details");
    vi.doUnmock("@/lib/registration/context-account");
    vi.resetModules();
    vi.useRealTimers();
    globalThis.fetch = realFetch;
    if (realWindow) Object.defineProperty(globalThis, "window", realWindow);
    else delete (globalThis as { window?: unknown }).window;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown })
      .IS_REACT_ACT_ENVIRONMENT;
  });

  beforeEach(async () => {
    // each test starts as a newly loaded page does: no nonce seen yet
    (await import("@/lib/registration/account-mark")).resetAccountNonceMarks();
    wallet = { ...CONNECTED_A };
    entry = PROD_HOODI;
    commits = [];
    onCommit = undefined;
    fetches = [];
    reads = [];
    globalThis.fetch = ((input: RequestInfo | URL) =>
      new Promise<Response>((resolve) => {
        fetches.push({
          url: String(input),
          reply: (body, status = 200) => resolve(jsonResponse(body, status)),
        });
      })) as typeof fetch;
  });

  afterEach(() => {
    for (const pending of fetches.splice(0)) pending.reply({}, 404);
  });

  const act = async (work: () => unknown) => {
    await (
      React as unknown as { act: (cb: () => Promise<void>) => Promise<void> }
    ).act(async () => {
      await work();
    });
  };
  /** Lets pending chain reads, replies and effects finish. */
  const settle = () => act(() => new Promise((r) => setTimeout(r, 10)));

  const mount = async () => {
    const container = {
      nodeType: 1,
      nodeName: "DIV",
      tagName: "DIV",
      namespaceURI: "http://www.w3.org/1999/xhtml",
      ownerDocument: null,
      firstChild: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      appendChild: () => undefined,
      removeChild: () => undefined,
    };
    const root = createRoot(container as never);
    let latest: HookValue | undefined;
    const Probe = () => {
      const value = useRegistrationContext({ pollMs: 3_600_000 });
      const seen: Seen = { wallet: { ...wallet }, entry };
      React.useLayoutEffect(() => {
        commits.push({ seen, value });
        latest = value;
        onCommit?.(value);
      });
      return null;
    };
    const render = async () => {
      await act(() => root.render(React.createElement(Probe)));
      await settle();
    };
    await render();
    return {
      render,
      last: () => latest!,
      unmount: () => act(() => root.unmount()),
    };
  };

  const replyBody = (owner: string, nonce: number, network = "hoodi") =>
    accountBody({
      ownerAddress: owner,
      recipientAddress: owner,
      network,
      nonce,
    });

  /** Owner A on production Hoodi, with one account read answered. */
  const mountReady = async (nonce = 7) => {
    wallet = { ...CONNECTED_A };
    entry = PROD_HOODI;
    const hook = await mount();
    expect(hook.last().result).toMatchObject({
      ok: true,
      context: { owner: OWNER_A, mode: "legacy" },
    });
    await act(() => void hook.last().requestAccount());
    fetches.shift()!.reply(replyBody(OWNER_A, nonce));
    await settle();
    expect(hook.last().ready).toMatchObject({ nonce });
    commits = [];
    return hook;
  };

  it("does not take a reply below the nonce a click's own read already gave", async () => {
    const hook = await mountReady(7);
    const context = hook.last().ready!.context;
    // a click on the page reads the account for itself and gets a newer nonce
    const { readRegistrationAccount } = await import(
      "@/lib/registration/context-account"
    );
    const click = readRegistrationAccount(context, { isCurrent: () => true });
    fetches.shift()!.reply(replyBody(OWNER_A, 8));
    expect(await click).toMatchObject({ ok: true, nonce: 8 });
    // the page reads again, and the reply is behind
    await act(() => void hook.last().requestAccount());
    fetches.shift()!.reply(replyBody(OWNER_A, 7));
    await settle();
    expect(hook.last().ready).toBeNull();
    expect(hook.last().account).toMatchObject({
      status: "failed",
      reason: "nonce-behind",
    });
    expect(reads.at(-1)?.result).toEqual({
      ok: false,
      reason: "nonce-behind",
      nonce: 7,
      highest: 8,
    });
    // the replies caught up
    await act(() => void hook.last().requestAccount());
    fetches.shift()!.reply(replyBody(OWNER_A, 8));
    await settle();
    expect(hook.last().ready).toMatchObject({ nonce: 8 });
    await hook.unmount();
  });

  it("takes a lower nonce once the clicks' own reads had it as the account's only answer for ten minutes", async () => {
    const hook = await mountReady(8);
    const context = hook.last().ready!.context;
    const { readRegistrationAccount } = await import(
      "@/lib/registration/context-account"
    );
    const clickRead = async () => {
      const click = readRegistrationAccount(context, { isCurrent: () => true });
      fetches.shift()!.reply(replyBody(OWNER_A, 7));
      return click;
    };
    const start = Date.now();
    try {
      expect(await clickRead()).toMatchObject({ ok: false, highest: 8 });
      expect(await clickRead()).toMatchObject({ ok: false, highest: 8 });
      vi.setSystemTime(start + 600_000);
      expect(await clickRead()).toMatchObject({ ok: true, nonce: 7 });
      // the page's own read is not held to the 8 it read before
      await act(() => void hook.last().requestAccount());
      fetches.shift()!.reply(replyBody(OWNER_A, 7));
      await settle();
      expect(hook.last().account).toMatchObject({ status: "ready", nonce: 7 });
    } finally {
      vi.setSystemTime(start);
    }
    await hook.unmount();
  });

  const CHANGES: {
    label: string;
    apply: () => void;
    /** Account URL a request made for the new inputs goes to, if any. */
    requestTo: string | null;
    network?: string;
  }[] = [
    {
      label: "the wallet disconnects",
      apply: () => {
        wallet = { address: undefined, chainId: undefined, isConnected: false };
      },
      requestTo: null,
    },
    {
      label: "the wallet reports no connection for the same account",
      apply: () => {
        wallet = { ...wallet, isConnected: false };
      },
      requestTo: null,
    },
    {
      label: "the wallet switches owner",
      apply: () => {
        wallet = { ...wallet, address: OWNER_B };
      },
      requestTo: `${apiBase(PROD_HOODI)}/accounts/${OWNER_B}`,
    },
    {
      label: "the wallet switches chain",
      apply: () => {
        wallet = { ...wallet, chainId: 1 };
      },
      requestTo: null,
    },
    {
      label: "the network entry changes",
      apply: () => {
        entry = STAGE_HOODI;
      },
      requestTo: `${apiBase(STAGE_HOODI)}/accounts/${OWNER_A}`,
    },
    {
      label: "the wallet and the network entry move to mainnet",
      apply: () => {
        wallet = { ...wallet, chainId: 1 };
        entry = PROD_MAINNET;
      },
      requestTo: `${apiBase(PROD_MAINNET)}/accounts/${OWNER_A}`,
      network: PROD_MAINNET.apiNetwork,
    },
  ];

  /** What a commit shows, next to what its own render's inputs allow. */
  const mismatch = ({ seen, value }: Commit) => {
    const owner = seen.wallet.isConnected ? seen.wallet.address : undefined;
    const { result, account, ready, canRequestWallet } = value;
    const problems: string[] = [];
    if (!owner && (result.ok || result.reason !== "disconnected")) {
      problems.push("not disconnected");
    }
    if (result.ok) {
      const c = result.context;
      if (c.owner !== owner) problems.push(`owner ${c.owner}`);
      if (c.chainId !== seen.wallet.chainId)
        problems.push(`chain ${c.chainId}`);
      if (
        c.registry.toLowerCase() !==
        String(seen.entry?.setterContractAddress).toLowerCase()
      ) {
        problems.push(`registry ${c.registry}`);
      }
      if (account.status !== "idle" && account.contextKey !== c.key) {
        problems.push("account of another snapshot");
      }
      if (ready && ready.context.key !== c.key)
        problems.push("ready elsewhere");
    } else {
      if (ready !== null) problems.push(`ready nonce ${ready.nonce}`);
      if (canRequestWallet) problems.push("wallet request allowed");
      if (account.status !== "idle") problems.push(`account ${account.status}`);
    }
    return problems.length
      ? {
          owner: owner ?? null,
          entry: seen.entry?.setterContractAddress,
          problems,
        }
      : null;
  };

  it("shows nothing built from earlier inputs in any commit after the wallet disconnects, switches owner or chain, or the network entry changes", async () => {
    const observed: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (const change of CHANGES) {
      const hook = await mountReady();
      change.apply();
      await hook.render();
      observed[change.label] = {
        committed: commits.length > 0,
        mismatches: commits.map(mismatch).filter(Boolean),
        ready: commits.map((c) => c.value.ready?.nonce ?? null),
      };
      expected[change.label] = {
        committed: true,
        mismatches: [],
        ready: commits.map(() => null),
      };
      await hook.unmount();
    }
    expect(observed).toEqual(expected);
  });

  it("sends an account request made from the first commit after such a change for that commit's own inputs", async () => {
    const observed: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (const change of CHANGES) {
      const hook = await mountReady();
      let calls = 0;
      onCommit = (value) => {
        if (calls++ === 0) void value.requestAccount();
      };
      change.apply();
      await hook.render();
      onCommit = undefined;
      const urls = fetches.map((f) => f.url);
      let ready: unknown = null;
      for (const pending of fetches.splice(0)) {
        const owner = pending.url.slice(pending.url.lastIndexOf("/") + 1);
        pending.reply(replyBody(owner, 3, change.network));
      }
      await settle();
      const last = hook.last().ready;
      if (last) ready = { owner: last.context.owner, nonce: last.nonce };
      observed[change.label] = {
        urls,
        ready,
        mismatch: mismatch(commits[commits.length - 1]),
      };
      expected[change.label] = {
        urls: change.requestTo ? [change.requestTo] : [],
        ready: change.requestTo ? { owner: wallet.address, nonce: 3 } : null,
        mismatch: null,
      };
      await hook.unmount();
    }
    expect(observed).toEqual(expected);
  });

  it("has the account reader drop a reply that arrives after such a change", async () => {
    const observed: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (const change of CHANGES) {
      const hook = await mountReady();
      await act(() => void hook.last().requestAccount());
      const requested = fetches.length;
      change.apply();
      await hook.render();
      for (const pending of fetches.splice(0)) {
        pending.reply(replyBody(OWNER_A, 9));
      }
      await settle();
      const read = reads[reads.length - 1];
      observed[change.label] = {
        requested,
        read: { owner: read.owner, result: read.result },
        readyNine: commits.some((c) => c.value.ready?.nonce === 9),
      };
      expected[change.label] = {
        requested: 1,
        read: {
          owner: OWNER_A,
          result: { ok: false, reason: "context-changed" },
        },
        readyNine: false,
      };
      await hook.unmount();
    }
    expect(observed).toEqual(expected);
  });

  it("uses only the reply to the latest request made through the hook", async () => {
    const hook = await mount();
    await act(() => void hook.last().requestAccount());
    await act(() => void hook.last().requestAccount());
    expect(fetches.length).toBe(2);
    const [first, second] = fetches.splice(0);
    first.reply(replyBody(OWNER_A, 7));
    await settle();
    second.reply(replyBody(OWNER_A, 8));
    await settle();
    expect(commits.filter((c) => c.value.ready?.nonce === 7)).toEqual([]);
    expect(hook.last().ready).toMatchObject({ nonce: 8 });
    await hook.unmount();
  });
});

// ---------------------------------------------------------------------------
// Account replies as the deployment APIs give them
// ---------------------------------------------------------------------------

/**
 * Replies the deployment APIs gave, byte for byte (public on-chain data, read
 * on 2026-12-17). An owner the API has no account for gets only a nonce; a
 * route the API does not serve gets a 404; an address it cannot read gets a
 * 400.
 */
const RECORDED_ACCOUNT = {
  unknown: `{"type":"account","data":{"nonce":0}}`,
  knownHoodi: `{"type":"account","data":{"id":2,"network":"hoodi","version":"v4","ownerAddress":"0xAAA8ef3449d58c6848a6FE477D79fb4E345B08F8","recipientAddress":"","nonce":395,"operators":0,"validators":295,"clusters":1,"effectiveBalance":"210297000000000","totalOperatorEthManaged":"0"}}`,
  knownMainnet: `{"type":"account","data":{"id":1279,"network":"mainnet","version":"v4","ownerAddress":"0x3187a42658417a4d60866163A4534Ce00D40C0C8","recipientAddress":null,"nonce":1,"operators":4,"validators":1,"clusters":1,"effectiveBalance":"0","totalOperatorEthManaged":"18304"}}`,
  knownStage: `{"type":"account","data":{"id":2,"network":"hoodi","version":"v4","ownerAddress":"0x693e99e1345896830fE3a4b701e7680858B9EbF5","recipientAddress":"","nonce":12297,"operators":0,"validators":12297,"clusters":17,"effectiveBalance":"393524000000000","totalOperatorEthManaged":"0"}}`,
  routeMissing: `{"statusCode":404,"message":{"message":"Cannot GET /api/v4/hoodi/","error":"Not Found","statusCode":404}}`,
  invalidOwner: `{"statusCode":400,"message":{"status":400,"message":"Invalid owner address"}}`,
};
const RECORDED_OWNER = {
  hoodi: getAddress("0xAAA8ef3449d58c6848a6FE477D79fb4E345B08F8"),
  mainnet: getAddress("0x3187a42658417a4d60866163A4534Ce00D40C0C8"),
  stage: getAddress("0x693e99e1345896830fE3a4b701e7680858B9EbF5"),
};

describe("account replies as the deployment APIs give them", () => {
  let ctx: ContextModule;
  let account: AccountModule;
  beforeEach(async () => {
    ctx = await import("./context");
    account = await import("./context-account");
  });

  const contextFor = (entry: Entry, owner: Address) => {
    const result = ctx.createRegistrationContext(
      entry.networkId === 1
        ? inputsFor(entry, { owner, observation: undefined })
        : inputsFor(entry, { owner }),
    );
    if (!result.ok) throw new Error(result.reason);
    return result.context;
  };
  const read = (entry: Entry, owner: Address, status: number, body: string) =>
    account.readRegistrationAccount(contextFor(entry, owner), {
      fetch: fakeFetch(() => new Response(body, { status })).fn,
      isCurrent: () => true,
    });

  it("reads an owner the API has no account for as no account yet, with the nonce it gives", async () => {
    for (const entry of [PROD_HOODI, STAGE_HOODI, PROD_MAINNET]) {
      expect(await read(entry, OWNER_A, 200, RECORDED_ACCOUNT.unknown)).toEqual(
        {
          ok: true,
          contextKey: contextFor(entry, OWNER_A).key,
          owner: OWNER_A,
          nonce: 0,
          exists: false,
        },
      );
    }
  });

  it("reads a known owner's account with its full nonce on each deployment", async () => {
    const cases: [Entry, Address, string, number][] = [
      [PROD_HOODI, RECORDED_OWNER.hoodi, RECORDED_ACCOUNT.knownHoodi, 395],
      [PROD_MAINNET, RECORDED_OWNER.mainnet, RECORDED_ACCOUNT.knownMainnet, 1],
      [STAGE_HOODI, RECORDED_OWNER.stage, RECORDED_ACCOUNT.knownStage, 12297],
    ];
    for (const [entry, owner, body, nonce] of cases) {
      expect(await read(entry, owner, 200, body)).toEqual({
        ok: true,
        contextKey: contextFor(entry, owner).key,
        owner,
        nonce,
        exists: true,
      });
    }
  });

  it("still refuses a known account's reply for another owner or another network", async () => {
    expect(
      await read(PROD_HOODI, OWNER_A, 200, RECORDED_ACCOUNT.knownHoodi),
    ).toEqual({ ok: false, reason: "owner-mismatch" });
    expect(
      await read(STAGE_HOODI, OWNER_A, 200, RECORDED_ACCOUNT.knownHoodi),
    ).toEqual({ ok: false, reason: "owner-mismatch" });
    expect(
      await read(
        PROD_HOODI,
        RECORDED_OWNER.mainnet,
        200,
        RECORDED_ACCOUNT.knownMainnet,
      ),
    ).toEqual({ ok: false, reason: "network-mismatch" });
  });

  it("refuses a reply that names only the owner or only the network", async () => {
    const half = (data: Record<string, unknown>) =>
      read(
        PROD_HOODI,
        OWNER_A,
        200,
        JSON.stringify({ type: "account", data: { nonce: 0, ...data } }),
      );
    expect(await half({ ownerAddress: OWNER_A })).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(await half({ network: "hoodi" })).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(await half({ ownerAddress: null, network: null })).toEqual({
      ok: false,
      reason: "malformed",
    });
  });

  it("refuses a reply without an account whose nonce is not a valid nonce", async () => {
    for (const nonce of ["0", -1, 1.5, null, 2 ** 53]) {
      expect(
        await read(
          PROD_HOODI,
          OWNER_A,
          200,
          JSON.stringify({ type: "account", data: { nonce } }),
        ),
      ).toEqual({ ok: false, reason: "invalid-nonce" });
    }
    expect(
      await read(PROD_HOODI, OWNER_A, 200, '{"type":"account","data":{}}'),
    ).toEqual({ ok: false, reason: "invalid-nonce" });
  });

  it("never reads a missing route, a 404 or a refused address as an owner without an account", async () => {
    expect(
      await read(PROD_HOODI, OWNER_A, 404, RECORDED_ACCOUNT.routeMissing),
    ).toEqual({ ok: false, reason: "unavailable" });
    expect(
      await read(PROD_HOODI, OWNER_A, 404, '{"error":"not found"}'),
    ).toEqual({ ok: false, reason: "unavailable" });
    expect(
      await read(PROD_HOODI, OWNER_A, 400, RECORDED_ACCOUNT.invalidOwner),
    ).toEqual({ ok: false, reason: "unavailable" });
  });
});
