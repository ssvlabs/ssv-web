/**
 * Browser share generation: splitting a validator keystore into the shares a
 * registration carries, for the registration context it will be sent in.
 *
 * Expected values come from outside the code under test:
 * - the reviewed deployment addresses and the build configuration in the
 *   deployment workflow, read from the file,
 * - the node's fork schedule: shares carry one proof of possession per
 *   operator from the start of Hoodi epoch 143616 (genesis 1742213400, 32
 *   slots of 12 seconds), registrations pause two epochs before it, and
 *   mainnet never changes,
 * - the node's share layouts: a 96-byte signature followed, per operator, by
 *   a 48-byte share public key and a 256-byte encrypted key, plus a 96-byte
 *   proof per operator in the proof layout,
 * - the node's nonce, which is the full owner nonce reduced modulo 65536,
 * - the legacy SDK output measured on the base revision.
 *
 * The transition table of the generation session below is written from the
 * rules, separately from the session code, and the seeded traces compare the
 * two after every step.
 *
 * Tests named "legacy: ..." use only modules that already exist before the
 * proof generation, so the same file also measures the base revision. The
 * generation modules are imported dynamically for that reason.
 */
import {
  createCipheriv,
  createHash,
  generateKeyPairSync,
  scryptSync,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { KeySharesItem, SSVKeys } from "@ssv-labs/ssv-sdk/keys";
import { getAddress, type Address } from "viem";

// Type-only: erased at runtime, the modules are loaded in the suites below.
import type * as ContextExports from "./context";
import type * as SdkExports from "./sdk";
import type * as GenerateExports from "./generate";
import type * as SessionExports from "./generate-session";
import type * as CreateSharesExports from "@/hooks/use-create-shares";
import type * as ExtractExports from "@/hooks/use-extract-keystore-data";

type ContextModule = typeof ContextExports;
type SdkModule = typeof SdkExports;
type GenerateModule = typeof GenerateExports;
type SessionModule = typeof SessionExports;
type CreateSharesModule = typeof CreateSharesExports;
type ExtractModule = typeof ExtractExports;

const repoFile = (relative: string) =>
  fileURLToPath(new URL(`../../../${relative}`, import.meta.url));

// ---------------------------------------------------------------------------
// Independent expectations
// ---------------------------------------------------------------------------

const HOODI_CHAIN_ID = 560048;
const PROD_REGISTRY = "0x80b1D93D1b27d0C2f6Bf11F8A29337537De575d2";
const STAGE_REGISTRY = "0xA1563c18f5d95E82c5BA0512416722EA8243Ae27";

const HOODI_GENESIS = 1742213400;
const SECONDS_PER_EPOCH = 32 * 12;
const ACTIVATION = HOODI_GENESIS + 143616 * SECONDS_PER_EPOCH;
const HOLD_START = ACTIVATION - 2 * SECONDS_PER_EPOCH;

const SIGNATURE_BYTES = 96;
const LEGACY_SHARE_BYTES = 48 + 256;
const PROOF_SHARE_BYTES = 48 + 256 + 96;
const OPERATOR_COUNTS = [4, 7, 10, 13] as const;
const NONCES = [0, 1, 65535, 65536, 65537] as const;
const UNSAFE_NONCES: unknown[] = [
  -1,
  1.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  2 ** 53,
  "7",
  7n,
  null,
  undefined,
];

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

/** The network arrays the deployment workflow builds for production and stage. */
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
const STAGE_HOODI = workflow.stage.find((n) => n.networkId === HOODI_CHAIN_ID)!;
const PROD_MAINNET = workflow.prod.find((n) => n.networkId === 1)!;

const DEPLOYMENTS = [
  { name: "hoodi", entry: PROD_HOODI, registry: PROD_REGISTRY },
  { name: "hoodi-stage", entry: STAGE_HOODI, registry: STAGE_REGISTRY },
] as const;

const observation = (headTimestamp: number, finalizedTimestamp: number) => ({
  chainId: HOODI_CHAIN_ID,
  headNumber: BigInt(headTimestamp - HOODI_GENESIS) / 12n,
  headTimestamp,
  finalizedNumber: BigInt(finalizedTimestamp - HOODI_GENESIS) / 12n,
  finalizedTimestamp,
});

/** Chain clocks for the three Hoodi modes, by the observed chain only. */
const CLOCKS = {
  legacy: { head: HOLD_START - 1, finalized: HOLD_START - 800 },
  hold: { head: HOLD_START, finalized: HOLD_START - 800 },
  pop: { head: ACTIVATION + 900, finalized: ACTIVATION },
} as const;

// ---------------------------------------------------------------------------
// Disposable keys
// ---------------------------------------------------------------------------

const DISPOSABLE_PASSWORD = "disposable-generation-password";

/** EIP-2335 keystore (scrypt, aes-128-ctr) for a disposable secret key. */
const disposableKeystore = (label: string, password = DISPOSABLE_PASSWORD) => {
  const secret = createHash("sha256").update(`validator:${label}`).digest();
  secret[0] &= 0x3f; // below the BLS12-381 group order
  const salt = createHash("sha256").update(`salt:${label}`).digest();
  const iv = createHash("sha256")
    .update(`iv:${label}`)
    .digest()
    .subarray(0, 16);
  const key = scryptSync(Buffer.from(password), salt, 32, {
    N: 1024,
    r: 8,
    p: 1,
  });
  const cipher = createCipheriv("aes-128-ctr", key.subarray(0, 16), iv);
  const message = Buffer.concat([cipher.update(secret), cipher.final()]);
  const checksum = createHash("sha256")
    .update(Buffer.concat([key.subarray(16, 32), message]))
    .digest("hex");
  return {
    secretHex: `0x${secret.toString("hex")}`,
    json: (pubkey = "") =>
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
      }),
  };
};

const operatorKeyPool = Array.from({ length: 13 }, () => {
  const { publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "pkcs1", format: "pem" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  return Buffer.from(publicKey).toString("base64");
});

/** Operators with ascending IDs from `firstId`, each with its own key. */
const operatorsFor = (count: number, firstId = 100) =>
  Array.from({ length: count }, (_, i) => ({
    id: firstId + i * 3,
    operatorKey: operatorKeyPool[i],
  }));

const extracted = new Map<string, { privateKey: string; publicKey: string }>();
const keyPair = async (label: string) => {
  const known = extracted.get(label);
  if (known) return known;
  const keystore = disposableKeystore(label);
  const keys = await new SSVKeys().extractKeys(
    keystore.json(),
    DISPOSABLE_PASSWORD,
  );
  extracted.set(label, keys);
  return keys;
};

const byteLength = (hex: string) => (hex.length - 2) / 2;

// ---------------------------------------------------------------------------
// Module loading
// ---------------------------------------------------------------------------

let ctx: ContextModule;
let sdk: SdkModule;
let gen: GenerateModule;
let session: SessionModule;
let createShares: CreateSharesModule;
let extract: ExtractModule;

const loadAll = async () => {
  ctx = await import("./context");
  sdk = await import("./sdk");
  gen = await import("./generate");
  session = await import("./generate-session");
  createShares = await import("@/hooks/use-create-shares");
  extract = await import("@/hooks/use-extract-keystore-data");
};

const contextFor = (
  entry: Entry,
  mode: keyof typeof CLOCKS,
  owner: Address = OWNER_A,
) => {
  const clock = CLOCKS[mode];
  const result = ctx.createRegistrationContext({
    entry: entry as never,
    walletChainId: entry.networkId,
    owner,
    isConnected: true,
    observation: observation(clock.head, clock.finalized),
    chainReadFailed: false,
    hostNow: clock.head + 5,
  });
  if (!result.ok) throw new Error(`context blocked: ${result.reason}`);
  return result.context;
};

const bound = (
  context: ContextExports.RegistrationContext,
  nonce: number,
): GenerateExports.GenerationTarget => ({ kind: "bound", context, nonce });

/** W's legacy payload builder, wrapped to record its arguments. */
const recordingLegacy = () => {
  const calls: unknown[] = [];
  const build = async (
    data: Parameters<
      GenerateModule["generateShares"]
    >[0]["buildLegacy"] extends (d: infer D) => unknown
      ? D
      : never,
  ) => {
    calls.push(structuredClone(data));
    return createShares.createKeystorePayload(data as never);
  };
  return { calls, build };
};

const refusalOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
    return "resolved";
  } catch (error) {
    return (error as { reason?: string }).reason ?? `untyped: ${String(error)}`;
  }
};

// ---------------------------------------------------------------------------
// Legacy path, measured identically on the base revision
// ---------------------------------------------------------------------------

describe("legacy share generation", () => {
  it("legacy: the existing builder splits a keystore into the legacy layout for 4, 7, 10 and 13 operators", async () => {
    const { createKeystorePayload } = await import("@/hooks/use-create-shares");
    const keys = await keyPair("legacy-layout");
    for (const count of OPERATOR_COUNTS) {
      const operators = operatorsFor(count);
      const payload = await createKeystorePayload({
        account: OWNER_A,
        nonce: 7,
        privateKey: keys.privateKey,
        operators,
      } as never);
      expect(byteLength(payload.sharesData)).toBe(
        SIGNATURE_BYTES + LEGACY_SHARE_BYTES * count,
      );
      expect(payload.operatorIds).toEqual(operators.map((o) => o.id));
      expect(payload.publicKey).toBe(keys.publicKey);
    }
  });

  it("legacy: the existing builder signs the owner and the full nonce", async () => {
    const { createKeystorePayload } = await import("@/hooks/use-create-shares");
    const keys = await keyPair("legacy-signature");
    const operators = operatorsFor(4);
    for (const nonce of NONCES) {
      const payload = await createKeystorePayload({
        account: OWNER_A,
        nonce,
        privateKey: keys.privateKey,
        operators,
      } as never);
      const item = new KeySharesItem();
      await expect(
        item.validateSingleShares(payload.sharesData, {
          ownerAddress: OWNER_A,
          ownerNonce: nonce,
          publicKey: keys.publicKey,
        }),
      ).resolves.not.toThrow();
      if (nonce >= 65536) {
        // the legacy signature carries the full nonce, unreduced
        await expect(
          new KeySharesItem().validateSingleShares(payload.sharesData, {
            ownerAddress: OWNER_A,
            ownerNonce: nonce % 65536,
            publicKey: keys.publicKey,
          }),
        ).rejects.toThrow();
      }
    }
  });

  it("legacy: a wrong password is refused by the keystore reader", async () => {
    const keystore = disposableKeystore("legacy-wrong-password");
    await expect(
      new SSVKeys().extractKeys(keystore.json(), "not-the-password"),
    ).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Generation target and shares
// ---------------------------------------------------------------------------

describe("generation target", () => {
  beforeAll(loadAll);

  it("keeps mainnet on the existing unbound path and binds every Hoodi deployment", () => {
    expect(gen.usesUnboundPath(1)).toBe(true);
    expect(gen.usesUnboundPath(PROD_MAINNET.networkId)).toBe(true);
    expect(gen.usesUnboundPath(HOODI_CHAIN_ID)).toBe(false);
    expect(gen.usesUnboundPath(undefined)).toBe(false);
    expect(gen.usesUnboundPath(17000)).toBe(false);
  });

  it("binds a ready registration to its own snapshot and nonce", () => {
    for (const d of DEPLOYMENTS) {
      for (const mode of ["legacy", "pop"] as const) {
        const context = contextFor(d.entry, mode);
        const target = gen.boundTargetFor({
          result: { ok: true, context },
          ready: { context, nonce: 65536, exists: true },
        });
        expect(target).toEqual({
          ok: true,
          target: { kind: "bound", context, nonce: 65536 },
        });
        if (target.ok) expect(target.target.context).toBe(context);
      }
    }
  });

  it("refuses a blocked context, the hold and a missing or foreign account read", () => {
    const pop = contextFor(PROD_HOODI, "pop");
    const other = contextFor(PROD_HOODI, "pop", OWNER_B);
    const hold = contextFor(PROD_HOODI, "hold");
    expect(
      gen.boundTargetFor({
        result: { ok: false, reason: "disconnected" },
        ready: null,
      }),
    ).toMatchObject({ ok: false, reason: "blocked" });
    expect(
      gen.boundTargetFor({ result: { ok: true, context: hold }, ready: null }),
    ).toMatchObject({ ok: false, reason: "hold" });
    expect(
      gen.boundTargetFor({ result: { ok: true, context: pop }, ready: null }),
    ).toMatchObject({ ok: false, reason: "not-ready" });
    expect(
      gen.boundTargetFor({
        result: { ok: true, context: pop },
        ready: { context: other, nonce: 3, exists: true },
      }),
    ).toMatchObject({ ok: false, reason: "not-ready" });
  });
});

describe("generated shares", () => {
  beforeAll(loadAll);

  it("creates one proof per operator for the deployment, owner and nonce on production and stage Hoodi for 4, 7, 10 and 13 operators", async () => {
    const keys = await keyPair("proof-counts");
    for (const d of DEPLOYMENTS) {
      const context = contextFor(d.entry, "pop");
      for (const count of OPERATOR_COUNTS) {
        const operators = operatorsFor(count);
        const legacy = recordingLegacy();
        const out = await gen.generateShares({
          target: bound(context, 7),
          validatorSecretKey: keys.privateKey,
          publicKey: keys.publicKey,
          operators,
          isCurrent: () => true,
          buildLegacy: legacy.build,
        });
        expect(legacy.calls).toHaveLength(0);
        expect(byteLength(out.payload.sharesData)).toBe(
          SIGNATURE_BYTES + PROOF_SHARE_BYTES * count,
        );
        expect(out.payload.operatorIds).toEqual(operators.map((o) => o.id));
        expect(out.payload.publicKey.toLowerCase()).toBe(
          keys.publicKey.toLowerCase(),
        );
        expect(out.binding).not.toBeNull();
        const binding = out.binding!;
        expect(binding.context).toBe(context);
        expect(binding.mode).toBe("pop");
        expect(binding.nonce).toBe(7);
        expect(binding.context.owner).toBe(OWNER_A);
        expect(binding.context.chainId).toBe(HOODI_CHAIN_ID);
        expect(getAddress(binding.context.registry)).toBe(
          getAddress(d.registry),
        );
        expect(binding.sharesData).toBe(out.payload.sharesData);
        expect(binding.publicKey).toBe(out.payload.publicKey);
        expect([...binding.operatorIds]).toEqual(out.payload.operatorIds);
        expect(gen.bindingMatches(binding, out.payload)).toBe(true);
        const check = await sdk.validateProofShares(context, {
          ...out.payload,
          nonce: 7,
        });
        expect(check).toEqual({ ok: true });
      }
    }
  }, 120_000);

  it("binds the full nonce and signs it as the node reads it, modulo 65536", async () => {
    const keys = await keyPair("proof-nonces");
    const operators = operatorsFor(4);
    for (const d of DEPLOYMENTS) {
      const context = contextFor(d.entry, "pop");
      for (const nonce of NONCES) {
        const out = await gen.generateShares({
          target: bound(context, nonce),
          validatorSecretKey: keys.privateKey,
          publicKey: keys.publicKey,
          operators,
          isCurrent: () => true,
          buildLegacy: recordingLegacy().build,
        });
        expect(out.binding!.nonce).toBe(nonce);
        // the node's nonce for the same registration
        expect(
          await sdk.validateProofShares(context, {
            ...out.payload,
            nonce: nonce % 65536,
          }),
        ).toEqual({ ok: true });
        // the neighbouring node nonce does not verify
        expect(
          (
            await sdk.validateProofShares(context, {
              ...out.payload,
              nonce: (nonce + 1) % 65536,
            })
          ).ok,
        ).toBe(false);
      }
    }
  });

  it("rejects unsafe nonces before reading any key", async () => {
    const context = contextFor(PROD_HOODI, "pop");
    for (const nonce of UNSAFE_NONCES) {
      const legacy = recordingLegacy();
      const createProof = vi.fn();
      const reason = await refusalOf(
        gen.generateShares({
          target: { kind: "bound", context, nonce: nonce as number },
          validatorSecretKey: "0x" + "11".repeat(32),
          publicKey: "0x" + "22".repeat(48),
          operators: operatorsFor(4),
          isCurrent: () => true,
          buildLegacy: legacy.build,
          createProof,
        }),
      );
      expect(reason).toBe("invalid-nonce");
      expect(createProof).not.toHaveBeenCalled();
      expect(legacy.calls).toHaveLength(0);
    }
    for (const nonce of UNSAFE_NONCES) {
      const legacy = recordingLegacy();
      const reason = await refusalOf(
        gen.generateShares({
          target: { kind: "unbound", owner: OWNER_A, nonce: nonce as number },
          validatorSecretKey: "0x" + "11".repeat(32),
          publicKey: "0x" + "22".repeat(48),
          operators: operatorsFor(4),
          isCurrent: () => true,
          buildLegacy: legacy.build,
        }),
      );
      expect(reason).toBe("invalid-nonce");
      expect(legacy.calls).toHaveLength(0);
    }
  });

  it("pairs every operator key with its ID whatever the input order", async () => {
    const keys = await keyPair("proof-shuffle");
    const context = contextFor(STAGE_HOODI, "pop");
    const operators = operatorsFor(7);
    const shuffled = [
      operators[4],
      operators[0],
      operators[6],
      operators[2],
      operators[1],
      operators[5],
      operators[3],
    ];
    const seen: { id: number; operatorKey: string }[][] = [];
    const out = await gen.generateShares({
      target: bound(context, 1),
      validatorSecretKey: keys.privateKey,
      publicKey: keys.publicKey,
      operators: shuffled,
      isCurrent: () => true,
      buildLegacy: recordingLegacy().build,
      createProof: async (c, input, options) => {
        seen.push(input.operators.map((o) => ({ ...o })));
        return sdk.createProofShares(c, input, options);
      },
    });
    expect(out.payload.operatorIds).toEqual(operators.map((o) => o.id));
    expect(seen).toHaveLength(1);
    for (const o of seen[0]) {
      expect(o.operatorKey).toBe(
        operators.find((x) => x.id === o.id)!.operatorKey,
      );
    }
    // the legacy path receives the operators in ascending order, keys paired
    const legacy = recordingLegacy();
    await gen.generateShares({
      target: bound(contextFor(STAGE_HOODI, "legacy"), 1),
      validatorSecretKey: keys.privateKey,
      publicKey: keys.publicKey,
      operators: shuffled,
      isCurrent: () => true,
      buildLegacy: legacy.build,
    });
    expect((legacy.calls[0] as { operators: unknown }).operators).toEqual(
      operators,
    );
  });

  it("uses the existing legacy builder unchanged on mainnet and before the hold", async () => {
    const keys = await keyPair("legacy-paths");
    const operators = operatorsFor(4);
    // mainnet: unbound, exactly the existing call
    const mainnet = recordingLegacy();
    const createProof = vi.fn();
    const outMainnet = await gen.generateShares({
      target: { kind: "unbound", owner: OWNER_A, nonce: 65536 },
      validatorSecretKey: keys.privateKey,
      publicKey: keys.publicKey,
      operators,
      isCurrent: () => true,
      buildLegacy: mainnet.build,
      createProof,
    });
    expect(createProof).not.toHaveBeenCalled();
    expect(mainnet.calls).toEqual([
      {
        account: OWNER_A,
        nonce: 65536,
        privateKey: keys.privateKey,
        operators,
      },
    ]);
    expect(outMainnet.binding).toBeNull();
    expect(byteLength(outMainnet.payload.sharesData)).toBe(
      SIGNATURE_BYTES + LEGACY_SHARE_BYTES * 4,
    );
    // Hoodi before the hold: the same builder, bound to the context
    for (const d of DEPLOYMENTS) {
      const context = contextFor(d.entry, "legacy");
      const legacy = recordingLegacy();
      const out = await gen.generateShares({
        target: bound(context, 3),
        validatorSecretKey: keys.privateKey,
        publicKey: keys.publicKey,
        operators,
        isCurrent: () => true,
        buildLegacy: legacy.build,
        createProof,
      });
      expect(createProof).not.toHaveBeenCalled();
      expect(legacy.calls).toEqual([
        {
          account: context.owner,
          nonce: 3,
          privateKey: keys.privateKey,
          operators,
        },
      ]);
      expect(out.binding).toMatchObject({ mode: "legacy", nonce: 3 });
      expect(out.binding!.context).toBe(context);
      expect(byteLength(out.payload.sharesData)).toBe(
        SIGNATURE_BYTES + LEGACY_SHARE_BYTES * 4,
      );
    }
  });

  it("makes no shares during the hold", async () => {
    const keys = await keyPair("hold");
    for (const d of DEPLOYMENTS) {
      const legacy = recordingLegacy();
      const createProof = vi.fn();
      const reason = await refusalOf(
        gen.generateShares({
          target: bound(contextFor(d.entry, "hold"), 3),
          validatorSecretKey: keys.privateKey,
          publicKey: keys.publicKey,
          operators: operatorsFor(4),
          isCurrent: () => true,
          buildLegacy: legacy.build,
          createProof,
        }),
      );
      expect(reason).toBe("hold");
      expect(legacy.calls).toHaveLength(0);
      expect(createProof).not.toHaveBeenCalled();
    }
  });

  it("rejects a missing operator key, a wrong operator count and duplicate or unsafe IDs before splitting", async () => {
    const keys = await keyPair("operators");
    const context = contextFor(PROD_HOODI, "pop");
    const four = operatorsFor(4);
    const cases: [unknown[], string][] = [
      [
        [...four.slice(0, 3), { id: four[3].id, operatorKey: "" }],
        "missing-operator-key",
      ],
      [[...four.slice(0, 3), { id: four[3].id }], "missing-operator-key"],
      [
        [...four.slice(0, 3), { id: four[3].id, operatorKey: "   " }],
        "missing-operator-key",
      ],
      [operatorsFor(5), "invalid-operators"],
      [operatorsFor(3), "invalid-operators"],
      [[], "invalid-operators"],
      [
        [...four.slice(0, 3), { ...four[3], id: four[0].id }],
        "invalid-operators",
      ],
      [[...four.slice(0, 3), { ...four[3], id: 0 }], "invalid-operators"],
      [[...four.slice(0, 3), { ...four[3], id: 2 ** 53 }], "invalid-operators"],
      [[...four.slice(0, 3), { ...four[3], id: "9" }], "invalid-operators"],
    ];
    for (const target of [
      bound(context, 1),
      bound(contextFor(PROD_HOODI, "legacy"), 1),
    ]) {
      for (const [operators, want] of cases) {
        const legacy = recordingLegacy();
        const createProof = vi.fn();
        const reason = await refusalOf(
          gen.generateShares({
            target,
            validatorSecretKey: keys.privateKey,
            publicKey: keys.publicKey,
            operators: operators as never,
            isCurrent: () => true,
            buildLegacy: legacy.build,
            createProof,
          }),
        );
        expect(reason).toBe(want);
        expect(legacy.calls).toHaveLength(0);
        expect(createProof).not.toHaveBeenCalled();
      }
    }
  });

  it("rejects a keystore whose declared public key is not the key it holds", async () => {
    const keys = await keyPair("declared");
    const other = await keyPair("declared-other");
    for (const mode of ["legacy", "pop"] as const) {
      const context = contextFor(PROD_HOODI, mode);
      const legacy = recordingLegacy();
      const createProof = vi.fn();
      const reason = await refusalOf(
        gen.generateShares({
          target: bound(context, 1),
          validatorSecretKey: keys.privateKey,
          publicKey: keys.publicKey,
          declaredPublicKey: other.publicKey,
          operators: operatorsFor(4),
          isCurrent: () => true,
          buildLegacy: legacy.build,
          createProof,
        }),
      );
      expect(reason).toBe("key-mismatch");
      expect(legacy.calls).toHaveLength(0);
      expect(createProof).not.toHaveBeenCalled();
      // the same key without a 0x prefix or in upper case is the same key
      const out = await gen.generateShares({
        target: bound(context, 1),
        validatorSecretKey: keys.privateKey,
        publicKey: keys.publicKey,
        declaredPublicKey: keys.publicKey.slice(2).toUpperCase(),
        operators: operatorsFor(4),
        isCurrent: () => true,
        buildLegacy: recordingLegacy().build,
      });
      expect(out.binding!.mode).toBe(mode);
    }
  });

  it("rejects shares with a missing proof, a damaged proof, other operators, another key or another domain", async () => {
    const keys = await keyPair("tamper");
    const other = await keyPair("tamper-other");
    const context = contextFor(PROD_HOODI, "pop");
    const stage = contextFor(STAGE_HOODI, "pop");
    const operators = operatorsFor(4);
    const good = await sdk.createProofShares(context, {
      validatorSecretKey: keys.privateKey,
      operators,
      nonce: 9,
    });
    const otherKey = await sdk.createProofShares(context, {
      validatorSecretKey: other.privateKey,
      operators,
      nonce: 9,
    });
    const stageShares = await sdk.createProofShares(stage, {
      validatorSecretKey: keys.privateKey,
      operators,
      nonce: 9,
    });
    const flip = (hex: string, byteFromEnd: number) => {
      const i = hex.length - byteFromEnd * 2;
      const b = (parseInt(hex.slice(i, i + 2), 16) ^ 0x01)
        .toString(16)
        .padStart(2, "0");
      return `${hex.slice(0, i)}${b}${hex.slice(i + 2)}`;
    };
    const tampered: [string, typeof good, string][] = [
      [
        "one proof missing",
        { ...good, sharesData: good.sharesData.slice(0, -192) as never },
        "proof-count",
      ],
      [
        "one proof damaged",
        { ...good, sharesData: flip(good.sharesData, 10) as never },
        "proof-invalid",
      ],
      [
        "legacy layout",
        {
          ...good,
          sharesData: good.sharesData.slice(
            0,
            2 + 2 * (SIGNATURE_BYTES + LEGACY_SHARE_BYTES * 4),
          ) as never,
        },
        "proof-count",
      ],
      [
        "other operators",
        { ...good, operatorIds: [100, 103, 106, 110] },
        "operator-mismatch",
      ],
      [
        "operators reordered",
        { ...good, operatorIds: [103, 100, 106, 109] },
        "operator-mismatch",
      ],
      ["another key", otherKey, "key-mismatch"],
      ["another owner", { ...good, owner: OWNER_B }, "domain-mismatch"],
      ["another nonce", { ...good, nonce: 10 }, "domain-mismatch"],
      [
        "another registry",
        { ...good, registry: STAGE_REGISTRY as never },
        "domain-mismatch",
      ],
      ["another deployment", stageShares, "domain-mismatch"],
      [
        "another context",
        { ...good, contextKey: `${good.contextKey}|x` },
        "domain-mismatch",
      ],
    ];
    for (const [label, shares, want] of tampered) {
      const reason = await refusalOf(
        gen.generateShares({
          target: bound(context, 9),
          validatorSecretKey: keys.privateKey,
          publicKey: keys.publicKey,
          operators,
          isCurrent: () => true,
          buildLegacy: recordingLegacy().build,
          createProof: async () => shares,
        }),
      );
      expect({ label, reason }).toEqual({ label, reason: want });
    }
    // and the untampered shares pass the same checks
    const out = await gen.generateShares({
      target: bound(context, 9),
      validatorSecretKey: keys.privateKey,
      publicKey: keys.publicKey,
      operators,
      isCurrent: () => true,
      buildLegacy: recordingLegacy().build,
      createProof: async () => good,
    });
    expect(out.payload.sharesData).toBe(good.sharesData);
  });

  it("rejects legacy shares for another key or other operators", async () => {
    const keys = await keyPair("legacy-tamper");
    const other = await keyPair("legacy-tamper-other");
    const context = contextFor(PROD_HOODI, "legacy");
    const operators = operatorsFor(4);
    const legacyOf = (privateKey: string, ops = operators) =>
      createShares.createKeystorePayload({
        account: OWNER_A,
        nonce: 2,
        privateKey,
        operators: ops,
      } as never);
    const wrongKey = await legacyOf(other.privateKey);
    const wrongOps = await legacyOf(keys.privateKey, operatorsFor(4, 200));
    const cut = await legacyOf(keys.privateKey);
    for (const [payload, want] of [
      [wrongKey, "key-mismatch"],
      [wrongOps, "operator-mismatch"],
      [{ ...cut, sharesData: cut.sharesData.slice(0, -2) }, "layout-mismatch"],
    ] as const) {
      const reason = await refusalOf(
        gen.generateShares({
          target: bound(context, 2),
          validatorSecretKey: keys.privateKey,
          publicKey: keys.publicKey,
          operators,
          isCurrent: () => true,
          buildLegacy: async () => payload as never,
        }),
      );
      expect(reason).toBe(want);
    }
  });

  it("returns nothing when the selection changes before or during generation", async () => {
    const keys = await keyPair("stale");
    for (const mode of ["legacy", "pop"] as const) {
      const context = contextFor(PROD_HOODI, mode);
      // changed before: nothing is split
      const legacy = recordingLegacy();
      const createProof = vi.fn();
      expect(
        await refusalOf(
          gen.generateShares({
            target: bound(context, 1),
            validatorSecretKey: keys.privateKey,
            publicKey: keys.publicKey,
            operators: operatorsFor(4),
            isCurrent: () => false,
            buildLegacy: legacy.build,
            createProof,
          }),
        ),
      ).toBe("context-changed");
      expect(legacy.calls).toHaveLength(0);
      expect(createProof).not.toHaveBeenCalled();
      // changed while splitting: the result is dropped
      let current = true;
      expect(
        await refusalOf(
          gen.generateShares({
            target: bound(context, 1),
            validatorSecretKey: keys.privateKey,
            publicKey: keys.publicKey,
            operators: operatorsFor(4),
            isCurrent: () => current,
            buildLegacy: async (data) => {
              const out = await createShares.createKeystorePayload(
                data as never,
              );
              current = false;
              return out;
            },
            createProof: async (c, input, options) => {
              const out = await sdk.createProofShares(c, input);
              current = false;
              void options;
              return out;
            },
          }),
        ),
      ).toBe("context-changed");
    }
    // mainnet: an owner switch while splitting drops the result too
    let current = true;
    expect(
      await refusalOf(
        gen.generateShares({
          target: { kind: "unbound", owner: OWNER_A, nonce: 1 },
          validatorSecretKey: keys.privateKey,
          publicKey: keys.publicKey,
          operators: operatorsFor(4),
          isCurrent: () => current,
          buildLegacy: async (data) => {
            const out = await createShares.createKeystorePayload(data as never);
            current = false;
            return out;
          },
        }),
      ),
    ).toBe("context-changed");
  });
});

// ---------------------------------------------------------------------------
// Sensitive values
// ---------------------------------------------------------------------------

describe("sensitive values", () => {
  beforeAll(loadAll);
  afterEach(() => vi.restoreAllMocks());

  const watchConsole = () => {
    const lines: string[] = [];
    for (const level of [
      "log",
      "info",
      "warn",
      "error",
      "debug",
      "trace",
    ] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(
          args
            .map((a) =>
              a instanceof Error
                ? `${a.name} ${a.message} ${a.stack ?? ""} ${JSON.stringify(a)}`
                : typeof a === "string"
                  ? a
                  : JSON.stringify(a, (_, v) =>
                      typeof v === "bigint" ? String(v) : v,
                    ),
            )
            .join(" "),
        );
      });
    }
    return lines;
  };

  const leaks = (text: string, secrets: string[]) =>
    secrets.filter(
      (s) => s.length > 0 && text.toLowerCase().includes(s.toLowerCase()),
    );

  it("never puts the password or the private key into a log, an error or the result", async () => {
    const keystore = disposableKeystore("privacy");
    const keys = await keyPair("privacy");
    const secrets = [
      DISPOSABLE_PASSWORD,
      keys.privateKey,
      keys.privateKey.slice(2),
      keystore.secretHex.slice(2),
    ];
    const lines = watchConsole();
    const texts: string[] = [];
    const keystoreFile = new File([keystore.json()], "keystore.json", {
      type: "application/json",
    });
    // a wrong password, a keystore without a key and a file that is not one
    for (const [file, password] of [
      [keystoreFile, "wrong-password"],
      [new File(["{}"], "keystore.json"), DISPOSABLE_PASSWORD],
      [new File(["not json"], "keystore.json"), DISPOSABLE_PASSWORD],
    ] as const) {
      try {
        await extract.extractKeys({ file, password });
        texts.push("extracted unexpectedly");
      } catch (error) {
        const e = error as Error;
        texts.push(`${e.name} ${e.message} ${JSON.stringify(e)}`);
        texts.push(gen.describeGenerationError(error));
      }
    }
    // an SDK failure whose message carries the key is not passed on
    const context = contextFor(PROD_HOODI, "pop");
    for (const thrown of [
      new Error(`cannot split ${keys.privateKey}`),
      `raw ${DISPOSABLE_PASSWORD}`,
      { message: keys.privateKey.slice(2) },
    ]) {
      try {
        await gen.generateShares({
          target: bound(context, 1),
          validatorSecretKey: keys.privateKey,
          publicKey: keys.publicKey,
          operators: operatorsFor(4),
          isCurrent: () => true,
          buildLegacy: recordingLegacy().build,
          createProof: async () => {
            throw thrown;
          },
        });
        texts.push("generated unexpectedly");
      } catch (error) {
        const e = error as Error & { reason?: string };
        expect(e.reason).toBe("generation-failed");
        texts.push(
          `${e.name} ${e.message} ${String((error as { cause?: unknown }).cause ?? "")} ${JSON.stringify(e)}`,
        );
        texts.push(gen.describeGenerationError(error));
      }
    }
    // a successful run on every path
    for (const target of [
      bound(context, 1),
      bound(contextFor(STAGE_HOODI, "legacy"), 1),
      { kind: "unbound", owner: OWNER_A, nonce: 1 } as const,
    ]) {
      const out = await gen.generateShares({
        target,
        validatorSecretKey: keys.privateKey,
        publicKey: keys.publicKey,
        operators: operatorsFor(4),
        isCurrent: () => true,
        buildLegacy: recordingLegacy().build,
      });
      texts.push(
        JSON.stringify(out, (_, v) => (typeof v === "bigint" ? String(v) : v)),
      );
    }
    expect(texts.filter((t) => /unexpectedly/.test(t))).toEqual([]);
    expect(texts.flatMap((t) => leaks(t, secrets))).toEqual([]);
    expect(lines.flatMap((t) => leaks(t, secrets))).toEqual([]);
  });

  it("explains a wrong password and other failures in plain words", async () => {
    const keystore = disposableKeystore("messages");
    let wrong: unknown;
    const file = new File([keystore.json()], "k.json");
    try {
      await extract.extractKeys({ file, password: "nope" });
    } catch (error) {
      wrong = error;
    }
    expect(gen.describeGenerationError(wrong)).toMatch(/password/i);
    for (const reason of [
      "hold",
      "context-changed",
      "missing-operator-key",
      "invalid-operators",
      "key-mismatch",
      "proof-count",
      "layout-mismatch",
      "proof-invalid",
      "operator-mismatch",
      "domain-mismatch",
      "generation-failed",
      "invalid-nonce",
    ] as const) {
      const text = gen.describeGenerationError(
        new gen.ShareGenerationError(reason),
      );
      expect(text.length).toBeGreaterThan(10);
      expect(text).not.toMatch(/undefined|\[object/);
    }
  });
});

// ---------------------------------------------------------------------------
// Workers
// ---------------------------------------------------------------------------

describe("generation workers", () => {
  beforeAll(loadAll);

  const loadWorker = async (path: "payload" | "extract") => {
    const posted: unknown[] = [];
    const scope = globalThis as unknown as Record<string, unknown>;
    scope.self = scope;
    scope.postMessage = (message: unknown) => posted.push(message);
    vi.resetModules();
    if (path === "payload") await import("@/workers/create-keystore-payload");
    else await import("@/workers/extract-keystore-data");
    const handler = scope.onmessage as (e: { data: unknown }) => Promise<void>;
    return { posted, handler };
  };

  it("the payload worker makes the same bound shares and refuses the hold", async () => {
    const keys = await keyPair("worker");
    const { posted, handler } = await loadWorker("payload");
    const context = contextFor(PROD_HOODI, "pop");
    await handler({
      data: {
        run: 7,
        target: bound(context, 65536),
        validatorSecretKey: keys.privateKey,
        publicKey: keys.publicKey,
        operators: operatorsFor(4),
      },
    });
    await handler({
      data: {
        run: 8,
        target: bound(contextFor(PROD_HOODI, "hold"), 1),
        validatorSecretKey: keys.privateKey,
        publicKey: keys.publicKey,
        operators: operatorsFor(4),
      },
    });
    await handler({
      data: {
        run: 9,
        target: { kind: "unbound", owner: OWNER_A, nonce: 3 },
        validatorSecretKey: keys.privateKey,
        publicKey: keys.publicKey,
        operators: operatorsFor(4),
      },
    });
    expect(posted).toHaveLength(3);
    const [pop, hold, mainnet] = posted as {
      run: number;
      error: string | null;
      data: GenerateExports.GeneratedShares | null;
    }[];
    expect(pop.run).toBe(7);
    expect(pop.error).toBeNull();
    expect(byteLength(pop.data!.payload.sharesData)).toBe(
      SIGNATURE_BYTES + PROOF_SHARE_BYTES * 4,
    );
    expect(pop.data!.binding).toMatchObject({ mode: "pop", nonce: 65536 });
    expect(hold).toEqual({ run: 8, error: "hold", data: null });
    expect(mainnet.run).toBe(9);
    expect(mainnet.data!.binding).toBeNull();
    expect(byteLength(mainnet.data!.payload.sharesData)).toBe(
      SIGNATURE_BYTES + LEGACY_SHARE_BYTES * 4,
    );
  });

  it("the extraction worker returns the key pair or a reason without the password", async () => {
    const keystore = disposableKeystore("worker-extract");
    const { posted, handler } = await loadWorker("extract");
    const file = new File([keystore.json()], "k.json");
    await handler({ data: { file, password: DISPOSABLE_PASSWORD } });
    await handler({ data: { file, password: "wrong-worker-password" } });
    const [ok, wrong] = posted as {
      error: string | null;
      data: { privateKey: string; publicKey: string } | null;
    }[];
    expect(ok.error).toBeNull();
    expect(ok.data!.privateKey.toLowerCase()).toBe(
      keystore.secretHex.toLowerCase(),
    );
    expect(wrong.data).toBeNull();
    expect(typeof wrong.error).toBe("string");
    expect(wrong.error).toMatch(/password/i);
    expect(JSON.stringify(wrong)).not.toContain("wrong-worker-password");
  });
});

// ---------------------------------------------------------------------------
// Generation session
// ---------------------------------------------------------------------------

/**
 * The session rules, written from the state and event table:
 * - a new file, a regenerated input or an operator change starts over from
 *   empty in every state, discarding what was generated or rejected;
 * - leaving the page resets to empty;
 * - a generation is current only while its run, its input and its context
 *   are; a completion or failure of any other run changes nothing;
 * - a change of the registration context rejects a generation that is
 *   running or done for another context;
 * - generated shares always belong to the context they were started for.
 */
type ModelState =
  | { status: "empty"; input: number }
  | { status: "generating"; input: number; run: number; key: string | null }
  | { status: "generated"; input: number; run: number; key: string | null }
  | { status: "rejected"; input: number; reason: string };

type ModelEvent =
  | { type: "input" }
  | { type: "reset" }
  | { type: "start"; run: number; key: string | null }
  | { type: "context"; key: string | null }
  | { type: "completed"; run: number; key: string | null }
  | { type: "failed"; run: number; reason: string };

const model = (s: ModelState, e: ModelEvent): ModelState => {
  switch (e.type) {
    case "input":
    case "reset":
      return { status: "empty", input: s.input + 1 };
    case "start":
      return { status: "generating", input: s.input, run: e.run, key: e.key };
    case "context":
      if (
        (s.status === "generating" || s.status === "generated") &&
        s.key !== e.key
      ) {
        return {
          status: "rejected",
          input: s.input,
          reason: "context-changed",
        };
      }
      return s;
    case "completed":
      if (s.status === "generating" && s.run === e.run && s.key === e.key) {
        return { status: "generated", input: s.input, run: s.run, key: s.key };
      }
      return s;
    case "failed":
      if (s.status === "generating" && s.run === e.run) {
        return { status: "rejected", input: s.input, reason: e.reason };
      }
      return s;
  }
};

/** Deterministic generator (mulberry32). */
const seeded = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

describe("generation session", () => {
  beforeAll(loadAll);

  type Shares = GenerateExports.GeneratedShares;

  /** Shares for a context key; mainnet shares carry no binding. */
  const sharesFor = (key: string | null, run: number): Shares => {
    const payload = {
      publicKey: `0x${run.toString(16).padStart(96, "0")}`,
      operatorIds: [1, 2, 3, 4],
      sharesData: `0x${"ab".repeat(SIGNATURE_BYTES + PROOF_SHARE_BYTES * 4)}`,
    };
    if (key === null || key.startsWith("mainnet"))
      return { payload, binding: null };
    const context = { key } as unknown as ContextExports.RegistrationContext;
    return {
      payload,
      binding: {
        context,
        mode: "pop",
        nonce: run,
        publicKey: payload.publicKey,
        operatorIds: payload.operatorIds,
        sharesData: payload.sharesData,
      },
    };
  };

  const toEvent = (e: ModelEvent): SessionExports.GenerationEvent => {
    if (e.type === "completed")
      return {
        type: "completed",
        run: e.run,
        contextKey: e.key,
        shares: sharesFor(e.key, e.run),
      };
    if (e.type === "start")
      return { type: "start", run: e.run, contextKey: e.key };
    if (e.type === "context") return { type: "context", contextKey: e.key };
    return e as SessionExports.GenerationEvent;
  };

  /** The model's view of a session state. */
  const view = (s: SessionExports.GenerationState): ModelState => {
    switch (s.status) {
      case "empty":
        return { status: "empty", input: s.input };
      case "generating":
        return {
          status: "generating",
          input: s.input,
          run: s.run,
          key: s.contextKey,
        };
      case "generated":
        return {
          status: "generated",
          input: s.input,
          run: s.run,
          key: s.contextKey,
        };
      case "rejected":
        return { status: "rejected", input: s.input, reason: s.reason };
    }
  };

  /** Invariants after every step, on the session's own state. */
  const assertInvariants = (
    s: SessionExports.GenerationState,
    label: string,
  ) => {
    if (s.status === "generated") {
      // mainnet shares are unbound; Hoodi shares carry the context they
      // were started for
      const unbound =
        s.contextKey === null || s.contextKey.startsWith("mainnet");
      const key = s.shares.binding ? s.shares.binding.context.key : null;
      expect({ label, key }).toEqual({
        label,
        key: unbound ? null : s.contextKey,
      });
      expect({ label, run: s.shares.binding?.nonce ?? s.run }).toEqual({
        label,
        run: s.run,
      });
    }
    if (s.status !== "generated") {
      expect({ label, shares: (s as { shares?: unknown }).shares }).toEqual({
        label,
        shares: undefined,
      });
    }
  };

  const KEY_A = "hoodi|a";
  const KEY_B = "hoodi|b";
  const states = (): [string, ModelEvent[]][] => [
    ["empty", []],
    ["generating", [{ type: "start", run: 1, key: KEY_A }]],
    [
      "generated",
      [
        { type: "start", run: 1, key: KEY_A },
        { type: "completed", run: 1, key: KEY_A },
      ],
    ],
    [
      "rejected",
      [
        { type: "start", run: 1, key: KEY_A },
        { type: "failed", run: 1, reason: "key-mismatch" },
      ],
    ],
    [
      "rejected-stale",
      [
        { type: "start", run: 1, key: KEY_A },
        { type: "context", key: KEY_B },
      ],
    ],
  ];
  const events = (): [string, ModelEvent][] => [
    ["new input", { type: "input" }],
    ["leave page", { type: "reset" }],
    ["start", { type: "start", run: 2, key: KEY_A }],
    ["start other context", { type: "start", run: 2, key: KEY_B }],
    ["same context", { type: "context", key: KEY_A }],
    ["owner switch", { type: "context", key: KEY_B }],
    ["disconnect", { type: "context", key: null }],
    ["current completion", { type: "completed", run: 1, key: KEY_A }],
    ["stale run completion", { type: "completed", run: 0, key: KEY_A }],
    [
      "completion for another context",
      { type: "completed", run: 1, key: KEY_B },
    ],
    ["current failure", { type: "failed", run: 1, reason: "proof-invalid" }],
    ["stale failure", { type: "failed", run: 0, reason: "proof-invalid" }],
  ];

  const replay = (evs: ModelEvent[]) => {
    let s = session.initialGeneration;
    let m: ModelState = view(s);
    for (const e of evs) {
      s = session.generationReducer(s, toEvent(e));
      m = model(m, e);
    }
    return { s, m };
  };

  it("starts over from empty on a new file, a regenerated input or an operator change in every state", () => {
    for (const [name, prefix] of states()) {
      const { s } = replay(prefix);
      const next = session.generationReducer(s, { type: "input" });
      expect({ name, status: next.status }).toEqual({ name, status: "empty" });
      expect(next.input).toBe(s.input + 1);
      expect("shares" in next).toBe(false);
      // a generation started before the new input can no longer complete
      const late = session.generationReducer(next, {
        type: "completed",
        run: 1,
        contextKey: KEY_A,
        shares: sharesFor(KEY_A, 1),
      });
      expect(late).toBe(next);
      expect(session.isCurrentRun(next, 1, KEY_A)).toBe(false);
    }
  });

  it("keeps the generation invariants for every applicable state and event pair", () => {
    let pairs = 0;
    for (const [stateName, prefix] of states()) {
      for (const [eventName, event] of events()) {
        const { s, m } = replay(prefix);
        expect({ stateName, before: view(s) }).toEqual({
          stateName,
          before: m,
        });
        const next = session.generationReducer(s, toEvent(event));
        const want = model(m, event);
        expect({ stateName, eventName, after: view(next) }).toEqual({
          stateName,
          eventName,
          after: want,
        });
        assertInvariants(next, `${stateName} + ${eventName}`);
        pairs += 1;
      }
    }
    expect(pairs).toBe(states().length * events().length);
  });

  it("ignores a completion that arrives after a later run, in either order", () => {
    for (const order of [
      [1, 2],
      [2, 1],
    ]) {
      let s = session.initialGeneration;
      s = session.generationReducer(s, {
        type: "start",
        run: 1,
        contextKey: KEY_A,
      });
      s = session.generationReducer(s, { type: "input" });
      s = session.generationReducer(s, {
        type: "start",
        run: 2,
        contextKey: KEY_A,
      });
      for (const run of order) {
        s = session.generationReducer(s, {
          type: "completed",
          run,
          contextKey: KEY_A,
          shares: sharesFor(KEY_A, run),
        });
      }
      expect(s.status).toBe("generated");
      if (s.status === "generated") expect(s.shares.binding!.nonce).toBe(2);
      expect(session.isCurrentRun(s, 1, KEY_A)).toBe(false);
    }
  });

  it("drops a worker completion that arrives after an owner switch", () => {
    for (const next of [KEY_B, null]) {
      let s = session.initialGeneration;
      s = session.generationReducer(s, {
        type: "start",
        run: 5,
        contextKey: KEY_A,
      });
      expect(session.isCurrentRun(s, 5, KEY_A)).toBe(true);
      s = session.generationReducer(s, { type: "context", contextKey: next });
      expect(s).toMatchObject({
        status: "rejected",
        reason: "context-changed",
      });
      expect(session.isCurrentRun(s, 5, KEY_A)).toBe(false);
      const after = session.generationReducer(s, {
        type: "completed",
        run: 5,
        contextKey: KEY_A,
        shares: sharesFor(KEY_A, 5),
      });
      expect(after).toBe(s);
      // a completion carrying the new owner's key is not accepted either
      const forged = session.generationReducer(s, {
        type: "completed",
        run: 5,
        contextKey: next,
        shares: sharesFor(next, 5),
      });
      expect(forged).toBe(s);
      // and while generating, shares bound to another context are refused
      let t = session.initialGeneration;
      t = session.generationReducer(t, {
        type: "start",
        run: 6,
        contextKey: KEY_A,
      });
      const mismatched = session.generationReducer(t, {
        type: "completed",
        run: 6,
        contextKey: KEY_A,
        shares: sharesFor(KEY_B, 6),
      });
      expect(mismatched).toBe(t);
    }
  });

  it("keeps the generation invariants over 32 seeded traces per target (seed 560048)", async () => {
    const targets = [
      {
        name: "production Hoodi with proofs",
        key: (o: string) => `hoodi|pop|${o}`,
      },
      {
        name: "stage Hoodi with proofs",
        key: (o: string) => `hoodi-stage|pop|${o}`,
      },
      {
        name: "production Hoodi before the hold",
        key: (o: string) => `hoodi|legacy|${o}`,
      },
      {
        name: "stage Hoodi before the hold",
        key: (o: string) => `hoodi-stage|legacy|${o}`,
      },
      { name: "mainnet", key: (o: string) => `mainnet|${o}` },
    ];
    const random = seeded(560048);
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(random() * xs.length)];
    const coverage = new Set<string>();
    let steps = 0;
    for (const target of targets) {
      for (let trace = 0; trace < 32; trace += 1) {
        const owners = ["a", "b"];
        let owner = "a";
        let run = 0;
        const started: number[] = [];
        let s = session.initialGeneration;
        let m: ModelState = view(s);
        const length = 1 + Math.floor(random() * 12);
        const log: string[] = [];
        for (let step = 0; step < length; step += 1) {
          const kind = pick([
            "input",
            "reset",
            "start",
            "context",
            "complete",
            "complete-stale",
            "fail",
            "fail-stale",
            "repeat-start",
          ] as const);
          let e: ModelEvent;
          switch (kind) {
            case "input":
            case "reset":
              e = { type: kind };
              break;
            case "start":
            case "repeat-start":
              run += 1;
              started.push(run);
              e = { type: "start", run, key: target.key(owner) };
              break;
            case "context":
              owner = pick(owners);
              e = { type: "context", key: target.key(owner) };
              break;
            case "complete":
              e = { type: "completed", run, key: target.key(owner) };
              break;
            case "complete-stale":
              e = {
                type: "completed",
                run: started.length ? pick(started) : 0,
                key: target.key(pick(owners)),
              };
              break;
            case "fail":
              e = {
                type: "failed",
                run,
                reason: pick([
                  "key-mismatch",
                  "proof-invalid",
                  "generation-failed",
                ]),
              };
              break;
            case "fail-stale":
              e = {
                type: "failed",
                run: started.length ? pick(started) - 1 : -1,
                reason: "proof-invalid",
              };
              break;
          }
          coverage.add(`${m.status}:${kind}`);
          log.push(`${kind}(${JSON.stringify(e)})`);
          s = session.generationReducer(s, toEvent(e));
          m = model(m, e);
          steps += 1;
          expect({ target: target.name, trace, log, state: view(s) }).toEqual({
            target: target.name,
            trace,
            log,
            state: m,
          });
          assertInvariants(s, `${target.name} trace ${trace} step ${step}`);
        }
      }
    }
    // every state met every kind of action at least once
    for (const status of ["empty", "generating", "generated", "rejected"]) {
      for (const kind of [
        "input",
        "reset",
        "start",
        "context",
        "complete",
        "fail",
      ]) {
        expect(
          coverage.has(`${status}:${kind}`) ||
            (status === "empty" && kind === "fail") ||
            (status === "empty" && kind === "complete"),
        ).toBe(true);
      }
    }
    expect(steps).toBeGreaterThan(targets.length * 32);
  });
});
