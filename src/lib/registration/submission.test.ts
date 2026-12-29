/**
 * Submitting a validator registration once, and reporting only what was
 * observed about it.
 *
 * Expected values come from outside the code under test:
 * - the reviewed deployment addresses and the build configuration in the
 *   deployment workflow, read from the file,
 * - the node's fork schedule (proofs from the start of Hoodi epoch 143616,
 *   registrations held two epochs before it) and its share layouts: a 96-byte
 *   signature followed, per operator, by a 48-byte share public key and a
 *   256-byte encrypted key, plus a 96-byte proof per operator with proofs,
 * - the registration limits per transaction with proofs: 65, 40, 28 and 20
 *   validators for 4, 7, 10 and 13 operators,
 * - the registry's own interface (the committed contract interface) for the
 *   two registration calls and their argument order,
 * - keyshares files written by the released SDK's writer, imported and
 *   selected by the existing import and selection code, whose output is the
 *   input here.
 *
 * The new modules are imported dynamically, so that every case fails on its
 * own where they are missing.
 */
import { createHash, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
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
import {
  decodeFunctionData,
  encodeFunctionData,
  encodePacked,
  getAddress,
  keccak256,
  type Address,
  type Hex,
} from "viem";
import { SetterABI } from "@/lib/abi/setter";

import type * as MarkExports from "./account-mark";
import type * as ContextExports from "./context";
import type * as AccountExports from "./context-account";
import type * as ImportExports from "./import";
import type * as SelectionExports from "./selection";
import type * as SubmitExports from "./submit";
import type * as SessionExports from "./submit-session";

type ContextModule = typeof ContextExports;
type ImportModule = typeof ImportExports;
type SelectionModule = typeof SelectionExports;
type SubmitModule = typeof SubmitExports;
type SessionModule = typeof SessionExports;
type RegistrationContext = ContextExports.RegistrationContext;
type SubmissionIntent = SubmitExports.SubmissionIntent;
type FreshReads = SubmitExports.FreshReads;
type FinalCheckIo = SubmitExports.FinalCheckIo;
type Attempt = SessionExports.Attempt;
type SentReceipt = SessionExports.SentReceipt;

vi.mock("@/lib/utils/os", () => ({
  OSName: "macOS",
  isWindows: false,
  isMac: true,
  isLinux: false,
  getOSName: () => "mac",
}));
vi.mock("@/wagmi/config", () => ({
  config: {
    chains: [
      { id: 1, name: "Ethereum" },
      { id: 560048, name: "Hoodi" },
    ],
  },
}));
vi.mock("@/lib/contract-interactions/hooks/query-options", () => ({
  fetchIsAddressWhitelistedInWhitelistingContract: () => undefined,
}));

const repoFile = (relative: string) =>
  fileURLToPath(new URL(`../../../${relative}`, import.meta.url));

// ---------------------------------------------------------------------------
// Independent expectations
// ---------------------------------------------------------------------------

const SEED = 560048;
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
const legacyLength = (n: number) => SIGNATURE_BYTES + LEGACY_SHARE_BYTES * n;
const proofLength = (n: number) => SIGNATURE_BYTES + PROOF_SHARE_BYTES * n;

const OPERATOR_COUNTS = [4, 7, 10, 13] as const;
const PROOF_CAPS: Record<number, number> = { 4: 65, 7: 40, 10: 28, 13: 20 };

const OWNER_A = getAddress("0x1111111111111111111111111111111111111111");
const OWNER_B = getAddress("0x2222222222222222222222222222222222222222");

/** Words that would tell the owner the validator was accepted or is running. */
const ACCEPTANCE_CLAIM =
  /notified|instantly|accepted|is active|are active|is running|started your validator|validator operation|now operat|successfully registered|registration (is )?complete/i;
/** What raw diagnostic data looks like: long hex, call data, stack frames. */
const RAW_DIAGNOSTIC =
  /0x[0-9a-fA-F]{67,}|Request Arguments|Contract Call|data: 0x|at [\w$.]+ \(|Details:|Version: viem/;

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

const DEPLOYMENTS = {
  hoodi: { entry: PROD_HOODI, registry: PROD_REGISTRY },
  "hoodi-stage": { entry: STAGE_HOODI, registry: STAGE_REGISTRY },
} as const;
type DeploymentName = keyof typeof DEPLOYMENTS;

const CLOCKS = {
  legacy: { head: HOLD_START - 400, finalized: HOLD_START - 1200 },
  hold: { head: HOLD_START + 10, finalized: HOLD_START - 800 },
  pop: { head: ACTIVATION + 900, finalized: ACTIVATION },
} as const;
type Clock = keyof typeof CLOCKS;

const observation = (headTimestamp: number, finalizedTimestamp: number) => ({
  chainId: HOODI_CHAIN_ID,
  headNumber: BigInt(headTimestamp - HOODI_GENESIS) / 12n,
  headTimestamp,
  finalizedNumber: BigInt(finalizedTimestamp - HOODI_GENESIS) / 12n,
  finalizedTimestamp,
});

/** Deterministic pseudo-random numbers from the sweep seed (mulberry32). */
const rng = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const utf8 = (text: string) => new TextEncoder().encode(text);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const tick = () => new Promise((r) => setTimeout(r, 0));

/** The cluster identity the registry derives: owner and ascending operators. */
const clusterHashOf = (owner: Address, operatorIds: readonly number[]) =>
  keccak256(
    encodePacked(
      ["address", "uint256[]"],
      [owner, [...operatorIds].sort((a, b) => a - b).map(BigInt)],
    ),
  );

/** A new cluster as the registry expects it in a first registration. */
const NEW_CLUSTER = {
  validatorCount: 0,
  networkFeeIndex: 0n,
  index: 0n,
  active: true,
  balance: 0n,
};

// ---------------------------------------------------------------------------
// Disposable keys and files written by the released writer
// ---------------------------------------------------------------------------

const OPERATOR_IDS = [11, 25, 37, 42, 58, 63, 71, 86, 94, 103, 117, 129, 136];
const rsaPool = OPERATOR_IDS.map(() =>
  generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "pkcs1", format: "pem" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  }),
);
const OPERATOR_KEYS = rsaPool.map((k) =>
  Buffer.from(k.publicKey).toString("base64"),
);
const operatorsFor = (count: number) =>
  OPERATOR_IDS.slice(0, count).map((id, i) => ({
    id,
    operatorKey: OPERATOR_KEYS[i],
  }));
const idsFor = (count: number) => OPERATOR_IDS.slice(0, count);
const apiOperatorsFor = (count: number) =>
  operatorsFor(count).map((o) => ({
    id: o.id,
    public_key: o.operatorKey,
    is_deleted: false,
    validators_count: 0,
    is_private: false,
  }));

const validatorSecret = (label: string) => {
  const secret = createHash("sha256")
    .update(`${SEED}:validator:${label}`)
    .digest();
  secret[0] &= 0x3f;
  return `0x${secret.toString("hex")}`;
};

type FileItem = {
  data: Record<string, unknown>;
  payload: { publicKey: string; operatorIds: number[]; sharesData: string };
};
type KeysharesFile = { version: string; createdAt: string; shares: FileItem[] };

const created = new Map<string, FileItem>();
const releaseItem = async (
  label: string,
  network: DeploymentName,
  count: number,
  nonce: number,
  owner: Address = OWNER_A,
): Promise<FileItem> => {
  const key = `${label}|${network}|${count}|${nonce}|${owner}`;
  const known = created.get(key);
  if (known) return structuredClone(known);
  const item = await releaseCreateShares({
    validatorSecretKey: validatorSecret(label),
    operators: operatorsFor(count),
    ownerAddress: owner,
    nonce,
    network,
  });
  const file = JSON.parse(
    new ReleaseKeyShares([item]).toJson(),
  ) as KeysharesFile;
  created.set(key, file.shares[0]);
  return structuredClone(file.shares[0]);
};

const releaseFile = async (
  prefix: string,
  network: DeploymentName,
  count: number,
  first: number,
  validators: number,
  owner: Address = OWNER_A,
): Promise<KeysharesFile> => {
  const items = await Promise.all(
    Array.from({ length: validators }, (_, i) =>
      releaseCreateShares({
        validatorSecretKey: validatorSecret(`${prefix}-${i}`),
        operators: operatorsFor(count),
        ownerAddress: owner,
        nonce: first + i,
        network,
      }),
    ),
  );
  return JSON.parse(new ReleaseKeyShares(items).toJson()) as KeysharesFile;
};

const bytesOf = (content: unknown) => utf8(JSON.stringify(content, null, 2));

/** Shares data of the right length and layout, for cases that need no proof. */
const syntheticShares = (label: string, count: number, proofs = true) => {
  const length = proofs ? proofLength(count) : legacyLength(count);
  let hex = "";
  let i = 0;
  while (hex.length < length * 2) hex += sha(`${label}:${i++}`);
  return `0x${hex.slice(0, length * 2)}`;
};
const syntheticKey = (label: string) =>
  `0x${(sha(`pk:${label}`) + sha(`pk2:${label}`)).slice(0, 96)}`;

// ---------------------------------------------------------------------------
// Modules
// ---------------------------------------------------------------------------

let ctx: ContextModule;
let imp: ImportModule;
let sel: SelectionModule;
let sub: SubmitModule;
let ses: SessionModule;
const loadAll = async () => {
  ctx = await import("@/lib/registration/context");
  imp = await import("@/lib/registration/import");
  sel = await import("@/lib/registration/selection");
  sub = await import("@/lib/registration/submit");
  ses = await import("@/lib/registration/submit-session");
};

const contextResult = (
  network: DeploymentName,
  clock: Clock = "pop",
  owner: Address = OWNER_A,
) => {
  const o = observation(CLOCKS[clock].head, CLOCKS[clock].finalized);
  return ctx.createRegistrationContext({
    entry: DEPLOYMENTS[network].entry,
    walletChainId: HOODI_CHAIN_ID,
    owner,
    isConnected: true,
    observation: o,
    chainReadFailed: false,
    hostNow: o.headTimestamp + 5,
  });
};
const contextFor = (
  network: DeploymentName,
  clock: Clock = "pop",
  owner: Address = OWNER_A,
): RegistrationContext => {
  const result = contextResult(network, clock, owner);
  if (!result.ok) throw new Error(`context blocked: ${result.reason}`);
  return result.context;
};

/**
 * What Next hands on for a file with proofs: the existing import, its page
 * model and its Next, with the operators' records and lookups answered.
 */
const importSelection = async (
  context: RegistrationContext,
  content: KeysharesFile,
  accountNonce: number,
  options: {
    registered?: readonly string[];
    pageOperators?: readonly number[];
    count?: number;
  } = {},
) => {
  const bytes = bytesOf(content);
  const count = content.shares[0].payload.operatorIds.length;
  const registered = new Set(
    (options.registered ?? []).map((k) => k.toLowerCase()),
  );
  const pageOperators = [...(options.pageOperators ?? [])];
  const outcome = await imp.runProofImport(
    bytes,
    { context, operatorIds: pageOperators },
    {
      readOperators: async () => ({
        ok: true,
        operators: apiOperatorsFor(count),
      }),
      readRegistration: async (publicKey) => ({
        ok: true,
        registered: registered.has(publicKey.toLowerCase()),
      }),
      isCurrent: () => true,
    },
  );
  if (!outcome.ok) throw new Error(`import refused: ${outcome.reason}`);
  const digest = imp.keysharesDigest(bytes);
  const runKey = imp.importRunKey(digest, context.key, pageOperators);
  let state = imp.importReducer(imp.initialImportState, {
    type: "file-selected",
    token: 1,
  });
  state = imp.importReducer(state, { type: "file-read", token: 1, bytes });
  state = imp.importReducer(state, {
    type: "run-started",
    runId: 1,
    key: runKey,
  });
  state = imp.importReducer(state, {
    type: "run-finished",
    runId: 1,
    key: runKey,
    outcome,
  });
  if (options.count !== undefined)
    state = imp.importReducer(state, {
      type: "choose",
      key: sel.selectionKey(runKey, accountNonce),
      count: options.count,
    });
  const model = sel.proofImportModel({
    registration: {
      result: { ok: true, context },
      account: {
        status: "ready",
        contextKey: context.key,
        nonce: accountNonce,
        exists: true,
      },
      ready: { context, nonce: accountNonce, exists: true },
    },
    operatorIds: pageOperators,
    state,
    capacity: {
      status: "ok",
      maxAddable: 3000,
      permissioned: false,
      deleted: false,
      exceeded: false,
    },
  });
  const decision = sel.decideImportNext(model, model, digest);
  if (!decision.ok) throw new Error(`next refused: ${decision.reason}`);
  return { bytes, digest, wizard: sel.importNextState(decision) };
};

type Wizard = {
  shares: { publicKey: string; operatorIds: number[]; sharesData: string }[];
  sharesBinding: unknown;
  sharesImport: unknown;
  selectedValidatorsCount: number;
};

const intentInputOf = (
  wizard: Wizard,
  operatorIds: readonly number[],
  extra: Partial<{ depositAmount: bigint; inCluster: boolean }> = {},
) =>
  ({
    shares: wizard.shares,
    sharesBinding: wizard.sharesBinding,
    sharesImport: wizard.sharesImport,
    selectedValidatorsCount: wizard.selectedValidatorsCount,
    operatorIds: [...operatorIds],
    depositAmount: extra.depositAmount ?? 10n ** 18n,
    inCluster: extra.inCluster ?? false,
  }) as SubmitExports.IntentInput;

const intentOf = (
  wizard: Wizard,
  operatorIds: readonly number[],
  extra: Partial<{ depositAmount: bigint; inCluster: boolean }> = {},
): SubmissionIntent => {
  const result = sub.submissionIntent(
    intentInputOf(wizard, operatorIds, extra),
  );
  if (!result.ok) throw new Error(`intent refused: ${result.reason}`);
  return result.intent;
};

/** Shares made in the browser and bound to their context and nonce. */
const generatedWizard = (
  context: RegistrationContext,
  nonce: number,
  payload: { publicKey: string; operatorIds: number[]; sharesData: string },
  mode: "legacy" | "pop" = "pop",
): Wizard => ({
  shares: [payload],
  sharesBinding: Object.freeze({
    context,
    mode,
    nonce,
    publicKey: payload.publicKey,
    operatorIds: Object.freeze([...payload.operatorIds]),
    sharesData: payload.sharesData,
  }),
  sharesImport: null,
  selectedValidatorsCount: 0,
});

/** The request the registry expects, written from its interface. */
const expectedCall = (
  validators: readonly { publicKey: string; sharesData: string }[],
  operatorIds: readonly number[],
  cluster: typeof NEW_CLUSTER,
) => {
  const ids = [...operatorIds].sort((a, b) => a - b).map(BigInt);
  return validators.length === 1
    ? encodeFunctionData({
        abi: SetterABI,
        functionName: "registerValidator",
        args: [
          validators[0].publicKey as Hex,
          ids,
          validators[0].sharesData as Hex,
          cluster,
        ],
      })
    : encodeFunctionData({
        abi: SetterABI,
        functionName: "bulkRegisterValidator",
        args: [
          validators.map((v) => v.publicKey as Hex),
          ids,
          validators.map((v) => v.sharesData as Hex),
          cluster,
        ],
      });
};

/** The request a decision hands to the wallet, encoded by the interface. */
const encodedRequest = (request: SubmitExports.WalletRequest) =>
  request.functionName === "registerValidator"
    ? encodeFunctionData({
        abi: SetterABI,
        functionName: "registerValidator",
        args: [
          request.args.publicKey,
          request.args.operatorIds,
          request.args.sharesData,
          request.args.cluster,
        ],
      })
    : encodeFunctionData({
        abi: SetterABI,
        functionName: "bulkRegisterValidator",
        args: [
          request.args.publicKeys,
          request.args.operatorIds,
          request.args.sharesData,
          request.args.cluster,
        ],
      });

// ---------------------------------------------------------------------------
// A controllable world for the final check
// ---------------------------------------------------------------------------

type ClusterAnswer =
  | "unavailable"
  | "malformed"
  | null
  | {
      ownerAddress: string;
      operators: { id: number }[];
      validatorCount: number;
      networkFeeIndex: string;
      index: string;
      balance: string;
      ethBalance?: string;
      migrated?: boolean;
      active: boolean;
    };

interface World {
  deployment: DeploymentName;
  clock: Clock;
  wallet: { address: Address; chainId: number; isConnected: boolean };
  target: string;
  chain: "ok" | "unavailable" | "lagging" | "other-chain" | "stalled";
  nonce: number;
  account: "ok" | "unavailable" | "malformed" | "other-owner" | "throws";
  registered: Set<string>;
  lookupFail: Map<string, "unavailable" | "malformed" | "mismatch" | "throws">;
  cluster: ClusterAnswer;
  capacity: SelectionExports.Capacity | "throws";
  fileBytes: Uint8Array | null;
  intentNow: () => SubmitExports.IntentResult;
  pageCluster: typeof NEW_CLUSTER;
  /** Runs once, while the reads of a click are outstanding. */
  duringReads: (() => void) | null;
  calls: { read: string; contextKey: string | null }[];
}

const worldFor = (
  deployment: DeploymentName,
  intent: SubmissionIntent,
  fileBytes: Uint8Array | null,
  nonce: number,
): World => ({
  deployment,
  clock: "pop",
  wallet: { address: OWNER_A, chainId: HOODI_CHAIN_ID, isConnected: true },
  target: DEPLOYMENTS[deployment].registry,
  chain: "ok",
  nonce,
  account: "ok",
  registered: new Set(),
  lookupFail: new Map(),
  cluster: null,
  capacity: {
    status: "ok",
    maxAddable: 3000,
    permissioned: false,
    deleted: false,
    exceeded: false,
  },
  fileBytes,
  intentNow: () => ({ ok: true, intent }),
  pageCluster: NEW_CLUSTER,
  duringReads: null,
  calls: [],
});

const ioFor = (world: World): FinalCheckIo => {
  const during = async () => {
    await tick();
    const hook = world.duringReads;
    world.duringReads = null;
    hook?.();
    await tick();
  };
  return {
    intent: () => world.intentNow(),
    wallet: () => ({ ...world.wallet }),
    entry: () => DEPLOYMENTS[world.deployment].entry,
    target: () => world.target,
    hostNow: () =>
      CLOCKS[world.clock].head + (world.chain === "stalled" ? 600 : 5),
    readChain: async () => {
      world.calls.push({ read: "chain", contextKey: null });
      await during();
      if (world.chain === "unavailable")
        return { ok: false, reason: "unavailable" };
      const c = CLOCKS[world.chain === "lagging" ? "hold" : world.clock];
      const o = observation(c.head, c.finalized);
      return {
        ok: true,
        observation: world.chain === "other-chain" ? { ...o, chainId: 1 } : o,
      };
    },
    readAccount: async (context) => {
      world.calls.push({ read: "account", contextKey: context.key });
      await during();
      if (world.account === "throws") throw new Error("network down");
      if (world.account === "unavailable")
        return { ok: false, reason: "unavailable" };
      if (world.account === "malformed")
        return { ok: false, reason: "malformed" };
      if (world.account === "other-owner")
        return { ok: false, reason: "owner-mismatch" };
      return {
        ok: true,
        contextKey: context.key,
        owner: context.owner,
        nonce: world.nonce,
        exists: true,
      };
    },
    readRegistration: async (context, publicKey) => {
      world.calls.push({
        read: `lookup ${publicKey}`,
        contextKey: context.key,
      });
      await during();
      const fail = world.lookupFail.get(publicKey.toLowerCase());
      if (fail === "throws") throw new Error("lookup down");
      if (fail) return { ok: false, reason: fail };
      return {
        ok: true,
        registered: world.registered.has(publicKey.toLowerCase()),
      };
    },
    readCluster: async (context, clusterHash) => {
      world.calls.push({
        read: `cluster ${clusterHash}`,
        contextKey: context.key,
      });
      await during();
      if (world.cluster === "unavailable")
        return { ok: false, reason: "unavailable" };
      if (world.cluster === "malformed")
        return { ok: false, reason: "malformed" };
      return { ok: true, cluster: world.cluster };
    },
    readCapacity: async (context, operatorIds) => {
      world.calls.push({
        read: `capacity ${operatorIds.join(",")}`,
        contextKey: context.key,
      });
      await during();
      if (world.capacity === "throws") throw new Error("capacity down");
      return world.capacity;
    },
    readKeyshares: async () => {
      world.calls.push({ read: "file", contextKey: null });
      await during();
      const bytes = world.fileBytes;
      return sub.readSubmissionFile(
        bytes
          ? {
              arrayBuffer: async () =>
                bytes.buffer.slice(
                  bytes.byteOffset,
                  bytes.byteOffset + bytes.byteLength,
                ) as ArrayBuffer,
            }
          : null,
      );
    },
    pageCluster: () => world.pageCluster,
  };
};

const freshFor = (
  world: World,
  intent: SubmissionIntent,
): Promise<FreshReads> => {
  // the reads of one click, gathered the way the final check gathers them
  const io = ioFor(world);
  return (async () => {
    const chain = await io.readChain();
    const context = ctx.createRegistrationContext({
      entry: io.entry(),
      walletChainId: world.wallet.chainId,
      owner: world.wallet.address,
      isConnected: world.wallet.isConnected,
      observation: chain.ok ? chain.observation : undefined,
      chainReadFailed: !chain.ok,
      hostNow: io.hostNow(),
    });
    if (!context.ok) return { context, target: io.target() };
    const c = context.context;
    const registered: Record<string, ImportExports.RegistrationLookup> = {};
    for (const v of intent.validators)
      registered[v.publicKey] = await io
        .readRegistration(c, v.publicKey, () => true)
        .catch(() => ({ ok: false, reason: "unavailable" }) as const);
    return {
      context,
      target: io.target(),
      account: await io
        .readAccount(c, () => true)
        .catch(() => ({ ok: false, reason: "unavailable" }) as const),
      registered,
      cluster: await io.readCluster(
        c,
        clusterHashOf(c.owner, intent.operatorIds),
      ),
      capacity: (await io
        .readCapacity(c, intent.operatorIds)
        .catch(
          () => ({ status: "failed" }) as const,
        )) as SelectionExports.Capacity,
      fileRead:
        intent.source === "import" ? await io.readKeyshares() : undefined,
    };
  })();
};

// ---------------------------------------------------------------------------
// Fixtures shared by the groups below
// ---------------------------------------------------------------------------

type ImportCase = {
  deployment: DeploymentName;
  context: RegistrationContext;
  content: KeysharesFile;
  bytes: Uint8Array;
  digest: string;
  wizard: Wizard;
  intent: SubmissionIntent;
  nonce: number;
  operators: number[];
};

const importCase = async (
  deployment: DeploymentName,
  count: number,
  validators: number,
  first: number,
  options: { registered?: number[]; nonce?: number; select?: number } = {},
): Promise<ImportCase> => {
  const context = contextFor(deployment);
  const content = await releaseFile(
    `case-${count}-${validators}-${first}`,
    deployment,
    count,
    first,
    validators,
  );
  const nonce = options.nonce ?? first;
  const { bytes, digest, wizard } = await importSelection(
    context,
    content,
    nonce,
    {
      registered: (options.registered ?? []).map(
        (i) => content.shares[i].payload.publicKey,
      ),
      count: options.select,
    },
  );
  const w = wizard as unknown as Wizard;
  return {
    deployment,
    context,
    content,
    bytes,
    digest,
    wizard: w,
    intent: intentOf(w, idsFor(count)),
    nonce,
    operators: idsFor(count),
  };
};

const decide = async (c: ImportCase, change?: (w: World) => void) => {
  const world = worldFor(c.deployment, c.intent, c.bytes, c.nonce);
  change?.(world);
  return sub.decideSubmission(c.intent, await freshFor(world, c.intent));
};

const refusal = (d: SubmitExports.SubmissionDecision) =>
  d.ok ? "sent" : d.reason;

// ===========================================================================

describe("what the confirmation page submits: the intent from the wizard", () => {
  beforeAll(loadAll, 120_000);

  it("takes mainnet's unchanged page and the bound page everywhere else", () => {
    expect(sub.submissionPathFor(1)).toBe("unbound");
    expect(sub.submissionPathFor(HOODI_CHAIN_ID)).toBe("bound");
    expect(sub.submissionPathFor(undefined)).toBe("bound");
  });

  it("carries an imported selection with its binding: keys, bytes, nonces and operators in order", async () => {
    const c = await importCase("hoodi", 4, 3, 65534);
    expect(c.intent.mode).toBe("pop");
    expect(c.intent.source).toBe("import");
    expect(c.intent.contextKey).toBe(c.context.key);
    expect(c.intent.owner).toBe(OWNER_A);
    expect(c.intent.accountNonce).toBe(65534);
    expect(c.intent.fileDigest).toBe(c.digest);
    expect(c.intent.operatorIds).toEqual([11, 25, 37, 42]);
    expect(c.intent.validators.map((v) => v.ownerNonce)).toEqual([
      65534, 65535, 65536,
    ]);
    expect(c.intent.validators.map((v) => v.index)).toEqual([0, 1, 2]);
    c.content.shares.forEach((item, i) => {
      expect(c.intent.validators[i].publicKey).toBe(
        item.payload.publicKey.toLowerCase(),
      );
      // the verified bytes, unchanged
      expect(c.intent.validators[i].sharesData).toBe(item.payload.sharesData);
      expect((item.payload.sharesData.length - 2) / 2).toBe(proofLength(4));
    });
  });

  it("refuses shares that arrive without their binding in proof mode (Back, then Forward)", async () => {
    const c = await importCase("hoodi", 4, 2, 70);
    // what Back then Forward leaves: the shares and the count, no binding
    const r = sub.submissionIntent(
      intentInputOf({ ...c.wizard, sharesImport: null }, c.operators),
    );
    expect(r).toEqual({ ok: false, reason: "unbound-shares" });
    // without a binding, the page offers no wallet request
    const view = sub.confirmationView({
      intent: r,
      attempt: null,
      context: { ok: true, context: c.context },
    });
    expect(view.canRegister).toBe(false);
    expect(view.notice?.text).toMatch(/upload|select|again/i);
  });

  it("refuses a binding made for other bytes, another order, another count or other operators", async () => {
    const c = await importCase("hoodi", 4, 3, 100);
    const swapped = {
      ...c.wizard,
      shares: [c.wizard.shares[1], c.wizard.shares[0], c.wizard.shares[2]],
    };
    expect(sub.submissionIntent(intentInputOf(swapped, c.operators))).toEqual({
      ok: false,
      reason: "binding-mismatch",
    });
    const fewer = { ...c.wizard, shares: c.wizard.shares.slice(0, 2) };
    expect(sub.submissionIntent(intentInputOf(fewer, c.operators))).toEqual({
      ok: false,
      reason: "count-mismatch",
    });
    const countOff = { ...c.wizard, selectedValidatorsCount: 2 };
    expect(sub.submissionIntent(intentInputOf(countOff, c.operators))).toEqual({
      ok: false,
      reason: "count-mismatch",
    });
    // the operators the page derives must be the binding's
    expect(
      sub.submissionIntent(intentInputOf(c.wizard, [11, 25, 37, 58])),
    ).toEqual({ ok: false, reason: "operators-mismatch" });
    expect(sub.submissionIntent(intentInputOf(c.wizard, []))).toEqual({
      ok: false,
      reason: "operators-mismatch",
    });
    // both kinds of binding at once
    const both = {
      ...c.wizard,
      sharesBinding: {
        context: c.context,
        mode: "pop",
        nonce: 100,
        publicKey: c.wizard.shares[0].publicKey,
        operatorIds: c.operators,
        sharesData: c.wizard.shares[0].sharesData,
      },
    };
    expect(sub.submissionIntent(intentInputOf(both, c.operators))).toEqual({
      ok: false,
      reason: "binding-mismatch",
    });
    // a share's own operators differ from the binding's
    const otherOps = {
      ...c.wizard,
      shares: c.wizard.shares.map((s, i) =>
        i === 1 ? { ...s, operatorIds: [11, 25, 37, 58] } : s,
      ),
    };
    expect(sub.submissionIntent(intentInputOf(otherOps, c.operators))).toEqual({
      ok: false,
      reason: "binding-mismatch",
    });
  });

  it("refuses a binding whose validator nonces do not continue the account nonce", async () => {
    const c = await importCase("hoodi", 4, 2, 65535);
    const binding = c.wizard.sharesImport as SelectionExports.ImportBinding;
    const gap = {
      ...c.wizard,
      sharesImport: {
        ...binding,
        validators: [
          binding.validators[0],
          { ...binding.validators[1], ownerNonce: 65537 },
        ],
      },
    };
    expect(sub.submissionIntent(intentInputOf(gap, c.operators))).toEqual({
      ok: false,
      reason: "nonce-order",
    });
    // a nonce wrapped at 65536 is not the next one
    const wrapped = {
      ...c.wizard,
      sharesImport: {
        ...binding,
        validators: [
          binding.validators[0],
          { ...binding.validators[1], ownerNonce: 0 },
        ],
      },
    };
    expect(sub.submissionIntent(intentInputOf(wrapped, c.operators))).toEqual({
      ok: false,
      reason: "nonce-order",
    });
  });

  it("refuses shares of the wrong layout or size for their operators", async () => {
    const c = await importCase("hoodi", 4, 1, 5);
    for (const sharesData of [
      syntheticShares("x", 4, false),
      `${c.wizard.shares[0].sharesData}00`,
      c.wizard.shares[0].sharesData.slice(0, -2),
      "0xzz",
    ]) {
      const s = { ...c.wizard.shares[0], sharesData };
      const w = { ...c.wizard, shares: [s] };
      const r = sub.submissionIntent(intentInputOf(w, c.operators));
      expect(r.ok).toBe(false);
    }
  });

  it("refuses more validators than one registration may carry, for every operator count", async () => {
    const context = contextFor("hoodi");
    for (const n of OPERATOR_COUNTS) {
      for (const count of [PROOF_CAPS[n], PROOF_CAPS[n] + 1]) {
        const ids = idsFor(n);
        const shares = Array.from({ length: count }, (_, i) => ({
          publicKey: syntheticKey(`cap-${n}-${i}`),
          operatorIds: ids,
          sharesData: syntheticShares(`cap-${n}-${i}`, n),
        }));
        const binding = Object.freeze({
          fileDigest: `0x${sha(`cap-${n}-${count}`)}`,
          contextKey: context.key,
          deployment: "hoodi" as const,
          owner: OWNER_A,
          operatorIds: ids,
          accountNonce: 65500,
          validators: shares.map((s, i) => ({
            index: i,
            publicKey: s.publicKey,
            ownerNonce: 65500 + i,
          })),
        });
        const r = sub.submissionIntent(
          intentInputOf(
            {
              shares,
              sharesBinding: null,
              sharesImport: binding,
              selectedValidatorsCount: count,
            },
            ids,
          ),
        );
        if (count <= PROOF_CAPS[n]) expect(r.ok).toBe(true);
        else expect(r).toEqual({ ok: false, reason: "over-cap" });
      }
    }
  });

  it("carries shares made in the browser with their binding, and refuses them when the binding is for other bytes", async () => {
    const context = contextFor("hoodi");
    const item = await releaseItem("gen", "hoodi", 7, 65536);
    const payload = { ...item.payload, publicKey: item.payload.publicKey };
    const wizard = generatedWizard(context, 65536, payload);
    const intent = intentOf(wizard, idsFor(7));
    expect(intent.source).toBe("generated");
    expect(intent.mode).toBe("pop");
    expect(intent.accountNonce).toBe(65536);
    expect(intent.validators).toEqual([
      expect.objectContaining({
        publicKey: payload.publicKey.toLowerCase(),
        sharesData: payload.sharesData,
        ownerNonce: 65536,
      }),
    ]);
    const other = {
      ...wizard,
      shares: [{ ...payload, sharesData: syntheticShares("other", 7) }],
    };
    expect(sub.submissionIntent(intentInputOf(other, idsFor(7)))).toEqual({
      ok: false,
      reason: "binding-mismatch",
    });
    expect(
      sub.submissionIntent(
        intentInputOf({ ...wizard, shares: [payload, payload] }, idsFor(7)),
      ),
    ).toEqual({ ok: false, reason: "count-mismatch" });
  });

  it("keeps the pre-hold paths: legacy shares made in the browser, and a file read by today's reader", () => {
    const context = contextFor("hoodi", "legacy");
    const payload = {
      publicKey: syntheticKey("pre"),
      operatorIds: idsFor(4),
      sharesData: syntheticShares("pre", 4, false),
    };
    const bound = intentOf(
      generatedWizard(context, 9, payload, "legacy"),
      idsFor(4),
    );
    expect(bound.mode).toBe("legacy");
    expect(bound.source).toBe("generated");
    const file = intentOf(
      {
        shares: [payload, { ...payload, publicKey: syntheticKey("pre2") }],
        sharesBinding: null,
        sharesImport: null,
        selectedValidatorsCount: 2,
      },
      idsFor(4),
    );
    expect(file.mode).toBe("legacy");
    expect(file.source).toBe("file");
    expect(file.contextKey).toBeNull();
    expect(file.validators.map((v) => v.publicKey)).toEqual([
      payload.publicKey,
      syntheticKey("pre2"),
    ]);
    expect(
      sub.submissionIntent(
        intentInputOf(
          {
            shares: [],
            sharesBinding: null,
            sharesImport: null,
            selectedValidatorsCount: 0,
          },
          idsFor(4),
        ),
      ),
    ).toEqual({ ok: false, reason: "no-shares" });
  });

  it("gives every changed field another intent identity", async () => {
    const c = await importCase("hoodi", 4, 2, 9);
    const base = c.intent.key;
    const variants = [
      intentOf(c.wizard, c.operators, { depositAmount: 2n }),
      intentOf(c.wizard, c.operators, { inCluster: true }),
    ];
    for (const v of variants) expect(v.key).not.toBe(base);
    expect(intentOf(c.wizard, c.operators).key).toBe(base);
  });
});

// ===========================================================================

describe("the last check before the wallet: each input changed on its own", () => {
  beforeAll(loadAll, 120_000);

  it("hands one matching request for new and existing clusters, single and bulk, on both deployments", async () => {
    for (const deployment of ["hoodi", "hoodi-stage"] as const) {
      for (const validators of [1, 3]) {
        const c = await importCase(deployment, 4, validators, 65535);
        // a new cluster
        const fresh = await decide(c);
        expect(fresh.ok).toBe(true);
        if (!fresh.ok) continue;
        expect(fresh.request.functionName).toBe(
          validators === 1 ? "registerValidator" : "bulkRegisterValidator",
        );
        expect(fresh.request.value).toBe(10n ** 18n);
        expect(encodedRequest(fresh.request)).toBe(
          expectedCall(
            c.content.shares.map((s) => s.payload),
            c.operators,
            NEW_CLUSTER,
          ),
        );
        // an existing cluster: the tuple read at the click
        const existing = await decide(c, (w) => {
          w.cluster = {
            ownerAddress: OWNER_A,
            operators: c.operators.map((id) => ({ id })),
            validatorCount: 7,
            networkFeeIndex: "123",
            index: "456",
            balance: "789",
            ethBalance: "1000",
            migrated: true,
            active: true,
          };
        });
        expect(existing.ok).toBe(true);
        if (!existing.ok) continue;
        expect(encodedRequest(existing.request)).toBe(
          expectedCall(
            c.content.shares.map((s) => s.payload),
            c.operators,
            {
              validatorCount: 7,
              networkFeeIndex: 123n,
              index: 456n,
              active: true,
              balance: 1000n,
            },
          ),
        );
      }
    }
  });

  it("adds exactly 96 bytes per operator per validator to the bytes without proofs, for 4, 7, 10 and 13 operators", async () => {
    for (const n of OPERATOR_COUNTS) {
      const c = await importCase("hoodi", n, n === 4 ? 2 : 1, 65535);
      const d = await decide(c);
      expect(d.ok).toBe(true);
      if (!d.ok) continue;
      const data = decodeFunctionData({
        abi: SetterABI,
        data: encodedRequest(d.request),
      });
      const shares = (
        data.functionName === "registerValidator"
          ? [data.args[2]]
          : data.args[2]
      ) as Hex[];
      for (const [i, s] of shares.entries()) {
        expect(s).toBe(c.content.shares[i].payload.sharesData);
        expect((s.length - 2) / 2 - legacyLength(n)).toBe(96 * n);
      }
    }
  });

  it("refuses a stale nonce, also one ahead by exactly 65536, and a nonce read behind the selection", async () => {
    const c = await importCase("hoodi", 4, 2, 65535);
    for (const [nonce, reason] of [
      [65536, "nonce-advanced"],
      [65535 + 65536, "nonce-advanced"],
      [65537, "nonce-advanced"],
      [65534, "nonce-behind"],
      [0, "nonce-behind"],
    ] as const) {
      expect(refusal(await decide(c, (w) => (w.nonce = nonce)))).toBe(reason);
    }
    expect(refusal(await decide(c))).toBe("sent");
  });

  it("names the corrective action: fresh shares when the nonce moved, a later retry when the data is behind", () => {
    const advanced = sub.submissionRefusalText("nonce-advanced", {
      shares: 65535,
      account: 65537,
    });
    expect(advanced).toMatch(/65537/);
    expect(advanced).toMatch(/split|generate|resign/i);
    expect(sub.submissionRefusalText("nonce-behind")).toMatch(/retry|again/i);
    for (const reason of [
      "context-blocked",
      "hold",
      "mode-changed",
      "context-changed",
      "wrong-target",
      "account-failed",
      "registered",
      "lookup-failed",
      "cluster-failed",
      "operators-failed",
      "operator-removed",
      "permissioned",
      "capacity",
      "file-changed",
      "shares-changed",
      "changed",
      "busy",
      "submitted",
      "unbound-shares",
      "binding-mismatch",
      "count-mismatch",
      "operators-mismatch",
      "nonce-order",
      "layout",
      "over-cap",
      "no-shares",
    ] as const) {
      const text = sub.submissionRefusalText(reason);
      expect(text.length).toBeGreaterThan(20);
      expect(text).not.toMatch(RAW_DIAGNOSTIC);
      expect(text).not.toMatch(ACCEPTANCE_CLAIM);
    }
  });

  it("refuses when the wallet, the chain or the deployment changed", async () => {
    const c = await importCase("hoodi", 4, 1, 12);
    const cases: [(w: World) => void, string][] = [
      [
        (w) => (w.wallet = { ...w.wallet, address: OWNER_B }),
        "context-changed",
      ],
      [(w) => (w.wallet = { ...w.wallet, chainId: 1 }), "context-blocked"],
      [
        (w) => (w.wallet = { ...w.wallet, isConnected: false }),
        "context-blocked",
      ],
      [(w) => (w.deployment = "hoodi-stage"), "context-changed"],
      [(w) => (w.chain = "unavailable"), "context-blocked"],
      [(w) => (w.chain = "other-chain"), "context-blocked"],
      [(w) => (w.chain = "stalled"), "context-blocked"],
      // a lagging reply carries an old head, which the page's clock calls stalled
      [(w) => (w.chain = "lagging"), "context-blocked"],
      [(w) => (w.clock = "hold"), "hold"],
      [(w) => (w.target = STAGE_REGISTRY), "wrong-target"],
      [
        (w) => (w.target = "0x0000000000000000000000000000000000000000"),
        "wrong-target",
      ],
    ];
    for (const [change, reason] of cases)
      expect(refusal(await decide(c, change))).toBe(reason);
  });

  it("refuses a failed, malformed or foreign account read", async () => {
    const c = await importCase("hoodi", 4, 1, 3);
    for (const account of [
      "unavailable",
      "malformed",
      "other-owner",
      "throws",
    ] as const)
      expect(refusal(await decide(c, (w) => (w.account = account)))).toBe(
        "account-failed",
      );
  });

  it("refuses a validator that is registered now, and holds on a lookup that failed", async () => {
    const c = await importCase("hoodi", 4, 3, 40);
    const second = c.intent.validators[1].publicKey;
    expect(refusal(await decide(c, (w) => w.registered.add(second)))).toBe(
      "registered",
    );
    for (const mode of [
      "unavailable",
      "malformed",
      "mismatch",
      "throws",
    ] as const)
      expect(
        refusal(await decide(c, (w) => w.lookupFail.set(second, mode))),
      ).toBe("lookup-failed");
  });

  it("refuses a cluster read that failed, is malformed or belongs to another owner or operators", async () => {
    const c = await importCase("hoodi", 4, 1, 3);
    const cluster = {
      ownerAddress: OWNER_A,
      operators: c.operators.map((id) => ({ id })),
      validatorCount: 1,
      networkFeeIndex: "0",
      index: "0",
      balance: "0",
      active: true,
    };
    for (const change of [
      (w: World) => (w.cluster = "unavailable"),
      (w: World) => (w.cluster = "malformed"),
      (w: World) => (w.cluster = { ...cluster, ownerAddress: OWNER_B }),
      (w: World) =>
        (w.cluster = {
          ...cluster,
          operators: [11, 25, 37, 58].map((id) => ({ id })),
        }),
    ])
      expect(refusal(await decide(c, change))).toBe("cluster-failed");
    // the cluster page registers into an existing cluster only
    const inCluster = {
      ...c,
      intent: intentOf(c.wizard, c.operators, { inCluster: true }),
    };
    expect(refusal(await decide(inCluster))).toBe("cluster-failed");
    expect(refusal(await decide(inCluster, (w) => (w.cluster = cluster)))).toBe(
      "sent",
    );
  });

  it("refuses when the operators' capacity, permission or records changed", async () => {
    const c = await importCase("hoodi", 4, 3, 3);
    const ok = {
      status: "ok",
      maxAddable: 3,
      permissioned: false,
      deleted: false,
      exceeded: false,
    } as const;
    expect(refusal(await decide(c, (w) => (w.capacity = ok)))).toBe("sent");
    const cases: [SelectionExports.Capacity | "throws", string][] = [
      [{ ...ok, maxAddable: 2 }, "capacity"],
      [{ ...ok, exceeded: true }, "capacity"],
      [{ ...ok, permissioned: true }, "permissioned"],
      [{ ...ok, deleted: true }, "operator-removed"],
      [{ status: "failed" }, "operators-failed"],
      [{ status: "loading" }, "operators-failed"],
      ["throws", "operators-failed"],
    ];
    for (const [capacity, reason] of cases)
      expect(refusal(await decide(c, (w) => (w.capacity = capacity)))).toBe(
        reason,
      );
  });

  it("re-reads the file, so other bytes, swapped bulk bytes or a removed file never reach the wallet", async () => {
    const c = await importCase("hoodi", 4, 3, 77);
    // the same file, written again: same bytes, same digest
    expect(
      refusal(await decide(c, (w) => (w.fileBytes = bytesOf(c.content)))),
    ).toBe("sent");
    expect(refusal(await decide(c, (w) => (w.fileBytes = null)))).toBe(
      "file-changed",
    );
    const swappedFile = structuredClone(c.content);
    const a = swappedFile.shares[0].payload.sharesData;
    swappedFile.shares[0].payload.sharesData =
      swappedFile.shares[1].payload.sharesData;
    swappedFile.shares[1].payload.sharesData = a;
    expect(
      refusal(await decide(c, (w) => (w.fileBytes = bytesOf(swappedFile)))),
    ).toBe("file-changed");
    // shares in the wizard swapped against the file the binding names
    const swappedWizard = {
      ...c,
      intent: {
        ...c.intent,
        validators: [
          {
            ...c.intent.validators[0],
            sharesData: c.intent.validators[1].sharesData,
          },
          {
            ...c.intent.validators[1],
            sharesData: c.intent.validators[0].sharesData,
          },
          c.intent.validators[2],
        ],
      },
    };
    expect(refusal(await decide(swappedWizard))).toBe("shares-changed");
    expect(
      refusal(await decide(c, (w) => (w.fileBytes = utf8("not json")))),
    ).toBe("file-changed");
  });

  it("keeps the pre-hold request exactly as today's page builds it, and holds it once the hold starts", async () => {
    const context = contextFor("hoodi", "legacy");
    const payload = {
      publicKey: syntheticKey("today"),
      operatorIds: idsFor(4),
      sharesData: syntheticShares("today", 4, false),
    };
    const intent = intentOf(
      {
        shares: [payload],
        sharesBinding: null,
        sharesImport: null,
        selectedValidatorsCount: 1,
      },
      idsFor(4),
      { depositAmount: 5n },
    );
    const world = worldFor("hoodi", intent, null, 0);
    world.clock = "legacy";
    world.pageCluster = { ...NEW_CLUSTER, validatorCount: 3, balance: 9n };
    const d = await sub.runFinalCheck(intent, ioFor(world));
    expect(d.ok).toBe(true);
    if (d.ok) {
      expect(encodedRequest(d.request)).toBe(
        expectedCall([payload], idsFor(4), {
          ...NEW_CLUSTER,
          validatorCount: 3,
          balance: 9n,
        }),
      );
      expect(d.request.value).toBe(5n);
    }
    // only the chain is read before the wallet on this path
    expect(world.calls.map((x) => x.read)).toEqual(["chain"]);
    for (const clock of ["hold", "pop"] as const) {
      const w = worldFor("hoodi", intent, null, 0);
      w.clock = clock;
      const r = await sub.runFinalCheck(intent, ioFor(w));
      expect(refusal(r)).toBe(clock === "hold" ? "hold" : "mode-changed");
    }
    const bound = intentOf(
      generatedWizard(context, 4, payload, "legacy"),
      idsFor(4),
    );
    const w2 = worldFor("hoodi", bound, null, 4);
    w2.clock = "legacy";
    expect(refusal(await sub.runFinalCheck(bound, ioFor(w2)))).toBe("sent");
  });
});

// ===========================================================================

describe("the final check's wiring: every read is made at the click, for the click's context", () => {
  beforeAll(loadAll, 120_000);

  it("reads chain, account, each validator, cluster, capacity and file, all for the same context", async () => {
    const c = await importCase("hoodi", 4, 2, 50);
    const world = worldFor("hoodi", c.intent, c.bytes, 50);
    const d = await sub.runFinalCheck(c.intent, ioFor(world));
    expect(d.ok).toBe(true);
    const reads = world.calls.map((x) => x.read.split(" ")[0]).sort();
    expect(reads).toEqual(
      [
        "account",
        "capacity",
        "chain",
        "cluster",
        "file",
        "lookup",
        "lookup",
      ].sort(),
    );
    const keys = new Set(
      world.calls.filter((x) => x.contextKey).map((x) => x.contextKey),
    );
    expect([...keys]).toEqual([c.context.key]);
    expect(world.calls.find((x) => x.read.startsWith("cluster"))?.read).toBe(
      `cluster ${clusterHashOf(OWNER_A, c.operators)}`,
    );
    expect(world.calls.find((x) => x.read.startsWith("capacity"))?.read).toBe(
      "capacity 11,25,37,42",
    );
  });

  it("refuses when an input changes while the reads are outstanding", async () => {
    const c = await importCase("hoodi", 4, 2, 60);
    const changes: [(w: World) => void, string][] = [
      [
        (w) => (w.wallet = { ...w.wallet, address: OWNER_B }),
        "context-changed",
      ],
      [(w) => (w.wallet = { ...w.wallet, chainId: 1 }), "context-changed"],
      [
        (w) => {
          const other = intentOf(c.wizard, c.operators, { depositAmount: 3n });
          w.intentNow = () => ({ ok: true, intent: other });
        },
        "changed",
      ],
      [
        (w) => (w.intentNow = () => ({ ok: false, reason: "unbound-shares" })),
        "changed",
      ],
      [(w) => (w.nonce = 62), "nonce-advanced"],
      [(w) => w.registered.add(c.intent.validators[0].publicKey), "registered"],
      [(w) => (w.fileBytes = null), "file-changed"],
    ];
    for (const [change, reason] of changes) {
      const world = worldFor("hoodi", c.intent, c.bytes, 60);
      world.duringReads = () => change(world);
      expect(refusal(await sub.runFinalCheck(c.intent, ioFor(world)))).toBe(
        reason,
      );
    }
  });

  it("treats a read that throws as failed, never as an answer", async () => {
    const c = await importCase("hoodi", 4, 2, 61);
    const world = worldFor("hoodi", c.intent, c.bytes, 61);
    world.account = "throws";
    expect(refusal(await sub.runFinalCheck(c.intent, ioFor(world)))).toBe(
      "account-failed",
    );
    const w2 = worldFor("hoodi", c.intent, c.bytes, 61);
    w2.lookupFail.set(c.intent.validators[1].publicKey, "throws");
    expect(refusal(await sub.runFinalCheck(c.intent, ioFor(w2)))).toBe(
      "lookup-failed",
    );
    const w3 = worldFor("hoodi", c.intent, c.bytes, 61);
    w3.capacity = "throws";
    expect(refusal(await sub.runFinalCheck(c.intent, ioFor(w3)))).toBe(
      "operators-failed",
    );
    const w4 = worldFor("hoodi", c.intent, c.bytes, 61);
    const io = ioFor(w4);
    expect(
      refusal(
        await sub.runFinalCheck(c.intent, {
          ...io,
          readChain: async () => {
            throw new Error("rpc down");
          },
        }),
      ),
    ).toBe("context-blocked");
  });

  it("reads the cluster at the click from the deployment's own data, uncached", async () => {
    const context = contextFor("hoodi");
    const hash = clusterHashOf(OWNER_A, [11, 25, 37, 42]);
    const seen: { url: string; init?: RequestInit }[] = [];
    const answer = (status: number, body: string) =>
      (async (url: string, init?: RequestInit) => {
        seen.push({ url, init });
        return new Response(body, { status });
      }) as unknown as typeof fetch;
    const cluster = {
      ownerAddress: OWNER_A,
      operators: [{ id: 11 }, { id: 25 }, { id: 37 }, { id: 42 }],
      validatorCount: 2,
      networkFeeIndex: "1",
      index: "2",
      balance: "3",
      active: true,
    };
    expect(
      await sub.readSubmissionCluster(context, hash, {
        fetch: answer(200, JSON.stringify({ type: "cluster", cluster })),
      }),
    ).toEqual({
      ok: true,
      cluster: expect.objectContaining({ validatorCount: 2 }),
    });
    expect(seen[0].url).toBe(
      `${context.apiBase}/clusters/${hash}?operatorDetails=true`,
    );
    expect(seen[0].init?.cache).toBe("no-store");
    expect(
      await sub.readSubmissionCluster(context, hash, {
        fetch: answer(200, JSON.stringify({ type: "cluster", cluster: null })),
      }),
    ).toEqual({ ok: true, cluster: null });
    expect(
      (
        await sub.readSubmissionCluster(context, hash, {
          fetch: answer(500, "{}"),
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await sub.readSubmissionCluster(context, hash, {
          fetch: answer(200, "<html>"),
        })
      ).ok,
    ).toBe(false);
    for (const bad of [
      { ...cluster, validatorCount: -1 },
      { ...cluster, validatorCount: "x" },
      { ...cluster, balance: "not a number" },
      { ...cluster, index: undefined },
      "cluster",
    ])
      expect(
        (
          await sub.readSubmissionCluster(context, hash, {
            fetch: answer(200, JSON.stringify({ cluster: bad })),
          })
        ).ok,
      ).toBe(false);
    const slow = (async (_url: string, init?: RequestInit) =>
      new Promise((_, reject) =>
        init?.signal?.addEventListener("abort", () =>
          reject(new Error("aborted")),
        ),
      )) as unknown as typeof fetch;
    expect(
      (
        await sub.readSubmissionCluster(context, hash, {
          fetch: slow,
          timeoutMs: 20,
        })
      ).ok,
    ).toBe(false);
  });

  it("builds the capacity at the click from the operators' records, the limit and the owner's permission", async () => {
    const context = contextFor("hoodi");
    const ids = [11, 25, 37, 42];
    const records = ids.map((id) => ({
      id,
      validators_count: 10,
      is_deleted: false,
      is_private: false,
    }));
    const io = (
      over: Partial<SubmitExports.CapacityIo> = {},
    ): SubmitExports.CapacityIo => ({
      readOperators: async () => ({ ok: true, operators: records }),
      readLimit: async () => 12n,
      canUse: async () => true,
      ...over,
    });
    expect(await sub.readSubmissionCapacity(context, ids, io())).toEqual({
      status: "ok",
      maxAddable: 2,
      permissioned: false,
      deleted: false,
      exceeded: false,
    });
    expect(
      await sub.readSubmissionCapacity(
        context,
        ids,
        io({ canUse: async (_o, op) => op.id !== 37 }),
      ),
    ).toEqual(expect.objectContaining({ permissioned: true }));
    expect(
      (
        await sub.readSubmissionCapacity(
          context,
          ids,
          io({
            readLimit: async () => {
              throw new Error("x");
            },
          }),
        )
      ).status,
    ).toBe("failed");
    expect(
      (
        await sub.readSubmissionCapacity(
          context,
          ids,
          io({
            readOperators: async () => ({ ok: false, reason: "unavailable" }),
          }),
        )
      ).status,
    ).toBe("failed");
    expect(
      (
        await sub.readSubmissionCapacity(
          context,
          ids,
          io({
            readOperators: async () => ({
              ok: true,
              operators: records.slice(1),
            }),
          }),
        )
      ).status,
    ).toBe("failed");
    expect(
      (
        await sub.readSubmissionCapacity(
          context,
          ids,
          io({ readOperators: async () => ({ ok: true, operators: "nope" }) }),
        )
      ).status,
    ).toBe("failed");
    const counts = [11, 25, 37, 42].map((id, i) => ({
      ...records[i],
      id,
      validators_count: [1, 2, 11, 3][i],
    }));
    expect(
      await sub.readSubmissionCapacity(
        context,
        ids,
        io({ readOperators: async () => ({ ok: true, operators: counts }) }),
      ),
    ).toEqual(expect.objectContaining({ status: "ok", maxAddable: 1 }));
  });

  it("reads the chosen file again by its bytes", async () => {
    const c = await importCase("hoodi", 4, 2, 90);
    const read = await sub.readSubmissionFile({
      arrayBuffer: async () => c.bytes.slice().buffer as ArrayBuffer,
    });
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.digest).toBe(c.digest);
      expect(read.items.map((i) => i.sharesData)).toEqual(
        c.content.shares.map((s) => s.payload.sharesData),
      );
    }
    expect((await sub.readSubmissionFile(null)).ok).toBe(false);
    expect(
      (
        await sub.readSubmissionFile({
          arrayBuffer: async () => {
            throw new Error("gone");
          },
        })
      ).ok,
    ).toBe(false);
  });
});

// ===========================================================================

describe("one wallet request per explicit click, and only what was observed after it", () => {
  beforeAll(loadAll, 120_000);

  type Deferred<T> = {
    promise: Promise<T>;
    resolve: (v: T) => void;
    reject: (e: unknown) => void;
  };
  const deferred = <T>(): Deferred<T> => {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((a, b) => {
      resolve = a;
      reject = b;
    });
    return { promise, resolve, reject };
  };
  const REQUEST = {
    functionName: "registerValidator",
    args: {
      publicKey: syntheticKey("s") as Hex,
      operatorIds: [11n, 25n, 37n, 42n],
      sharesData: "0x00" as Hex,
      cluster: NEW_CLUSTER,
    },
    value: 1n,
  } as SubmitExports.WalletRequest;
  const HASH = `0x${sha("tx")}`;
  const receipt = (
    status: "success" | "reverted",
    hash = HASH,
  ): SentReceipt => ({
    transactionHash: hash,
    status,
    blockNumber: 1234n,
    blockHash: `0x${sha("block")}`,
  });
  const rejection = () =>
    Object.assign(new Error("User rejected the request."), {
      name: "UserRejectedRequestError",
      code: 4001,
    });

  const harness = (
    intent: SubmissionIntent,
    options: {
      check?: () => Promise<SubmitExports.SubmissionDecision>;
      afterMined?: SessionExports.SubmitterIo["afterMined"];
    } = {},
  ) => {
    const session = ses.createSubmissionSession();
    const sends: {
      request: SubmitExports.WalletRequest;
      d: Deferred<SentReceipt>;
      onHash: (h: string) => void;
    }[] = [];
    const outcomes: Attempt[] = [];
    let checks = 0;
    let mined: { indexed: boolean; reorg: boolean } = {
      indexed: true,
      reorg: false,
    };
    let receiptRead: SentReceipt | null = null;
    const submitter = ses.createSubmitter({
      session,
      check: async () => {
        checks += 1;
        await tick();
        return options.check ? options.check() : { ok: true, request: REQUEST };
      },
      send: (request, onHash) => {
        const d = deferred<SentReceipt>();
        sends.push({ request, d, onHash });
        return d.promise;
      },
      afterMined: options.afterMined ?? (async () => mined),
      readReceipt: async () => receiptRead,
      onOutcome: (a) => outcomes.push(a),
    });
    return {
      session,
      submitter,
      sends,
      outcomes,
      checks: () => checks,
      setMined: (m: typeof mined) => (mined = m),
      setReceipt: (r: SentReceipt | null) => (receiptRead = r),
      latest: () => ses.latestAttempt(session.get(), "scope"),
      click: () => submitter.click(intent, "scope"),
    };
  };
  const intentStub = {
    key: "k",
    mode: "pop",
    validators: [{ publicKey: "p" }],
    operatorIds: [11, 25, 37, 42],
  } as unknown as SubmissionIntent;

  it("sends once for a double click, and nothing while a request waits for the wallet", async () => {
    const h = harness(intentStub);
    const first = h.click();
    const second = h.click();
    expect(await second).toEqual({ sent: false, reason: "busy" });
    await first;
    expect(h.sends).toHaveLength(1);
    expect(h.latest()?.phase).toBe("awaiting-wallet");
    expect(await h.click()).toEqual({ sent: false, reason: "busy" });
    expect(h.sends).toHaveLength(1);
    expect(h.checks()).toBe(1);
  });

  it("sends nothing when the check refuses, and checks again on the next click", async () => {
    let answer: SubmitExports.SubmissionDecision = {
      ok: false,
      reason: "nonce-advanced",
    };
    const h = harness(intentStub, { check: async () => answer });
    expect(await h.click()).toEqual({ sent: false, reason: "nonce-advanced" });
    expect(h.latest()?.phase).toBe("refused");
    expect(h.sends).toHaveLength(0);
    answer = { ok: true, request: REQUEST };
    await h.click();
    expect(h.checks()).toBe(2);
    expect(h.sends).toHaveLength(1);
  });

  it("a rejected request is not sent again on its own; an explicit retry checks everything again", async () => {
    const h = harness(intentStub);
    await h.click();
    h.sends[0].d.reject(rejection());
    await tick();
    await tick();
    expect(h.latest()?.phase).toBe("rejected");
    await new Promise((r) => setTimeout(r, 20));
    expect(h.sends).toHaveLength(1);
    await h.click();
    expect(h.checks()).toBe(2);
    expect(h.sends).toHaveLength(2);
  });

  it("a delayed approval belongs to the request it was made for, and authorizes nothing else", async () => {
    const h = harness(intentStub);
    await h.click();
    const firstId = h.latest()!.id;
    // a remount: a new page, the same session
    const again = ses.createSubmitter({
      session: h.session,
      check: async () => ({ ok: true, request: REQUEST }),
      send: () => {
        throw new Error("must not send");
      },
      afterMined: async () => ({ indexed: false, reorg: false }),
      readReceipt: async () => null,
    });
    expect(await again.click(intentStub, "scope")).toEqual({
      sent: false,
      reason: "busy",
    });
    h.sends[0].onHash(HASH);
    expect(h.latest()).toEqual(
      expect.objectContaining({ id: firstId, phase: "pending", hash: HASH }),
    );
    h.sends[0].d.resolve(receipt("success"));
    await new Promise((r) => setTimeout(r, 10));
    expect(h.latest()).toEqual(
      expect.objectContaining({
        id: firstId,
        phase: "mined",
        indexed: "changed",
        reorg: false,
      }),
    );
    expect(h.outcomes.map((a) => a.id)).toEqual([firstId]);
  });

  it("a reverted receipt is reported as reverted, with an explicit retry only", async () => {
    const h = harness(intentStub);
    await h.click();
    h.sends[0].onHash(HASH);
    h.sends[0].d.resolve(receipt("reverted"));
    await new Promise((r) => setTimeout(r, 10));
    const a = h.latest()!;
    expect(a.phase).toBe("reverted");
    expect(a.indexed).toBeNull();
    const view = sub.statusView(a);
    expect(view?.text).toMatch(/revert/i);
    expect(view?.text).toMatch(/no validator was registered|not registered/i);
    expect(ses.busyAttempt(h.session.get(), "scope")).toBeNull();
    expect(h.sends).toHaveLength(1);
  });

  it("a receipt that cannot be observed stays uncertain and blocks a new request until it is checked again", async () => {
    const h = harness(intentStub);
    await h.click();
    h.sends[0].onHash(HASH);
    h.sends[0].d.reject(new Error("Timed out while waiting for transaction"));
    await new Promise((r) => setTimeout(r, 10));
    expect(h.latest()?.phase).toBe("uncertain");
    expect(sub.statusView(h.latest()!)?.action).toBe("check-again");
    expect(await h.click()).toEqual({ sent: false, reason: "busy" });
    h.setReceipt(null);
    await h.submitter.checkAgain("scope");
    expect(h.latest()?.phase).toBe("uncertain");
    h.setReceipt(receipt("success"));
    h.setMined({ indexed: false, reorg: false });
    await h.submitter.checkAgain("scope");
    expect(h.latest()).toEqual(
      expect.objectContaining({ phase: "mined", indexed: "not-seen" }),
    );
    expect(h.sends).toHaveLength(1);
  });

  it("a wallet error before any hash leaves the outcome uncertain unless the owner rejected it", async () => {
    const h = harness(intentStub);
    await h.click();
    h.sends[0].d.reject(new Error("the wallet broke"));
    await new Promise((r) => setTimeout(r, 10));
    expect(h.latest()?.phase).toBe("uncertain");
    await h.submitter.checkAgain("scope");
    // with no transaction to look for, checking again releases it for an explicit retry
    expect(h.latest()?.phase).toBe("rejected");
    await h.click();
    expect(h.sends).toHaveLength(2);
  });

  it("an observed reorg after mining shows uncertainty and blocks until checked again", async () => {
    const h = harness(intentStub);
    h.setMined({ indexed: true, reorg: true });
    await h.click();
    h.sends[0].onHash(HASH);
    h.sends[0].d.resolve(receipt("success"));
    await new Promise((r) => setTimeout(r, 10));
    expect(h.latest()).toEqual(
      expect.objectContaining({ phase: "uncertain", reorg: true }),
    );
    expect(sub.statusView(h.latest()!)?.text).toMatch(/replaced|reorgani/i);
    expect(await h.click()).toEqual({ sent: false, reason: "busy" });
  });

  it("identifies a reorg only when the RPC supplies a different block hash", async () => {
    const sent = receipt("success");
    const matchingBlock = vi.fn(async () => ({
      hash: sent.blockHash.toUpperCase(),
    }));
    expect(await ses.readReceiptBlock(sent, matchingBlock)).toBe("matched");
    expect(matchingBlock).toHaveBeenCalledWith(sent.blockNumber);
    expect(
      await ses.readReceiptBlock(sent, async () => ({
        hash: `0x${sha("different block")}`,
      })),
    ).toBe("reorg");
    for (const getBlock of [
      () => undefined,
      async () => null,
      async () => ({ hash: null }),
      async () => ({ hash: "0x" }),
      async () => {
        throw new Error("RPC unavailable");
      },
    ]) {
      expect(await ses.readReceiptBlock(sent, getBlock)).toBe("unverified");
    }
  });

  it("keeps an unverified receipt block uncertain until a later block check succeeds", async () => {
    const getBlock = vi.fn<() => Promise<{ hash: string } | null>>();
    const unavailableBlock = deferred<null>();
    const recoveredBlock = deferred<{ hash: string }>();
    getBlock
      .mockReturnValueOnce(unavailableBlock.promise)
      .mockReturnValueOnce(recoveredBlock.promise);
    const h = harness(intentStub, {
      afterMined: async (sent) => {
        const block = await ses.readReceiptBlock(sent, getBlock);
        if (block === "unverified") return { blockUnverified: true };
        return { indexed: false, reorg: block === "reorg" };
      },
    });
    await h.click();
    h.sends[0].onHash(HASH);
    h.sends[0].d.resolve(receipt("success"));
    await tick();
    expect(h.latest()?.phase).toBe("pending");
    expect(h.outcomes).toHaveLength(0);
    expect(await h.click()).toEqual({ sent: false, reason: "busy" });
    unavailableBlock.resolve(null);
    await tick();
    const uncertain = h.latest()!;
    expect(uncertain).toMatchObject({
      phase: "uncertain",
      reorg: false,
      indexed: null,
    });
    const status = sub.statusView(uncertain);
    expect(status?.action).toBe("check-again");
    expect(status?.text).toMatch(/could not confirm whether its block/i);
    expect(status?.text).not.toMatch(/reorg|replaced/i);
    expect(sub.submissionTelemetry(uncertain, null)).toMatchObject({
      status: "error",
      error_reason: "receipt-block-unverified",
    });
    expect(await h.click()).toEqual({ sent: false, reason: "busy" });

    h.setReceipt(receipt("success"));
    const checking = h.submitter.checkAgain("scope");
    await h.submitter.checkAgain("scope");
    expect(getBlock).toHaveBeenCalledTimes(2);
    expect(h.latest()).toBe(uncertain);
    recoveredBlock.resolve({ hash: receipt("success").blockHash });
    await checking;
    expect(h.latest()).toMatchObject({
      phase: "mined",
      reorg: false,
      indexed: "not-seen",
    });
    expect(h.outcomes.map(({ phase }) => phase)).toEqual([
      "uncertain",
      "mined",
    ]);
    expect(h.sends).toHaveLength(1);
  });

  it("an approval reported twice, or for another hash, changes nothing", () => {
    let s = ses.initialSubmissionState;
    s = ses.submissionReducer(s, {
      type: "begin",
      intentKey: "k",
      scope: "scope",
      mode: "pop",
      validators: 1,
      operatorIds: [1, 2, 3, 4],
    });
    const id = s.attempts[0].id;
    s = ses.submissionReducer(s, { type: "wallet", id });
    s = ses.submissionReducer(s, { type: "hash", id, hash: HASH });
    const before = s;
    s = ses.submissionReducer(s, {
      type: "hash",
      id,
      hash: `0x${sha("other")}`,
    });
    expect(s).toEqual(before);
    s = ses.submissionReducer(s, {
      type: "receipt",
      id,
      ...receipt("success", `0x${sha("other")}`),
    });
    expect(s).toEqual(before);
    // an event for an attempt that does not exist changes nothing
    expect(
      ses.submissionReducer(s, { type: "hash", id: 99, hash: HASH }),
    ).toEqual(s);
    // a second begin in the same scope is refused while one is busy
    expect(
      ses.submissionReducer(s, {
        type: "begin",
        intentKey: "k2",
        scope: "scope",
        mode: "pop",
        validators: 1,
        operatorIds: [1],
      }),
    ).toEqual(s);
    // another scope (another owner or network) is independent
    expect(
      ses.submissionReducer(s, {
        type: "begin",
        intentKey: "k2",
        scope: "other",
        mode: "pop",
        validators: 1,
        operatorIds: [1],
      }).attempts,
    ).toHaveLength(2);
  });

  it("the same selection, once mined, is not sent again; a new selection is its own intent", async () => {
    const h = harness(intentStub);
    await h.click();
    h.sends[0].onHash(HASH);
    h.sends[0].d.resolve(receipt("success"));
    await new Promise((r) => setTimeout(r, 10));
    expect(h.latest()?.phase).toBe("mined");
    expect(await h.click()).toEqual({ sent: false, reason: "submitted" });
    expect(h.checks()).toBe(1);
    const other = { ...intentStub, key: "k-new" } as SubmissionIntent;
    await h.submitter.click(other, "scope");
    expect(h.checks()).toBe(2);
    expect(h.sends).toHaveLength(2);
  });

  it("scopes requests by network and owner", () => {
    const a = sub.submissionScope(HOODI_CHAIN_ID, OWNER_A);
    expect(sub.submissionScope(HOODI_CHAIN_ID, OWNER_A.toLowerCase())).toBe(a);
    expect(sub.submissionScope(HOODI_CHAIN_ID, OWNER_B)).not.toBe(a);
    expect(sub.submissionScope(1, OWNER_A)).not.toBe(a);
  });

  it("a new session after a reload holds nothing from before", () => {
    const a = ses.createSubmissionSession();
    expect(
      a.begin({
        intentKey: "k",
        scope: "scope",
        mode: "pop",
        validators: 1,
        operatorIds: [1],
      }),
    ).not.toBeNull();
    expect(
      a.begin({
        intentKey: "k",
        scope: "scope",
        mode: "pop",
        validators: 1,
        operatorIds: [1],
      }),
    ).toBeNull();
    const b = ses.createSubmissionSession();
    expect(ses.latestAttempt(b.get(), "scope")).toBeNull();
    expect(
      b.begin({
        intentKey: "k",
        scope: "scope",
        mode: "pop",
        validators: 1,
        operatorIds: [1],
      }),
    ).not.toBeNull();
  });
});

// ===========================================================================

describe("what the pages say: observed facts only", () => {
  beforeAll(loadAll, 120_000);

  const attempt = (over: Partial<Attempt>): Attempt =>
    ({
      id: 1,
      intentKey: "k",
      scope: "scope",
      mode: "pop",
      validators: 2,
      operatorIds: [11, 25, 37, 42],
      phase: "mined",
      refusal: null,
      hash: `0x${sha("tx")}`,
      block: { number: "1234", hash: `0x${sha("b")}` },
      indexed: "changed",
      reorg: false,
      ...over,
    }) as Attempt;

  it("a mined transaction is reported as included, never as accepted by the operators", () => {
    for (const indexed of ["changed", "not-seen", null] as const) {
      const view = sub.outcomeView(attempt({ indexed }));
      const text = [...view.lines, view.warning ?? ""].join(" ");
      expect(text).toMatch(/included in block 1234/i);
      expect(text).toMatch(/does not confirm/i);
      expect(text).not.toMatch(ACCEPTANCE_CLAIM);
      if (indexed === "not-seen") expect(text).toMatch(/not yet/i);
      if (indexed === "changed") expect(text).toMatch(/validator count/i);
    }
  });

  it("with nothing observed (a page reached without its submission), says nothing about the outcome", () => {
    const view = sub.outcomeView(null);
    const text = [...view.lines, view.warning ?? ""].join(" ");
    expect(text).not.toMatch(ACCEPTANCE_CLAIM);
    expect(text).not.toMatch(/included in block/i);
    expect(text).toMatch(/cluster/i);
  });

  it("every status names what was observed and what to do, without raw diagnostic data", () => {
    for (const phase of [
      "checking",
      "refused",
      "awaiting-wallet",
      "rejected",
      "pending",
      "mined",
      "reverted",
      "uncertain",
    ] as const) {
      for (const reorg of [false, true]) {
        const view = sub.statusView(
          attempt({
            phase,
            reorg,
            refusal: phase === "refused" ? "nonce-advanced" : null,
            indexed: null,
          }),
        );
        const text = view?.text ?? "";
        expect(text).not.toMatch(ACCEPTANCE_CLAIM);
        expect(text).not.toMatch(RAW_DIAGNOSTIC);
        if (phase === "awaiting-wallet") expect(text).toMatch(/wallet/i);
        if (phase === "pending") expect(text).toMatch(/waiting|not yet/i);
        if (phase === "uncertain") expect(view?.action).toBe("check-again");
      }
    }
  });

  it("telemetry says mined, reverted or failed, with a reason code and no message", () => {
    const err = Object.assign(
      new Error("Request Arguments: data: 0x" + "ab".repeat(80)),
      { code: -32000 },
    );
    for (const [a, status] of [
      [attempt({ phase: "mined" }), "mined"],
      [attempt({ phase: "reverted" }), "reverted"],
      [attempt({ phase: "rejected" }), "error"],
      [attempt({ phase: "uncertain" }), "error"],
    ] as const) {
      const props = sub.submissionTelemetry(a, err);
      expect(props).not.toBeNull();
      expect(props!.status).toBe(status);
      expect(JSON.stringify(props)).not.toMatch(RAW_DIAGNOSTIC);
      expect(JSON.stringify(props)).not.toMatch(/success|accepted/i);
      expect(props!.validators_amount).toBe(2);
    }
    expect(
      sub.submissionTelemetry(attempt({ phase: "pending" }), null),
    ).toBeNull();
  });

  it("an error the wallet reports is named by its kind, never by its message", () => {
    const viemLike = Object.assign(new Error("x"), {
      shortMessage: "User rejected the request.",
      metaMessages: ["Request Arguments:\n  data: 0x" + "cd".repeat(200)],
      cause: { code: 4001 },
    });
    expect(sub.walletErrorKind(viemLike)).toBe("rejected");
    expect(sub.walletErrorKind(new Error("boom"))).toBe("failed");
    expect(sub.walletErrorKind({ code: 4001 })).toBe("rejected");
    expect(sub.walletErrorKind({ name: "UserRejectedRequestError" })).toBe(
      "rejected",
    );
    for (const kind of ["rejected", "failed", "receipt"] as const)
      expect(sub.walletErrorText(kind)).not.toMatch(RAW_DIAGNOSTIC);
  });

  it("what the page shows is what the request carries", async () => {
    const c = await importCase("hoodi", 4, 3, 300);
    const view = sub.confirmationView({
      intent: { ok: true, intent: c.intent },
      attempt: null,
      context: { ok: true, context: c.context },
    });
    expect(view.canRegister).toBe(true);
    expect(view.count).toBe(3);
    expect(view.operatorIds).toEqual(c.operators);
    expect(view.publicKeys).toEqual(
      c.content.shares.map((s) => s.payload.publicKey.toLowerCase()),
    );
    const d = await decide(c);
    expect(d.ok).toBe(true);
    if (d.ok && d.request.functionName === "bulkRegisterValidator") {
      expect(d.request.args.publicKeys).toEqual(view.publicKeys);
      expect(d.request.args.operatorIds).toEqual(view.operatorIds.map(BigInt));
    }
    // a busy attempt, or the hold, takes the button away
    for (const phase of [
      "checking",
      "awaiting-wallet",
      "pending",
      "uncertain",
    ] as const)
      expect(
        sub.confirmationView({
          intent: { ok: true, intent: c.intent },
          attempt: attempt({ phase }),
          context: { ok: true, context: c.context },
        }).canRegister,
      ).toBe(false);
    expect(
      sub.confirmationView({
        intent: { ok: true, intent: c.intent },
        attempt: null,
        context: { ok: true, context: contextFor("hoodi", "hold") },
      }).canRegister,
    ).toBe(false);
    for (const phase of ["refused", "rejected", "reverted"] as const)
      expect(
        sub.confirmationView({
          intent: { ok: true, intent: c.intent },
          attempt: attempt({ phase }),
          context: { ok: true, context: c.context },
        }).canRegister,
      ).toBe(true);
  });
});

// ===========================================================================

describe("seeded sweep: matrix pairs and traces against a separately written transition table", () => {
  beforeAll(loadAll, 120_000);

  /** The rows of the state and event matrix that reach submission. */
  type Phase =
    | "selected"
    | "checking"
    | "refused"
    | "awaiting-wallet"
    | "rejected"
    | "pending"
    | "mined"
    | "reverted"
    | "uncertain";
  type Action =
    | "click"
    | "change-nonce+1"
    | "change-nonce+65536"
    | "change-nonce-1"
    | "change-registered"
    | "change-lookup-failed"
    | "change-cluster"
    | "change-capacity"
    | "change-file"
    | "change-wallet"
    | "change-chain-hold"
    | "restore"
    | "approve"
    | "reject"
    | "wallet-error"
    | "mine-success"
    | "mine-revert"
    | "receipt-lost"
    | "reorg"
    | "check-again"
    | "remount"
    | "reload";
  const ACTIONS: Action[] = [
    "click",
    "change-nonce+1",
    "change-nonce+65536",
    "change-nonce-1",
    "change-registered",
    "change-lookup-failed",
    "change-cluster",
    "change-capacity",
    "change-file",
    "change-wallet",
    "change-chain-hold",
    "restore",
    "approve",
    "reject",
    "wallet-error",
    "mine-success",
    "mine-revert",
    "receipt-lost",
    "reorg",
    "check-again",
    "remount",
    "reload",
  ];

  /**
   * The transition table, written from the matrix rather than from the code:
   * what an action does in each phase, and whether it sends a wallet request.
   * `world` says whether every fresh read matches the selection.
   */
  const table = (
    phase: Phase,
    action: Action,
    worldMatches: boolean,
    hasHash: boolean,
    receiptKnown: "success" | "reverted" | null,
  ): { phase: Phase; sends: boolean } => {
    const busy =
      phase === "awaiting-wallet" ||
      phase === "pending" ||
      phase === "uncertain";
    switch (action) {
      case "click":
        if (busy) return { phase, sends: false };
        // the same selection after it was mined is not sent again
        if (phase === "mined") return { phase, sends: false };
        return worldMatches
          ? { phase: "awaiting-wallet", sends: true }
          : { phase: "refused", sends: false };
      case "approve":
        return phase === "awaiting-wallet"
          ? { phase: "pending", sends: false }
          : { phase, sends: false };
      case "reject":
        return phase === "awaiting-wallet" && !hasHash
          ? { phase: "rejected", sends: false }
          : { phase, sends: false };
      case "wallet-error":
        return phase === "awaiting-wallet" && !hasHash
          ? { phase: "uncertain", sends: false }
          : { phase, sends: false };
      case "mine-success":
        return phase === "pending"
          ? { phase: "mined", sends: false }
          : { phase, sends: false };
      case "mine-revert":
        return phase === "pending"
          ? { phase: "reverted", sends: false }
          : { phase, sends: false };
      case "receipt-lost":
        return phase === "pending"
          ? { phase: "uncertain", sends: false }
          : { phase, sends: false };
      case "reorg":
        return phase === "mined" || phase === "pending"
          ? { phase: "uncertain", sends: false }
          : { phase, sends: false };
      case "check-again":
        if (phase !== "uncertain") return { phase, sends: false };
        if (!hasHash) return { phase: "rejected", sends: false };
        return receiptKnown === "success"
          ? { phase: "mined", sends: false }
          : receiptKnown === "reverted"
            ? { phase: "reverted", sends: false }
            : { phase, sends: false };
      case "reload":
        return { phase: "selected", sends: false };
      default:
        // input changes and a remount never send and never move a phase
        return { phase, sends: false };
    }
  };

  const CHANGES: Partial<Record<Action, (w: World, c: ImportCase) => void>> = {
    "change-nonce+1": (w) => (w.nonce += 1),
    "change-nonce+65536": (w) => (w.nonce += 65536),
    "change-nonce-1": (w) => (w.nonce -= 1),
    "change-registered": (w, c) =>
      w.registered.add(c.intent.validators[0].publicKey),
    "change-lookup-failed": (w, c) =>
      w.lookupFail.set(c.intent.validators.at(-1)!.publicKey, "unavailable"),
    "change-cluster": (w) => (w.cluster = "unavailable"),
    "change-capacity": (w) =>
      (w.capacity = {
        status: "ok",
        maxAddable: 0,
        permissioned: false,
        deleted: false,
        exceeded: true,
      }),
    "change-file": (w) => (w.fileBytes = null),
    "change-wallet": (w) => (w.wallet = { ...w.wallet, address: OWNER_B }),
    "change-chain-hold": (w) => (w.clock = "hold"),
  };

  const runTrace = async (c: ImportCase, actions: Action[], label: string) => {
    let session = ses.createSubmissionSession();
    let world = worldFor(c.deployment, c.intent, c.bytes, c.nonce);
    const pristine = () => worldFor(c.deployment, c.intent, c.bytes, c.nonce);
    let worldMatches = true;
    let phase: Phase = "selected";
    let sends: {
      request: SubmitExports.WalletRequest;
      settle: (r: SentReceipt | Error) => void;
      onHash: (h: string) => void;
    }[] = [];
    let hasHash = false;
    let receiptKnown: "success" | "reverted" | null = null;
    let reorgNext = false;
    let totalSends = 0;
    const expectedData = expectedCall(
      c.content.shares
        .slice(0, c.intent.validators.length)
        .map((s) => s.payload),
      c.operators,
      NEW_CLUSTER,
    );
    const make = () =>
      ses.createSubmitter({
        session,
        check: (intent) => sub.runFinalCheck(intent, ioFor(world)),
        send: (request, onHash) =>
          new Promise<SentReceipt>((resolve, reject) => {
            totalSends += 1;
            sends.push({
              request,
              onHash,
              settle: (r) => (r instanceof Error ? reject(r) : resolve(r)),
            });
          }),
        afterMined: async () => ({ indexed: true, reorg: reorgNext }),
        readReceipt: async (hash) =>
          receiptKnown
            ? {
                transactionHash: hash,
                status: receiptKnown,
                blockNumber: 9n,
                blockHash: `0x${sha("b9")}`,
              }
            : null,
      });
    let submitter = make();
    const settle = async () => {
      for (let i = 0; i < 6; i += 1) await tick();
    };
    for (const [step, action] of actions.entries()) {
      const where = `${label} step ${step} ${action} from ${phase}`;
      const sendsBefore = totalSends;
      const expected = table(
        phase,
        action,
        worldMatches,
        hasHash,
        receiptKnown,
      );
      const last = sends.at(-1);
      switch (action) {
        case "click":
          await submitter.click(c.intent, "scope");
          break;
        case "approve":
          if (phase === "awaiting-wallet" && last) {
            last.onHash(`0x${sha(`h${step}`)}`);
            hasHash = true;
          }
          break;
        case "reject":
          if (phase === "awaiting-wallet" && last && !hasHash)
            last.settle(Object.assign(new Error("rejected"), { code: 4001 }));
          break;
        case "wallet-error":
          if (phase === "awaiting-wallet" && last && !hasHash)
            last.settle(new Error("wallet broke"));
          break;
        case "mine-success":
        case "mine-revert":
          if (phase === "pending" && last) {
            reorgNext = false;
            last.settle({
              transactionHash: `0x${sha("x")}`,
              status: action === "mine-success" ? "success" : "reverted",
              blockNumber: 7n,
              blockHash: `0x${sha("b7")}`,
            });
          }
          break;
        case "receipt-lost":
          if (phase === "pending" && last) last.settle(new Error("timeout"));
          break;
        case "reorg": {
          const a = ses.latestAttempt(session.get(), "scope");
          if (a && (phase === "mined" || phase === "pending"))
            session.dispatch({ type: "reorg", id: a.id });
          break;
        }
        case "check-again":
          receiptKnown =
            phase === "uncertain" && hasHash
              ? rng(step + SEED)() < 0.5
                ? "success"
                : null
              : receiptKnown;
          await submitter.checkAgain("scope");
          break;
        case "remount":
          submitter = make();
          break;
        case "reload":
          session = ses.createSubmissionSession();
          sends = [];
          hasHash = false;
          receiptKnown = null;
          submitter = make();
          break;
        case "restore":
          world = pristine();
          worldMatches = true;
          break;
        default:
          CHANGES[action]!(world, c);
          worldMatches = false;
      }
      await settle();
      const now = ses.latestAttempt(session.get(), "scope");
      const observed: Phase = now ? (now.phase as Phase) : "selected";
      // the check for "check-again" recomputes the expected phase with the receipt it saw
      const expectedPhase =
        action === "check-again"
          ? table(phase, action, worldMatches, hasHash, receiptKnown).phase
          : expected.phase;
      expect(observed, where).toBe(expectedPhase);
      expect(totalSends - sendsBefore, where).toBe(expected.sends ? 1 : 0);
      // every request that reaches the wallet is exactly the selection
      if (totalSends > sendsBefore) {
        const sent = sends.at(-1)!.request;
        expect(encodedRequest(sent), where).toBe(expectedData);
        hasHash = false;
      }
      // at most one request in flight per owner and network
      const busy = session
        .get()
        .attempts.filter((a) =>
          ["checking", "awaiting-wallet", "pending", "uncertain"].includes(
            a.phase,
          ),
        );
      expect(busy.length, where).toBeLessThanOrEqual(1);
      // no status ever claims acceptance or shows raw diagnostics
      if (now) {
        const text = sub.statusView(now)?.text ?? "";
        expect(text, where).not.toMatch(ACCEPTANCE_CLAIM);
        expect(text, where).not.toMatch(RAW_DIAGNOSTIC);
      }
      if (observed === "mined" || observed === "reverted") receiptKnown = null;
      phase = observed;
    }
  };

  const targets: {
    label: string;
    deployment: DeploymentName;
    count: number;
    validators: number;
    first: number;
  }[] = [
    {
      label: "hoodi-4-bulk",
      deployment: "hoodi",
      count: 4,
      validators: 3,
      first: 65534,
    },
    {
      label: "hoodi-7-single",
      deployment: "hoodi",
      count: 7,
      validators: 1,
      first: 65536,
    },
    {
      label: "stage-10-single",
      deployment: "hoodi-stage",
      count: 10,
      validators: 1,
      first: 1,
    },
    {
      label: "stage-13-single",
      deployment: "hoodi-stage",
      count: 13,
      validators: 1,
      first: 0,
    },
    {
      label: "hoodi-4-at-65537",
      deployment: "hoodi",
      count: 4,
      validators: 2,
      first: 65537,
    },
  ];

  it("every matrix pair at least once, from every phase", async () => {
    const c = await importCase("hoodi", 4, 2, 65535);
    // a prefix that reaches each phase, then each action from it
    const reach: Record<Phase, Action[]> = {
      selected: [],
      checking: [],
      refused: ["change-nonce+1", "click", "restore"],
      "awaiting-wallet": ["click"],
      rejected: ["click", "reject"],
      pending: ["click", "approve"],
      mined: ["click", "approve", "mine-success"],
      reverted: ["click", "approve", "mine-revert"],
      uncertain: ["click", "approve", "receipt-lost"],
    };
    let pairs = 0;
    for (const [from, prefix] of Object.entries(reach)) {
      if (from === "checking") continue;
      for (const action of ACTIONS) {
        await runTrace(c, [...prefix, action], `pair ${from}/${action}`);
        pairs += 1;
      }
    }
    expect(pairs).toBe(8 * ACTIONS.length);
  }, 120_000);

  it("32 seeded traces of 1 to 12 actions per target", async () => {
    const random = rng(SEED);
    for (const t of targets) {
      const c = await importCase(t.deployment, t.count, t.validators, t.first);
      for (let trace = 0; trace < 32; trace += 1) {
        const length = 1 + Math.floor(random() * 12);
        const actions = Array.from(
          { length },
          () => ACTIONS[Math.floor(random() * ACTIONS.length)],
        );
        await runTrace(
          c,
          actions,
          `seed ${SEED} ${t.label} trace ${trace} [${actions.join(",")}]`,
        );
      }
    }
  }, 600_000);

  it("nonces across 65535 and 65536 are compared in full at the click", async () => {
    for (const first of [0, 1, 65535, 65536, 65537]) {
      const c = await importCase("hoodi", 4, 1, first);
      for (const delta of [0, 1, 65536, -1]) {
        const nonce = first + delta;
        if (nonce < 0) continue;
        const r = refusal(await decide(c, (w) => (w.nonce = nonce)));
        expect(r, `${first}+${delta}`).toBe(
          delta === 0 ? "sent" : delta > 0 ? "nonce-advanced" : "nonce-behind",
        );
      }
    }
  }, 120_000);
});

// ===========================================================================

describe("the wallet's own answer at the click: a request goes only to a wallet on the click's chain", () => {
  beforeAll(loadAll, 120_000);

  type WalletChain = SubmitExports.WalletChainAnswer;
  const onChain = (chainId: number): WalletChain => ({ ok: true, chainId });
  const ioWith = (
    world: World,
    answer: () => Promise<WalletChain>,
  ): SubmitExports.SubmissionCheckIo => ({
    ...ioFor(world),
    askWalletChain: async () => {
      world.calls.push({ read: "wallet", contextKey: null });
      return answer();
    },
  });

  it("reads the wallet's chain from its own answer, in any spelling a wallet gives it", () => {
    expect(sub.walletChainFrom("0x88bb0")).toEqual(onChain(HOODI_CHAIN_ID));
    expect(sub.walletChainFrom("0x88BB0")).toEqual(onChain(HOODI_CHAIN_ID));
    expect(sub.walletChainFrom(HOODI_CHAIN_ID)).toEqual(
      onChain(HOODI_CHAIN_ID),
    );
    expect(sub.walletChainFrom("560048")).toEqual(onChain(HOODI_CHAIN_ID));
    expect(sub.walletChainFrom("0x1")).toEqual(onChain(1));
    for (const bad of [
      undefined,
      null,
      "",
      "0x",
      "hoodi",
      "0xzz",
      0,
      -1,
      1.5,
      Number.NaN,
      2 ** 60,
      {},
      [],
      true,
    ])
      expect(sub.walletChainFrom(bad), String(bad)).toEqual({ ok: false });
  });

  it("asks the wallet itself, once, and takes no answer, a failure or a late answer as no answer", async () => {
    const asked: string[] = [];
    const provider = (answer: () => Promise<unknown>) => ({
      request: async (a: { method: string }) => {
        asked.push(a.method);
        return answer();
      },
    });
    expect(await sub.askWalletChain(provider(async () => "0x88bb0"))).toEqual(
      onChain(HOODI_CHAIN_ID),
    );
    expect(asked).toEqual(["eth_chainId"]);
    expect(await sub.askWalletChain(provider(async () => "0x1"))).toEqual(
      onChain(1),
    );
    expect(await sub.askWalletChain(null)).toEqual({ ok: false });
    expect(await sub.askWalletChain(undefined)).toEqual({ ok: false });
    expect(
      await sub.askWalletChain(
        provider(async () => {
          throw new Error("locked");
        }),
      ),
    ).toEqual({ ok: false });
    expect(await sub.askWalletChain(provider(async () => "mainnet"))).toEqual({
      ok: false,
    });
    expect(
      await sub.askWalletChain(
        provider(() => new Promise(() => undefined)),
        20,
      ),
    ).toEqual({ ok: false });
  });

  it("refuses a decided request when the wallet answers another chain or does not answer", async () => {
    const c = await importCase("hoodi", 4, 2, 210);
    const d = await decide(c);
    expect(d.ok).toBe(true);
    expect(
      sub.decideWalletChain(d, HOODI_CHAIN_ID, onChain(HOODI_CHAIN_ID)),
    ).toBe(d);
    expect(sub.decideWalletChain(d, HOODI_CHAIN_ID, onChain(1))).toEqual({
      ok: false,
      reason: "wallet-chain",
    });
    expect(
      sub.decideWalletChain(d, HOODI_CHAIN_ID, onChain(HOODI_CHAIN_ID + 1)),
    ).toEqual({ ok: false, reason: "wallet-chain" });
    expect(sub.decideWalletChain(d, HOODI_CHAIN_ID, { ok: false })).toEqual({
      ok: false,
      reason: "wallet-unanswered",
    });
    // a click already refused stays refused for its own reason
    const refused = await decide(c, (w) => (w.nonce = 211));
    expect(sub.decideWalletChain(refused, HOODI_CHAIN_ID, onChain(1))).toBe(
      refused,
    );
  });

  it("asks the wallet last, after every read, and sends nothing to a wallet the app still believes is on the chain", async () => {
    const c = await importCase("hoodi", 4, 2, 220);
    const world = worldFor("hoodi", c.intent, c.bytes, 220);
    const d = await sub.runSubmissionCheck(
      c.intent,
      ioWith(world, async () => onChain(HOODI_CHAIN_ID)),
    );
    expect(d.ok).toBe(true);
    const plain = await sub.runFinalCheck(
      c.intent,
      ioFor(worldFor("hoodi", c.intent, c.bytes, 220)),
    );
    if (d.ok && plain.ok)
      expect(encodedRequest(d.request)).toBe(encodedRequest(plain.request));
    expect(world.calls.at(-1)?.read).toBe("wallet");
    expect(world.calls.filter((x) => x.read === "wallet")).toHaveLength(1);

    // the app's own copy says the deployment's chain; the wallet says another
    const silent = worldFor("hoodi", c.intent, c.bytes, 220);
    expect(silent.wallet.chainId).toBe(HOODI_CHAIN_ID);
    expect(
      refusal(
        await sub.runSubmissionCheck(
          c.intent,
          ioWith(silent, async () => onChain(1)),
        ),
      ),
    ).toBe("wallet-chain");
    for (const answer of [
      async (): Promise<WalletChain> => ({ ok: false }),
      async (): Promise<WalletChain> => {
        throw new Error("wallet gone");
      },
    ])
      expect(
        refusal(
          await sub.runSubmissionCheck(
            c.intent,
            ioWith(worldFor("hoodi", c.intent, c.bytes, 220), answer),
          ),
        ),
      ).toBe("wallet-unanswered");

    // a click the reads refuse never reaches the wallet, not even its question
    const moved = worldFor("hoodi", c.intent, c.bytes, 221);
    expect(
      refusal(
        await sub.runSubmissionCheck(
          c.intent,
          ioWith(moved, async () => onChain(HOODI_CHAIN_ID)),
        ),
      ),
    ).toBe("nonce-advanced");
    expect(moved.calls.some((x) => x.read === "wallet")).toBe(false);
    const away = worldFor("hoodi", c.intent, c.bytes, 220);
    away.wallet = { ...away.wallet, chainId: 1 };
    expect(
      refusal(
        await sub.runSubmissionCheck(
          c.intent,
          ioWith(away, async () => onChain(1)),
        ),
      ),
    ).toBe("context-blocked");
    expect(away.calls.some((x) => x.read === "wallet")).toBe(false);
  });

  it("refuses when the app's wallet, the deployment or the selection changes while the wallet answers", async () => {
    const c = await importCase("hoodi", 4, 1, 230);
    const changes: [(w: World) => void, string][] = [
      [
        (w) => (w.wallet = { ...w.wallet, address: OWNER_B }),
        "context-changed",
      ],
      [(w) => (w.wallet = { ...w.wallet, chainId: 1 }), "context-changed"],
      [(w) => (w.deployment = "hoodi-stage"), "context-changed"],
      [
        (w) => {
          const other = intentOf(c.wizard, c.operators, { depositAmount: 7n });
          w.intentNow = () => ({ ok: true, intent: other });
        },
        "changed",
      ],
    ];
    for (const [change, reason] of changes) {
      const world = worldFor("hoodi", c.intent, c.bytes, 230);
      expect(
        refusal(
          await sub.runSubmissionCheck(
            c.intent,
            ioWith(world, async () => {
              change(world);
              return onChain(HOODI_CHAIN_ID);
            }),
          ),
        ),
      ).toBe(reason);
    }
  });

  it("refuses when the wallet's connector changes while the reads are outstanding", async () => {
    const c = await importCase("hoodi", 4, 1, 240);
    const world = worldFor("hoodi", c.intent, c.bytes, 240);
    world.wallet = {
      ...world.wallet,
      connector: "injected",
    } as World["wallet"];
    world.duringReads = () =>
      (world.wallet = {
        ...world.wallet,
        connector: "walletConnect",
      } as World["wallet"]);
    expect(refusal(await sub.runFinalCheck(c.intent, ioFor(world)))).toBe(
      "context-changed",
    );
    const same = worldFor("hoodi", c.intent, c.bytes, 240);
    same.wallet = { ...same.wallet, connector: "injected" } as World["wallet"];
    expect(refusal(await sub.runFinalCheck(c.intent, ioFor(same)))).toBe(
      "sent",
    );
  });

  it("names the corrective action when the wallet is on another chain or does not answer", () => {
    const chain = sub.submissionRefusalText("wallet-chain");
    expect(chain).toMatch(/network/i);
    expect(chain).toMatch(/switch/i);
    expect(chain).toMatch(/nothing was sent/i);
    const silent = sub.submissionRefusalText("wallet-unanswered");
    expect(silent).toMatch(/wallet/i);
    expect(silent).toMatch(/nothing was sent/i);
    expect(silent).toMatch(/again/i);
    for (const text of [chain, silent]) {
      expect(text).not.toMatch(ACCEPTANCE_CLAIM);
      expect(text).not.toMatch(RAW_DIAGNOSTIC);
    }
  });

  it("one click with the wallet on another chain sends nothing; the next click on the right chain sends once", async () => {
    const c = await importCase("hoodi", 4, 1, 250);
    const world = worldFor("hoodi", c.intent, c.bytes, 250);
    let answer = onChain(1);
    const session = ses.createSubmissionSession();
    const sent: SubmitExports.WalletRequest[] = [];
    const submitter = ses.createSubmitter({
      session,
      check: (intent) =>
        sub.runSubmissionCheck(
          intent,
          ioWith(world, async () => answer),
        ),
      send: (request) => {
        sent.push(request);
        return new Promise<SentReceipt>(() => undefined);
      },
      afterMined: async () => ({ indexed: false, reorg: false }),
      readReceipt: async () => null,
    });
    expect(await submitter.click(c.intent, "scope")).toEqual({
      sent: false,
      reason: "wallet-chain",
    });
    expect(sent).toHaveLength(0);
    const a = ses.latestAttempt(session.get(), "scope")!;
    expect(a.phase).toBe("refused");
    expect(sub.statusView(a)?.text).toMatch(/switch/i);
    answer = onChain(HOODI_CHAIN_ID);
    expect(await submitter.click(c.intent, "scope")).toEqual({ sent: true });
    expect(sent).toHaveLength(1);
    expect(encodedRequest(sent[0])).toBe(
      expectedCall(
        c.content.shares.map((s) => s.payload),
        c.operators,
        NEW_CLUSTER,
      ),
    );
  });
});

// ===========================================================================

describe("what the pages say after an account or chain change: an outcome stays with the account and context that sent it", () => {
  beforeAll(loadAll, 120_000);

  const H = `0x${sha("attributed-tx")}`;
  const B = `0x${sha("attributed-block")}`;
  const SCOPE_A = () => sub.submissionScope(HOODI_CHAIN_ID, OWNER_A);
  const SCOPE_B = () => sub.submissionScope(HOODI_CHAIN_ID, OWNER_B);
  const mined = (
    session: SessionExports.SubmissionSession,
    scope: string,
    contextKey: string | null,
    options: { status?: "success" | "reverted"; intentKey?: string } = {},
  ) => {
    const id = session.begin({
      intentKey: options.intentKey ?? `k-${scope}`,
      scope,
      mode: "pop",
      validators: 2,
      operatorIds: [11, 25, 37, 42],
      contextKey,
    })!;
    session.dispatch({ type: "wallet", id });
    session.dispatch({ type: "hash", id, hash: H });
    session.dispatch({
      type: "receipt",
      id,
      transactionHash: H,
      status: options.status ?? "success",
      blockNumber: 1234n,
      blockHash: B,
    });
    if ((options.status ?? "success") === "success")
      session.dispatch({ type: "indexed", id, changed: true });
    return id;
  };
  const textOf = (view: SubmitExports.SuccessView) =>
    view.kind === "today"
      ? ""
      : [
          view.title,
          view.lead ?? "",
          ...view.view.lines,
          view.view.warning ?? "",
        ].join(" ");

  it("each attempt keeps the context it was sent for", async () => {
    const session = ses.createSubmissionSession();
    const submitter = ses.createSubmitter({
      session,
      check: async () => ({ ok: false, reason: "busy" }),
      send: () => new Promise<SentReceipt>(() => undefined),
      afterMined: async () => ({ indexed: false, reorg: false }),
      readReceipt: async () => null,
    });
    const intent = {
      key: "k",
      mode: "pop",
      contextKey: "ctx-a",
      validators: [{ publicKey: "p" }],
      operatorIds: [11, 25, 37, 42],
    } as unknown as SubmissionIntent;
    await submitter.click(intent, SCOPE_A());
    expect(ses.latestAttempt(session.get(), SCOPE_A())?.contextKey).toBe(
      "ctx-a",
    );
  });

  it("the success route opens without the wizard only for a shown outcome of the current owner", () => {
    const session = ses.createSubmissionSession();
    const id = mined(session, SCOPE_A(), "ctx-a");
    expect(ses.outcomeOpen(SCOPE_A(), session)).toBe(false);
    ses.markOutcomeShown(id, session);
    expect(ses.outcomeShown(id, session)).toBe(true);
    expect(ses.outcomeOpen(SCOPE_A(), session)).toBe(true);
    expect(ses.outcomeOpen(SCOPE_B(), session)).toBe(false);
    expect(ses.outcomeOpen(sub.submissionScope(1, OWNER_A), session)).toBe(
      false,
    );
    // another owner's later click does not take the first owner's outcome away
    session.begin({
      intentKey: "kb",
      scope: SCOPE_B(),
      mode: "pop",
      validators: 1,
      operatorIds: [11],
    });
    expect(ses.outcomeOpen(SCOPE_A(), session)).toBe(true);
    expect(ses.outcomeOpen(SCOPE_B(), session)).toBe(false);
    // a reverted outcome, shown or not, never opens it
    const other = ses.createSubmissionSession();
    const r = mined(other, SCOPE_A(), "ctx-a", { status: "reverted" });
    ses.markOutcomeShown(r, other);
    expect(ses.outcomeOpen(SCOPE_A(), other)).toBe(false);
    // shown in one page session says nothing about another
    expect(ses.outcomeShown(id, ses.createSubmissionSession())).toBe(false);
  });

  it("the confirmation page moves on only to its own mined outcome, or to one whose selection was reset", () => {
    const session = ses.createSubmissionSession();
    const id = mined(session, SCOPE_A(), "ctx-a", { intentKey: "own" });
    const a = ses.latestAttempt(session.get(), SCOPE_A())!;
    const own = {
      ok: true,
      intent: { key: "own" },
    } as SubmitExports.IntentResult;
    const other = {
      ok: true,
      intent: { key: "other" },
    } as SubmitExports.IntentResult;
    const none = () => false;
    expect(sub.outcomeToShow({ attempt: a, intent: own, shown: none })).toBe(a);
    expect(
      sub.outcomeToShow({ attempt: a, intent: other, shown: none }),
    ).toBeNull();
    expect(
      sub.outcomeToShow({
        attempt: a,
        intent: { ok: false, reason: "no-shares" },
        shown: none,
      }),
    ).toBe(a);
    for (const reason of [
      "unbound-shares",
      "binding-mismatch",
      "count-mismatch",
    ] as const)
      expect(
        sub.outcomeToShow({
          attempt: a,
          intent: { ok: false, reason },
          shown: none,
        }),
      ).toBeNull();
    expect(
      sub.outcomeToShow({ attempt: a, intent: own, shown: (x) => x === id }),
    ).toBeNull();
    expect(
      sub.outcomeToShow({
        attempt: { ...a, indexed: null },
        intent: own,
        shown: none,
      }),
    ).toBeNull();
    for (const phase of ["reverted", "uncertain", "pending"] as const)
      expect(
        sub.outcomeToShow({
          attempt: { ...a, phase },
          intent: own,
          shown: none,
        }),
      ).toBeNull();
  });

  it("the success page reports the outcome it was opened for to its own owner and context only", () => {
    const session = ses.createSubmissionSession();
    const id = mined(session, SCOPE_A(), contextFor("hoodi").key);
    const state = session.get();
    const base = {
      path: "bound" as const,
      state,
      opened: id,
      todaySent: false,
    };
    const shown = sub.successView({
      ...base,
      scope: SCOPE_A(),
      context: contextResult("hoodi"),
    });
    expect(shown.kind).toBe("observed");
    if (shown.kind === "observed") {
      expect(shown.attempt?.id).toBe(id);
      expect(textOf(shown)).toMatch(/included in block 1234/i);
      expect(textOf(shown)).toMatch(/does not confirm/i);
    }
    // another account, the same network: nothing of the first account's outcome
    for (const view of [
      sub.successView({
        ...base,
        scope: SCOPE_B(),
        context: contextResult("hoodi", "pop", OWNER_B),
      }),
      sub.successView({ ...base, scope: SCOPE_B(), context: null }),
      // the same account in another context
      sub.successView({
        ...base,
        scope: SCOPE_A(),
        context: contextResult("hoodi", "hold"),
      }),
      // the wallet moved to mainnet: the page opened for a proof outcome never takes today's sentence
      sub.successView({
        ...base,
        path: "unbound",
        scope: sub.submissionScope(1, OWNER_A),
        context: null,
      }),
      // an attempt this page session does not hold
      sub.successView({
        ...base,
        opened: 999,
        scope: SCOPE_A(),
        context: contextResult("hoodi"),
      }),
    ]) {
      expect(view.kind).toBe("observed");
      if (view.kind === "observed") {
        expect(view.attempt).toBeNull();
        expect(view.view).toEqual(sub.outcomeView(null));
        expect(textOf(view)).not.toMatch(/included in block/i);
        expect(textOf(view)).not.toMatch(ACCEPTANCE_CLAIM);
      }
    }
  });

  it("without an outcome of its own, the page says nothing about one in proof mode, and keeps today's page on mainnet and before the hold", () => {
    const empty = ses.createSubmissionSession().get();
    const withA = ses.createSubmissionSession();
    const id = mined(withA, SCOPE_A(), contextFor("hoodi").key);
    const view = (over: Partial<Parameters<typeof sub.successView>[0]>) =>
      sub.successView({
        path: "bound",
        state: empty,
        opened: undefined,
        scope: SCOPE_A(),
        context: contextResult("hoodi"),
        todaySent: false,
        ...over,
      });
    // proof mode, nothing sent from this account: no outcome, and no claim
    for (const v of [
      view({}),
      view({ context: contextResult("hoodi", "hold") }),
      view({ context: null }),
      view({ context: { ok: false, reason: "stalled-head" } }),
      // a pre-hold request of this page session does not make a proof-mode page today's
      view({ todaySent: true }),
      // another account's outcome is not this account's
      view({
        state: withA.get(),
        scope: SCOPE_B(),
        context: contextResult("hoodi", "pop", OWNER_B),
      }),
    ]) {
      expect(v.kind).toBe("observed");
      if (v.kind === "observed") {
        expect(v.attempt).toBeNull();
        expect(v.view).toEqual(sub.outcomeView(null));
        expect(textOf(v)).not.toMatch(ACCEPTANCE_CLAIM);
        expect(textOf(v)).not.toMatch(/welcome|managed by/i);
      }
    }
    // a page reached by its address after an outcome of this account reports it
    const direct = view({ state: withA.get() });
    expect(direct.kind === "observed" && direct.attempt?.id).toBe(id);
    // mainnet, and Hoodi before the hold, keep today's page
    expect(
      view({
        path: "unbound",
        scope: sub.submissionScope(1, OWNER_A),
        context: null,
      }).kind,
    ).toBe("today");
    expect(view({ context: contextResult("hoodi", "legacy") }).kind).toBe(
      "today",
    );
    expect(view({ context: null, todaySent: true }).kind).toBe("today");
  });

  it("proof-mode wording names what was observed, never a new validator managed or started", () => {
    const session = ses.createSubmissionSession();
    for (const [status, indexed] of [
      ["success", true],
      ["success", false],
      ["reverted", false],
    ] as const) {
      const id = session.begin({
        intentKey: `k-${status}-${indexed}`,
        scope: `s-${status}-${indexed}`,
        mode: "pop",
        validators: 1,
        operatorIds: [11, 25, 37, 42],
        contextKey: null,
      })!;
      session.dispatch({ type: "wallet", id });
      session.dispatch({ type: "hash", id, hash: H });
      session.dispatch({
        type: "receipt",
        id,
        transactionHash: H,
        status,
        blockNumber: 77n,
        blockHash: B,
      });
      if (status === "success")
        session.dispatch({ type: "indexed", id, changed: indexed });
      const v = sub.successView({
        path: "bound",
        state: session.get(),
        opened: id,
        scope: `s-${status}-${indexed}`,
        context: null,
        todaySent: false,
      });
      expect(v.kind).toBe("observed");
      const text = textOf(v);
      expect(text).not.toMatch(ACCEPTANCE_CLAIM);
      expect(text).not.toMatch(/welcome|managed by|new validator/i);
      if (status === "reverted") expect(text).toMatch(/revert/i);
      else expect(text).toMatch(/included in block 77/i);
      if (status === "success" && !indexed) expect(text).toMatch(/not yet/i);
    }
  });

  it("telemetry for a refused click carries the refusal's code only", () => {
    const a = {
      id: 3,
      intentKey: "k",
      scope: "s",
      mode: "pop",
      validators: 2,
      operatorIds: [11, 25, 37, 42],
      phase: "refused",
      refusal: "nonce-advanced",
      refusalNonce: { shares: 65535, account: 131071 },
      hash: null,
      block: null,
      indexed: null,
      reorg: false,
      contextKey: null,
    } as unknown as Attempt;
    expect(sub.submissionTelemetry(a, null)).toEqual({
      validators_amount: 2,
      status: "error",
      error_reason: "nonce-advanced",
    });
    expect(
      sub.submissionTelemetry(
        { ...a, refusal: "wallet-chain" } as Attempt,
        null,
      ),
    ).toEqual({
      validators_amount: 2,
      status: "error",
      error_reason: "wallet-chain",
    });
  });
});

// ===========================================================================

describe("every guard on its own: generated shares, the decision's own reads, the readers and the session's events", () => {
  beforeAll(loadAll, 120_000);

  it("refuses shares made in the browser for other operators than the page's, or in another layout than their binding", async () => {
    const context = contextFor("hoodi");
    const item = await releaseItem("gen-ops", "hoodi", 7, 65540);
    const wizard = generatedWizard(context, 65540, item.payload);
    expect(intentOf(wizard, idsFor(7)).mode).toBe("pop");
    expect(sub.submissionIntent(intentInputOf(wizard, idsFor(4)))).toEqual({
      ok: false,
      reason: "operators-mismatch",
    });
    expect(
      sub.submissionIntent(
        intentInputOf(wizard, [...idsFor(6), OPERATOR_IDS[12]]),
      ),
    ).toEqual({ ok: false, reason: "operators-mismatch" });
    // shares without proofs bound as proof shares, and the reverse
    const legacyBytes = {
      publicKey: syntheticKey("gen-layout"),
      operatorIds: idsFor(4),
      sharesData: syntheticShares("gen-layout", 4, false),
    };
    expect(
      sub.submissionIntent(
        intentInputOf(
          generatedWizard(context, 1, legacyBytes, "pop"),
          idsFor(4),
        ),
      ),
    ).toEqual({ ok: false, reason: "layout" });
    const proofBytes = {
      ...legacyBytes,
      sharesData: syntheticShares("gen-layout", 4, true),
    };
    expect(
      sub.submissionIntent(
        intentInputOf(
          generatedWizard(
            contextFor("hoodi", "legacy"),
            1,
            proofBytes,
            "legacy",
          ),
          idsFor(4),
        ),
      ),
    ).toEqual({ ok: false, reason: "layout" });
  });

  it("the decision compares the account read's own context and owner, whatever reader made it", async () => {
    const c = await importCase("hoodi", 4, 1, 260);
    const world = worldFor("hoodi", c.intent, c.bytes, 260);
    const fresh = await freshFor(world, c.intent);
    expect(refusal(sub.decideSubmission(c.intent, fresh))).toBe("sent");
    const account = fresh.account!;
    expect(account.ok).toBe(true);
    if (!account.ok) return;
    for (const other of [
      { ...account, contextKey: `${account.contextKey}|other` },
      { ...account, contextKey: contextFor("hoodi-stage").key },
      { ...account, owner: OWNER_B },
      { ...account, owner: "not an address" },
    ])
      expect(
        refusal(
          sub.decideSubmission(c.intent, {
            ...fresh,
            account: other as typeof account,
          }),
        ),
      ).toBe("account-failed");
  });

  it("hands the reads a currency check that turns false once the wallet or deployment changes", async () => {
    const c = await importCase("hoodi", 4, 1, 270);
    for (const change of [
      (w: World) => (w.wallet = { ...w.wallet, address: OWNER_B }),
      (w: World) => (w.deployment = "hoodi-stage"),
    ]) {
      const world = worldFor("hoodi", c.intent, c.bytes, 270);
      const io = ioFor(world);
      const checks: (() => boolean)[] = [];
      const before: boolean[] = [];
      await sub.runFinalCheck(c.intent, {
        ...io,
        readAccount: (context, isCurrent) => {
          checks.push(() => isCurrent(context));
          before.push(isCurrent(context));
          return io.readAccount(context, isCurrent);
        },
        readRegistration: (context, publicKey, isCurrent) => {
          checks.push(isCurrent);
          before.push(isCurrent());
          return io.readRegistration(context, publicKey, isCurrent);
        },
      });
      expect(checks.length).toBe(2);
      expect(before).toEqual([true, true]);
      change(world);
      expect(checks.map((f) => f())).toEqual([false, false]);
    }
  });

  it("refuses when the deployment's entry changes while the reads are outstanding", async () => {
    const c = await importCase("hoodi", 4, 1, 280);
    const world = worldFor("hoodi", c.intent, c.bytes, 280);
    world.duringReads = () => (world.deployment = "hoodi-stage");
    expect(refusal(await sub.runFinalCheck(c.intent, ioFor(world)))).toBe(
      "context-changed",
    );
  });

  it("reads the cluster only from a successful answer, with an owner that is an address", async () => {
    const context = contextFor("hoodi");
    const hash = clusterHashOf(OWNER_A, [11, 25, 37, 42]);
    const cluster = {
      ownerAddress: OWNER_A,
      operators: [{ id: 11 }, { id: 25 }, { id: 37 }, { id: 42 }],
      validatorCount: 2,
      networkFeeIndex: "1",
      index: "2",
      balance: "3",
      active: true,
    };
    const answer = (status: number, body: unknown) =>
      (async () =>
        new Response(JSON.stringify(body), {
          status,
        })) as unknown as typeof fetch;
    expect(
      await sub.readSubmissionCluster(context, hash, {
        fetch: answer(200, { type: "cluster", cluster }),
      }),
    ).toEqual({ ok: true, cluster });
    for (const status of [300, 302, 404, 429, 500, 503])
      expect(
        await sub.readSubmissionCluster(context, hash, {
          fetch: answer(status, { type: "cluster", cluster }),
        }),
        String(status),
      ).toEqual({ ok: false, reason: "unavailable" });
    for (const ownerAddress of [undefined, null, 7, "owner", "0x1234"])
      expect(
        (
          await sub.readSubmissionCluster(context, hash, {
            fetch: answer(200, { cluster: { ...cluster, ownerAddress } }),
          })
        ).ok,
        String(ownerAddress),
      ).toBe(false);
  });

  it("takes an operators answer with any entry that is not a record as failed", async () => {
    const context = contextFor("hoodi");
    const ids = [11, 25, 37, 42];
    const records = ids.map((id) => ({
      id,
      validators_count: 10,
      is_deleted: false,
      is_private: false,
    }));
    const reads = (operators: unknown[]) => ({
      readOperators: async () => ({ ok: true as const, operators }),
      readLimit: async () => 12n,
      canUse: async () => true,
    });
    expect(
      (await sub.readSubmissionCapacity(context, ids, reads(records))).status,
    ).toBe("ok");
    for (const junk of [null, "operator", 5, [11]])
      expect(
        (
          await sub.readSubmissionCapacity(
            context,
            ids,
            reads([...records, junk]),
          )
        ).status,
        JSON.stringify(junk),
      ).toBe("failed");
  });

  it("a receipt moves only an attempt that is waiting for one", () => {
    const H = `0x${sha("phase-tx")}`;
    const start = (
      phase: "refused" | "rejected" | "reverted" | "mined" | "checking",
    ) => {
      let s = ses.initialSubmissionState;
      s = ses.submissionReducer(s, {
        type: "begin",
        intentKey: "k",
        scope: "scope",
        mode: "pop",
        validators: 1,
        operatorIds: [11, 25, 37, 42],
      });
      const id = s.attempts[0].id;
      if (phase === "checking") return { s, id };
      if (phase === "refused")
        return {
          s: ses.submissionReducer(s, {
            type: "refused",
            id,
            reason: "registered",
          }),
          id,
        };
      s = ses.submissionReducer(s, { type: "wallet", id });
      if (phase === "rejected")
        return {
          s: ses.submissionReducer(s, {
            type: "wallet-error",
            id,
            kind: "rejected",
          }),
          id,
        };
      s = ses.submissionReducer(s, { type: "hash", id, hash: H });
      s = ses.submissionReducer(s, {
        type: "receipt",
        id,
        transactionHash: H,
        status: phase === "reverted" ? "reverted" : "success",
        blockNumber: 5n,
        blockHash: `0x${sha("b5")}`,
      });
      return { s, id };
    };
    for (const phase of [
      "refused",
      "rejected",
      "reverted",
      "mined",
      "checking",
    ] as const) {
      const { s, id } = start(phase);
      expect(s.attempts[0].phase).toBe(phase);
      for (const status of ["success", "reverted"] as const)
        expect(
          ses.submissionReducer(s, {
            type: "receipt",
            id,
            transactionHash: H,
            status,
            blockNumber: 6n,
            blockHash: `0x${sha("b6")}`,
          }),
          `${phase} ${status}`,
        ).toBe(s);
    }
  });

  it("the confirmation page offers no click for its own mined selection, a blocked context or another mode", async () => {
    const c = await importCase("hoodi", 4, 1, 290);
    const intent = { ok: true, intent: c.intent } as const;
    const own = {
      id: 1,
      intentKey: c.intent.key,
      scope: "s",
      mode: "pop",
      validators: 1,
      operatorIds: c.operators,
      phase: "mined",
      refusal: null,
      hash: `0x${sha("own")}`,
      block: { number: "88", hash: `0x${sha("b88")}` },
      indexed: "changed",
      reorg: false,
      contextKey: c.context.key,
    } as unknown as Attempt;
    const mined = sub.confirmationView({
      intent,
      attempt: own,
      context: { ok: true, context: c.context },
    });
    expect(mined.canRegister).toBe(false);
    expect(mined.notice?.text).toMatch(/included in block 88/i);
    for (const reason of [
      "stalled-head",
      "wrong-chain",
      "disconnected",
    ] as const) {
      const blocked = sub.confirmationView({
        intent,
        attempt: null,
        context: { ok: false, reason },
      });
      expect(blocked.canRegister, reason).toBe(false);
      expect(blocked.notice?.kind).toBe("blocked");
    }
    const otherMode = sub.confirmationView({
      intent,
      attempt: null,
      context: { ok: true, context: contextFor("hoodi", "legacy") },
    });
    expect(otherMode.canRegister).toBe(false);
    expect(otherMode.notice?.text).toBe(
      sub.submissionRefusalText("mode-changed"),
    );
    // and with nothing in its way, the click is offered
    expect(
      sub.confirmationView({
        intent,
        attempt: null,
        context: { ok: true, context: c.context },
      }).canRegister,
    ).toBe(true);
  });
});

// ===========================================================================

describe("an earlier attempt that resolves later is reported, attributed to it", () => {
  beforeAll(loadAll, 120_000);

  const earlierAttempt = (over: Partial<Attempt>): Attempt =>
    ({
      id: 4,
      intentKey: "earlier",
      scope: "s",
      mode: "pop",
      validators: 3,
      operatorIds: [11, 25, 37, 42],
      phase: "mined",
      refusal: null,
      hash: `0x${sha("earlier-tx")}`,
      block: { number: "4321", hash: `0x${sha("earlier-b")}` },
      indexed: null,
      reorg: false,
      contextKey: null,
      ...over,
    }) as Attempt;

  it("shows another selection's outcome beside the new selection until it was moved on to", async () => {
    const c = await importCase("hoodi", 4, 1, 300);
    const input = (
      attempt: Attempt | null,
      shown: (id: number) => boolean = () => false,
    ) =>
      sub.confirmationView({
        intent: { ok: true, intent: c.intent },
        attempt,
        context: { ok: true, context: c.context },
        shown,
      });
    const mined = input(earlierAttempt({}));
    expect(mined.canRegister).toBe(true);
    expect(mined.earlier?.text).toMatch(/earlier/i);
    expect(mined.earlier?.text).toMatch(/3 validators/i);
    expect(mined.earlier?.text).toMatch(/included in block 4321/i);
    expect(mined.earlier?.text).toMatch(/does not confirm/i);
    expect(mined.earlier?.text).not.toMatch(ACCEPTANCE_CLAIM);
    expect(mined.earlier?.text).not.toMatch(RAW_DIAGNOSTIC);
    const reverted = input(earlierAttempt({ phase: "reverted" }));
    expect(reverted.earlier?.text).toMatch(/earlier/i);
    expect(reverted.earlier?.text).toMatch(/revert/i);
    expect(reverted.earlier?.text).toMatch(/not registered/i);
    // moved on to (its success page was shown): nothing more to say
    expect(input(earlierAttempt({}), (id) => id === 4).earlier).toBeNull();
    // still uncertain: it blocks, and its own notice says so
    const open = input(earlierAttempt({ phase: "uncertain", block: null }));
    expect(open.canRegister).toBe(false);
    expect(open.earlier).toBeNull();
    expect(open.notice?.action).toBe("check-again");
    // the page's own outcome is its notice, not an earlier one
    const own = input(earlierAttempt({ intentKey: c.intent.key }));
    expect(own.earlier).toBeNull();
    expect(own.notice?.text).toMatch(/included in block 4321/i);
    // nothing earlier, nothing to say
    expect(input(null).earlier).toBeNull();
    expect(
      input(earlierAttempt({ phase: "refused", block: null, hash: null }))
        .earlier,
    ).toBeNull();
  });

  it("an uncertain attempt found mined from another selection is reported, and the new selection is then free", async () => {
    const c = await importCase("hoodi", 4, 1, 310);
    const session = ses.createSubmissionSession();
    const H = `0x${sha("found-later")}`;
    let found: SentReceipt | null = null;
    const sends: ((r: SentReceipt | Error) => void)[] = [];
    const hashes: ((h: string) => void)[] = [];
    const submitter = ses.createSubmitter({
      session,
      check: async () => ({
        ok: true,
        request: {
          functionName: "registerValidator",
        } as SubmitExports.WalletRequest,
      }),
      send: (_request, onHash) =>
        new Promise<SentReceipt>((resolve, reject) => {
          hashes.push(onHash);
          sends.push((r) => (r instanceof Error ? reject(r) : resolve(r)));
        }),
      afterMined: async () => ({ indexed: false, reorg: false }),
      readReceipt: async () => found,
    });
    const first = { ...c.intent, key: "first" } as SubmissionIntent;
    await submitter.click(first, "s");
    hashes[0](H);
    sends[0](new Error("receipt could not be read"));
    for (let i = 0; i < 6; i += 1) await tick();
    const view = () =>
      sub.confirmationView({
        intent: { ok: true, intent: c.intent },
        attempt: ses.latestAttempt(session.get(), "s"),
        context: { ok: true, context: c.context },
        shown: () => false,
      });
    expect(view().canRegister).toBe(false);
    expect(view().notice?.text).toMatch(/reload/i);
    await submitter.checkAgain("s");
    expect(view().canRegister).toBe(false);
    found = {
      transactionHash: H,
      status: "success",
      blockNumber: 999n,
      blockHash: `0x${sha("b999")}`,
    };
    await submitter.checkAgain("s");
    const after = view();
    expect(after.canRegister).toBe(true);
    expect(after.earlier?.text).toMatch(/included in block 999/i);
    expect(await submitter.click(c.intent, "s")).toEqual({ sent: true });
    expect(sends).toHaveLength(2);
  });

  it("an uncertain notice says what lifts the block and that the earlier transaction may still be included", () => {
    for (const reorg of [false, true]) {
      const v = sub.statusView(earlierAttempt({ phase: "uncertain", reorg }));
      expect(v?.action).toBe("check-again");
      expect(v?.text).toMatch(/reload/i);
      expect(v?.text).toMatch(/may still be included/i);
      expect(v?.text).not.toMatch(ACCEPTANCE_CLAIM);
      expect(v?.text).not.toMatch(RAW_DIAGNOSTIC);
    }
    // without a transaction to look for, the wallet's own activity is the place to look
    const noHash = sub.statusView(
      earlierAttempt({ phase: "uncertain", hash: null, block: null }),
    );
    expect(noHash?.text).toMatch(/wallet/i);
    expect(noHash?.action).toBe("check-again");
  });
});

// ===========================================================================

describe("the wallet's own chain at the send: a wallet that moved after the check receives nothing", () => {
  beforeAll(loadAll, 120_000);

  const mismatch = () =>
    Object.assign(
      new Error("The current chain of the wallet does not match."),
      {
        name: "ContractFunctionExecutionError",
        cause: Object.assign(new Error("chain mismatch"), {
          name: "ChainMismatchError",
        }),
      },
    );

  it("names a chain mismatch found before the send by its kind", () => {
    expect(sub.walletErrorKind(mismatch())).toBe("wrong-chain");
    expect(sub.walletErrorKind({ name: "ChainMismatchError" })).toBe(
      "wrong-chain",
    );
    expect(
      sub.walletErrorKind({ cause: { name: "ConnectorChainMismatchError" } }),
    ).toBe("wrong-chain");
    // a rejection stays a rejection, anything else stays a failure
    expect(
      sub.walletErrorKind({
        code: 4001,
        cause: { name: "ChainMismatchError" },
      }),
    ).toBe("rejected");
    expect(sub.walletErrorKind({ name: "ChainDisconnectedError" })).toBe(
      "failed",
    );
    expect(sub.walletErrorText("wrong-chain")).not.toMatch(RAW_DIAGNOSTIC);
  });

  it("an attempt refused for the wallet's chain before any hash is refused, not uncertain", () => {
    let s = ses.initialSubmissionState;
    s = ses.submissionReducer(s, {
      type: "begin",
      intentKey: "k",
      scope: "scope",
      mode: "pop",
      validators: 1,
      operatorIds: [11, 25, 37, 42],
    });
    const id = s.attempts[0].id;
    s = ses.submissionReducer(s, { type: "wallet", id });
    const refused = ses.submissionReducer(s, {
      type: "wallet-error",
      id,
      kind: "wrong-chain",
    });
    expect(refused.attempts[0].phase).toBe("refused");
    expect(refused.attempts[0].refusal).toBe("wallet-chain");
    expect(ses.busyAttempt(refused, "scope")).toBeNull();
    // once a hash was reported the request reached the wallet: not known
    const sent = ses.submissionReducer(s, {
      type: "hash",
      id,
      hash: `0x${sha("moved")}`,
    });
    expect(
      ses.submissionReducer(sent, {
        type: "wallet-error",
        id,
        kind: "wrong-chain",
      }).attempts[0].phase,
    ).toBe("uncertain");
  });

  it("a send the library refuses for the wallet's chain shows the corrective action and frees the next click", async () => {
    const session = ses.createSubmissionSession();
    const outcomes: Attempt[] = [];
    let sends = 0;
    const submitter = ses.createSubmitter({
      session,
      check: async () => ({
        ok: true,
        request: {
          functionName: "registerValidator",
        } as SubmitExports.WalletRequest,
      }),
      send: async () => {
        sends += 1;
        throw mismatch();
      },
      afterMined: async () => ({ indexed: false, reorg: false }),
      readReceipt: async () => null,
      onOutcome: (a) => outcomes.push(a),
    });
    const intent = {
      key: "k",
      mode: "pop",
      contextKey: null,
      validators: [{ publicKey: "p" }],
      operatorIds: [11, 25, 37, 42],
    } as unknown as SubmissionIntent;
    await submitter.click(intent, "scope");
    for (let i = 0; i < 4; i += 1) await tick();
    const a = ses.latestAttempt(session.get(), "scope")!;
    expect(a.phase).toBe("refused");
    expect(a.refusal).toBe("wallet-chain");
    expect(sub.statusView(a)?.text).toMatch(/switch/i);
    expect(sub.statusView(a)?.text).toMatch(/nothing was sent/i);
    expect(outcomes.map((o) => o.phase)).toEqual(["refused"]);
    expect(sub.submissionTelemetry(a, mismatch())).toEqual({
      validators_amount: 1,
      status: "error",
      error_reason: "wallet-chain",
    });
    expect(await submitter.click(intent, "scope")).toEqual({ sent: true });
    expect(sends).toBe(2);
  });
});

// ===========================================================================

describe("the wallet's own account at the click: a request goes only to a wallet whose current account is the selection's owner", () => {
  beforeAll(loadAll, 120_000);

  type WalletChain = SubmitExports.WalletChainAnswer;
  type WalletAccount = SubmitExports.WalletAccountAnswer;
  const onChain = (chainId: number): WalletChain => ({ ok: true, chainId });
  const asAccount = (account: string): WalletAccount => ({
    ok: true,
    account,
  });
  // an owner whose address has letters, so a case-only difference exists
  const MIXED = getAddress("0xabcdef0123456789abcdef0123456789abcdef01");
  const ioWith = (
    world: World,
    accounts: () => Promise<WalletAccount>,
    chain: () => Promise<WalletChain> = async () => onChain(HOODI_CHAIN_ID),
  ): SubmitExports.RegistrationCheckIo => ({
    ...ioFor(world),
    askWalletChain: async () => {
      world.calls.push({ read: "wallet chain", contextKey: null });
      return chain();
    },
    askWalletAccount: async () => {
      world.calls.push({ read: "wallet account", contextKey: null });
      return accounts();
    },
  });
  /** A wallet that answers `eth_accounts` with this list, selected first. */
  const wallet = (answer: () => Promise<unknown>) => {
    const asked: string[] = [];
    return {
      asked,
      provider: {
        request: async (a: { method: string }) => {
          asked.push(a.method);
          return answer();
        },
      },
    };
  };

  it("reads the wallet's current account from its own answer: the first account it lists", () => {
    expect(sub.walletAccountFrom([OWNER_A, OWNER_B])).toEqual(
      asAccount(OWNER_A),
    );
    expect(sub.walletAccountFrom([OWNER_B, OWNER_A])).toEqual(
      asAccount(OWNER_B),
    );
    // wallets spell addresses in lower case as often as checksummed
    expect(sub.walletAccountFrom([MIXED.toLowerCase()])).toEqual(
      asAccount(MIXED),
    );
    for (const bad of [
      undefined,
      null,
      [],
      "",
      OWNER_A,
      [""],
      ["0x1234"],
      ["not an address", OWNER_A],
      [null, OWNER_A],
      [123],
      {},
      { 0: OWNER_A },
      true,
    ])
      expect(sub.walletAccountFrom(bad), JSON.stringify(bad)).toEqual({
        ok: false,
      });
  });

  it("asks the wallet itself with eth_accounts, once and without a prompt, and takes no answer, a failure or a late answer as no answer", async () => {
    const listed = wallet(async () => [OWNER_B, OWNER_A]);
    expect(await sub.askWalletAccount(listed.provider)).toEqual(
      asAccount(OWNER_B),
    );
    // eth_requestAccounts would open the wallet; the question must not
    expect(listed.asked).toEqual(["eth_accounts"]);
    expect(await sub.askWalletAccount(null)).toEqual({ ok: false });
    expect(await sub.askWalletAccount(undefined)).toEqual({ ok: false });
    expect(await sub.askWalletAccount({})).toEqual({ ok: false });
    expect(
      await sub.askWalletAccount(
        wallet(async () => {
          throw new Error("locked");
        }).provider,
      ),
    ).toEqual({ ok: false });
    expect(await sub.askWalletAccount(wallet(async () => []).provider)).toEqual(
      { ok: false },
    );
    const silent = wallet(() => new Promise(() => undefined));
    expect(await sub.askWalletAccount(silent.provider, 20)).toEqual({
      ok: false,
    });
    expect(silent.asked).toEqual(["eth_accounts"]);
  });

  it("refuses a decided request when the wallet's current account is another one, or when it names none", async () => {
    const c = await importCase("hoodi", 4, 2, 310);
    const d = await decide(c);
    expect(d.ok).toBe(true);
    expect(sub.decideWalletAccount(d, OWNER_A, asAccount(OWNER_A))).toBe(d);
    expect(sub.decideWalletAccount(d, OWNER_A, asAccount(OWNER_B))).toEqual({
      ok: false,
      reason: "wallet-account",
    });
    expect(sub.decideWalletAccount(d, OWNER_A, { ok: false })).toEqual({
      ok: false,
      reason: "wallet-account-unanswered",
    });
    expect(
      sub.decideWalletAccount(
        d,
        OWNER_A,
        sub.walletAccountFrom([]) as WalletAccount,
      ),
    ).toEqual({ ok: false, reason: "wallet-account-unanswered" });
    // no owner to compare with is no match
    expect(
      refusal(sub.decideWalletAccount(d, undefined, asAccount(OWNER_A))),
    ).toBe("wallet-account");
    // a click already refused stays refused for its own reason
    const refused = await decide(c, (w) => (w.nonce = 311));
    expect(sub.decideWalletAccount(refused, OWNER_A, asAccount(OWNER_B))).toBe(
      refused,
    );
  });

  it("takes an address that differs only in letter case as the same account", async () => {
    const c = await importCase("hoodi", 4, 1, 315);
    const d = await decide(c);
    expect(d.ok).toBe(true);
    for (const spelled of [
      MIXED.toLowerCase(),
      MIXED.toUpperCase().replace("0X", "0x"),
      MIXED,
    ])
      expect(
        sub.decideWalletAccount(
          d,
          MIXED,
          sub.walletAccountFrom([spelled]) as WalletAccount,
        ),
        spelled,
      ).toBe(d);
    expect(
      sub.decideWalletAccount(d, MIXED.toLowerCase(), asAccount(MIXED)),
    ).toBe(d);
  });

  it("asks the wallet's account and chain after every read, once each, and sends the same request as the reads decide when the account is the owner", async () => {
    const c = await importCase("hoodi", 4, 2, 320);
    const world = worldFor("hoodi", c.intent, c.bytes, 320);
    const d = await sub.runRegistrationCheck(
      c.intent,
      ioWith(world, async () => sub.walletAccountFrom([OWNER_A, OWNER_B])),
    );
    expect(d.ok).toBe(true);
    const plain = await sub.runFinalCheck(
      c.intent,
      ioFor(worldFor("hoodi", c.intent, c.bytes, 320)),
    );
    expect(plain.ok).toBe(true);
    if (d.ok && plain.ok)
      expect(encodedRequest(d.request)).toBe(encodedRequest(plain.request));
    const reads = world.calls.map((x) => x.read);
    expect(reads.filter((r) => r === "wallet account")).toHaveLength(1);
    expect(reads.filter((r) => r === "wallet chain")).toHaveLength(1);
    // both questions come after every read of the click
    expect(new Set(reads.slice(-2))).toEqual(
      new Set(["wallet account", "wallet chain"]),
    );
  });

  it("sends nothing when the wallet silently lists another account first, while the app still holds the owner", async () => {
    const c = await importCase("hoodi", 4, 2, 330);
    const world = worldFor("hoodi", c.intent, c.bytes, 330);
    // the app's own copy is unchanged: the owner, connected, on the chain
    expect(world.wallet.address).toBe(OWNER_A);
    expect(
      refusal(
        await sub.runRegistrationCheck(
          c.intent,
          ioWith(world, async () => sub.walletAccountFrom([OWNER_B, OWNER_A])),
        ),
      ),
    ).toBe("wallet-account");
    // an empty list, a failure or no answer at all is no account
    for (const answer of [
      async (): Promise<WalletAccount> => sub.walletAccountFrom([]),
      async (): Promise<WalletAccount> => ({ ok: false }),
      async (): Promise<WalletAccount> => {
        throw new Error("wallet gone");
      },
      async (): Promise<WalletAccount> =>
        sub.askWalletAccount(
          wallet(() => new Promise(() => undefined)).provider,
          20,
        ),
    ])
      expect(
        refusal(
          await sub.runRegistrationCheck(
            c.intent,
            ioWith(worldFor("hoodi", c.intent, c.bytes, 330), answer),
          ),
        ),
      ).toBe("wallet-account-unanswered");
    // the owner's address in another letter case is the owner
    expect(
      refusal(
        await sub.runRegistrationCheck(
          c.intent,
          ioWith(worldFor("hoodi", c.intent, c.bytes, 330), async () =>
            sub.walletAccountFrom([OWNER_A.toLowerCase(), OWNER_B]),
          ),
        ),
      ),
    ).toBe("sent");
  });

  it("refuses on the wallet's chain or account, whichever it does not confirm, and never asks a wallet a click the reads refuse", async () => {
    const c = await importCase("hoodi", 4, 1, 340);
    const other = async () => asAccount(OWNER_B);
    const owner = async () => asAccount(OWNER_A);
    expect(
      refusal(
        await sub.runRegistrationCheck(
          c.intent,
          ioWith(worldFor("hoodi", c.intent, c.bytes, 340), owner, async () =>
            onChain(1),
          ),
        ),
      ),
    ).toBe("wallet-chain");
    expect(
      ["wallet-chain", "wallet-account"].includes(
        refusal(
          await sub.runRegistrationCheck(
            c.intent,
            ioWith(worldFor("hoodi", c.intent, c.bytes, 340), other, async () =>
              onChain(1),
            ),
          ),
        ),
      ),
    ).toBe(true);
    const moved = worldFor("hoodi", c.intent, c.bytes, 341);
    expect(
      refusal(await sub.runRegistrationCheck(c.intent, ioWith(moved, owner))),
    ).toBe("nonce-advanced");
    expect(moved.calls.some((x) => x.read.startsWith("wallet"))).toBe(false);
  });

  it("refuses when the app's wallet, the deployment or the selection changes while the wallet answers its account", async () => {
    const c = await importCase("hoodi", 4, 1, 350);
    const changes: [(w: World) => void, string][] = [
      [
        (w) => (w.wallet = { ...w.wallet, address: OWNER_B }),
        "context-changed",
      ],
      [
        (w) => (w.wallet = { ...w.wallet, isConnected: false }),
        "context-changed",
      ],
      [
        (w) =>
          (w.wallet = {
            ...w.wallet,
            connector: "walletConnect",
          } as World["wallet"]),
        "context-changed",
      ],
      [(w) => (w.deployment = "hoodi-stage"), "context-changed"],
      [
        (w) => {
          const changed = intentOf(c.wizard, c.operators, {
            depositAmount: 9n,
          });
          w.intentNow = () => ({ ok: true, intent: changed });
        },
        "changed",
      ],
    ];
    for (const [change, reason] of changes) {
      const world = worldFor("hoodi", c.intent, c.bytes, 350);
      expect(
        refusal(
          await sub.runRegistrationCheck(
            c.intent,
            ioWith(world, async () => {
              change(world);
              return asAccount(OWNER_A);
            }),
          ),
        ),
      ).toBe(reason);
    }
  });

  it("names the corrective action when the wallet's account is another one or unknown, without addresses or claims", () => {
    const other = sub.submissionRefusalText("wallet-account");
    expect(other).toMatch(/account/i);
    expect(other).toMatch(/switch back/i);
    expect(other).toMatch(/reconnect/i);
    expect(other).toMatch(/nothing was sent/i);
    const none = sub.submissionRefusalText("wallet-account-unanswered");
    expect(none).toMatch(/account/i);
    expect(none).toMatch(/nothing was sent/i);
    expect(none).toMatch(/unlock|connect/i);
    expect(none).toMatch(/again/i);
    for (const text of [other, none]) {
      expect(text).not.toMatch(ACCEPTANCE_CLAIM);
      expect(text).not.toMatch(RAW_DIAGNOSTIC);
      expect(text).not.toMatch(/0x[0-9a-f]{8}/i);
    }
  });

  it("one click with the wallet silently on another account sends nothing; the next click, the wallet back on the owner, sends once", async () => {
    const c = await importCase("hoodi", 4, 1, 360);
    const world = worldFor("hoodi", c.intent, c.bytes, 360);
    let listed: string[] = [OWNER_B, OWNER_A];
    const session = ses.createSubmissionSession();
    const sent: SubmitExports.WalletRequest[] = [];
    const outcomes: Attempt[] = [];
    const submitter = ses.createSubmitter({
      session,
      check: (intent) =>
        sub.runRegistrationCheck(
          intent,
          ioWith(world, async () => sub.walletAccountFrom(listed)),
        ),
      send: (request) => {
        sent.push(request);
        return new Promise<SentReceipt>(() => undefined);
      },
      afterMined: async () => ({ indexed: false, reorg: false }),
      readReceipt: async () => null,
      onOutcome: (a) => outcomes.push(a),
    });
    expect(await submitter.click(c.intent, "scope")).toEqual({
      sent: false,
      reason: "wallet-account",
    });
    expect(sent).toHaveLength(0);
    const a = ses.latestAttempt(session.get(), "scope")!;
    expect(a.phase).toBe("refused");
    expect(ses.busyAttempt(session.get(), "scope")).toBeNull();
    expect(sub.statusView(a)?.text).toMatch(/switch back/i);
    expect(sub.submissionTelemetry(a, null)).toEqual({
      validators_amount: 1,
      status: "error",
      error_reason: "wallet-account",
    });
    listed = [OWNER_A, OWNER_B];
    expect(await submitter.click(c.intent, "scope")).toEqual({ sent: true });
    expect(sent).toHaveLength(1);
    expect(encodedRequest(sent[0])).toBe(
      expectedCall(
        c.content.shares.map((s) => s.payload),
        c.operators,
        NEW_CLUSTER,
      ),
    );
  });
});

// ===========================================================================

describe("the wallet's own account at the send: a wallet that moved to another account after the check receives nothing", () => {
  beforeAll(loadAll, 120_000);

  type WalletAccount = SubmitExports.WalletAccountAnswer;
  const asAccount = (account: string): WalletAccount => ({
    ok: true,
    account,
  });
  const MIXED = getAddress("0xabcdef0123456789abcdef0123456789abcdef01");

  it("asks the wallet's account right before the request and hands the write the owner only when the wallet still names it", async () => {
    const writes: string[] = [];
    const write = async (account: string) => {
      writes.push(account);
      return "0xhash";
    };
    expect(
      await sub.sendFromOwner(OWNER_A, async () => asAccount(OWNER_A), write),
    ).toBe("0xhash");
    expect(writes).toEqual([OWNER_A]);
    // letter case alone is the same account; the write gets the owner
    expect(
      await sub.sendFromOwner(
        MIXED,
        async () => asAccount(MIXED.toLowerCase()),
        write,
      ),
    ).toBe("0xhash");
    expect(writes).toEqual([OWNER_A, MIXED]);
    const refusedBy = async (
      owner: string | undefined,
      ask: () => Promise<WalletAccount>,
    ) => {
      const before = writes.length;
      const error = await sub.sendFromOwner(owner, ask, write).then(
        () => null,
        (e: unknown) => e,
      );
      expect(writes.length, String(owner)).toBe(before);
      return error;
    };
    const moved = await refusedBy(OWNER_A, async () => asAccount(OWNER_B));
    expect(sub.walletErrorKind(moved)).toBe("wrong-account");
    for (const ask of [
      async (): Promise<WalletAccount> => ({ ok: false }),
      async (): Promise<WalletAccount> => {
        throw new Error("wallet gone");
      },
    ])
      expect(sub.walletErrorKind(await refusedBy(OWNER_A, ask))).toBe(
        "no-account",
      );
    expect(
      sub.walletErrorKind(
        await refusedBy(undefined, async () => asAccount(OWNER_A)),
      ),
    ).toBe("wrong-account");
  });

  it("names the wallet library's refusal of an account the connection does not hold as another account, and keeps a rejection a rejection", () => {
    expect(
      sub.walletErrorKind({
        name: "ContractFunctionExecutionError",
        cause: { name: "ConnectorAccountNotFoundError" },
      }),
    ).toBe("wrong-account");
    expect(
      sub.walletErrorKind({
        code: 4001,
        cause: { name: "ConnectorAccountNotFoundError" },
      }),
    ).toBe("rejected");
    expect(sub.walletErrorKind({ name: "ChainDisconnectedError" })).toBe(
      "failed",
    );
  });

  it("an attempt refused for the wallet's account before any hash is refused, not uncertain, and frees the next click", () => {
    let s = ses.initialSubmissionState;
    s = ses.submissionReducer(s, {
      type: "begin",
      intentKey: "k",
      scope: "scope",
      mode: "pop",
      validators: 1,
      operatorIds: [11, 25, 37, 42],
    });
    const id = s.attempts[0].id;
    s = ses.submissionReducer(s, { type: "wallet", id });
    const other = ses.submissionReducer(s, {
      type: "wallet-error",
      id,
      kind: "wrong-account",
    });
    expect(other.attempts[0].phase).toBe("refused");
    expect(other.attempts[0].refusal).toBe("wallet-account");
    expect(ses.busyAttempt(other, "scope")).toBeNull();
    const none = ses.submissionReducer(s, {
      type: "wallet-error",
      id,
      kind: "no-account",
    });
    expect(none.attempts[0].phase).toBe("refused");
    expect(none.attempts[0].refusal).toBe("wallet-account-unanswered");
    // once a hash was reported the request reached the wallet: not known
    const sent = ses.submissionReducer(s, {
      type: "hash",
      id,
      hash: `0x${sha("account-moved")}`,
    });
    expect(
      ses.submissionReducer(sent, {
        type: "wallet-error",
        id,
        kind: "wrong-account",
      }).attempts[0].phase,
    ).toBe("uncertain");
  });

  it("a wallet that names the owner at the check and another account at the send receives no request; back on the owner, the next click sends once", async () => {
    const c = await importCase("hoodi", 4, 1, 370);
    const world = worldFor("hoodi", c.intent, c.bytes, 370);
    // the wallet's answers in order: the owner at the check, then another
    const answers: string[][] = [
      [OWNER_A, OWNER_B],
      [OWNER_B, OWNER_A],
    ];
    const asked: string[] = [];
    const ask = async () => {
      const listed = answers.length > 1 ? answers.shift()! : answers[0];
      asked.push(listed[0]);
      return sub.walletAccountFrom(listed);
    };
    const session = ses.createSubmissionSession();
    const writes: { account: string; request: SubmitExports.WalletRequest }[] =
      [];
    const submitter = ses.createSubmitter({
      session,
      check: (intent) =>
        sub.runRegistrationCheck(intent, {
          ...ioFor(world),
          askWalletChain: async () => ({ ok: true, chainId: HOODI_CHAIN_ID }),
          askWalletAccount: ask,
        }),
      send: (request) =>
        sub.sendFromOwner(world.wallet.address, ask, async (account) => {
          writes.push({ account, request });
          return new Promise<SentReceipt>(() => undefined);
        }),
      afterMined: async () => ({ indexed: false, reorg: false }),
      readReceipt: async () => null,
    });
    expect(await submitter.click(c.intent, "scope")).toEqual({ sent: true });
    for (let i = 0; i < 4; i += 1) await tick();
    expect(asked).toEqual([OWNER_A, OWNER_B]);
    expect(writes).toHaveLength(0);
    const a = ses.latestAttempt(session.get(), "scope")!;
    expect(a.phase).toBe("refused");
    expect(a.refusal).toBe("wallet-account");
    expect(a.hash).toBeNull();
    expect(sub.statusView(a)?.text).toMatch(/switch back/i);
    expect(sub.statusView(a)?.text).toMatch(/nothing was sent/i);
    expect(ses.busyAttempt(session.get(), "scope")).toBeNull();
    // the wallet is back on the owner
    answers.splice(0, answers.length, [OWNER_A, OWNER_B]);
    expect(await submitter.click(c.intent, "scope")).toEqual({ sent: true });
    for (let i = 0; i < 4; i += 1) await tick();
    expect(writes).toHaveLength(1);
    expect(writes[0].account).toBe(OWNER_A);
    expect(encodedRequest(writes[0].request)).toBe(
      expectedCall(
        c.content.shares.map((s) => s.payload),
        c.operators,
        NEW_CLUSTER,
      ),
    );
  });
});

// ---------------------------------------------------------------------------
// The cluster read against the replies the deployment APIs give
// ---------------------------------------------------------------------------

/**
 * Replies the deployment APIs gave, byte for byte (public on-chain data, read
 * on 2026-12-17): an existing cluster with its operators' records, and a
 * cluster hash no owner has.
 */
const RECORDED_CLUSTER = {
  hoodi: String.raw`{"type":"cluster","cluster":{"id":1,"network":"hoodi","version":"v4","validatorCount":295,"networkFeeIndex":"1328391690","ownerAddress":"0xAAA8ef3449d58c6848a6FE477D79fb4E345B08F8","name":"","index":"2354206200","isLiquidated":false,"effectiveBalance":"9440","clusterId":"0x3134f276766ecb6745139f30c4b90ab07137c75c7f916650447948d49f6f6f3f","blockNumber":"4224283","balance":"0","ethBalance":"26622703532657000000","active":true,"migrated":true,"runway":1179,"currentBalance":"26599493141841500000","createdAt":"2026-12-11T13:14:36Z","updatedAt":"2026-12-16T12:24:36Z","operators":[{"id":5,"id_str":"5","declared_fee":"0","previous_fee":"0","fee":"0","eth_fee":"1770000000","public_key":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBMDRjMXQwdFQyOHptN1pIUUY1b0UKOEpTOEp3bDBBVXk5NHZheHJwT1JvZGpDN1RHTjNPQUlEZDZYc0hvb2VNdHNzTnpOZnkvTEhDUzYrNlE3akl6RwplcVEzWHJJNkxYZ24vOXR4KzNMWk1kcVJUUG91WnIyd2JVK0IzNWZ3ZUxJUmk0T3VCb054TXJxSWFzaGNOVkdpCm54cmRoMStWbExwU3F5K3RMS1VUWUl5RnhUbWdQRGJuNzVaRytPblVMT1pEbHN1ZFJ5OVBBb3dUVGpOeDNINzEKcE4vWnNvNExUdHhaQXJVUkd1Rlc1QmdGczAwam5DMTVDNmxCUEF1MjNyN1RINUFzcEE2OG54cmorSVRYc1NaTApaN0ZSTjBRb0FUT084Y3pIdWFnVVU1SFFkUlV2RVhuYjBObDhJcXRob2pwMGl4WXBiZHZ3MnRxRGNZSUFLUnBZCjR3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K","owner_address":"0x68c8ca7a3433d60D327cDEB5b5D3fc2bB93da981","address_whitelist":"","is_private":false,"whitelisting_contract":"","whitelist_addresses":[],"is_valid":true,"is_deleted":false,"is_active":1,"status":"Active","validators_count":304,"network":"hoodi","version":"v4","block":4224283,"location":"","setup_provider":"","eth1_node_client":"","eth2_node_client":"","mev_relays":"","description":"","website_url":"","twitter_url":"","linkedin_url":"","dkg_address":"","logo":"","type":"operator","name":"Operator 5","ssv_client":"","performance":{"24h":99.998,"30d":99.981},"created_at":"2026-12-11T10:32:36Z","updated_at":"2026-12-16T12:24:36Z","effective_balance":14127,"migrated":true},{"id":6,"id_str":"6","declared_fee":"0","previous_fee":"0","fee":"0","eth_fee":"1770000000","public_key":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBdU8vblRPSzUzSGdkcHNocFRxS3cKSjVNeUduSmJkZkk3TGNYczB3YzdWV0I5RCtQMDdPajkyN0c5eWQ3QmdqRWV6Z0E1TGRDd293U1FySFhPNlE3OQpsTWpUWWFTeWRpTHNpSnZsVDlkYitUSzhrWTBoRUVwRVlpWW5OeEkrVWNiTVJXdHIvRStJME5Hdnlzc3NYOFYzCmZUcHJ3ZzI0UUZEWll2UDFka0tOSGtoZ3lBS2I3c1d5ekdjMFJFUHNrekw5aUFrQ3JtTDVqdHE3bncrNU85Q0UKaDVvajdKR3Z6dlhFZ3RaamtiUUpkUVZSajZMeWpMNHphQlh4RmFzTE5CeFZqUjFTOE1RVmJKbHpyb0lkaVkyQgpIeFErYWxpUFBVK1pTaFA1cnovWVZzVVIyYWNZZGtRUTI4TzlvYjBNbCsxWkRKQTdLMzhOMm81eTdMMUh3SG1IClpRSURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K","owner_address":"0x68c8ca7a3433d60D327cDEB5b5D3fc2bB93da981","address_whitelist":"","is_private":false,"whitelisting_contract":"","whitelist_addresses":[],"is_valid":true,"is_deleted":false,"is_active":1,"status":"Active","validators_count":338,"network":"hoodi","version":"v4","block":4224283,"location":"","setup_provider":"","eth1_node_client":"","eth2_node_client":"","mev_relays":"","description":"","website_url":"","twitter_url":"","linkedin_url":"","dkg_address":"","logo":"","type":"operator","name":"Operator 6","ssv_client":"","performance":{"24h":99.97,"30d":99.991},"created_at":"2026-12-11T10:32:48Z","updated_at":"2026-12-16T12:24:36Z","effective_balance":15215,"migrated":true},{"id":7,"id_str":"7","declared_fee":"0","previous_fee":"0","fee":"0","eth_fee":"1770000000","public_key":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBd2pxNElDQTFoUXRQakRQRjZEVlgKL3dqWGhKb1J5M3JQcFBZWm5DQWkzMFhQVE1PeVR3VzEzYmxxblYvRlY4aWFtRmc5bnZ6UldDdGJsY0V4VkZrMQpvVlR6dEQwSnMvblo5bmQ1Q2x2V3JqVzZxQXE2cHpVVHA5TXJJbXBhTmRVUVBRUFJnQXpLYlc1aDYvSTQwckQrCjQ3WFFPL2xaaytwYzFqNXhNRHNBcWFUai9EN21qekFyMTlUeTdkMFUzcG4wMnZkeXhIOTZvNkcyd0tzRXNkZlEKNXdBOVNVcnJiOGtHaEszbkdBRm1jQlVySi9sYVYzUG80LzljcEJXTldWM3ZtS3lnM1NRZ0FQZ3JoQ0dMN2ZFawp5MGhDMVpUeS9LZnl0b2w4bkJMbnpvYUFzUFBXZXN2ejZQem5MM3BkZklDYitudGQ2WlNwbzZ2ZEZSVzhRelgyCitRSURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K","owner_address":"0x68c8ca7a3433d60D327cDEB5b5D3fc2bB93da981","address_whitelist":"","is_private":false,"whitelisting_contract":"","whitelist_addresses":[],"is_valid":true,"is_deleted":false,"is_active":1,"status":"Active","validators_count":305,"network":"hoodi","version":"v4","block":4224283,"location":"","setup_provider":"","eth1_node_client":"","eth2_node_client":"","mev_relays":"","description":"","website_url":"","twitter_url":"","linkedin_url":"","dkg_address":"","logo":"","type":"operator","name":"Operator 7","ssv_client":"","performance":{"24h":99.99,"30d":99.988},"created_at":"2026-12-11T10:33:00Z","updated_at":"2026-12-16T12:24:36Z","effective_balance":14159,"migrated":true},{"id":8,"id_str":"8","declared_fee":"0","previous_fee":"0","fee":"0","eth_fee":"1770000000","public_key":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBd3J6R0IwR2Z5T3R2YzVyM1daOU8KTnpmU3JkdStyZWVNQk00SlpxbktPY0JvZHpVMnIzRW5lbUJBM0dYeTJkUGFtcTlSNytEWVB5bEhsV1pINjJIUQo1aFNZU0hjVTN3RWNmUzZjWWdSMnQrS2Y3S2d2UGkvRXRtaFlzWHFMSWZkeVpuL2VLZUZyUkdvM3laazN6QTd5CjBuNzBCZlYrUnAxdFNMVmZnMmpablRkRmZJN0R1Y1lZRVVBSjJJZlRydzd3MUo0UHQ3Mlc4eUJiTWhPeWlqMnYKNVA5TzhRQjFTdGZwZ3QrS2ZyaGZMdmlWSzlud1BJTnFUVXhMcjBxaDNYd3hROXN6c1o4bnJCWS9hUlEyeHFDRQpXYjBoQTJPYy8ralNjRWhRc2ZMb3J2TUdiTXBvSXpaYUc0UXFYWTlZbjAzV3dWVU0yT2JFdDlUUnhFNWRpR29mCnRRSURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K","owner_address":"0x68c8ca7a3433d60D327cDEB5b5D3fc2bB93da981","address_whitelist":"","is_private":false,"whitelisting_contract":"","whitelist_addresses":[],"is_valid":true,"is_deleted":false,"is_active":1,"status":"Active","validators_count":312,"network":"hoodi","version":"v4","block":4224283,"location":"","setup_provider":"","eth1_node_client":"","eth2_node_client":"","mev_relays":"","description":"","website_url":"","twitter_url":"","linkedin_url":"","dkg_address":"","logo":"","type":"operator","name":"Operator 8","ssv_client":"","performance":{"24h":99.981,"30d":99.986},"created_at":"2026-12-11T10:33:12Z","updated_at":"2026-12-16T12:24:36Z","effective_balance":14315,"migrated":true}]}}`,
  mainnet: String.raw`{"type":"cluster","cluster":{"id":1385,"network":"mainnet","version":"v4","validatorCount":1,"networkFeeIndex":"44304456","ownerAddress":"0x3187a42658417a4d60866163A4534Ce00D40C0C8","name":"","index":"0","isLiquidated":false,"effectiveBalance":"32","clusterId":"0xe9a5b0fb62ec5a4a0b4614bf7a6313a65e3713d487657749c816123b07222fba","blockNumber":"24922043","balance":"0","ethBalance":"15687586287900000","active":true,"migrated":true,"runway":175,"currentBalance":"6792095278300000","createdAt":"2023-06-18T17:39:59Z","updatedAt":"2026-04-20T15:35:47Z","operators":[{"id":1,"id_str":"1","declared_fee":"0","previous_fee":"0","fee":"382640000000","eth_fee":"1778800000","public_key":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBeVpGNUR2M2UwSkEzT25TSGwyQmMKNGFxbmpUTWFrUXNZSkY5eE55M21CVTZSQld1d2xVd1dIelJGWUFvb0FlRER3NlYxL3hRQ0JFaWJwTGx1RVdLTgoxNmRpcU5EVmY5VEZndmZlM2NHc3pNcDZCUE04bWhBdkx0c01DcHlXeDZtTEczVm0zVVRNK3hRdUJwVFZsdHNNCkV6eUZEZzNWTlphOW9hZkswbkVYRHVidlBIbkJCdWhlUW5LZThoUkJnRUo0emIrV3dncjFrM3YyWmkwTEtWNUQKYWd3c2QxK25Lb1grVktjYmJFVFBEdGRPV1AvZlpXM3dBMGp3R1pSdkhwNS8xUjBmZy91N01BUk1KTkRWVFYxQwo0Vlh1eHJkbHZWQ2JiS1pnWUIzY1ROSEMzZkVldit0NFVEeFJuQzdUcUN0WFZSYnpZQ001WHVSeUFRa3BiYU0wCjlRSURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K","owner_address":"0x3187a42658417a4d60866163A4534Ce00D40C0C8","address_whitelist":"0x5e33db0b37622f7e6b2f0654aa7b985d854ea9cb","is_private":true,"whitelisting_contract":"","whitelist_addresses":["0x5E33db0b37622F7E6b2f0654aA7B985D854EA9Cb"],"is_valid":true,"is_deleted":false,"is_active":0,"status":"Inactive","validators_count":245,"network":"mainnet","version":"v4","block":26104187,"location":"United States of America","setup_provider":"AWS","eth1_node_client":"Geth","eth2_node_client":"Prysm","mev_relays":"","description":"","website_url":"","twitter_url":"","linkedin_url":"","dkg_address":"","logo":"https://media-v2.ssv.network/operator_1_v4_mainnet_ssvBlack.png","type":"operator","name":"SSV Labs","ssv_client":"","performance":{"24h":0,"30d":0},"created_at":"2023-06-18T16:41:59Z","updated_at":"2026-10-02T10:57:23Z","effective_balance":4576,"migrated":true},{"id":2,"id_str":"2","declared_fee":"0","previous_fee":"0","fee":"0","eth_fee":"0","public_key":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBNC9NR0pJeE1vQlZuVTd5NXJKazcKeWk1VXoyL1UzMm52a2FWL0N5YlFSRU9YRWxtc1ZFTHVVckFwZGFpOTJjU29iLy8xWm5GUUEvcjFPZlNZdjJoZwp1djl3RXUvS3BSeFR0RVg2alRhbEg3RklaRC9UZXdxL1FQZ3Noc1hMVFpuenZvazlaUkNQU0RQZG9VRElBcXFDCjhsL2NtMFFDcTBWbFZWSGNXbFNhREVubUliNFFIUTdsNkFONS9INEdOZDV3YzI3eHhNR2Q4bTRIMU54U1ozNTYKOWFHOXovWEdWUC9wTVA1b0ZLb1JqNjZpeWMwL0ZOR3k1UXNFRG9lMVRHTG42enlpYUxJTUw1Q0tscEp3SHFldwpsYmtiMWRwZGRBcnl2L0dCdEhsV3l6RXpEdmFNMmJ4bWRSbGp0SmJSdTJFYkR6d2RrdDIzcmt2aGF2Qk82RVFtCjd3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K","owner_address":"0x3187a42658417a4d60866163A4534Ce00D40C0C8","address_whitelist":"0x5e33db0b37622f7e6b2f0654aa7b985d854ea9cb","is_private":true,"whitelisting_contract":"","whitelist_addresses":["0x5E33db0b37622F7E6b2f0654aA7B985D854EA9Cb"],"is_valid":true,"is_deleted":false,"is_active":0,"status":"Inactive","validators_count":245,"network":"mainnet","version":"v4","block":26104187,"location":"United States of America","setup_provider":"AWS","eth1_node_client":"Geth","eth2_node_client":"Lighthouse","mev_relays":"","description":"","website_url":"","twitter_url":"","linkedin_url":"","dkg_address":"","logo":"https://media-v2.ssv.network/operator_2_v4_mainnet_ssvBlack.png","type":"operator","name":"SSV Labs 2","ssv_client":"","performance":{"24h":0,"30d":0},"created_at":"2023-06-18T16:44:11Z","updated_at":"2026-10-02T10:57:23Z","effective_balance":4576,"migrated":true},{"id":3,"id_str":"3","declared_fee":"0","previous_fee":"0","fee":"0","eth_fee":"0","public_key":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBb0ltaWhneStMUTEreWpZU01EaTEKU0R2YlRVcUs3MjAwMk1IQis1QUhpbzMveFFZY0lKNXAwUUNWNk5WZE5VREVTSnRBcjl2VU1iMSt5a0RESXQybwppVkFUTDBKVGlkVVRzdThRTjdnM3NZd0Z2eVcyTHo2b01GKzIrbDV6bVV5SWxsaTFiUXd0NUFUQ0JzK2tzRUlUCjZ5RnlUc2FCQlRUYVZkaC81NTJGaTdaUVhkcUV4eXdmYlJZb1J2TE9wTnF5YU84V1JCZ0h1WGxxcmwwZTl4eGwKUWpmQTd1MU1hSVY5RlVmL0JJVVpoRWdsVDRYc3ZYbmt6Y1h6RTU2RVNZNnlxeDA4NjMwRDRqenpPT0NsdlVHYwplUTB2NHFscDlOeFZFcFhqelpDajZna2ZaZlpkV25wSFd5VUgwZHZ4TkVGUjNZSWF3eG00bUwxU3ViTGpSZTR1CndRSURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K","owner_address":"0x3187a42658417a4d60866163A4534Ce00D40C0C8","address_whitelist":"0x5e33db0b37622f7e6b2f0654aa7b985d854ea9cb","is_private":true,"whitelisting_contract":"","whitelist_addresses":["0x5E33db0b37622F7E6b2f0654aA7B985D854EA9Cb"],"is_valid":true,"is_deleted":false,"is_active":0,"status":"Inactive","validators_count":245,"network":"mainnet","version":"v4","block":26104187,"location":"","setup_provider":"","eth1_node_client":"","eth2_node_client":"","mev_relays":"","description":"","website_url":"","twitter_url":"","linkedin_url":"","dkg_address":"","logo":"https://media-v2.ssv.network/operator_3_v4_mainnet_logo.png","type":"operator","name":"SSV Labs 3","ssv_client":"","performance":{"24h":0,"30d":0},"created_at":"2023-06-18T16:45:47Z","updated_at":"2026-10-02T10:57:23Z","effective_balance":4576,"migrated":true},{"id":4,"id_str":"4","declared_fee":"0","previous_fee":"0","fee":"0","eth_fee":"0","public_key":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBdk5DUVlLMmNPay96RjU0Uk1HSkUKYmR4bXRqS21UT3BvTEw5Qk0wbDNPNFBpbFFFbnN5MW5nZVdHVXZBWnpISXlxR2o0K0tlamJzZGxnbG1YaTg0awp1bGtNVHQwSDVWbzdZQUZTbGNrczdsRnZyQVRvdmM3byt0Rkl6MWlodS9zWDVyMlBuR2N2dXhWUHc5aW1CMjExCkZYUU1NZmhha0tkL2dOektrWmNFYjRtUG5ROWQwNFJuZXVCSktFaGtSbUNNTDVhNUpYY2Z2cDNCdHRQU3VYZkQKUVFmU2JjaVl5VVp6NUtFVHdUZnBLS1BpYjlvZG8rQWhLbFBEUlFWWGZNbHdBa1RGUTh1NXMvZWFFYzJ0UUxkVApWQVdSV20ySmwyR1BtOUdNZDdtOWRRS1dDUWVTeTJPTU5RTUpQNWV4RmlJTGFZTjIyTnpmTHA2amlZdkxKR25DCk1RSURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K","owner_address":"0x3187a42658417a4d60866163A4534Ce00D40C0C8","address_whitelist":"0x5e33db0b37622f7e6b2f0654aa7b985d854ea9cb","is_private":true,"whitelisting_contract":"","whitelist_addresses":["0x5E33db0b37622F7E6b2f0654aA7B985D854EA9Cb"],"is_valid":true,"is_deleted":false,"is_active":0,"status":"Inactive","validators_count":245,"network":"mainnet","version":"v4","block":26104187,"location":"","setup_provider":"","eth1_node_client":"","eth2_node_client":"","mev_relays":"","description":"","website_url":"","twitter_url":"","linkedin_url":"","dkg_address":"","logo":"https://media-v2.ssv.network/operator_4_v4_mainnet_ssvBlack.png","type":"operator","name":"SSV Labs 4","ssv_client":"","performance":{"24h":0,"30d":0},"created_at":"2023-06-18T16:46:35Z","updated_at":"2026-10-02T10:57:23Z","effective_balance":4576,"migrated":true}]}}`,
  stage: String.raw`{"type":"cluster","cluster":{"id":10,"network":"hoodi","version":"v4","validatorCount":1352,"networkFeeIndex":"61501588","ownerAddress":"0x693e99e1345896830fE3a4b701e7680858B9EbF5","name":"","index":"23541000","isLiquidated":false,"effectiveBalance":"43264","clusterId":"0x92757514cb8a857c930b4f7400b773187cbc04f8db39ab0bdb97704bfc5371d1","blockNumber":"4187660","balance":"0","ethBalance":"18629735077972000000","active":true,"migrated":true,"runway":169,"currentBalance":"17996979147328800000","createdAt":"2026-12-10T21:42:24Z","updatedAt":"2026-12-10T22:05:48Z","operators":[{"id":1,"id_str":"1","declared_fee":"0","previous_fee":"0","fee":"0","eth_fee":"1770000000","public_key":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBbmc2UEhTZ1JOTmRhYzVGWlppeG0KK2pKMFFoOVI0aUtVWUQ0SERSZEo0VEVTM1pubVYrbmJxbVZveTN4djZ3b2VGUjJ2Z1hWQ1NkT1hGSitCaE9NYgp0S2pnQk5lMHo1a1RMYUJoZkRVSFdrU29xZmhzd1NiYmhkU2tDQU1aa1hJK3Q1Y0NXRVIrb0hXYXJJcS9jVGo3CjUvNGp3bytjMUhuUFNDcldtRmp4VzZmVW56Wm9rRUV2NS9MM0hMZUdtSllXNHNET08rajRyZjkxd3NLL0dHRjUKUklNV3hrby9BeXhqcUNKOHJlekYydHZab0VNbjVsQkl0b0FKVlFqdmg0M1FJWWFuMGJXTDV2ZjFiS2s2MEFhZQpIckF5ME5CcGNLUHJjd0FyMk9OWTAwcE1iZGMxRTVyYW45QlZYTFVwN0RINktucWdPMjZZMkFTTjFrZFF4N2dSCkt3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K","owner_address":"0x084Da841A801FeE4030c139a6E288aa56302046E","address_whitelist":"","is_private":false,"whitelisting_contract":"","whitelist_addresses":[],"is_valid":true,"is_deleted":false,"is_active":1,"status":"Active","validators_count":2157,"network":"hoodi","version":"v4","block":4217876,"location":"","setup_provider":"","eth1_node_client":"","eth2_node_client":"","mev_relays":"","description":"","website_url":"","twitter_url":"","linkedin_url":"","dkg_address":"","logo":"","type":"operator","name":"Operator 1","ssv_client":"","performance":{"24h":99.894,"30d":99.392},"created_at":"2026-12-10T20:49:48Z","updated_at":"2026-12-15T12:31:12Z","effective_balance":69032,"migrated":true},{"id":2,"id_str":"2","declared_fee":"0","previous_fee":"0","fee":"0","eth_fee":"1770000000","public_key":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBNE5id1ZxSDRkTDIvY1ZTZTlXRjcKR1hDa2F6UU1uSWhpMVpUZENqTlNzRTIyUUxmU2dVWmVZRDlYZXUzbzllN2V0WW9TaWMyQnJWL2NmUWF4TUJyTQptOHJtekdYcHNsRzdGbU1kVE1CQXdyejIzei84NGZYVWZ3ZTVKcGhhdnNzWklQKzJ1QXlCLzIxODRQM2hiN3hRCnlYcGZPbVliN1NNU29udUhJUUhmOW9SWXlPTG1WRHhoeHIxQ3RHTzE2RWhJdHhWQzV5Q0x0YlcrNC9RcVRhTk8KMkRweThNVWhNTzJNUXRseTdXZ0M5RCtzVmNsRkphWURFZWwvTkFZY2w2cmhubFZ3dnN0QUc0REdKU0hjRC8rdApNR2Y0amlrNGVRR0VHc3hyblQxc0lwWGNzaTg5eG9vNEhkbUN2RUtlbTJPUnRyN2lZNWpNa0RSeW9YM3dEL1dFCnd3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K","owner_address":"0x084Da841A801FeE4030c139a6E288aa56302046E","address_whitelist":"","is_private":false,"whitelisting_contract":"","whitelist_addresses":[],"is_valid":true,"is_deleted":false,"is_active":1,"status":"Active","validators_count":2456,"network":"hoodi","version":"v4","block":4217876,"location":"","setup_provider":"","eth1_node_client":"","eth2_node_client":"","mev_relays":"","description":"","website_url":"","twitter_url":"","linkedin_url":"","dkg_address":"","logo":"","type":"operator","name":"Operator 2","ssv_client":"","performance":{"24h":99.957,"30d":39.153},"created_at":"2026-12-10T20:53:12Z","updated_at":"2026-12-15T12:31:12Z","effective_balance":78592,"migrated":true},{"id":3,"id_str":"3","declared_fee":"0","previous_fee":"0","fee":"0","eth_fee":"1770000000","public_key":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBdHNqNGpqK1BseEg0YmtPbDVITjkKL2dDV1U3SThTT2tmaHh6Q1FpV1ZrRVlxZlhtSS9kUFU3V3VRWXZMSGRiMGVEaHM5SHdkejZTK2IrNitnemVZNwptTEN0RElEYXNBeUVicFdOZ2F0L0tYRy94aExjREJ3Y1l0bTRGQ2d5a2tBRmNhM2lTNTVPQ05MdWJRT2hVVUtiCnA5ekFITS9sUlJNRXkwSjJDMW1VOFZNSDNyb0UzQ2JObUVBdlRIek5TblJBNkEwYVYyZFRQQmNhY09NVkJJdloKam43SWVRRzBZZHFuL1FLZ3NISU1BZW1FdnN1QVdXSk1ibTY1amExTDJFSDRkUUhOOHJkYjJPQ3pWMnJUU2NpdApqeGl6amlPc0EzQ05OSWdpYVRBd09KYkphejF1ejRISTFQb2w5Vks2SzlqMzdWNDJ0d3A4SkhEdmtiUCtyaTZPCmZ3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K","owner_address":"0x084Da841A801FeE4030c139a6E288aa56302046E","address_whitelist":"","is_private":false,"whitelisting_contract":"","whitelist_addresses":[],"is_valid":true,"is_deleted":false,"is_active":1,"status":"Active","validators_count":1837,"network":"hoodi","version":"v4","block":4217876,"location":"","setup_provider":"","eth1_node_client":"","eth2_node_client":"","mev_relays":"","description":"","website_url":"","twitter_url":"","linkedin_url":"","dkg_address":"","logo":"","type":"operator","name":"Operator 3","ssv_client":"","performance":{"24h":99.957,"30d":99.899},"created_at":"2026-12-10T20:53:12Z","updated_at":"2026-12-15T12:31:12Z","effective_balance":58795,"migrated":true},{"id":4,"id_str":"4","declared_fee":"0","previous_fee":"0","fee":"0","eth_fee":"1770000000","public_key":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBbzNkV3FUOXVka1JvSGNxYnNPSmcKbmpvbGZQU29EQUxBcW03aFVlUURWZHVuV2NyQ3ovMkdrSDQyRzV3aE5NczlMSHRrN0tNT1RwaHBtVWp5TXNPWgpmNXlHYXBtWFY3cTZYdlF1YmNMRzNJN1R0Rk9CK3FjNVd1NXBVd0UwU1YyWTdNQWx1SlNRSW5Yb21IOUUrU0l5Cmk5MHdiV0czbERONjAvM2RKcStwd3R0eFNLRDNZTmlSWmpZcEpVcHZDVUhvNmtHdjFlTjFmS1lCcndWcC9rbkgKZktaUGdLd0I0c2ptaCtLWTdXb2V5Q0lJbmtKL08rbkFMajB4T0FzQUUraFNZWUdnTjhtaGo0S29aVlBjVDBvWgovNG9oaFdXQkNMRytWOTRkTUxuYnpsUFhXYlUxZ0lyTGE2cmZUV2NkaEtHajh2azgwUnZaNUM3dHYzcXM5a0RrCjVRSURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K","owner_address":"0x084Da841A801FeE4030c139a6E288aa56302046E","address_whitelist":"","is_private":false,"whitelisting_contract":"","whitelist_addresses":[],"is_valid":true,"is_deleted":false,"is_active":1,"status":"Active","validators_count":2139,"network":"hoodi","version":"v4","block":4217876,"location":"","setup_provider":"","eth1_node_client":"","eth2_node_client":"","mev_relays":"","description":"","website_url":"","twitter_url":"","linkedin_url":"","dkg_address":"","logo":"","type":"operator","name":"Operator 4","ssv_client":"","performance":{"24h":99.963,"30d":99.61},"created_at":"2026-12-10T20:53:12Z","updated_at":"2026-12-15T12:31:12Z","effective_balance":68459,"migrated":true}]}}`,
  unknown: String.raw`{"type":"cluster","cluster":null}`,
};

describe("the cluster read against the replies the deployment APIs give", () => {
  beforeAll(loadAll, 120_000);

  const read = (body: string) =>
    sub.readSubmissionCluster(contextFor("hoodi"), "0x00", {
      fetch: (async () =>
        new Response(body, { status: 200 })) as unknown as typeof fetch,
    });

  it("takes an existing cluster's record with its operators' records", async () => {
    for (const body of [
      RECORDED_CLUSTER.hoodi,
      RECORDED_CLUSTER.mainnet,
      RECORDED_CLUSTER.stage,
    ]) {
      const result = await read(body);
      expect(result).toEqual({ ok: true, cluster: JSON.parse(body).cluster });
    }
  });

  it("reads a cluster hash no owner has as no cluster yet", async () => {
    expect(await read(RECORDED_CLUSTER.unknown)).toEqual({
      ok: true,
      cluster: null,
    });
  });
});

// ===========================================================================

describe("a registration mined in this page session: the account's nonce is past its validators, whatever the API reads", () => {
  beforeAll(loadAll, 120_000);

  const receipt = (hash: string): SentReceipt => ({
    transactionHash: hash,
    status: "success",
    blockNumber: 1234n,
    blockHash: `0x${sha("block")}`,
  });
  /** A page session with the final check wired to it, as the page wires it. */
  const page = () => {
    const session = ses.createSubmissionSession();
    const sends: {
      resolve: (r: SentReceipt) => void;
      onHash: (h: string) => void;
    }[] = [];
    let after: SessionExports.AfterMinedResult = {
      indexed: false,
      reorg: false,
    };
    const click = async (c: ImportCase, apiNonce: number, world?: World) => {
      const w = world ?? worldFor(c.deployment, c.intent, c.bytes, apiNonce);
      const submitter = ses.createSubmitter({
        session,
        check: (intent) =>
          sub.runFinalCheck(intent, {
            ...ioFor(w),
            minedNonce: (context) =>
              ses.minedNonceFloor(
                session.get(),
                sub.registrationAccountKey(context),
              ),
          }),
        send: (_, onHash) =>
          new Promise<SentReceipt>((resolve) =>
            sends.push({ resolve, onHash }),
          ),
        afterMined: async () => after,
        readReceipt: async () => null,
      });
      const scope = sub.submissionScope(w.wallet.chainId, w.wallet.address);
      const result = await submitter.click(c.intent, scope);
      return {
        result,
        attempt: ses.latestAttempt(session.get(), scope)!,
      };
    };
    /** The wallet's request of the latest click is mined. */
    const mine = async (label: string) => {
      const hash = `0x${sha(label)}`;
      const sent = sends[sends.length - 1];
      sent.onHash(hash);
      sent.resolve(receipt(hash));
      await tick();
      await tick();
    };
    return {
      session,
      sends,
      click,
      mine,
      setAfter: (a: SessionExports.AfterMinedResult) => (after = a),
    };
  };
  const floorOf = (
    session: SessionExports.SubmissionSession,
    context: RegistrationContext,
  ) => ses.minedNonceFloor(session.get(), sub.registrationAccountKey(context));

  it("the decision refuses a read below the mined nonce as behind, also when it equals the shares' nonce", async () => {
    const c = await importCase("hoodi", 4, 2, 50);
    const decideWith = async (apiNonce: number, minedNonce: number | null) => {
      const world = worldFor(c.deployment, c.intent, c.bytes, apiNonce);
      return sub.decideSubmission(c.intent, {
        ...(await freshFor(world, c.intent)),
        minedNonce,
      });
    };
    expect(await decideWith(50, 52)).toEqual({
      ok: false,
      reason: "nonce-behind",
      nonce: { shares: 50, account: 50, mined: 52 },
    });
    expect(refusal(await decideWith(51, 52))).toBe("nonce-behind");
    expect(refusal(await decideWith(49, 52))).toBe("nonce-behind");
    // the API has caught up: the shares' own nonce decides again
    expect(refusal(await decideWith(52, 52))).toBe("nonce-advanced");
    expect(refusal(await decideWith(53, 52))).toBe("nonce-advanced");
    // nothing mined, or nothing the read is below
    for (const mined of [null, 0, 49, 50]) {
      const sent = await decideWith(50, mined);
      expect(sent).toMatchObject({
        ok: true,
        account: { key: sub.registrationAccountKey(c.context), nonce: 50 },
      });
    }
  });

  it("says that a mined registration is not shown yet, and to try again", () => {
    const text = sub.submissionRefusalText("nonce-behind", {
      shares: 50,
      account: 50,
      mined: 52,
    });
    expect(text).toMatch(/was mined/);
    expect(text).toMatch(/read as 50/);
    expect(text).toMatch(/at least 52/);
    expect(text).toMatch(/Nothing was sent.*again/);
  });

  it("a second registration gets no wallet request while the API still reads the nonce the mined one used", async () => {
    const first = await importCase("hoodi", 4, 2, 50);
    // other validators, whose shares were made for the nonce the API still reads
    const second = await importCase("hoodi", 4, 1, 50);
    const p = page();
    expect(floorOf(p.session, first.context)).toBeNull();
    expect((await p.click(first, 50)).result).toEqual({ sent: true });
    // sent and not mined yet: nothing is known about the nonce
    expect(floorOf(p.session, first.context)).toBeNull();
    await p.mine("first");
    expect(
      ses.latestAttempt(p.session.get(), "560048|" + OWNER_A.toLowerCase()),
    ).toMatchObject({ phase: "mined", validators: 2 });
    expect(floorOf(p.session, first.context)).toBe(52);

    // the indexer is late: the API still reads 50, then 51
    for (const apiNonce of [50, 51]) {
      const { result, attempt } = await p.click(second, apiNonce);
      expect(result).toEqual({ sent: false, reason: "nonce-behind" });
      expect(attempt).toMatchObject({
        phase: "refused",
        refusal: "nonce-behind",
        refusalNonce: { shares: 50, account: apiNonce, mined: 52 },
      });
    }
    expect(p.sends).toHaveLength(1);

    // the API caught up: these shares are for a used nonce
    expect((await p.click(second, 52)).result).toEqual({
      sent: false,
      reason: "nonce-advanced",
    });
    expect(p.sends).toHaveLength(1);
    // and shares made for the current nonce are sent
    const third = await importCase("hoodi", 4, 1, 52);
    expect((await p.click(third, 52)).result).toEqual({ sent: true });
    expect(p.sends).toHaveLength(2);
    await p.mine("third");
    expect(floorOf(p.session, first.context)).toBe(53);
  });

  it("does not hold back another owner or another deployment", async () => {
    const first = await importCase("hoodi", 4, 2, 50);
    const p = page();
    await p.click(first, 50);
    await p.mine("first");
    expect(floorOf(p.session, first.context)).toBe(52);
    expect(floorOf(p.session, contextFor("hoodi-stage"))).toBeNull();
    expect(floorOf(p.session, { ...first.context, owner: OWNER_B })).toBeNull();
    // the same owner on the other deployment, whose API reads nonce 50
    const stage = await importCase("hoodi-stage", 4, 1, 50);
    expect((await p.click(stage, 50)).result).toEqual({ sent: true });
    expect(p.sends).toHaveLength(2);
  });

  describe("every account read sees it, and the highest nonce read before", () => {
    type MarkModule = typeof MarkExports;
    type AccountModule = typeof AccountExports;
    let marks: MarkModule;
    let account: AccountModule;
    beforeAll(async () => {
      marks = await import("@/lib/registration/account-mark");
      account = await import("@/lib/registration/context-account");
    });
    beforeEach(() => marks.resetAccountNonceMarks());
    afterEach(() => {
      marks.resetAccountNonceMarks();
      vi.useRealTimers();
    });

    /** The account read every page makes, answered with this nonce. */
    const apiRead = (context: RegistrationContext, nonce: number) =>
      account.readRegistrationAccount(context, {
        isCurrent: () => true,
        fetch: (async () =>
          new Response(
            JSON.stringify({
              type: "account",
              data: {
                ownerAddress: context.owner,
                network: context.apiNetwork,
                nonce,
              },
            }),
            { status: 200 },
          )) as typeof fetch,
      });
    /** A click whose account read is the pages' own, answered with this nonce. */
    const clickWith = async (c: ImportCase, apiNonce: number) => {
      const world = worldFor(c.deployment, c.intent, c.bytes, apiNonce);
      return sub.runFinalCheck(c.intent, {
        ...ioFor(world),
        readAccount: (context) => apiRead(context, apiNonce),
      });
    };

    it("a registration mined on the page session raises the mark the resign, reshare and offline command pages read against", async () => {
      const c = await importCase("hoodi", 4, 2, 50);
      // the page's own session, as the confirmation page uses it
      const session = ses.submissionSession;
      let mined!: (r: SentReceipt) => void;
      let hashed!: (h: string) => void;
      const submitter = ses.createSubmitter({
        session,
        check: (intent) =>
          sub.runFinalCheck(
            intent,
            ioFor(worldFor(c.deployment, c.intent, c.bytes, 50)),
          ),
        send: (_, onHash) =>
          new Promise<SentReceipt>((resolve) => {
            mined = resolve;
            hashed = onHash;
          }),
        afterMined: async () => ({ indexed: false, reorg: false }),
        readReceipt: async () => null,
      });
      const key = sub.registrationAccountKey(c.context);
      expect(
        await submitter.click(c.intent, "560048|" + OWNER_A.toLowerCase()),
      ).toEqual({ sent: true });
      // sent and not mined yet: nothing is known about the nonce
      expect(marks.accountNonceMark(key)).toBeNull();
      const hash = `0x${sha("marked")}`;
      hashed(hash);
      mined(receipt(hash));
      await tick();
      await tick();
      expect(ses.minedNonceFloor(session.get(), key)).toBe(52);
      expect(marks.accountNonceMark(key)).toBe(52);

      // the indexer is late: the API still reads 50, then 51
      for (const apiNonce of [50, 51]) {
        expect(await apiRead(c.context, apiNonce)).toEqual({
          ok: false,
          reason: "nonce-behind",
          nonce: apiNonce,
          highest: 52,
        });
      }
      // another owner and another deployment are not held back
      expect(await apiRead({ ...c.context, owner: OWNER_B }, 50)).toMatchObject(
        { ok: true, nonce: 50 },
      );
      expect(await apiRead(contextFor("hoodi-stage"), 50)).toMatchObject({
        ok: true,
        nonce: 50,
      });
      // the API caught up
      expect(await apiRead(c.context, 52)).toMatchObject({
        ok: true,
        nonce: 52,
      });

      // a mark lowered since is not raised again by the same registration
      // when the session changes for another reason
      marks.resetAccountNonceMarks();
      expect(
        session.begin({
          intentKey: "another",
          scope: "1|" + OWNER_B.toLowerCase(),
          validators: 1,
          mode: "legacy",
          operatorIds: [1, 2, 3, 4],
        }),
      ).not.toBeNull();
      expect(ses.minedNonceFloor(session.get(), key)).toBe(52);
      expect(marks.accountNonceMark(key)).toBeNull();
    });

    it("the final check refuses a read below a higher one read before, where a retry used to pass", async () => {
      const c = await importCase("hoodi", 4, 2, 50);
      // the account has moved on: these shares are for a used nonce
      expect(await clickWith(c, 51)).toEqual({
        ok: false,
        reason: "nonce-advanced",
        nonce: { shares: 50, account: 51 },
      });
      // a retry answered by data that is behind
      expect(await clickWith(c, 50)).toEqual({
        ok: false,
        reason: "nonce-behind",
        nonce: { shares: 50, account: 50, seen: 51 },
      });
      expect(await clickWith(c, 51)).toMatchObject({
        ok: false,
        reason: "nonce-advanced",
      });
    });

    it("the final check names the mined registration when the read is below it", async () => {
      const c = await importCase("hoodi", 4, 2, 50);
      marks.raiseAccountNonceMark(sub.registrationAccountKey(c.context), 52);
      const world = worldFor(c.deployment, c.intent, c.bytes, 50);
      const decision = await sub.runFinalCheck(c.intent, {
        ...ioFor(world),
        readAccount: (context) => apiRead(context, 50),
        minedNonce: () => 52,
      });
      expect(decision).toEqual({
        ok: false,
        reason: "nonce-behind",
        nonce: { shares: 50, account: 50, mined: 52 },
      });
    });

    it("says that the read is lower than an earlier one, and to try again", () => {
      const text = sub.submissionRefusalText("nonce-behind", {
        shares: 50,
        account: 50,
        seen: 51,
      });
      expect(text).toMatch(/read as 50/);
      expect(text).toMatch(/lower than the 51 read for it earlier/);
      expect(text).toMatch(/data is behind/);
      expect(text).toMatch(/Nothing was sent.*again/);
      expect(text).not.toMatch(/was mined/);
    });

    it("a wrong mark does not hold the account back for good: a lower nonce that stays the only answer for ten minutes is sent for", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(5_000_000);
      const c = await importCase("hoodi", 4, 2, 50);
      expect(await clickWith(c, 51)).toMatchObject({
        reason: "nonce-advanced",
      });
      expect(await clickWith(c, 50)).toMatchObject({ reason: "nonce-behind" });
      vi.setSystemTime(5_300_000);
      expect(await clickWith(c, 50)).toMatchObject({ reason: "nonce-behind" });
      vi.setSystemTime(5_600_000);
      expect(await clickWith(c, 50)).toMatchObject({
        ok: true,
        account: { nonce: 50 },
      });
    });
  });

  it("counts only a registration that was mined and not seen reorganized", async () => {
    const c = await importCase("hoodi", 4, 2, 50);
    // a refused click and a request still with the wallet
    const p = page();
    expect((await p.click(c, 51)).result.sent).toBe(false);
    await p.click(c, 50);
    expect(floorOf(p.session, c.context)).toBeNull();
    // mined, then seen reorganized
    await p.mine("c");
    expect(floorOf(p.session, c.context)).toBe(52);
    const id = ses.latestAttempt(
      p.session.get(),
      "560048|" + OWNER_A.toLowerCase(),
    )!.id;
    p.session.dispatch({ type: "reorg", id });
    expect(floorOf(p.session, c.context)).toBeNull();
    // a receipt whose block could not be verified
    const q = page();
    q.setAfter({ blockUnverified: true });
    await q.click(c, 50);
    await q.mine("c");
    expect(floorOf(q.session, c.context)).toBeNull();
  });
});
