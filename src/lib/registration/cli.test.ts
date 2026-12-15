/**
 * Offline key share commands: the ssv-keys command and the DKG ceremony
 * command a cluster owner copies from the page, for the registration context
 * the shares will be sent in.
 *
 * Expected values come from outside the code under test:
 * - the reviewed deployment addresses and the build configuration in the
 *   deployment workflow, read from the file,
 * - the node's fork schedule: shares carry one proof of possession per
 *   operator from the start of Hoodi epoch 143616 (genesis 1742213400, 32
 *   slots of 12 seconds), registrations pause two epochs before it, and
 *   mainnet never changes,
 * - the Hoodi pre-releases of the tools: ssv-keys 3.0.0-hoodi.0 takes
 *   `--network=hoodi` or `--network=hoodi-stage` (written with "="), owner,
 *   owner nonce and operator IDs with their keys in the same order, from the
 *   release tagged v3.0.0-hoodi.0, with one executable per system
 *   (ssv-keys.exe, ssv-keys-mac, ssv-keys-lin); ssv-dkg 4.0.0-hoodi.0 runs
 *   from the image tag v4.0.0-hoodi.0, takes `--network hoodi` or
 *   `--network hoodi-stage`, makes 1 to 100 validators per ceremony, and
 *   every operator of the ceremony must run exactly that version,
 * - the commands the page shows today, written out below from its templates
 *   (mainnet and Hoodi before the fork keep them).
 *
 * The transition table of the command page below is written from the rules,
 * separately from the code, and the seeded traces compare the two after every
 * step.
 *
 * Tests named "legacy: ..." use only functions that exist before the proof
 * commands, so the same file also measures the base revision. The command
 * module is imported dynamically for that reason.
 */
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { getAddress, type Address } from "viem";

// Type-only: erased at runtime, the modules are loaded in the suites below.
import type * as ContextExports from "./context";
import type * as SessionExports from "./context-session";
import type * as AccountExports from "./context-account";
import type * as KeysharesExports from "@/lib/utils/keyshares";
import type * as LinksExports from "@/config/links";
import type { Operator } from "@/types/api";

type ContextModule = typeof ContextExports;
type SessionModule = typeof SessionExports;
type KeysharesModule = typeof KeysharesExports;
type OsName = "windows" | "mac" | "linux";

// The command module reads the operating system once, when it is loaded,
// and its imports reach browser-only modules; both are replaced here.
const host = vi.hoisted(() => ({ os: "mac" as "windows" | "mac" | "linux" }));
vi.mock("@/lib/utils/os", () => ({
  get OSName() {
    return { windows: "Windows", mac: "macOS", linux: "Linux" }[host.os];
  },
  get isWindows() {
    return host.os === "windows";
  },
  get isMac() {
    return host.os === "mac";
  },
  get isLinux() {
    return host.os === "linux";
  },
  getOSName: () => host.os,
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

const HOODI_CHAIN_ID = 560048;
const PROD_REGISTRY = "0x80b1D93D1b27d0C2f6Bf11F8A29337537De575d2";
const STAGE_REGISTRY = "0xA1563c18f5d95E82c5BA0512416722EA8243Ae27";

const HOODI_GENESIS = 1742213400;
const SECONDS_PER_EPOCH = 32 * 12;
const ACTIVATION = HOODI_GENESIS + 143616 * SECONDS_PER_EPOCH;
const HOLD_START = ACTIVATION - 2 * SECONDS_PER_EPOCH;

const SSV_KEYS_RELEASES = "https://github.com/ssvlabs/ssv-keys/releases";
const SSV_KEYS_POP_RELEASE =
  "https://github.com/ssvlabs/ssv-keys/releases/tag/v3.0.0-hoodi.0";
const DKG_POP_IMAGE = "ssvlabs/ssv-dkg:v4.0.0-hoodi.0";
const DKG_POP_VERSION = "4.0.0-hoodi.0";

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
const SYSTEMS: OsName[] = ["windows", "mac", "linux"];

const OWNER_A = getAddress("0x1111111111111111111111111111111111111111");
const OWNER_B = getAddress("0x2222222222222222222222222222222222222222");
const WITHDRAWAL = getAddress("0x4444444444444444444444444444444444444444");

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

const CLOCKS = {
  legacy: { head: HOLD_START - 400, finalized: HOLD_START - 1200 },
  hold: { head: HOLD_START + 10, finalized: HOLD_START - 800 },
  pop: { head: ACTIVATION + 900, finalized: ACTIVATION },
} as const;
type ClockName = keyof typeof CLOCKS;

const observation = (headTimestamp: number, finalizedTimestamp: number) => ({
  chainId: HOODI_CHAIN_ID,
  headNumber: BigInt(headTimestamp - HOODI_GENESIS) / 12n,
  headTimestamp,
  finalizedNumber: BigInt(finalizedTimestamp - HOODI_GENESIS) / 12n,
  finalizedTimestamp,
});

/** IDs ascending with gaps; tests hand them over in other orders. */
const OPERATOR_IDS = [11, 25, 37, 42, 58, 63, 71, 86, 94, 103, 117, 129, 136];

/** Disposable RSA keys in the registered form (PKIX under "RSA PUBLIC KEY"). */
const operatorKey = () => {
  const { publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  const body = publicKey
    .toString("base64")
    .replace(/(.{64})/g, "$1\n")
    .trim();
  const pem = `-----BEGIN RSA PUBLIC KEY-----\n${body}\n-----END RSA PUBLIC KEY-----\n`;
  return Buffer.from(pem).toString("base64");
};

let OPERATORS: Operator[] = [];
const keyOf = new Map<number, string>();

const operator = (id: number): Operator =>
  ({
    id,
    id_str: String(id),
    name: `Operator ${id}`,
    public_key: keyOf.get(id)!,
    dkg_address: `https://dkg-${id}.example:3030`,
    owner_address: "0x3333333333333333333333333333333333333333",
    version: "v4",
  }) as unknown as Operator;

/** Deterministic PRNG (mulberry32), so failures name a reproducible seed. */
const prng = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};
const shuffle = <T>(items: readonly T[], random: () => number): T[] => {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
};
const SEED = 560048;

const operatorsFor = (count: number, order: "sorted" | "reversed" | number) => {
  const ids = OPERATOR_IDS.slice(0, count);
  const list = ids.map(operator);
  if (order === "sorted") return list;
  if (order === "reversed") return [...list].reverse();
  return shuffle(list, prng(order));
};

// ----- the commands, written out from the tools' rules -----------------------

const sortedPairs = (operators: Operator[]) =>
  [...operators].sort((a, b) => a.id - b.id);

/** The command the page shows today (and keeps on mainnet and before the fork). */
const legacySsvKeys = (
  os: OsName,
  operators: Operator[],
  owner: string,
  nonce: number,
) => {
  const sorted = sortedPairs(operators);
  const exe = os === "windows" ? "ssv-keys.exe" : "./ssv-keys-mac";
  return `${exe} --operator-keys=${sorted.map((o) => o.public_key).join(",")} --operator-ids=${sorted.map((o) => o.id).join(",")} --owner-address=${owner} --owner-nonce=${nonce}`;
};

/** The Hoodi pre-release command: one executable per system and the network. */
const popSsvKeys = (
  os: OsName,
  network: "hoodi" | "hoodi-stage",
  operators: Operator[],
  owner: string,
  nonce: number,
) => {
  const sorted = sortedPairs(operators);
  const exe = {
    windows: "ssv-keys.exe",
    mac: "./ssv-keys-mac",
    linux: "./ssv-keys-lin",
  }[os];
  return `${exe} --network=${network} --operator-keys=${sorted.map((o) => o.public_key).join(",")} --operator-ids=${sorted.map((o) => o.id).join(",")} --owner-address=${owner} --owner-nonce=${nonce}`;
};

const operatorsInfo = (os: OsName, operators: Operator[]) => {
  const json = JSON.stringify(
    sortedPairs(operators).map(({ id, public_key, dkg_address }) => ({
      id,
      public_key,
      ip: dkg_address,
    })),
  );
  return os === "windows" ? `"${json.replace(/"/g, '\\"')}"` : `'${json}'`;
};

/** The ceremony command the page shows today, new and outdated client. */
const legacyDkg = (
  os: OsName,
  version: "3.1.1" | "2.1.0",
  chain: "mainnet" | "hoodi",
  operators: Operator[],
  owner: string,
  nonce: number,
  validators: number,
) => {
  const dir = os === "windows" ? "%cd%" : "$(pwd)";
  const ids = sortedPairs(operators)
    .map((o) => o.id)
    .join(",");
  const mount = version === "3.1.1" ? "/ssv-dkg/data" : "/data";
  const tail =
    version === "3.1.1"
      ? "--logFilePath ./data/debug.log --outputPath ./data --tlsInsecure"
      : "--logFilePath /data/debug.log --outputPath /data";
  return `docker pull ssvlabs/ssv-dkg:v${version} && docker run --rm -v ${dir}:${mount} -it "ssvlabs/ssv-dkg:v${version}" init --owner ${owner} --nonce ${nonce} --withdrawAddress ${WITHDRAWAL} --operatorIDs ${ids} --operatorsInfo ${operatorsInfo(os, operators)} --network ${chain} --validators ${validators} ${tail}`;
};

const popDkg = (
  os: OsName,
  network: "hoodi" | "hoodi-stage",
  operators: Operator[],
  owner: string,
  nonce: number,
  validators: number,
) => {
  const dir = os === "windows" ? "%cd%" : "$(pwd)";
  const ids = sortedPairs(operators)
    .map((o) => o.id)
    .join(",");
  return `docker pull ${DKG_POP_IMAGE} && docker run --rm -v ${dir}:/ssv-dkg/data -it "${DKG_POP_IMAGE}" init --owner ${owner} --nonce ${nonce} --withdrawAddress ${WITHDRAWAL} --operatorIDs ${ids} --operatorsInfo ${operatorsInfo(os, operators)} --network ${network} --validators ${validators} --logFilePath ./data/debug.log --outputPath ./data --tlsInsecure`;
};

// ----- reading a command the way the tools read it ----------------------------

/**
 * The prefilled arguments as ssv-keys reads them: each `--name=value`, the
 * value being everything after the first "=", one occurrence per name.
 */
const readSsvKeysArgs = (command: string) => {
  const [exe, ...args] = command.split(" ");
  const values: Record<string, string> = {};
  for (const arg of args) {
    const at = arg.indexOf("=");
    if (!arg.startsWith("--") || at === -1)
      throw new Error(`not --name=value: ${arg}`);
    const name = arg.slice(2, at);
    if (name in values) throw new Error(`repeated ${name}`);
    values[name] = arg.slice(at + 1);
  }
  const ids = values["operator-ids"].split(",").map(Number);
  const keys = values["operator-keys"].split(",");
  return {
    exe,
    values,
    pairs: ids.map((id, i) => ({ id, key: keys[i] })),
    keyCount: keys.length,
  };
};

/** POSIX shell words of a command line, for the macOS and Linux branch. */
const posixWords = (line: string) => {
  const words: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (line[i] === " ") i += 1;
    if (i >= line.length) break;
    let word = "";
    while (i < line.length && line[i] !== " ") {
      const c = line[i];
      if (c === "'") {
        const end = line.indexOf("'", i + 1);
        if (end === -1) throw new Error("unclosed single quote");
        word += line.slice(i + 1, end);
        i = end + 1;
      } else if (c === '"') {
        let j = i + 1;
        while (line[j] !== '"') {
          if (j >= line.length) throw new Error("unclosed double quote");
          if (line[j] === "\\" && ['"', "\\", "$", "`"].includes(line[j + 1]))
            j += 1;
          word += line[j];
          j += 1;
        }
        i = j + 1;
      } else if (c === "$" && line.startsWith("$(pwd)", i)) {
        word += "<cwd>";
        i += "$(pwd)".length;
      } else {
        word += c;
        i += 1;
      }
    }
    words.push(word);
  }
  return words;
};

/**
 * Windows command line words as the Microsoft C runtime splits them (the
 * docker client's own parser): `\"` is a quote inside a quoted word.
 */
const windowsWords = (line: string) => {
  const words: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (line[i] === " ") i += 1;
    if (i >= line.length) break;
    let word = "";
    let quoted = false;
    while (i < line.length && (quoted || line[i] !== " ")) {
      if (line[i] === "\\") {
        let n = 0;
        while (line[i] === "\\") {
          n += 1;
          i += 1;
        }
        if (line[i] === '"') {
          word += "\\".repeat(Math.floor(n / 2));
          if (n % 2 === 1) {
            word += '"';
            i += 1;
          }
        } else {
          word += "\\".repeat(n);
        }
      } else if (line[i] === '"') {
        quoted = !quoted;
        i += 1;
      } else if (line.startsWith("%cd%", i)) {
        word += "<cwd>";
        i += 4;
      } else {
        word += line[i];
        i += 1;
      }
    }
    words.push(word);
  }
  return words;
};

/** The parts of a ceremony command: the pulled and run image, the mount and init's options. */
const readDkgCommand = (os: OsName, command: string) => {
  const words = os === "windows" ? windowsWords(command) : posixWords(command);
  const and = words.indexOf("&&");
  const pull = words.slice(0, and);
  const run = words.slice(and + 1);
  const init = run.indexOf("init");
  const image = run[init - 1];
  const volume = run[run.indexOf("-v") + 1];
  const options: Record<string, string | true> = {};
  const rest = run.slice(init + 1);
  for (let i = 0; i < rest.length; i += 1) {
    const name = rest[i].replace(/^--/, "");
    if (rest[i + 1] === undefined || rest[i + 1].startsWith("--"))
      options[name] = true;
    else {
      options[name] = rest[i + 1];
      i += 1;
    }
  }
  return { pull, run, image, volume, options };
};

// ---------------------------------------------------------------------------
// Module loading
// ---------------------------------------------------------------------------

let ctx: ContextModule;
let session: SessionModule;
let keyshares: KeysharesModule;
let links: typeof LinksExports;

/** Loads the command module as it is loaded on `os`. */
const loadFor = async (os: OsName) => {
  vi.resetModules();
  host.os = os;
  ctx = await import("./context");
  session = await import("./context-session");
  keyshares = await import("@/lib/utils/keyshares");
  links = await import("@/config/links");
  return keyshares;
};

beforeAll(() => {
  for (const id of OPERATOR_IDS) keyOf.set(id, operatorKey());
  OPERATORS = OPERATOR_IDS.map(operator);
});

const contextFor = (
  entry: Entry,
  mode: ClockName,
  owner: Address = OWNER_A,
) => {
  const clock = CLOCKS[mode];
  const isMainnet = entry.networkId === 1;
  const result = ctx.createRegistrationContext({
    entry: entry as never,
    walletChainId: entry.networkId,
    owner,
    isConnected: true,
    observation: isMainnet
      ? undefined
      : observation(clock.head, clock.finalized),
    chainReadFailed: false,
    hostNow: clock.head + 5,
  });
  return result;
};
const okContext = (entry: Entry, mode: ClockName, owner: Address = OWNER_A) => {
  const result = contextFor(entry, mode, owner);
  if (!result.ok) throw new Error(`context blocked: ${result.reason}`);
  return result;
};

type AccountState = SessionExports.AccountState;
const ready = (
  result: ContextExports.ContextResult,
  nonce: unknown,
  exists = true,
): AccountState => ({
  status: "ready",
  contextKey: result.ok ? result.context.key : "none",
  nonce: nonce as number,
  exists,
});

const targetOf = (
  result: ContextExports.ContextResult,
  account: AccountState,
) => {
  const resolved = keyshares.resolveOfflineCommandTarget({ result, account });
  if (!resolved.ok) throw new Error(`no target: ${resolved.reason}`);
  return resolved.target;
};

const errorReason = (fn: () => unknown) => {
  try {
    fn();
    return "returned";
  } catch (error) {
    return (error as { reason?: string }).reason ?? `untyped: ${String(error)}`;
  }
};

// ---------------------------------------------------------------------------
// Today's commands, measured identically on the base revision
// ---------------------------------------------------------------------------

describe("today's offline commands", () => {
  it("legacy: the ssv-keys command names the executable of each system as today, with paired sorted operators", async () => {
    for (const os of SYSTEMS) {
      const k = await loadFor(os);
      for (const order of ["sorted", "reversed", SEED] as const) {
        const operators = operatorsFor(7, order);
        expect(
          k.generateSSVKeysCMD({ operators, nonce: 65536, account: OWNER_A }),
        ).toBe(legacySsvKeys(os, operators, OWNER_A, 65536));
      }
    }
  });

  it("legacy: the ceremony command for the new and the outdated client keeps today's syntax on mainnet and Hoodi", async () => {
    for (const os of SYSTEMS) {
      const k = await loadFor(os);
      for (const [chainId, chain] of [
        [1, "mainnet"],
        [HOODI_CHAIN_ID, "hoodi"],
      ] as const) {
        for (const [version, outdated] of [
          ["3.1.1", false],
          ["2.1.0", true],
        ] as const) {
          const operators = operatorsFor(4, "reversed");
          expect(
            k.generateSSVKeysDockerCMD({
              operators,
              nonce: 65537,
              account: OWNER_A,
              withdrawalAddress: WITHDRAWAL,
              chainId,
              version: outdated ? k.DKG_VERSIONS.OLD : k.DKG_VERSIONS.NEW,
              validatorsCount: 3,
              os,
            }),
          ).toBe(legacyDkg(os, version, chain, operators, OWNER_A, 65537, 3));
        }
      }
    }
  });

  it("legacy: the client versions and the download page stay as today", async () => {
    const k = await loadFor("mac");
    expect(k.DKG_VERSIONS.OLD).toBe("2.1.0");
    expect(k.DKG_VERSIONS.NEW).toBe("3.1.1");
    expect(k.DKG_VERSIONS.MIN_VERSION_FOR_ADDRESS).toBe("3.1.1");
    expect(links.links.SSV_KEYS_RELEASES_URL).toBe(SSV_KEYS_RELEASES);
  });
});

// ---------------------------------------------------------------------------
// Which command a context gets
// ---------------------------------------------------------------------------

describe("offline command target", () => {
  beforeAll(async () => {
    await loadFor("mac");
  });

  it("names the deployment's own network from the fork, and only with an account read for the same context", () => {
    for (const d of DEPLOYMENTS) {
      for (const nonce of NONCES) {
        const result = okContext(d.entry, "pop");
        const resolved = keyshares.resolveOfflineCommandTarget({
          result,
          account: ready(result, nonce),
        });
        expect(resolved).toEqual({
          ok: true,
          target: expect.objectContaining({
            kind: "pop",
            network: d.name,
            owner: OWNER_A,
            nonce,
            chainId: HOODI_CHAIN_ID,
            contextKey: result.ok ? result.context.key : "",
          }),
        });
      }
    }
  });

  it("keeps today's command before the hold on Hoodi and always on mainnet", () => {
    for (const entry of [PROD_HOODI, STAGE_HOODI, PROD_MAINNET]) {
      const result = okContext(entry, "legacy");
      const target = targetOf(result, ready(result, 65536));
      expect(target).toEqual(
        expect.objectContaining({
          kind: "legacy",
          network: null,
          owner: OWNER_A,
          nonce: 65536,
          chainId: entry.networkId,
        }),
      );
    }
  });

  it("gives no command during the hold", () => {
    for (const d of DEPLOYMENTS) {
      const result = okContext(d.entry, "hold");
      expect(
        keyshares.resolveOfflineCommandTarget({
          result,
          account: ready(result, 7),
        }),
      ).toEqual({ ok: false, reason: "hold" });
    }
  });

  it("gives no command without a context, passing on the reason", () => {
    const disconnected = ctx.createRegistrationContext({
      entry: PROD_HOODI as never,
      walletChainId: HOODI_CHAIN_ID,
      owner: undefined,
      isConnected: false,
      observation: undefined,
      chainReadFailed: false,
      hostNow: 0,
    });
    expect(disconnected.ok).toBe(false);
    expect(
      keyshares.resolveOfflineCommandTarget({
        result: disconnected,
        account: { status: "idle" },
      }),
    ).toEqual({ ok: false, reason: "disconnected" });
    const wrongChain = ctx.createRegistrationContext({
      entry: PROD_HOODI as never,
      walletChainId: 1,
      owner: OWNER_A,
      isConnected: true,
      observation: observation(CLOCKS.pop.head, CLOCKS.pop.finalized),
      chainReadFailed: false,
      hostNow: CLOCKS.pop.head,
    });
    expect(
      keyshares.resolveOfflineCommandTarget({
        result: wrongChain,
        account: { status: "idle" },
      }),
    ).toEqual({ ok: false, reason: "wrong-chain" });
  });

  it("treats an absent nonce as no command, never as zero", () => {
    for (const entry of [PROD_HOODI, STAGE_HOODI, PROD_MAINNET]) {
      for (const mode of ["pop", "legacy"] as const) {
        if (entry.networkId === 1 && mode === "pop") continue;
        const result = okContext(entry, mode);
        const key = result.ok ? result.context.key : "";
        for (const account of [
          { status: "idle" },
          { status: "loading", requestId: 1, contextKey: key },
          // a read made for another context
          {
            status: "ready",
            contextKey: `${key}|other`,
            nonce: 0,
            exists: false,
          },
        ] as AccountState[]) {
          expect(
            keyshares.resolveOfflineCommandTarget({ result, account }),
          ).toEqual({ ok: false, reason: "nonce-loading" });
        }
      }
    }
  });

  it("keeps an observed zero nonce, from an owner the deployment has no account for or one at zero", () => {
    for (const entry of [PROD_HOODI, STAGE_HOODI, PROD_MAINNET]) {
      const result = okContext(entry, entry.networkId === 1 ? "legacy" : "pop");
      for (const exists of [false, true]) {
        expect(targetOf(result, ready(result, 0, exists)).nonce).toBe(0);
      }
    }
  });

  it("gives no command when the account read failed, for every failure", () => {
    const result = okContext(PROD_HOODI, "pop");
    const key = result.ok ? result.context.key : "";
    for (const cause of [
      "unavailable",
      "malformed",
      "owner-mismatch",
      "network-mismatch",
      "invalid-nonce",
      "context-changed",
      "nonce-behind",
    ] as const) {
      expect(
        keyshares.resolveOfflineCommandTarget({
          result,
          account: { status: "failed", contextKey: key, reason: cause },
        }),
      ).toEqual({ ok: false, reason: "nonce-unavailable", cause });
    }
  });

  it("refuses a nonce that is not a whole number from 0 to the largest safe integer", () => {
    for (const entry of [PROD_HOODI, PROD_MAINNET]) {
      const result = okContext(entry, entry.networkId === 1 ? "legacy" : "pop");
      for (const nonce of UNSAFE_NONCES) {
        expect(
          keyshares.resolveOfflineCommandTarget({
            result,
            account: ready(result, nonce),
          }),
        ).toEqual({ ok: false, reason: "nonce-invalid" });
      }
    }
  });
});

// ---------------------------------------------------------------------------
// The ssv-keys command
// ---------------------------------------------------------------------------

describe("ssv-keys command", () => {
  it("gives the exact pre-release command for each deployment, system, operator count and nonce", async () => {
    for (const os of SYSTEMS) {
      const k = await loadFor(os);
      for (const d of DEPLOYMENTS) {
        for (const count of OPERATOR_COUNTS) {
          for (const nonce of NONCES) {
            const result = okContext(d.entry, "pop");
            const target = targetOf(result, ready(result, nonce));
            const operators = operatorsFor(count, SEED + count + nonce);
            const command = k.ssvKeysCommandFor(target, operators, os);
            expect(command).toBe(
              popSsvKeys(os, d.name, operators, OWNER_A, nonce),
            );
          }
        }
      }
    }
  });

  it("is read by the tool as the context's owner, full nonce, network and each ID with its own key", async () => {
    const k = await loadFor("mac");
    for (const d of DEPLOYMENTS) {
      for (const nonce of NONCES) {
        const result = okContext(d.entry, "pop", OWNER_B);
        const target = targetOf(result, ready(result, nonce));
        const operators = operatorsFor(13, "reversed");
        const read = readSsvKeysArgs(
          k.ssvKeysCommandFor(target, operators, "mac"),
        );
        expect(read.values.network).toBe(d.name);
        expect(read.values["owner-address"]).toBe(OWNER_B);
        expect(read.values["owner-nonce"]).toBe(String(nonce));
        expect(read.keyCount).toBe(13);
        expect(read.pairs.map((p) => p.id)).toEqual(OPERATOR_IDS);
        for (const p of read.pairs) expect(p.key).toBe(keyOf.get(p.id));
        expect(Object.keys(read.values).sort()).toEqual([
          "network",
          "operator-ids",
          "operator-keys",
          "owner-address",
          "owner-nonce",
        ]);
      }
    }
  });

  it("gives stage the stage network and production the production network, never the other", async () => {
    const k = await loadFor("linux");
    const prod = okContext(PROD_HOODI, "pop");
    const stage = okContext(STAGE_HOODI, "pop");
    const prodCommand = k.ssvKeysCommandFor(
      targetOf(prod, ready(prod, 7)),
      OPERATORS.slice(0, 4),
      "linux",
    );
    const stageCommand = k.ssvKeysCommandFor(
      targetOf(stage, ready(stage, 7)),
      OPERATORS.slice(0, 4),
      "linux",
    );
    expect(readSsvKeysArgs(prodCommand).values.network).toBe("hoodi");
    expect(readSsvKeysArgs(stageCommand).values.network).toBe("hoodi-stage");
  });

  it("keeps today's command for a legacy target, on each system", async () => {
    for (const os of SYSTEMS) {
      const k = await loadFor(os);
      for (const entry of [PROD_MAINNET, PROD_HOODI, STAGE_HOODI]) {
        const result = okContext(entry, "legacy");
        const target = targetOf(result, ready(result, 65535));
        const operators = operatorsFor(10, SEED);
        expect(k.ssvKeysCommandFor(target, operators, os)).toBe(
          legacySsvKeys(os, operators, OWNER_A, 65535),
        );
      }
    }
  });

  it("links the pre-release for a proof target and today's release page otherwise", async () => {
    const k = await loadFor("mac");
    for (const d of DEPLOYMENTS) {
      const pop = okContext(d.entry, "pop");
      expect(k.ssvKeysReleaseUrlFor(targetOf(pop, ready(pop, 1)))).toBe(
        SSV_KEYS_POP_RELEASE,
      );
      const legacy = okContext(d.entry, "legacy");
      expect(k.ssvKeysReleaseUrlFor(targetOf(legacy, ready(legacy, 1)))).toBe(
        SSV_KEYS_RELEASES,
      );
    }
    const mainnet = okContext(PROD_MAINNET, "legacy");
    expect(k.ssvKeysReleaseUrlFor(targetOf(mainnet, ready(mainnet, 1)))).toBe(
      SSV_KEYS_RELEASES,
    );
  });

  it("refuses operators the tool would pair wrongly or reject", async () => {
    const k = await loadFor("mac");
    const result = okContext(PROD_HOODI, "pop");
    const target = targetOf(result, ready(result, 7));
    const four = OPERATORS.slice(0, 4);
    const cases: [string, Operator[]][] = [
      ["operator-count", OPERATORS.slice(0, 5)],
      ["operator-count", OPERATORS.slice(0, 3)],
      ["operator-count", []],
      [
        "duplicate-operator",
        [four[0], four[1], four[2], { ...four[3], id: four[0].id }],
      ],
      [
        "operator-key",
        [four[0], four[1], four[2], { ...four[3], public_key: "" }],
      ],
      [
        "operator-key",
        [
          four[0],
          four[1],
          four[2],
          {
            ...four[3],
            public_key: `${four[3].public_key},${four[2].public_key}`,
          },
        ],
      ],
      [
        "operator-key",
        [
          four[0],
          four[1],
          four[2],
          { ...four[3], public_key: `${four[3].public_key} x` },
        ],
      ],
      [
        "operator-key",
        [
          four[0],
          four[1],
          four[2],
          { ...four[3], public_key: four[0].public_key },
        ],
      ],
      ["operator-id", [four[0], four[1], four[2], { ...four[3], id: 0 }]],
      ["operator-id", [four[0], four[1], four[2], { ...four[3], id: 1.5 }]],
    ];
    for (const [reason, operators] of cases) {
      expect(
        errorReason(() => k.ssvKeysCommandFor(target, operators, "mac")),
      ).toBe(reason);
    }
  });

  it("refuses a proof target with an unsafe nonce or an invalid owner", async () => {
    const k = await loadFor("mac");
    const result = okContext(PROD_HOODI, "pop");
    const target = targetOf(result, ready(result, 7));
    for (const nonce of UNSAFE_NONCES) {
      expect(
        errorReason(() =>
          k.ssvKeysCommandFor(
            { ...target, nonce: nonce as number },
            OPERATORS.slice(0, 4),
            "mac",
          ),
        ),
      ).toBe("nonce");
    }
    expect(
      errorReason(() =>
        k.ssvKeysCommandFor(
          { ...target, owner: "0x12" as Address },
          OPERATORS.slice(0, 4),
          "mac",
        ),
      ),
    ).toBe("owner");
  });
});

// ---------------------------------------------------------------------------
// The DKG ceremony command
// ---------------------------------------------------------------------------

describe("ceremony command", () => {
  it("gives the exact pre-release init command for each deployment, system, operator count and nonce", async () => {
    for (const os of SYSTEMS) {
      const k = await loadFor(os);
      for (const d of DEPLOYMENTS) {
        for (const count of OPERATOR_COUNTS) {
          for (const nonce of NONCES) {
            const result = okContext(d.entry, "pop");
            const target = targetOf(result, ready(result, nonce));
            const operators = operatorsFor(count, SEED - count - nonce);
            expect(
              k.dkgInitCommandFor(target, {
                operators,
                withdrawalAddress: WITHDRAWAL,
                validatorsCount: 2,
                os,
              }),
            ).toBe(popDkg(os, d.name, operators, OWNER_A, nonce, 2));
          }
        }
      }
    }
  });

  it("is read as the pinned image, the deployment's network, owner, full nonce, withdrawal address and sorted operator records on each system", async () => {
    for (const os of SYSTEMS) {
      const k = await loadFor(os);
      for (const d of DEPLOYMENTS) {
        const result = okContext(d.entry, "pop", OWNER_B);
        const target = targetOf(result, ready(result, 65536));
        const operators = operatorsFor(13, SEED);
        const read = readDkgCommand(
          os,
          k.dkgInitCommandFor(target, {
            operators,
            withdrawalAddress: WITHDRAWAL,
            validatorsCount: 9,
            os,
          }),
        );
        expect(read.pull).toEqual(["docker", "pull", DKG_POP_IMAGE]);
        expect(read.image).toBe(DKG_POP_IMAGE);
        expect(read.volume).toBe("<cwd>:/ssv-dkg/data");
        expect(read.options).toEqual({
          owner: OWNER_B,
          nonce: "65536",
          withdrawAddress: WITHDRAWAL,
          operatorIDs: OPERATOR_IDS.join(","),
          operatorsInfo: JSON.stringify(
            OPERATOR_IDS.map((id) => ({
              id,
              public_key: keyOf.get(id),
              ip: `https://dkg-${id}.example:3030`,
            })),
          ),
          network: d.name,
          validators: "9",
          logFilePath: "./data/debug.log",
          outputPath: "./data",
          tlsInsecure: true,
        });
      }
    }
  });

  it("counts validators per ceremony from 1 to 100, separately from registration transaction limits", async () => {
    const k = await loadFor("mac");
    const result = okContext(STAGE_HOODI, "pop");
    const target = targetOf(result, ready(result, 7));
    for (const count of [1, 28, 29, 65, 66, 100]) {
      for (const operators of [OPERATORS.slice(0, 4), OPERATORS]) {
        const read = readDkgCommand(
          "mac",
          k.dkgInitCommandFor(target, {
            operators,
            withdrawalAddress: WITHDRAWAL,
            validatorsCount: count,
            os: "mac",
          }),
        );
        expect(read.options.validators).toBe(String(count));
      }
    }
    for (const count of [0, 101, 1.5, -1, Number.NaN]) {
      expect(
        errorReason(() =>
          k.dkgInitCommandFor(target, {
            operators: OPERATORS.slice(0, 4),
            withdrawalAddress: WITHDRAWAL,
            validatorsCount: count,
            os: "mac",
          }),
        ),
      ).toBe("validators-count");
    }
  });

  it("refuses operators without a usable endpoint and inputs the ceremony would reject", async () => {
    const k = await loadFor("mac");
    const result = okContext(PROD_HOODI, "pop");
    const target = targetOf(result, ready(result, 7));
    const four = OPERATORS.slice(0, 4);
    const run = (
      operators: Operator[],
      withdrawalAddress: string = WITHDRAWAL,
    ) =>
      errorReason(() =>
        k.dkgInitCommandFor(target, {
          operators,
          withdrawalAddress: withdrawalAddress as Address,
          validatorsCount: 1,
          os: "mac",
        }),
      );
    expect(
      run([four[0], four[1], four[2], { ...four[3], dkg_address: "" }]),
    ).toBe("operator-address");
    expect(
      run([
        four[0],
        four[1],
        four[2],
        { ...four[3], dkg_address: "http://dkg.example:3030" },
      ]),
    ).toBe("operator-address");
    expect(
      run([
        four[0],
        four[1],
        four[2],
        {
          ...four[3],
          dkg_address: "https://a.example:3030' --network hoodi '",
        },
      ]),
    ).toBe("operator-address");
    expect(run(OPERATORS.slice(0, 5))).toBe("operator-count");
    expect(
      run([four[0], four[1], four[2], { ...four[3], id: four[1].id }]),
    ).toBe("duplicate-operator");
    expect(
      run([four[0], four[1], four[2], { ...four[3], public_key: "" }]),
    ).toBe("operator-key");
    expect(run(four, "0x1234")).toBe("withdrawal-address");
    expect(
      errorReason(() =>
        k.dkgInitCommandFor(
          { ...target, nonce: 2 ** 53 },
          {
            operators: four,
            withdrawalAddress: WITHDRAWAL,
            validatorsCount: 1,
            os: "mac",
          },
        ),
      ),
    ).toBe("nonce");
  });

  it("keeps today's ceremony command for a legacy target, new and outdated client", async () => {
    for (const os of SYSTEMS) {
      const k = await loadFor(os);
      for (const [entry, chain] of [
        [PROD_MAINNET, "mainnet"],
        [PROD_HOODI, "hoodi"],
        [STAGE_HOODI, "hoodi"],
      ] as const) {
        const result = okContext(entry, "legacy");
        const target = targetOf(result, ready(result, 1));
        for (const outdated of [false, true]) {
          const operators = operatorsFor(7, "reversed");
          expect(
            k.dkgInitCommandFor(target, {
              operators,
              withdrawalAddress: WITHDRAWAL,
              validatorsCount: 5,
              os,
              outdated,
            }),
          ).toBe(
            legacyDkg(
              os,
              outdated ? "2.1.0" : "3.1.1",
              chain,
              operators,
              OWNER_A,
              1,
              5,
            ),
          );
        }
      }
    }
  });

  it("names the pre-release image version separately from today's versions", async () => {
    const k = await loadFor("mac");
    expect(k.DKG_VERSIONS.HOODI_POP).toBe(DKG_POP_VERSION);
    expect(k.SSV_KEYS_VERSIONS.HOODI_POP).toBe("3.0.0-hoodi.0");
  });
});

// ---------------------------------------------------------------------------
// Operators allowed in a proof ceremony
// ---------------------------------------------------------------------------

describe("ceremony operators", () => {
  const health = (id: number, overrides: Record<string, unknown> = {}) => ({
    id: String(id),
    isHealthy: true,
    isMultiSig: false,
    isOutdated: false,
    isEthClientConnected: true,
    isMismatchId: false,
    version: `v${DKG_POP_VERSION}`,
    ...overrides,
  });
  const four = () => OPERATORS.slice(0, 4);
  const allHealthy = () => four().map((o) => health(o.id));

  beforeAll(async () => {
    await loadFor("mac");
  });

  it("accepts operators that all run exactly the pre-release, with or without the v prefix", () => {
    expect(keyshares.checkPopDkgOperators(four(), allHealthy())).toEqual({
      ok: true,
    });
    const bare = four().map((o) => health(o.id, { version: DKG_POP_VERSION }));
    expect(keyshares.checkPopDkgOperators(four(), bare)).toEqual({ ok: true });
    // order of the reply does not matter
    expect(
      keyshares.checkPopDkgOperators(four(), [...allHealthy()].reverse()),
    ).toEqual({ ok: true });
  });

  it("refuses an operator for each version that is not the pre-release, whatever the image version", () => {
    const cases: [unknown, string][] = [
      [null, "version-missing"],
      [undefined, "version-missing"],
      ["", "version-missing"],
      [42, "version-missing"],
      ["v3.1.1", "version-old"],
      ["3.1.1", "version-old"],
      ["v2.1.0", "version-old"],
      ["v4.0.0", "version-other-release"],
      ["4.0.0-rc.1", "version-other-release"],
      ["v4.0.0-hoodi.1", "version-other-release"],
      ["v4.0.0-hoodi.0+build.2", "version-other-release"],
      ["v4.1.0", "version-other-release"],
      ["v5.0.0", "version-other-release"],
      ["latest", "version-other-release"],
    ];
    for (const [version, issue] of cases) {
      const replies = allHealthy();
      replies[2] = health(four()[2].id, { version });
      expect(keyshares.checkPopDkgOperators(four(), replies)).toEqual({
        ok: false,
        reason: "operator-issue",
        issues: { [four()[2].id]: issue },
      });
    }
  });

  it("refuses unhealthy, mismatched, outdated and address-less operators, naming each", () => {
    const replies = allHealthy();
    replies[0] = health(four()[0].id, { isHealthy: false, version: null });
    replies[1] = health(four()[1].id, { isMismatchId: true });
    replies[2] = health(four()[2].id, { isOutdated: true });
    const operators = four();
    operators[3] = { ...operators[3], dkg_address: "" };
    expect(keyshares.checkPopDkgOperators(operators, replies)).toEqual({
      ok: false,
      reason: "operator-issue",
      issues: {
        [operators[0].id]: "unhealthy",
        [operators[1].id]: "id-mismatch",
        [operators[2].id]: "outdated",
        [operators[3].id]: "no-address",
      },
    });
  });

  it("refuses an unavailable, malformed or partial health reply", () => {
    expect(keyshares.checkPopDkgOperators(four(), undefined)).toEqual({
      ok: false,
      reason: "health-unavailable",
    });
    expect(keyshares.checkPopDkgOperators(four(), null)).toEqual({
      ok: false,
      reason: "health-unavailable",
    });
    for (const reply of [
      {},
      "ok",
      [1, 2, 3, 4],
      allHealthy().map((h, i) => (i === 1 ? { ...h, id: 25 } : h)),
      allHealthy().map((h, i) => (i === 1 ? { ...h, isHealthy: "yes" } : h)),
      allHealthy().map((h, i) =>
        i === 1 ? { ...h, isMismatchId: undefined } : h,
      ),
      [...allHealthy(), health(four()[0].id)],
      [...allHealthy(), health(999)],
    ]) {
      expect(keyshares.checkPopDkgOperators(four(), reply)).toEqual({
        ok: false,
        reason: "health-malformed",
      });
    }
    expect(
      keyshares.checkPopDkgOperators(four(), allHealthy().slice(0, 3)),
    ).toEqual({
      ok: false,
      reason: "health-partial",
    });
    expect(keyshares.checkPopDkgOperators(four(), [])).toEqual({
      ok: false,
      reason: "health-partial",
    });
  });
});

// ---------------------------------------------------------------------------
// Copying the command shown
// ---------------------------------------------------------------------------

describe("command copy", () => {
  beforeAll(async () => {
    await loadFor("mac");
  });

  const freshFor = (
    result: ContextExports.ContextResult,
    nonce: number,
    exists = true,
  ): AccountExports.AccountReadResult => ({
    ok: true,
    contextKey: result.ok ? result.context.key : "",
    owner: result.ok ? result.context.owner : OWNER_A,
    nonce,
    exists,
  });

  it("copies exactly the command shown when a fresh read gives the same context and nonce", () => {
    for (const d of DEPLOYMENTS) {
      for (const nonce of NONCES) {
        const result = okContext(d.entry, "pop");
        const target = targetOf(result, ready(result, nonce, nonce !== 0));
        const command = keyshares.ssvKeysCommandFor(
          target,
          OPERATORS.slice(0, 4),
          "mac",
        );
        expect(
          keyshares.decideCommandCopy(
            { target, command },
            freshFor(result, nonce, nonce !== 0),
          ),
        ).toEqual({ action: "copy", text: command });
      }
    }
  });

  it("does not copy when the fresh read shows another nonce, another context or no reply", () => {
    const result = okContext(STAGE_HOODI, "pop");
    const target = targetOf(result, ready(result, 65535));
    const command = keyshares.dkgInitCommandFor(target, {
      operators: OPERATORS.slice(0, 4),
      withdrawalAddress: WITHDRAWAL,
      validatorsCount: 1,
      os: "mac",
    });
    expect(
      keyshares.decideCommandCopy({ target, command }, freshFor(result, 65536)),
    ).toEqual({
      action: "refresh",
      reason: "nonce-changed",
    });
    expect(
      keyshares.decideCommandCopy({ target, command }, freshFor(result, 65534)),
    ).toEqual({
      action: "refresh",
      reason: "nonce-changed",
    });
    const other = okContext(STAGE_HOODI, "pop", OWNER_B);
    expect(
      keyshares.decideCommandCopy({ target, command }, freshFor(other, 65535)),
    ).toEqual({
      action: "refresh",
      reason: "context-changed",
    });
    for (const reason of [
      "unavailable",
      "malformed",
      "owner-mismatch",
      "network-mismatch",
      "invalid-nonce",
      "context-changed",
    ] as const) {
      expect(
        keyshares.decideCommandCopy({ target, command }, { ok: false, reason }),
      ).toEqual({
        action: "refresh",
        reason: "unavailable",
      });
    }
  });

  it("binds a copy to the context, nonce and text it was made for", () => {
    const result = okContext(PROD_HOODI, "pop");
    const t7 = targetOf(result, ready(result, 7));
    const t8 = targetOf(result, ready(result, 8));
    const c7 = keyshares.ssvKeysCommandFor(t7, OPERATORS.slice(0, 4), "mac");
    const c8 = keyshares.ssvKeysCommandFor(t8, OPERATORS.slice(0, 4), "mac");
    const other = okContext(PROD_HOODI, "pop", OWNER_B);
    const tB = targetOf(other, ready(other, 7));
    const cB = keyshares.ssvKeysCommandFor(tB, OPERATORS.slice(0, 4), "mac");
    const key = keyshares.offlineCommandKey(t7, c7);
    expect(keyshares.offlineCommandKey(t7, c7)).toBe(key);
    expect(keyshares.offlineCommandKey(t8, c8)).not.toBe(key);
    expect(keyshares.offlineCommandKey(tB, cB)).not.toBe(key);
    expect(keyshares.offlineCommandKey(t7, c8)).not.toBe(key);
    const c7windows = keyshares.ssvKeysCommandFor(
      t7,
      OPERATORS.slice(0, 4),
      "windows",
    );
    expect(keyshares.offlineCommandKey(t7, c7windows)).not.toBe(key);
  });
});

// ---------------------------------------------------------------------------
// The command page as a whole: separately written transitions
// ---------------------------------------------------------------------------

/**
 * The page in terms of what the owner sees: the context (owner and clock),
 * the account read, the command shown, whether the last copy still counts,
 * and what the clipboard holds. `api` is the nonce the deployment would give
 * on a fresh read.
 */
type ModelState = {
  owner: "A" | "B";
  clock: ClockName;
  read:
    | { status: "none" }
    | { status: "failed" }
    | { status: "ready"; nonce: number; exists: boolean };
  api: number;
  copied: string | null;
  clipboard: string | null;
};

type PageEvent =
  | "owner-switch"
  | "advance-clock"
  | "read-ok"
  | "read-late"
  | "read-fail"
  | "api-advance"
  | "copy";
const EVENTS: PageEvent[] = [
  "owner-switch",
  "advance-clock",
  "read-ok",
  "read-late",
  "read-fail",
  "api-advance",
  "copy",
];

type TraceTarget = {
  name: "hoodi" | "hoodi-stage" | "mainnet";
  entry: Entry;
  tool: "ssv-keys" | "dkg";
};

const ownerAddress = (o: "A" | "B") => (o === "A" ? OWNER_A : OWNER_B);
const NEXT_CLOCK: Record<ClockName, ClockName> = {
  legacy: "hold",
  hold: "pop",
  pop: "pop",
};

/** The command the model expects on screen, from the tools' rules alone. */
const modelCommand = (t: TraceTarget, s: ModelState, operators: Operator[]) => {
  if (s.read.status !== "ready") return null;
  const isMainnet = t.name === "mainnet";
  const clock = isMainnet ? "legacy" : s.clock;
  if (clock === "hold") return null;
  const owner = ownerAddress(s.owner);
  const nonce = s.read.nonce;
  if (clock === "pop") {
    const network = t.name as "hoodi" | "hoodi-stage";
    return t.tool === "ssv-keys"
      ? popSsvKeys("mac", network, operators, owner, nonce)
      : popDkg("mac", network, operators, owner, nonce, 3);
  }
  return t.tool === "ssv-keys"
    ? legacySsvKeys("mac", operators, owner, nonce)
    : legacyDkg(
        "mac",
        "3.1.1",
        isMainnet ? "mainnet" : "hoodi",
        operators,
        owner,
        nonce,
        3,
      );
};

/** The model's transition table. */
const modelStep = (
  t: TraceTarget,
  s: ModelState,
  e: PageEvent,
  operators: Operator[],
): ModelState => {
  const shown = modelCommand(t, s, operators);
  switch (e) {
    case "owner-switch":
      // another context: its own read is needed, and an earlier copy no longer counts
      return {
        ...s,
        owner: s.owner === "A" ? "B" : "A",
        read: { status: "none" },
        copied: null,
      };
    case "advance-clock": {
      if (t.name === "mainnet") return s;
      const clock = NEXT_CLOCK[s.clock];
      if (clock === s.clock) return s;
      return { ...s, clock, read: { status: "none" }, copied: null };
    }
    case "read-ok": {
      if (t.name !== "mainnet" && s.clock === "hold") return s;
      const read = {
        status: "ready" as const,
        nonce: s.api,
        exists: s.api !== 0,
      };
      const next = { ...s, read };
      const now = modelCommand(t, next, operators);
      return {
        ...next,
        copied: s.copied !== null && now === s.copied ? s.copied : null,
      };
    }
    case "read-late":
      return s;
    case "read-fail":
      if (t.name !== "mainnet" && s.clock === "hold") return s;
      return { ...s, read: { status: "failed" }, copied: null };
    case "api-advance":
      return { ...s, api: s.api + 1 };
    case "copy": {
      if (shown === null) return s;
      if (s.read.status === "ready" && s.read.nonce === s.api) {
        return { ...s, copied: shown, clipboard: shown };
      }
      // the fresh read shows another nonce: the page takes it and copies nothing
      return {
        ...s,
        read: { status: "ready", nonce: s.api, exists: s.api !== 0 },
        copied: null,
      };
    }
  }
};

/**
 * The page logic composed from the real functions: the registration session
 * for context and account, the target, the command, and the copy decision.
 */
class PageDriver {
  state: SessionExports.SessionState;
  requestId = 0;
  previous: { requestId: number; contextKey: string } | null = null;
  copiedKey: string | null = null;
  clipboard: string | null = null;
  api: number;
  constructor(
    private t: TraceTarget,
    private operators: Operator[],
    api: number,
  ) {
    this.api = api;
    const clock = CLOCKS.legacy;
    this.state = session.initialSession({
      entry: t.entry as never,
      walletChainId: t.entry.networkId,
      owner: OWNER_A,
      isConnected: true,
      observation:
        t.name === "mainnet"
          ? undefined
          : observation(clock.head, clock.finalized),
      chainReadFailed: false,
      hostNow: clock.head + 5,
    });
  }
  private dispatch(event: SessionExports.SessionEvent) {
    this.state = session.sessionReducer(this.state, event);
  }
  target() {
    return keyshares.resolveOfflineCommandTarget({
      result: this.state.result,
      account: this.state.account,
    });
  }
  command() {
    const resolved = this.target();
    if (!resolved.ok) return null;
    return this.t.tool === "ssv-keys"
      ? keyshares.ssvKeysCommandFor(resolved.target, this.operators, "mac")
      : keyshares.dkgInitCommandFor(resolved.target, {
          operators: this.operators,
          withdrawalAddress: WITHDRAWAL,
          validatorsCount: 3,
          os: "mac",
          outdated: false,
        });
  }
  copyCounts() {
    const resolved = this.target();
    const command = this.command();
    return (
      this.copiedKey !== null &&
      resolved.ok &&
      command !== null &&
      keyshares.offlineCommandKey(resolved.target, command) === this.copiedKey
    );
  }
  private request() {
    if (!this.state.result.ok) return null;
    this.requestId += 1;
    const contextKey = this.state.result.context.key;
    this.dispatch({
      type: "account-requested",
      requestId: this.requestId,
      contextKey,
    });
    return { requestId: this.requestId, contextKey };
  }
  private answer(
    req: { requestId: number; contextKey: string },
    result: AccountExports.AccountReadResult,
  ) {
    this.dispatch({ type: "account-result", requestId: req.requestId, result });
  }
  private okReply(contextKey: string): AccountExports.AccountReadResult {
    const owner = this.state.result.ok
      ? this.state.result.context.owner
      : OWNER_A;
    return {
      ok: true,
      contextKey,
      owner,
      nonce: this.api,
      exists: this.api !== 0,
    };
  }
  apply(e: PageEvent) {
    switch (e) {
      case "owner-switch": {
        const owner = this.state.inputs.owner === OWNER_A ? OWNER_B : OWNER_A;
        if (this.state.result.ok)
          this.previous = {
            requestId: this.requestId,
            contextKey: this.state.result.context.key,
          };
        this.dispatch({ type: "inputs", inputs: { owner } });
        break;
      }
      case "advance-clock": {
        if (this.t.name === "mainnet") break;
        const head =
          this.state.inputs.observation?.headTimestamp ?? CLOCKS.legacy.head;
        const now =
          head >= CLOCKS.pop.head
            ? "pop"
            : head >= CLOCKS.hold.head
              ? "hold"
              : "legacy";
        const next = CLOCKS[NEXT_CLOCK[now]];
        if (this.state.result.ok)
          this.previous = {
            requestId: this.requestId,
            contextKey: this.state.result.context.key,
          };
        this.dispatch({
          type: "observe",
          observation: observation(next.head, next.finalized),
          hostNow: next.head + 5,
        });
        break;
      }
      case "read-ok": {
        const req = this.request();
        if (req) this.answer(req, this.okReply(req.contextKey));
        break;
      }
      case "read-late": {
        // a reply to a request made for an earlier context arrives now
        if (this.previous)
          this.answer(this.previous, this.okReply(this.previous.contextKey));
        break;
      }
      case "read-fail": {
        const req = this.request();
        if (req) this.answer(req, { ok: false, reason: "unavailable" });
        break;
      }
      case "api-advance":
        this.api += 1;
        break;
      case "copy": {
        const resolved = this.target();
        const command = this.command();
        if (!resolved.ok || command === null) break;
        const fresh = this.okReply(resolved.target.contextKey);
        const decision = keyshares.decideCommandCopy(
          { target: resolved.target, command },
          fresh,
        );
        if (decision.action === "copy") {
          this.clipboard = decision.text;
          this.copiedKey = keyshares.offlineCommandKey(
            resolved.target,
            command,
          );
        } else {
          this.copiedKey = null;
          const req = this.request();
          if (req) this.answer(req, this.okReply(req.contextKey));
        }
        break;
      }
    }
    if (!this.copyCounts()) this.copiedKey = null;
  }
}

const TRACE_TARGETS = (): TraceTarget[] => [
  { name: "hoodi", entry: PROD_HOODI, tool: "ssv-keys" },
  { name: "hoodi", entry: PROD_HOODI, tool: "dkg" },
  { name: "hoodi-stage", entry: STAGE_HOODI, tool: "ssv-keys" },
  { name: "hoodi-stage", entry: STAGE_HOODI, tool: "dkg" },
  { name: "mainnet", entry: PROD_MAINNET, tool: "ssv-keys" },
  { name: "mainnet", entry: PROD_MAINNET, tool: "dkg" },
];

const compare = (
  t: TraceTarget,
  driver: PageDriver,
  model: ModelState,
  operators: Operator[],
  where: string,
) => {
  const shown = driver.command();
  const expected = modelCommand(t, model, operators);
  expect(shown, `${where}: command shown`).toBe(expected);
  expect(driver.copyCounts(), `${where}: copy counts`).toBe(
    model.copied !== null,
  );
  expect(driver.clipboard, `${where}: clipboard`).toBe(model.clipboard);
  // invariants of every state
  if (driver.copyCounts())
    expect(driver.clipboard, `${where}: copy is what is shown`).toBe(shown);
  if (shown !== null) {
    const owner = driver.state.result.ok
      ? driver.state.result.context.owner
      : null;
    expect(
      shown.includes(owner ?? "no owner"),
      `${where}: owner of the context`,
    ).toBe(true);
    if (model.read.status === "ready") {
      const nonceFlag =
        t.tool === "ssv-keys"
          ? `--owner-nonce=${model.read.nonce}`
          : `--nonce ${model.read.nonce} `;
      expect(shown.includes(nonceFlag), `${where}: nonce read`).toBe(true);
    }
    const stage = shown.includes("hoodi-stage");
    expect(stage, `${where}: stage network only on stage`).toBe(
      t.name === "hoodi-stage" && model.clock === "pop",
    );
  }
};

describe("offline command page", () => {
  beforeAll(async () => {
    await loadFor("mac");
  });

  it("matches the transition table for every state and event pair", () => {
    // states reached by short prefixes, then every event from each
    const prefixes: Record<string, PageEvent[]> = {
      "no nonce": [],
      "nonce failed": ["read-fail"],
      shown: ["read-ok"],
      copied: ["read-ok", "copy"],
      "copied, deployment ahead": ["read-ok", "copy", "api-advance"],
      "copy refused": ["read-ok", "api-advance", "copy"],
      hold: ["advance-clock", "read-ok"],
      "proof shown": ["advance-clock", "advance-clock", "read-ok"],
      "proof copied": ["advance-clock", "advance-clock", "read-ok", "copy"],
      "other owner": ["read-ok", "copy", "owner-switch"],
    };
    let pairs = 0;
    for (const t of TRACE_TARGETS()) {
      const operators = operatorsFor(4, "reversed");
      for (const [name, prefix] of Object.entries(prefixes)) {
        for (const e of EVENTS) {
          for (const api of NONCES) {
            const driver = new PageDriver(t, operators, api);
            let model: ModelState = {
              owner: "A",
              clock: "legacy",
              read: { status: "none" },
              api,
              copied: null,
              clipboard: null,
            };
            for (const p of [...prefix, e]) {
              driver.apply(p);
              model = modelStep(t, model, p, operators);
            }
            compare(
              t,
              driver,
              model,
              operators,
              `${t.name} ${t.tool} ${name} then ${e} (nonce ${api})`,
            );
            pairs += 1;
          }
        }
      }
    }
    expect(pairs).toBe(6 * 10 * EVENTS.length * NONCES.length);
  });

  it("matches the transition table after every step of 32 seeded traces per target", () => {
    TRACE_TARGETS().forEach((t, index) => {
      for (let trace = 0; trace < 32; trace += 1) {
        const seed = SEED + index * 1000 + trace;
        const random = prng(seed);
        const count =
          OPERATOR_COUNTS[Math.floor(random() * OPERATOR_COUNTS.length)];
        const operators = operatorsFor(count, seed);
        const api = NONCES[Math.floor(random() * NONCES.length)];
        const length = 1 + Math.floor(random() * 12);
        const driver = new PageDriver(t, operators, api);
        let model: ModelState = {
          owner: "A",
          clock: "legacy",
          read: { status: "none" },
          api,
          copied: null,
          clipboard: null,
        };
        const steps: PageEvent[] = [];
        for (let i = 0; i < length; i += 1) {
          const e = EVENTS[Math.floor(random() * EVENTS.length)];
          steps.push(e);
          driver.apply(e);
          model = modelStep(t, model, e, operators);
          compare(
            t,
            driver,
            model,
            operators,
            `seed ${seed} step ${i + 1} [${steps.join(", ")}]`,
          );
        }
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Today's command is the same text on mainnet and on Hoodi before the pause:
// a copy made in one of them must not count in the other
// ---------------------------------------------------------------------------

describe("command copy across contexts", () => {
  beforeAll(async () => {
    await loadFor("mac");
  });

  it("asks for a new copy when another context shows the same command text", () => {
    const mainnet = okContext(PROD_MAINNET, "legacy");
    const hoodi = okContext(PROD_HOODI, "legacy");
    const onMainnet = targetOf(mainnet, ready(mainnet, 7));
    const onHoodi = targetOf(hoodi, ready(hoodi, 7));
    expect(onMainnet.kind).toBe("legacy");
    expect(onHoodi.kind).toBe("legacy");
    expect(onMainnet.contextKey).not.toBe(onHoodi.contextKey);
    expect(onMainnet.nonce).toBe(onHoodi.nonce);
    const operators = OPERATORS.slice(0, 4);
    const shownOnMainnet = keyshares.ssvKeysCommandFor(
      onMainnet,
      operators,
      "mac",
    );
    const shownOnHoodi = keyshares.ssvKeysCommandFor(onHoodi, operators, "mac");
    expect(shownOnHoodi).toBe(shownOnMainnet);
    expect(keyshares.offlineCommandKey(onHoodi, shownOnHoodi)).not.toBe(
      keyshares.offlineCommandKey(onMainnet, shownOnMainnet),
    );
    expect(keyshares.offlineCommandKey(onHoodi, shownOnHoodi)).toBe(
      keyshares.offlineCommandKey(onHoodi, shownOnMainnet),
    );
  });
});

// ---------------------------------------------------------------------------
// A copy or a Next takes effect only when its fresh checks are in: by then the
// owner may have changed the operators, the system or another input, so the
// page shows another command (or none) than the one the click was made for
// ---------------------------------------------------------------------------

describe("copy and Next after their fresh checks", () => {
  beforeAll(async () => {
    await loadFor("mac");
  });

  const freshRead = (
    result: ContextExports.ContextResult,
    nonce: number,
  ): AccountExports.AccountReadResult => ({
    ok: true,
    contextKey: result.ok ? result.context.key : "",
    owner: result.ok ? result.context.owner : OWNER_A,
    nonce,
    exists: true,
  });

  const shownFor = (os: "mac" | "windows", count = 4) => {
    const result = okContext(STAGE_HOODI, "pop");
    const target = targetOf(result, ready(result, 65536));
    const command = keyshares.dkgInitCommandFor(target, {
      operators: OPERATORS.slice(0, count),
      withdrawalAddress: WITHDRAWAL,
      validatorsCount: 1,
      os,
    });
    return {
      result,
      target,
      command,
      key: keyshares.offlineCommandKey(target, command),
    };
  };

  it("copies the command when the page still shows it and every fresh check passed", () => {
    const a = shownFor("mac");
    expect(
      keyshares.decideOfflineStep({
        effect: "copy",
        started: { target: a.target, command: a.command },
        shownNow: a.key,
        copiedNow: null,
        account: freshRead(a.result, 65536),
        ready: true,
      }),
    ).toEqual({ action: "go", text: a.command });
  });

  it("copies nothing when the page shows another command or none by the time the checks are in", () => {
    const a = shownFor("mac");
    const otherSystem = shownFor("windows");
    const otherOperators = shownFor("mac", 7);
    for (const shownNow of [otherSystem.key, otherOperators.key, null]) {
      expect(
        keyshares.decideOfflineStep({
          effect: "copy",
          started: { target: a.target, command: a.command },
          shownNow,
          copiedNow: null,
          account: freshRead(a.result, 65536),
          ready: true,
        }),
      ).toEqual({ action: "hold", reason: "changed" });
    }
  });

  it("copies nothing when a further check made at the click did not pass", () => {
    const a = shownFor("mac");
    expect(
      keyshares.decideOfflineStep({
        effect: "copy",
        started: { target: a.target, command: a.command },
        shownNow: a.key,
        copiedNow: null,
        account: freshRead(a.result, 65536),
        ready: false,
      }),
    ).toEqual({ action: "hold", reason: "not-ready" });
  });

  it("gives the account read's reason first when the nonce or context moved", () => {
    const a = shownFor("mac");
    const other = okContext(STAGE_HOODI, "pop", OWNER_B);
    expect(
      keyshares.decideOfflineStep({
        effect: "next",
        started: { target: a.target, command: a.command },
        shownNow: null,
        copiedNow: a.key,
        account: freshRead(a.result, 65537),
        ready: true,
      }),
    ).toEqual({ action: "hold", reason: "nonce-changed" });
    expect(
      keyshares.decideOfflineStep({
        effect: "next",
        started: { target: a.target, command: a.command },
        shownNow: a.key,
        copiedNow: a.key,
        account: freshRead(other, 65536),
        ready: true,
      }),
    ).toEqual({ action: "hold", reason: "context-changed" });
    expect(
      keyshares.decideOfflineStep({
        effect: "copy",
        started: { target: a.target, command: a.command },
        shownNow: a.key,
        copiedNow: null,
        account: { ok: false, reason: "unavailable" },
        ready: true,
      }),
    ).toEqual({ action: "hold", reason: "unavailable" });
  });

  it("lets Next continue only for the command that is shown and was copied, after fresh checks", () => {
    const a = shownFor("mac");
    const b = shownFor("windows");
    const next = (
      over: Partial<KeysharesExports.OfflineStepInput>,
    ): KeysharesExports.OfflineStepDecision =>
      keyshares.decideOfflineStep({
        effect: "next",
        started: { target: a.target, command: a.command },
        shownNow: a.key,
        copiedNow: a.key,
        account: freshRead(a.result, 65536),
        ready: true,
        ...over,
      });
    expect(next({})).toEqual({ action: "go", text: a.command });
    expect(next({ copiedNow: null })).toEqual({
      action: "hold",
      reason: "not-copied",
    });
    expect(next({ copiedNow: b.key })).toEqual({
      action: "hold",
      reason: "not-copied",
    });
    expect(next({ shownNow: b.key, copiedNow: b.key })).toEqual({
      action: "hold",
      reason: "changed",
    });
    expect(next({ ready: false })).toEqual({
      action: "hold",
      reason: "not-ready",
    });
  });
});

describe("a further check by the time its click takes effect", () => {
  beforeAll(async () => {
    await loadFor("mac");
  });

  // The health service's reply counts as current for 10 seconds after it
  // arrives (the page treats an older reply as stale). A click whose account
  // read is slow can take longer than that, so the reply's age is measured
  // when the copy or Next would take effect, on the same clock as its arrival.
  const WINDOW_MS = 10_000;

  const shown = () => {
    const result = okContext(STAGE_HOODI, "pop");
    const target = targetOf(result, ready(result, 65536));
    const command = keyshares.dkgInitCommandFor(target, {
      operators: OPERATORS.slice(0, 4),
      withdrawalAddress: WITHDRAWAL,
      validatorsCount: 1,
      os: "mac",
    });
    const account: AccountExports.AccountReadResult = {
      ok: true,
      contextKey: result.ok ? result.context.key : "",
      owner: result.ok ? result.context.owner : OWNER_A,
      nonce: 65536,
      exists: true,
    };
    return {
      result,
      target,
      command,
      account,
      key: keyshares.offlineCommandKey(target, command),
    };
  };

  const decide = (
    effect: "copy" | "next",
    over: Partial<KeysharesExports.OfflineStepInput>,
  ): KeysharesExports.OfflineStepDecision => {
    const a = shown();
    return keyshares.decideOfflineStep({
      effect,
      started: { target: a.target, command: a.command },
      shownNow: a.key,
      copiedNow: effect === "next" ? a.key : null,
      account: a.account,
      ready: { passed: true, receivedAt: 50_000 },
      effectAt: 50_000,
      ...over,
    });
  };

  it("copies and continues on a reply received no longer ago than 10 seconds", () => {
    const { command } = shown();
    for (const effect of ["copy", "next"] as const) {
      for (const age of [0, 1, 9_999, WINDOW_MS]) {
        expect(
          decide(effect, {
            ready: { passed: true, receivedAt: 50_000 },
            effectAt: 50_000 + age,
          }),
        ).toEqual({ action: "go", text: command });
      }
    }
  });

  it("copies nothing and does not continue on a reply older than 10 seconds at the effect", () => {
    for (const effect of ["copy", "next"] as const) {
      for (const age of [WINDOW_MS + 1, 12_000, 14_900, 25_000]) {
        expect(
          decide(effect, {
            ready: { passed: true, receivedAt: 50_000 },
            effectAt: 50_000 + age,
          }),
        ).toEqual({ action: "hold", reason: "aged" });
      }
    }
  });

  it("treats a reply without an effect time, or one dated after the effect, as not current", () => {
    for (const effect of ["copy", "next"] as const) {
      expect(
        decide(effect, {
          ready: { passed: true, receivedAt: 50_000 },
          effectAt: undefined,
        }),
      ).toEqual({ action: "hold", reason: "aged" });
      expect(
        decide(effect, {
          ready: { passed: true, receivedAt: 50_001 },
          effectAt: 50_000,
        }),
      ).toEqual({ action: "hold", reason: "aged" });
      expect(
        decide(effect, {
          ready: { passed: true, receivedAt: Number.NaN },
          effectAt: 50_000,
        }),
      ).toEqual({ action: "hold", reason: "aged" });
    }
  });

  it("gives a failed check or a moved account its own reason, whatever the reply's age", () => {
    const a = shown();
    expect(
      decide("copy", {
        ready: { passed: false, receivedAt: 50_000 },
        effectAt: 70_000,
      }),
    ).toEqual({ action: "hold", reason: "not-ready" });
    expect(
      decide("next", {
        account: { ...a.account, ok: true, nonce: 65537 },
        effectAt: 70_000,
      }),
    ).toEqual({ action: "hold", reason: "nonce-changed" });
    expect(
      decide("copy", {
        account: { ok: false, reason: "unavailable" },
        effectAt: 70_000,
      }),
    ).toEqual({ action: "hold", reason: "unavailable" });
  });

  it("says whether a further check is still current at a given moment", () => {
    const check = { passed: true, receivedAt: 1_000 };
    expect(keyshares.isFurtherCheckCurrent(check, 1_000)).toBe(true);
    expect(keyshares.isFurtherCheckCurrent(check, 1_000 + WINDOW_MS)).toBe(
      true,
    );
    expect(keyshares.isFurtherCheckCurrent(check, 1_000 + WINDOW_MS + 1)).toBe(
      false,
    );
    expect(keyshares.isFurtherCheckCurrent(check, 999)).toBe(false);
    expect(
      keyshares.isFurtherCheckCurrent(
        { passed: false, receivedAt: 1_000 },
        1_000,
      ),
    ).toBe(false);
    // a check that has no reply time to age (none was made) stays current
    expect(keyshares.isFurtherCheckCurrent(true, 1_000_000)).toBe(true);
    expect(keyshares.isFurtherCheckCurrent(false, 1_000_000)).toBe(false);
  });
});
