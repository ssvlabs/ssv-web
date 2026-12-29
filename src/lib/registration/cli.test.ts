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

/** The folder the command is run in, mounted at `path`, quoted for the system's shell. */
const mountOf = (os: OsName, path: string) =>
  os === "windows" ? `"%cd%:${path}"` : `"$(pwd)":${path}`;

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
  const ids = sortedPairs(operators)
    .map((o) => o.id)
    .join(",");
  const mount = mountOf(os, version === "3.1.1" ? "/ssv-dkg/data" : "/data");
  const tail =
    version === "3.1.1"
      ? "--logFilePath ./data/debug.log --outputPath ./data --tlsInsecure"
      : "--logFilePath /data/debug.log --outputPath /data";
  return `docker pull ssvlabs/ssv-dkg:v${version} && docker run --rm -v ${mount} -it "ssvlabs/ssv-dkg:v${version}" init --owner ${owner} --nonce ${nonce} --withdrawAddress ${WITHDRAWAL} --operatorIDs ${ids} --operatorsInfo ${operatorsInfo(os, operators)} --network ${chain} --validators ${validators} ${tail}`;
};

const popDkg = (
  os: OsName,
  network: "hoodi" | "hoodi-stage",
  operators: Operator[],
  owner: string,
  nonce: number,
  validators: number,
) => {
  const ids = sortedPairs(operators)
    .map((o) => o.id)
    .join(",");
  return `docker pull ${DKG_POP_IMAGE} && docker run --rm -v ${mountOf(os, "/ssv-dkg/data")} -it "${DKG_POP_IMAGE}" init --owner ${owner} --nonce ${nonce} --withdrawAddress ${WITHDRAWAL} --operatorIDs ${ids} --operatorsInfo ${operatorsInfo(os, operators)} --network ${network} --validators ${validators} --logFilePath ./data/debug.log --outputPath ./data --tlsInsecure`;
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
          if (line.startsWith("$(pwd)", j)) {
            word += "<cwd>";
            j += "$(pwd)".length;
            continue;
          }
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
                dkgVersion: "4.0.0-hoodi.0",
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
            dkgVersion: "4.0.0-hoodi.0",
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

  it("mounts a folder with a space, and a drive root, as one argument on Windows", async () => {
    const k = await loadFor("windows");
    const result = okContext(STAGE_HOODI, "pop");
    const command = k.dkgInitCommandFor(targetOf(result, ready(result, 7)), {
      dkgVersion: "4.0.0-hoodi.0",
      operators: OPERATORS.slice(0, 4),
      withdrawalAddress: WITHDRAWAL,
      validatorsCount: 1,
      os: "windows",
    });
    const plain = readDkgCommand("windows", command);
    // `cmd` puts the folder in place of %cd% before docker splits the line
    for (const folder of ["C:\\Users\\Jo Doe\\my keys", "C:\\", "D:\\keys"]) {
      const read = readDkgCommand(
        "windows",
        command.replace("%cd%", () => folder),
      );
      expect(read.volume).toBe(`${folder}:/ssv-dkg/data`);
      expect(read.image).toBe(plain.image);
      expect(read.options).toEqual(plain.options);
    }
  });

  it("says when a Windows command is too long for Command Prompt, and only then", async () => {
    const k = await loadFor("windows");
    const result = okContext(STAGE_HOODI, "pop");
    // operator keys of the real length: base64 of an RSA-2048 public key PEM
    const realistic = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        ...OPERATORS[i % OPERATORS.length],
        id: i + 1,
        public_key: String(i).padStart(2, "0") + "A".repeat(610),
      }));
    const commandFor = (count: number, os: "windows" | "linux") =>
      k.dkgInitCommandFor(targetOf(result, ready(result, 7)), {
        dkgVersion: "4.0.0-hoodi.0",
        operators: realistic(count),
        withdrawalAddress: WITHDRAWAL,
        validatorsCount: 1,
        os,
      });
    expect(k.CMD_MAX_COMMAND_LENGTH).toBe(8191);
    for (const count of [4, 7, 10]) {
      expect(k.exceedsCmdLimit(commandFor(count, "windows"), "windows")).toBe(
        false,
      );
    }
    const long = commandFor(13, "windows");
    expect(long.length).toBeGreaterThan(8191);
    expect(k.exceedsCmdLimit(long, "windows")).toBe(true);
    // the limit is Command Prompt's: the other systems' commands are not held to it
    expect(k.exceedsCmdLimit(commandFor(13, "linux"), "linux")).toBe(false);
    expect(k.exceedsCmdLimit("x".repeat(8191), "windows")).toBe(false);
    expect(k.exceedsCmdLimit("x".repeat(8192), "windows")).toBe(true);
    expect(k.exceedsCmdLimit(undefined, "windows")).toBe(false);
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
            dkgVersion: "4.0.0-hoodi.0",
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
            dkgVersion: "4.0.0-hoodi.0",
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
          dkgVersion: "4.0.0-hoodi.0",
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
    // a proof command runs only the image of a reviewed proof release, the
    // one the operators reported
    for (const dkgVersion of [
      undefined,
      "",
      "3.1.1",
      "4.0.0",
      "4.0.0-hoodi.1",
      `v${DKG_POP_VERSION}`,
    ]) {
      expect(
        errorReason(() =>
          k.dkgInitCommandFor(target, {
            dkgVersion,
            operators: four,
            withdrawalAddress: WITHDRAWAL,
            validatorsCount: 1,
            os: "mac",
          }),
        ),
        String(dkgVersion),
      ).toBe("dkg-version");
    }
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
              dkgVersion: "4.0.0-hoodi.0",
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
    const ok = { ok: true, version: DKG_POP_VERSION };
    expect(keyshares.checkPopDkgOperators(four(), allHealthy())).toEqual(ok);
    const bare = four().map((o) => health(o.id, { version: DKG_POP_VERSION }));
    expect(keyshares.checkPopDkgOperators(four(), bare)).toEqual(ok);
    // order of the reply does not matter
    expect(
      keyshares.checkPopDkgOperators(four(), [...allHealthy()].reverse()),
    ).toEqual(ok);
  });

  it("needs every operator on the same reviewed release, and names the ones behind the newest", () => {
    const next = "4.0.0-hoodi.1";
    const reviewed = [DKG_POP_VERSION, next];
    const on = (versions: string[]) =>
      four().map((o, i) => health(o.id, { version: versions[i] }));
    // all on the newer reviewed release: that is the release of the ceremony
    expect(
      keyshares.checkPopDkgOperators(
        four(),
        on([next, `v${next}`, next, next]),
        reviewed,
      ),
    ).toEqual({ ok: true, version: next });
    // all on the older one
    expect(
      keyshares.checkPopDkgOperators(four(), allHealthy(), reviewed),
    ).toEqual({ ok: true, version: DKG_POP_VERSION });
    // mixed: a v4 operator refuses an initiator of another version, so no
    // single image can run this ceremony
    const [a, , c] = four();
    expect(
      keyshares.checkPopDkgOperators(
        four(),
        on([DKG_POP_VERSION, next, DKG_POP_VERSION, next]),
        reviewed,
      ),
    ).toEqual({
      ok: false,
      reason: "operator-issue",
      issues: { [a.id]: "version-mixed", [c.id]: "version-mixed" },
    });
    // a release that is not reviewed stays refused, also next to reviewed ones
    expect(
      keyshares.checkPopDkgOperators(
        four(),
        on([next, next, next, "4.0.0-hoodi.2"]),
        reviewed,
      ),
    ).toEqual({
      ok: false,
      reason: "operator-issue",
      issues: { [four()[3].id]: "version-other-release" },
    });
    // the app's own list has only the release it was reviewed against
    expect(keyshares.DKG_POP_VERSIONS).toEqual([DKG_POP_VERSION]);
    expect(
      keyshares.checkPopDkgOperators(four(), on([next, next, next, next])),
    ).toEqual({
      ok: false,
      reason: "operator-issue",
      issues: Object.fromEntries(
        four().map((o) => [o.id, "version-other-release"]),
      ),
    });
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
      dkgVersion: "4.0.0-hoodi.0",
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
    // a reply below the highest nonce seen for the account, also when it
    // gives the nonce of the shown command
    expect(
      keyshares.decideCommandCopy(
        { target, command },
        {
          ok: false,
          reason: "nonce-behind",
          nonce: target.nonce,
          highest: target.nonce + 1,
        },
      ),
    ).toEqual({ action: "refresh", reason: "nonce-behind" });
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
          dkgVersion: "4.0.0-hoodi.0",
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
      dkgVersion: "4.0.0-hoodi.0",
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
    expect(
      keyshares.decideOfflineStep({
        effect: "copy",
        started: { target: a.target, command: a.command },
        shownNow: a.key,
        copiedNow: null,
        account: {
          ok: false,
          reason: "nonce-behind",
          nonce: a.target.nonce,
          highest: a.target.nonce + 1,
        },
        ready: true,
      }),
    ).toEqual({ action: "hold", reason: "nonce-behind" });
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
      dkgVersion: "4.0.0-hoodi.0",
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

// ---------------------------------------------------------------------------
// A copy judged when the browser's write takes effect
// ---------------------------------------------------------------------------
//
// The browser decides when a clipboard write takes effect: a write started
// by the click (a ClipboardItem whose text is given once the click's checks
// are in) or a text write can land seconds later. A copy counts only if what
// it acts on is still current at that moment: the account read for the same
// context and nonce, the command still shown, and for a proof ceremony a
// health reply for exactly its operators no older than 10 seconds. A write
// that lands too late is removed at once; when the browser refuses that, the
// page must say plainly that the clipboard holds a command that must not be
// run, and never that nothing was copied. Next acts only on the current copy,
// at the moment it goes on.
//
// The page model below stands in for the browser and the services: a
// clipboard whose writes and clears land when the test says, an account read
// and a health read that answer when the test says, and the command the page
// shows. Time is fake (timers, Date and performance.now).

describe("a copy judged when the browser's write takes effect", () => {
  beforeAll(async () => {
    await loadFor("mac");
  });

  const AGE_MS = 10_000;
  type Tool = "ssv-keys" | "dkg";
  type Shape = { tool: Tool; mode: "pop" | "legacy" };
  const SHAPES: Shape[] = [
    { tool: "dkg", mode: "pop" },
    { tool: "ssv-keys", mode: "pop" },
    { tool: "dkg", mode: "legacy" },
    { tool: "ssv-keys", mode: "legacy" },
  ];
  const PATHS = ["item", "text"] as const;
  type ClipPath = (typeof PATHS)[number];
  const label = (s: Shape, p?: ClipPath) =>
    `${s.mode} ${s.tool}${p ? ` (${p} path)` : ""}`;

  const healthyReply = (operators: Operator[]) =>
    operators.map(({ id }) => ({
      id: String(id),
      isHealthy: true,
      isMultiSig: false,
      isOutdated: false,
      isEthClientConnected: true,
      isMismatchId: false,
      version: `v${DKG_POP_VERSION}`,
    }));

  const sleep = (ms: number) =>
    ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve();

  /** The page, the browser and the services, for one target and tool. */
  const page = (shape: Shape, path: ClipPath) => {
    const result = okContext(
      STAGE_HOODI,
      shape.mode === "pop" ? "pop" : "legacy",
    );
    const target = targetOf(result, ready(result, 65536));
    expect(target.kind).toBe(shape.mode);
    const operators = OPERATORS.slice(0, 4);
    const commandFor = (os: OsName, ops = operators) =>
      shape.tool === "dkg"
        ? keyshares.dkgInitCommandFor(target, {
            dkgVersion: "4.0.0-hoodi.0",
            operators: ops,
            withdrawalAddress: WITHDRAWAL,
            validatorsCount: 1,
            os,
          })
        : keyshares.ssvKeysCommandFor(target, ops, os);
    const command = commandFor("mac");
    // another command the page can show: for another system, or (today's
    // ssv-keys command is the same on every system) for other operators
    const other =
      commandFor("windows") === command
        ? commandFor("mac", OPERATORS.slice(4, 8))
        : commandFor("windows");
    expect(other).not.toBe(command);
    const key = keyshares.offlineCommandKey(target, command);
    const otherKey = keyshares.offlineCommandKey(target, other);
    const textOf = new Map([
      [key, command],
      [otherKey, other],
    ]);
    const m = {
      result,
      target,
      operators,
      command,
      other,
      key,
      otherKey,
      textOf,
      shape,
      /** What the clipboard holds; a sentinel before any write. */
      clipboard: "clipboard-sentinel",
      /** Every text the browser wrote, in the order the writes took effect. */
      writes: [] as string[],
      /** Calls the page made, counted when made (before they settle). */
      calls: { item: 0, text: 0, clear: 0 },
      /** How long the next command writes and clears take to land. */
      writeDelays: [] as number[],
      clearDelays: [] as number[],
      refuseClears: false,
      refuseWrites: false,
      shown: key as string | null,
      /** The registration context the page shows. */
      registration: result as ContextExports.ContextResult,
      account: {
        ok: true,
        contextKey: result.ok ? result.context.key : "",
        owner: OWNER_A,
        nonce: 65536,
        exists: true,
      } as AccountExports.AccountReadResult,
      accountDelay: 0,
      accountReads: [] as number[],
      health: "ok" as "ok" | "down" | "issue",
      healthDelay: 0,
      healthReads: [] as { askedAt: number; operators: number[] }[],
      /** When each health reply was given. */
      healthReplies: [] as number[],
      /**
       * Each command write that landed, judged here on its own: the page
       * showed that command then, and for a proof ceremony the newest health
       * reply given before the write was asked for was no older than 10 s.
       */
      landed: [] as { text: string; current: boolean }[],
      refreshes: 0,
      wentOn: [] as {
        at: number;
        clipboard: string;
        copiedKey: string | null;
      }[],
    };
    const land = (t: string, askedAt: number) => {
      m.clipboard = t;
      m.writes.push(t);
      if (t === "") return;
      const reply = m.healthReplies.filter((x) => x <= askedAt).at(-1);
      const fresh =
        shape.tool !== "dkg" ||
        shape.mode !== "pop" ||
        (reply !== undefined && performance.now() - reply <= AGE_MS);
      m.landed.push({
        text: t,
        current: m.shown !== null && m.textOf.get(m.shown) === t && fresh,
      });
    };
    /** The browser: a ClipboardItem write on the item path, text writes on both. */
    class FakeItem {
      constructor(readonly items: Record<string, Promise<Blob>>) {}
    }
    const writeText = async (t: string) => {
      if (t === "") m.calls.clear += 1;
      else m.calls.text += 1;
      const askedAt = performance.now();
      await sleep((t === "" ? m.clearDelays : m.writeDelays).shift() ?? 0);
      if (t === "" ? m.refuseClears : m.refuseWrites) {
        throw new Error("write refused");
      }
      land(t, askedAt);
    };
    const browser = {
      navigator: {
        clipboard: {
          writeText,
          ...(path === "item"
            ? {
                write: async (items: FakeItem[]) => {
                  m.calls.item += 1;
                  const askedAt = performance.now();
                  expect(items).toHaveLength(1);
                  expect(Object.keys(items[0].items)).toEqual(["text/plain"]);
                  const blob = (await items[0].items[
                    "text/plain"
                  ]) as unknown as FakeBlob;
                  expect(blob.type).toBe("text/plain");
                  const t = blob.parts.join("");
                  await sleep(m.writeDelays.shift() ?? 0);
                  if (m.refuseWrites) throw new Error("write refused");
                  land(t, askedAt);
                },
              }
            : {}),
        },
      },
      ...(path === "item" ? { ClipboardItem: FakeItem } : {}),
    } as unknown as KeysharesExports.OfflineBrowser;
    const copier = keyshares.createOfflineCopier({
      registration: () => m.registration,
      readAccount: async (context, options) => {
        m.accountReads.push(performance.now());
        await sleep(m.accountDelay);
        if (!options.isCurrent(context)) {
          return { ok: false, reason: "context-changed" };
        }
        return m.account;
      },
      browser: () => browser,
      readHealth: async (asked: Operator[]) => {
        m.healthReads.push({
          askedAt: performance.now(),
          operators: asked.map((o) => o.id),
        });
        await sleep(m.healthDelay);
        if (m.health === "down") return { ok: false };
        m.healthReplies.push(performance.now());
        const reply = healthyReply(asked);
        if (m.health === "issue") reply[1].isHealthy = false;
        return { ok: true, reply, receivedAt: performance.now() };
      },
      refreshAccount: () => {
        m.refreshes += 1;
      },
      changed: () => undefined,
    });
    // the page shows a command: the copier is told whenever it changes
    let shownKey: string | null = null;
    Object.defineProperty(m, "shown", {
      get: () => shownKey,
      set: (k: string | null) => {
        shownKey = k;
        copier.show(k);
      },
    });
    m.shown = key;
    const request = (
      command = m.command,
    ): KeysharesExports.OfflineCopyRequest => ({
      target,
      command,
      tool: shape.tool,
      operators,
      ...(shape.tool === "dkg" && shape.mode === "pop"
        ? { dkgVersion: DKG_POP_VERSION }
        : {}),
    });
    const view = () => copier.view(operators);
    const go = () =>
      m.wentOn.push({
        at: performance.now(),
        clipboard: m.clipboard,
        copiedKey: view().copiedKey,
      });
    return { m, copier, request, view, go };
  };

  /** A Blob whose text the fake browser reads at once. */
  class FakeBlob {
    readonly type: string;
    constructor(
      readonly parts: string[],
      options?: { type?: string },
    ) {
      this.type = options?.type ?? "";
    }
  }

  /** Runs `body` on fake time; every timer, Date and performance.now. */
  const onFakeTime = async (body: () => Promise<void>) => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    vi.stubGlobal("Blob", FakeBlob);
    try {
      await body();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  };
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const texts = (v: KeysharesExports.OfflinePageView) =>
    [v.stale, v.notice, v.health?.text].filter(
      (t): t is string => typeof t === "string",
    );
  const NOTHING_COPIED = /nothing was copied/i;
  const STALE = /clipboard still holds[\s\S]*do not run it/i;

  it("starts the write inside the click, on the item path, and clears inside the click", async () => {
    await onFakeTime(async () => {
      const p = page({ tool: "dkg", mode: "pop" }, "item");
      void p.copier.copy(p.request());
      // made before anything was awaited, while the click is still on
      expect(p.m.calls.item).toBe(1);
      await pass(20_000);
      expect(p.view().copiedKey).toBe(p.m.key);

      const s = page({ tool: "dkg", mode: "pop" }, "item");
      s.m.writeDelays.push(11_000);
      s.m.refuseClears = true;
      void s.copier.copy(s.request());
      await pass(20_000);
      expect(s.view().stale).toMatch(STALE);
      const before = s.m.calls.clear;
      s.copier.removeStale();
      expect(s.m.calls.clear).toBe(before + 1);
      await pass(1_000);
    });
  });

  it("copies on both paths, for every tool and target, when every input is still current once the write has taken effect", async () => {
    await onFakeTime(async () => {
      for (const shape of SHAPES) {
        for (const path of PATHS) {
          for (const delay of [0, 2_000, 9_000]) {
            const p = page(shape, path);
            p.m.writeDelays.push(delay);
            await Promise.all([p.copier.copy(p.request()), pass(20_000)]);
            const where = `${label(shape, path)}, write after ${delay} ms`;
            expect(p.m.writes, where).toEqual([p.m.command]);
            expect(p.m.clipboard, where).toBe(p.m.command);
            const v = p.view();
            expect(v.copiedKey, where).toBe(p.m.key);
            expect(texts(v), where).toEqual([]);
            expect(p.m.refreshes, where).toBe(0);
          }
        }
      }
    });
  });

  it("asks the health service for a proof ceremony once the account read is in, for exactly its operators, and for no other command", async () => {
    await onFakeTime(async () => {
      for (const shape of SHAPES) {
        const p = page(shape, "item");
        p.m.accountDelay = 12_000;
        await Promise.all([p.copier.copy(p.request()), pass(30_000)]);
        if (shape.tool === "dkg" && shape.mode === "pop") {
          expect(p.m.healthReads).toHaveLength(1);
          expect(p.m.healthReads[0].askedAt).toBeGreaterThanOrEqual(
            p.m.accountReads[0] + 12_000,
          );
          expect(p.m.healthReads[0].operators).toEqual(
            p.m.operators.map((o) => o.id),
          );
        } else {
          expect(p.m.healthReads, label(shape)).toEqual([]);
        }
        expect(p.view().copiedKey, label(shape)).toBe(p.m.key);
      }
    });
  });

  it("copies nothing for a proof ceremony whose health check fails, and keeps the command waiting with a Retry that checks again", async () => {
    await onFakeTime(async () => {
      for (const path of PATHS) {
        const p = page({ tool: "dkg", mode: "pop" }, path);
        p.m.health = "down";
        await Promise.all([p.copier.copy(p.request()), pass(20_000)]);
        expect(p.m.writes, path).toEqual([]);
        expect(p.m.clipboard).toBe("clipboard-sentinel");
        const v = p.view();
        expect(v.copiedKey).toBeNull();
        expect(v.health?.checking).toBe(false);
        expect(v.health?.text).toMatch(
          /could not check[\s\S]*nothing was copied/i,
        );
        expect(v.stale).toBeNull();
        // Retry: checking while the reply is out, gone once the service answers
        p.m.health = "ok";
        p.m.healthDelay = 2_000;
        const retried = p.copier.retryHealth(p.m.operators);
        await pass(500);
        expect(p.view().health?.checking).toBe(true);
        await Promise.all([retried, pass(3_000)]);
        expect(p.view().health).toBeNull();
        p.m.healthDelay = 0;
        await Promise.all([p.copier.copy(p.request()), pass(1_000)]);
        expect(p.view().copiedKey).toBe(p.m.key);
      }
      // an operator the reply names as not ready: no wait behind Retry, the
      // page shows the operators' issues from the reply
      const q = page({ tool: "dkg", mode: "pop" }, "item");
      q.m.health = "issue";
      await Promise.all([q.copier.copy(q.request()), pass(20_000)]);
      expect(q.m.writes).toEqual([]);
      expect(q.view().health).toBeNull();
      expect(q.view().copiedKey).toBeNull();
      // healthy operators on a release other than the one the shown command
      // runs (or a command that names none): nothing is copied
      for (const dkgVersion of [undefined, "4.0.0-hoodi.1"]) {
        const r = page({ tool: "dkg", mode: "pop" }, "item");
        await Promise.all([
          r.copier.copy({ ...r.request(), dkgVersion }),
          pass(20_000),
        ]);
        expect(r.m.writes, String(dkgVersion)).toEqual([]);
        expect(r.m.clipboard).toBe("clipboard-sentinel");
        expect(r.view().copiedKey).toBeNull();
      }
    });
  });

  it("removes a proof ceremony write that takes effect more than 10 seconds after its health reply, on both paths, and holds Next", async () => {
    await onFakeTime(async () => {
      for (const path of PATHS) {
        for (const delay of [AGE_MS + 500, 11_000, 14_000]) {
          const p = page({ tool: "dkg", mode: "pop" }, path);
          p.m.writeDelays.push(delay);
          await Promise.all([p.copier.copy(p.request()), pass(30_000)]);
          const where = `${path} path, write after ${delay} ms`;
          expect(p.m.writes, where).toEqual([p.m.command, ""]);
          expect(p.m.clipboard, where).toBe("");
          const v = p.view();
          expect(v.copiedKey, where).toBeNull();
          expect(v.stale, where).toBeNull();
          expect(v.health?.text, where).toMatch(NOTHING_COPIED);
          await Promise.all([p.copier.next(p.request(), p.go), pass(5_000)]);
          expect(p.m.wentOn, where).toEqual([]);
        }
      }
    });
  });

  it("removes a write that takes effect after the page moved to another command, for every tool and target, and says so", async () => {
    await onFakeTime(async () => {
      for (const shape of SHAPES) {
        for (const path of PATHS) {
          const p = page(shape, path);
          p.m.writeDelays.push(3_000);
          const copied = p.copier.copy(p.request());
          await pass(1_500);
          p.m.shown = p.m.otherKey; // the owner picked another system
          await Promise.all([copied, pass(5_000)]);
          const where = label(shape, path);
          expect(p.m.writes, where).toEqual([p.m.command, ""]);
          expect(p.m.clipboard, where).toBe("");
          const v = p.view();
          expect(v.copiedKey, where).toBeNull();
          expect(v.stale, where).toBeNull();
          expect(v.notice, where).toMatch(
            /command changed while it was being copied, so nothing was copied/i,
          );
        }
      }
    });
  });

  it("keeps a copy of an ssv-keys command or of today's commands that takes effect late while nothing changed", async () => {
    await onFakeTime(async () => {
      for (const shape of SHAPES.filter(
        (s) => !(s.tool === "dkg" && s.mode === "pop"),
      )) {
        for (const path of PATHS) {
          const p = page(shape, path);
          p.m.writeDelays.push(11_000);
          await Promise.all([p.copier.copy(p.request()), pass(20_000)]);
          expect(p.m.writes, label(shape, path)).toEqual([p.m.command]);
          expect(p.view().copiedKey, label(shape, path)).toBe(p.m.key);
        }
      }
    });
  });

  it("warns that the clipboard holds a command that must not be run when the browser refuses to remove it, never saying nothing was copied", async () => {
    await onFakeTime(async () => {
      for (const shape of SHAPES) {
        for (const path of PATHS) {
          const p = page(shape, path);
          p.m.refuseClears = true;
          p.m.writeDelays.push(11_000);
          const copied = p.copier.copy(p.request());
          await pass(1_000);
          p.m.shown = p.m.otherKey;
          await Promise.all([copied, pass(20_000)]);
          const where = label(shape, path);
          expect(p.m.clipboard, where).toBe(p.m.command);
          const v = p.view();
          expect(v.copiedKey, where).toBeNull();
          expect(v.stale, where).toMatch(STALE);
          expect(v.stale, where).toMatch(/retry/i);
          for (const t of texts(v))
            expect(t, where).not.toMatch(NOTHING_COPIED);
          // Next does not go on, whatever the page shows
          p.m.shown = p.m.key;
          await Promise.all([p.copier.next(p.request(), p.go), pass(2_000)]);
          expect(p.m.wentOn, where).toEqual([]);
          expect(p.view().stale, where).toMatch(STALE);
        }
      }
    });
  });

  it("removes a stale command only in a new click, says when the browser refuses again, and tells the reason once it is gone", async () => {
    await onFakeTime(async () => {
      for (const path of PATHS) {
        const p = page({ tool: "dkg", mode: "pop" }, path);
        p.m.refuseClears = true;
        p.m.writeDelays.push(11_000);
        await Promise.all([p.copier.copy(p.request()), pass(20_000)]);
        expect(p.view().stale).toMatch(STALE);
        // nothing is removed without the owner's click
        await pass(30_000);
        expect(p.m.clipboard).toBe(p.m.command);
        // refused again
        p.copier.removeStale();
        await pass(1_000);
        expect(p.m.clipboard).toBe(p.m.command);
        expect(p.view().stale).toMatch(/again did not let/i);
        expect(p.view().stale).toMatch(/do not run it/i);
        for (const t of texts(p.view())) expect(t).not.toMatch(NOTHING_COPIED);
        // allowed: the warning goes, and the reason behind it is now true
        p.m.refuseClears = false;
        p.copier.removeStale();
        await pass(1_000);
        expect(p.m.clipboard).toBe("");
        const v = p.view();
        expect(v.stale).toBeNull();
        expect(v.copiedKey).toBeNull();
        expect(v.health?.text).toMatch(NOTHING_COPIED);
        // a current copy is the only way back to Copied and Next
        await Promise.all([p.copier.retryHealth(p.m.operators), pass(1_000)]);
        await Promise.all([p.copier.copy(p.request()), pass(1_000)]);
        expect(p.view().copiedKey).toBe(p.m.key);
        await Promise.all([p.copier.next(p.request(), p.go), pass(1_000)]);
        expect(p.m.wentOn).toHaveLength(1);
        expect(p.m.wentOn[0].clipboard).toBe(p.m.command);
      }
    });
  });

  it("writes a copy only once a clear asked for before its decision was in has taken effect", async () => {
    await onFakeTime(async () => {
      for (const path of PATHS) {
        for (const order of ["retry-then-copy", "copy-then-retry"] as const) {
          const p = page({ tool: "dkg", mode: "pop" }, path);
          p.m.refuseClears = true;
          p.m.writeDelays.push(11_000);
          await Promise.all([p.copier.copy(p.request()), pass(20_000)]);
          p.m.refuseClears = false;
          p.m.clearDelays.push(3_000);
          const writesBefore = p.m.writes.length;
          let copied: Promise<void>;
          if (order === "retry-then-copy") {
            p.copier.removeStale();
            copied = p.copier.copy(p.request());
          } else {
            // the copy's decision comes in after the Retry click
            p.m.accountDelay = 1_000;
            copied = p.copier.copy(p.request());
            await pass(200);
            p.copier.removeStale();
          }
          await Promise.all([copied, pass(10_000)]);
          const where = `${path} path, ${order}`;
          expect(p.m.writes.slice(writesBefore), where).toEqual([
            "",
            p.m.command,
          ]);
          expect(p.m.clipboard, where).toBe(p.m.command);
          expect(p.view().copiedKey, where).toBe(p.m.key);
          expect(p.view().stale, where).toBeNull();
        }
      }
    });
  });

  it("writes nothing when the page moved to another command while a clear asked for before was on the way", async () => {
    await onFakeTime(async () => {
      for (const path of PATHS) {
        const p = page({ tool: "dkg", mode: "pop" }, path);
        p.m.refuseClears = true;
        p.m.writeDelays.push(11_000);
        await Promise.all([p.copier.copy(p.request()), pass(20_000)]);
        p.m.refuseClears = false;
        p.m.clearDelays.push(3_000);
        const writesBefore = p.m.writes.length;
        p.copier.removeStale();
        const copied = p.copier.copy(p.request());
        await pass(1_000);
        p.m.shown = p.m.otherKey;
        await Promise.all([copied, pass(5_000)]);
        expect(p.m.writes.slice(writesBefore), path).toEqual([""]);
        expect(p.m.clipboard, path).toBe("");
        const v = p.view();
        expect(v.copiedKey, path).toBeNull();
        expect(v.stale, path).toBeNull();
        expect(v.notice, path).toMatch(
          /command changed while it was being copied/i,
        );
      }
    });
  });

  it("withdraws Copied when a clear asked for takes effect after the copy did, and holds Next", async () => {
    await onFakeTime(async () => {
      for (const path of PATHS) {
        const p = page({ tool: "dkg", mode: "pop" }, path);
        p.m.refuseClears = true;
        p.m.writeDelays.push(11_000);
        await Promise.all([p.copier.copy(p.request()), pass(20_000)]);
        p.m.refuseClears = false;
        // a copy whose write takes 3 s, then Retry with a clear taking 5 s
        p.m.writeDelays.push(3_000);
        const copied = p.copier.copy(p.request());
        await pass(1_000);
        p.m.clearDelays.push(5_000);
        p.copier.removeStale();
        await Promise.all([copied, pass(2_500)]);
        expect(p.view().copiedKey, path).toBe(p.m.key);
        await pass(5_000);
        expect(p.m.clipboard, path).toBe("");
        const v = p.view();
        expect(v.copiedKey, path).toBeNull();
        expect(v.stale, path).toBeNull();
        expect(v.notice, path).toMatch(
          /clear you asked for took effect after the command was copied/i,
        );
        await Promise.all([p.copier.next(p.request(), p.go), pass(2_000)]);
        expect(p.m.wentOn, path).toEqual([]);
      }
    });
  });

  it("changes nothing when a refused clear lands after a current copy", async () => {
    await onFakeTime(async () => {
      const p = page({ tool: "dkg", mode: "pop" }, "item");
      p.m.refuseClears = true;
      p.m.writeDelays.push(11_000);
      await Promise.all([p.copier.copy(p.request()), pass(20_000)]);
      p.m.writeDelays.push(1_000);
      const copied = p.copier.copy(p.request());
      await pass(200);
      p.m.clearDelays.push(3_000);
      p.copier.removeStale();
      await Promise.all([copied, pass(5_000)]);
      const v = p.view();
      expect(p.m.clipboard).toBe(p.m.command);
      expect(v.copiedKey).toBe(p.m.key);
      expect(v.stale).toBeNull();
      expect(texts(v)).toEqual([]);
    });
  });

  it("holds Next when an older copy's late write lands after a newer copy, on both paths, and warns when it cannot be removed", async () => {
    await onFakeTime(async () => {
      for (const path of PATHS) {
        for (const refuse of [false, true]) {
          const p = page({ tool: "dkg", mode: "pop" }, path);
          p.m.refuseClears = refuse;
          p.m.writeDelays.push(11_000);
          const older = p.copier.copy(p.request());
          await pass(1_000);
          p.m.writeDelays.push(0);
          const newer = p.copier.copy(p.request());
          await pass(1_000);
          expect(p.view().copiedKey).toBe(p.m.key);
          await Promise.all([older, newer, pass(15_000)]);
          const where = `${path} path, clear ${refuse ? "refused" : "allowed"}`;
          const v = p.view();
          expect(v.copiedKey, where).toBeNull();
          if (refuse) {
            expect(p.m.clipboard, where).toBe(p.m.command);
            expect(v.stale, where).toMatch(STALE);
            for (const t of texts(v))
              expect(t, where).not.toMatch(NOTHING_COPIED);
          } else {
            expect(p.m.clipboard, where).toBe("");
            expect(v.stale, where).toBeNull();
            expect(v.health?.text, where).toMatch(NOTHING_COPIED);
          }
          await Promise.all([p.copier.next(p.request(), p.go), pass(2_000)]);
          expect(p.m.wentOn, where).toEqual([]);
        }
      }
    });
  });

  it("goes on with Next only when the copy is current at the moment it goes on", async () => {
    await onFakeTime(async () => {
      // a proof ceremony: fresh account read, then a fresh health reply
      const p = page({ tool: "dkg", mode: "pop" }, "item");
      await Promise.all([p.copier.copy(p.request()), pass(1_000)]);
      p.m.accountDelay = 14_500;
      p.m.healthDelay = 9_500;
      await Promise.all([p.copier.next(p.request(), p.go), pass(30_000)]);
      expect(p.m.wentOn).toHaveLength(1);
      expect(p.m.wentOn[0].clipboard).toBe(p.m.command);
      expect(p.m.wentOn[0].copiedKey).toBe(p.m.key);
      expect(p.m.healthReads.at(-1)!.askedAt).toBeGreaterThanOrEqual(
        p.m.accountReads.at(-1)! + 14_500,
      );
      // the page moved to another command while the health reply was out
      const q = page({ tool: "dkg", mode: "pop" }, "item");
      await Promise.all([q.copier.copy(q.request()), pass(1_000)]);
      q.m.healthDelay = 3_000;
      const n = q.copier.next(q.request(), q.go);
      await pass(1_000);
      q.m.shown = q.m.otherKey;
      await Promise.all([n, pass(5_000)]);
      expect(q.m.wentOn).toEqual([]);
      expect(q.view().notice).toMatch(
        /command changed while it was being checked/i,
      );
      // the health service went down after the copy
      const r = page({ tool: "dkg", mode: "pop" }, "text");
      await Promise.all([r.copier.copy(r.request()), pass(1_000)]);
      r.m.health = "down";
      await Promise.all([r.copier.next(r.request(), r.go), pass(12_000)]);
      expect(r.m.wentOn).toEqual([]);
      expect(r.view().health?.text).toMatch(/cannot continue yet/i);
      // an ssv-keys proof command: the nonce moved since the copy
      const s = page({ tool: "ssv-keys", mode: "pop" }, "item");
      await Promise.all([s.copier.copy(s.request()), pass(1_000)]);
      s.m.account = {
        ...s.m.account,
        nonce: 65537,
      } as AccountExports.AccountReadResult;
      await Promise.all([s.copier.next(s.request(), s.go), pass(2_000)]);
      expect(s.m.wentOn).toEqual([]);
      expect(s.view().notice).toMatch(/nonce changed/i);
      expect(s.m.refreshes).toBe(1);
      // a command never copied
      const t = page({ tool: "ssv-keys", mode: "pop" }, "item");
      await Promise.all([t.copier.next(t.request(), t.go), pass(2_000)]);
      expect(t.m.wentOn).toEqual([]);
      // and the plain case
      const u = page({ tool: "ssv-keys", mode: "pop" }, "text");
      await Promise.all([u.copier.copy(u.request()), pass(1_000)]);
      await Promise.all([u.copier.next(u.request(), u.go), pass(1_000)]);
      expect(u.m.wentOn).toHaveLength(1);
    });
  });

  it("removes a write that takes effect after a newer click found the account nonce moved, for every tool and target", async () => {
    await onFakeTime(async () => {
      for (const shape of SHAPES) {
        for (const path of PATHS) {
          const p = page(shape, path);
          p.m.writeDelays.push(5_000);
          const older = p.copier.copy(p.request());
          await pass(1_000);
          p.m.account = {
            ...p.m.account,
            nonce: 65537,
          } as AccountExports.AccountReadResult;
          const newer = p.copier.copy(p.request());
          await Promise.all([older, newer, pass(10_000)]);
          const where = label(shape, path);
          expect(p.m.writes, where).toEqual([p.m.command, ""]);
          expect(p.m.clipboard, where).toBe("");
          const v = p.view();
          expect(v.copiedKey, where).toBeNull();
          expect(v.stale, where).toBeNull();
          expect(v.notice, where).toMatch(/nonce changed/i);
          expect(p.m.refreshes, where).toBeGreaterThan(0);
        }
      }
    });
  });

  it("shows Copied only for the command the clipboard holds when an older copy's write takes effect after a newer one", async () => {
    await onFakeTime(async () => {
      for (const shape of SHAPES) {
        for (const path of PATHS) {
          const p = page(shape, path);
          p.m.writeDelays.push(6_000);
          const older = p.copier.copy(p.request());
          await pass(1_000);
          p.m.shown = p.m.otherKey;
          p.m.writeDelays.push(0);
          const newer = p.copier.copy(p.request(p.m.other));
          await pass(1_000);
          const where = label(shape, path);
          expect(p.view().copiedKey, where).toBe(p.m.otherKey);
          expect(p.m.clipboard, where).toBe(p.m.other);
          // back to the first command before its write takes effect
          p.m.shown = p.m.key;
          await Promise.all([older, newer, pass(10_000)]);
          expect(p.m.clipboard, where).toBe(p.m.command);
          expect(p.view().copiedKey, where).toBe(p.m.key);
          expect(p.view().stale, where).toBeNull();
        }
      }
    });
  });

  it("warns while its own clear of a late write is on the way, never saying nothing was copied before it took effect", async () => {
    await onFakeTime(async () => {
      for (const path of PATHS) {
        const p = page({ tool: "dkg", mode: "pop" }, path);
        p.m.writeDelays.push(11_000);
        p.m.clearDelays.push(4_000);
        const copied = p.copier.copy(p.request());
        await pass(12_000);
        expect(p.m.clipboard, path).toBe(p.m.command);
        const v = p.view();
        expect(v.copiedKey, path).toBeNull();
        expect(v.stale, path).toMatch(STALE);
        expect(v.stale, path).toMatch(/removing it/i);
        for (const t of texts(v)) expect(t, path).not.toMatch(NOTHING_COPIED);
        await Promise.all([copied, pass(5_000)]);
        expect(p.m.clipboard, path).toBe("");
        expect(p.view().stale, path).toBeNull();
        expect(p.view().health?.text, path).toMatch(NOTHING_COPIED);
      }
    });
  });

  it("judges its clear of a late write by what took effect in between", async () => {
    await onFakeTime(async () => {
      for (const path of PATHS) {
        for (const refuse of [true, false]) {
          const p = page({ tool: "dkg", mode: "pop" }, path);
          p.m.refuseClears = refuse;
          p.m.writeDelays.push(11_000);
          p.m.clearDelays.push(3_000);
          const older = p.copier.copy(p.request());
          // a newer copy, current, takes effect while the older one's clear is on the way
          await pass(11_500);
          p.m.writeDelays.push(500);
          const newer = p.copier.copy(p.request());
          await pass(1_000);
          const where = `${path} path, clear ${refuse ? "refused" : "allowed"}`;
          expect(p.m.clipboard, where).toBe(p.m.command);
          expect(p.view().copiedKey, where).toBe(p.m.key);
          await Promise.all([older, newer, pass(5_000)]);
          const v = p.view();
          expect(v.stale, where).toBeNull();
          if (refuse) {
            // the clipboard holds the newer, current copy
            expect(p.m.clipboard, where).toBe(p.m.command);
            expect(v.copiedKey, where).toBe(p.m.key);
            expect(texts(v), where).toEqual([]);
          } else {
            // the clear removed it too
            expect(p.m.clipboard, where).toBe("");
            expect(v.copiedKey, where).toBeNull();
            expect(v.notice, where).toMatch(
              /removing it also removed the command copied after it/i,
            );
            await Promise.all([p.copier.next(p.request(), p.go), pass(2_000)]);
            expect(p.m.wentOn, where).toEqual([]);
          }
        }
      }
    });
  });

  it("keeps a newer copy when an older click that wrote nothing is decided after it", async () => {
    await onFakeTime(async () => {
      for (const shape of SHAPES) {
        for (const path of PATHS) {
          const p = page(shape, path);
          p.m.accountDelay = 3_000;
          const older = p.copier.copy(p.request());
          await pass(1_000);
          p.m.shown = p.m.otherKey;
          p.m.accountDelay = 0;
          const newer = p.copier.copy(p.request(p.m.other));
          await Promise.all([older, newer, pass(5_000)]);
          const where = label(shape, path);
          expect(p.m.writes, where).toEqual([p.m.other]);
          const v = p.view();
          expect(v.copiedKey, where).toBe(p.m.otherKey);
          expect(texts(v), where).toEqual([]);
        }
      }
    });
  });

  it("copies nothing while the page shows no command", async () => {
    await onFakeTime(async () => {
      for (const shape of SHAPES) {
        for (const path of PATHS) {
          const p = page(shape, path);
          p.m.shown = null;
          await Promise.all([p.copier.copy(p.request()), pass(2_000)]);
          expect(p.m.writes, label(shape, path)).toEqual([]);
          expect(p.view().copiedKey, label(shape, path)).toBeNull();
        }
      }
    });
  });

  it("copies nothing when the page moved to another registration context while the account was read, and tells a notice only in its own context", async () => {
    await onFakeTime(async () => {
      for (const shape of SHAPES) {
        for (const path of PATHS) {
          const p = page(shape, path);
          const first = p.m.registration;
          p.m.accountDelay = 2_000;
          const copied = p.copier.copy(p.request());
          await pass(1_000);
          p.m.registration = okContext(
            STAGE_HOODI,
            shape.mode === "pop" ? "pop" : "legacy",
            OWNER_B,
          );
          await Promise.all([copied, pass(3_000)]);
          const where = label(shape, path);
          expect(p.m.writes, where).toEqual([]);
          expect(p.view().copiedKey, where).toBeNull();
          // the notice belongs to the context the click was made in
          expect(p.view().notice, where).toBeNull();
          p.m.registration = first;
          expect(p.view().notice, where).toMatch(/nothing was copied/i);
        }
      }
    });
  });

  it("says the browser refused the copy, without blaming the account read", async () => {
    await onFakeTime(async () => {
      for (const path of PATHS) {
        const p = page({ tool: "ssv-keys", mode: "pop" }, path);
        p.m.refuseWrites = true;
        await Promise.all([p.copier.copy(p.request()), pass(2_000)]);
        const v = p.view();
        expect(v.copiedKey, path).toBeNull();
        expect(v.notice, path).toMatch(
          /browser did not let the command be copied/i,
        );
        expect(v.notice, path).not.toMatch(/nonce/i);
        expect(p.m.refreshes, path).toBe(0);
        expect(p.m.clipboard, path).toBe("clipboard-sentinel");
      }
    });
  });

  it("keeps the clipboard and the page in agreement over seeded traces of copies, late writes, clears and Next", async () => {
    // Each trace interleaves copy clicks (writes landing at once, after 2 s
    // or after 11 s), Retry clicks on the warning (clears landing at once or
    // after 1 or 3 s, allowed or refused), changes of the shown command and
    // Next clicks, on a proof ceremony or a proof ssv-keys command, on either
    // clipboard path. After every step:
    // - a command shown as Copied is exactly what the clipboard holds;
    // - a command still on the clipboard that was not current when it landed
    //   (judged by the page model, not by the code) is never shown as Copied
    //   and is warned of; no notice then says nothing was copied;
    // - a command on the clipboard with no warning landed while current;
    // - Next went on only with the shown command copied and on the clipboard.
    const random = prng(SEED);
    const seen = { lateKept: 0, stuck: 0, wentOn: 0, refusedAgain: 0 };
    await onFakeTime(async () => {
      for (let trace = 0; trace < 256; trace += 1) {
        const shape: Shape =
          trace % 2 === 0
            ? { tool: "dkg", mode: "pop" }
            : { tool: "ssv-keys", mode: "pop" };
        const path: ClipPath = trace % 4 < 2 ? "item" : "text";
        const p = page(shape, path);
        const pending: Promise<unknown>[] = [];
        const steps = 1 + Math.floor(random() * 16);
        for (let step = 0; step < steps; step += 1) {
          const r = random();
          const where = `trace ${trace} (${label(shape, path)}) step ${step}`;
          const asked = p.m.shown!;
          if (r < 0.4) {
            p.m.writeDelays.push([0, 2_000, 11_000][Math.floor(random() * 3)]);
            pending.push(p.copier.copy(p.request(p.m.textOf.get(asked)!)));
          } else if (r < 0.55) {
            if (p.view().stale === null) continue;
            p.m.refuseClears = random() < 0.4;
            p.m.clearDelays.push([0, 1_000, 3_000][Math.floor(random() * 3)]);
            if (p.view().stale && /again did not let/i.test(p.view().stale!))
              seen.refusedAgain += 1;
            p.copier.removeStale();
          } else if (r < 0.7) {
            p.m.shown = asked === p.m.key ? p.m.otherKey : p.m.key;
          } else if (r < 0.8) {
            p.m.refuseClears = random() < 0.5;
          } else {
            pending.push(
              p.copier.next(p.request(p.m.textOf.get(asked)!), p.go),
            );
          }
          await pass(1_000 + Math.floor(random() * 3_000));
          const v = p.view();
          if (v.copiedKey !== null) {
            expect(p.m.clipboard, `${where}: Copied`).toBe(
              p.m.textOf.get(v.copiedKey),
            );
          }
          const last = [...p.m.landed]
            .reverse()
            .find((x) => x.text === p.m.clipboard);
          if (last && !last.current) {
            expect(v.copiedKey, `${where}: stale shown as Copied`).toBeNull();
            expect(v.stale, `${where}: stale command not warned of`).toMatch(
              STALE,
            );
            seen.stuck += 1;
          }
          if (last && last.current && shape.tool === "ssv-keys") {
            seen.lateKept += 1;
          }
          if (v.stale !== null) {
            expect(v.copiedKey, `${where}: Copied while stale`).toBeNull();
            for (const t of texts(v)) {
              expect(t, `${where}: says nothing was copied`).not.toMatch(
                NOTHING_COPIED,
              );
            }
          }
          if (last && v.stale === null) {
            expect(last.current, `${where}: unwarned command`).toBe(true);
          }
          for (const w of p.m.wentOn.splice(0)) {
            seen.wentOn += 1;
            expect(w.copiedKey, `${where}: Next`).toBe(asked);
            expect(w.clipboard, `${where}: Next`).toBe(p.m.textOf.get(asked));
          }
        }
        await Promise.all([Promise.allSettled(pending), pass(30_000)]);
        const v = p.view();
        if (v.copiedKey !== null) {
          expect(p.m.clipboard, `trace ${trace} end`).toBe(
            p.m.textOf.get(v.copiedKey),
          );
        }
      }
    });
    // the traces reach the cases that matter
    expect(seen.stuck).toBeGreaterThan(0);
    expect(seen.wentOn).toBeGreaterThan(0);
    expect(seen.refusedAgain).toBeGreaterThan(0);
    expect(seen.lateKept).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// The DKG health check against the replies the deployment API gives
// ---------------------------------------------------------------------------

/**
 * Replies the production API gave, byte for byte (public data, read on
 * 2026-12-17): three Hoodi operators with DKG endpoints, and the health
 * check's answer for them.
 */
const RECORDED_DKG = {
  operators: String.raw`{"operators":[{"id":44,"id_str":"44","declared_fee":"0","previous_fee":"1065200000","fee":"0","eth_fee":"0","public_key":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBb3czbS9jUzJLdGtBQ3U5MG9pSG8KTDNFenVyNHMySGhlL0lITk5QeURTOWMrY1lId3FuZ2hpcmNZRjVSTW1Fa2lKTFMxbFJsOU42OS9RVDNyVDY2RApsSVZ4MTUzTXF0RCtXanhKZUZJNUZwYjZHSXhsQW5qOVJlMEdUOERyUHNSY1hWSW4vR1cvRGFJVlRVcENudUdhCjY3MzhtSFE1WWovUTQ0L21IQ0pIMGNuYVE4c09HL2hvbFVOcjNNWTJIVFQrVHFmZ2EwWkl6Uy9EOE9sVWd0NTkKUGovaXUzWjdNVlcybUZ1c0RGTVBIeGM3SkVoNHhQdVl3c3kyMkQ3eWhkMnY4QjIwVlJZMy94bmFlelVuNGtYZgpPRlhERGhXZTdWS0pFd1NHcEhNYldtWEc1WUdxUXd0N2dRRDlBcFMvWE12TnVOOUhMR0hFYXJUT3ZGaUgvdHQyCnh3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K","owner_address":"0x626Dd8ceb6BE6121982D2EeF2F772455d841047C","address_whitelist":"","is_private":true,"whitelisting_contract":"","whitelist_addresses":["0x90411FAC145033c0F774DDc7932cD829Ab55a718"],"is_valid":true,"is_deleted":false,"is_active":-1,"status":"No Validators","validators_count":0,"network":"hoodi","version":"v4","block":4219440,"location":"","setup_provider":"","eth1_node_client":"Geth","eth2_node_client":"Lighthouse","mev_relays":"Titan Relay, Ultra Sound, Flashbots","description":"Lido x SSV: Dauntless Diplodocus \nHoody testnet \noperator 44","website_url":"https://github.com/alexitprof","twitter_url":"https://x.com/AlexITPROF1","linkedin_url":"","dkg_address":"https://cloud2.alexit.xyz:3030","logo":"https://media-v2.ssv.network/operator_44_v4_hoodi_logo.jpeg","type":"operator","name":"AlexIT","ssv_client":"Anchor","performance":{"24h":0,"30d":0},"created_at":"2026-12-15T15:55:24Z","updated_at":"2026-12-15T18:13:00Z","effective_balance":0,"migrated":true},{"id":41,"id_str":"41","declared_fee":"0","previous_fee":"0","fee":"0","eth_fee":"1778800000","public_key":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBc3VyRmVWUVFHc09UWmtxeU5PM1AKUmE3c2w0bXJWbmxqTjRKL2g3bFR6em5CcjRWQW5nWW5Ib0lOV2hrdXp0NjRxUjBUNkdjLzlWOXNNTEYzSlNMdwpVMWNhbHpVVHBPY2hOVkIxL3lmYm1NVnZJM1ZYZjNWWFlzeXJwaENKcTZiSnJqbDZSYk5tUDMrajBURDJXR1lFClZ4MVFjTStodkhPVWhmcWlOd1ZHTkxsUk11OUFaNWRXWmkwQTlzOUNPYmJjenNnTHV5V3RLeWpqbTlic0JKR3UKSG9lSkhtR1UwU01DZG1CdDRCU1FITnI0MlJRM3hoanJvdFo1cWpYN1FKV2Zja3ZzbHMxZ1FXT2RLVEVZTWFtRApHQWlBeEk4bzF3WWRhQ2UxV01xanhiUFhPQkVHNUU3RGE5Y1pkbzBTcnlZT0c2QVRCSGdaYVNIUnJWWndpd2lyCmx3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K","owner_address":"0x984491297b105548812e0279a679932216E4cd31","address_whitelist":"","is_private":false,"whitelisting_contract":"","whitelist_addresses":[],"is_valid":true,"is_deleted":false,"is_active":-1,"status":"No Validators","validators_count":0,"network":"hoodi","version":"v4","block":4218800,"location":"Germany","setup_provider":"","eth1_node_client":"","eth2_node_client":"","mev_relays":"","description":"","website_url":"https://stakely.io","twitter_url":"","linkedin_url":"","dkg_address":"https://ssv-hoodi-dkg-stakely-02.stakely.io:8443","logo":"https://media-v2.ssv.network/operator_41_v4_hoodi_logo.png","type":"operator","name":"Stakely 02","ssv_client":"SSV Node","performance":{"24h":0,"30d":3.082},"created_at":"2026-12-15T09:59:12Z","updated_at":"2026-12-15T15:54:12Z","effective_balance":0,"migrated":true},{"id":40,"id_str":"40","declared_fee":"0","previous_fee":"0","fee":"0","eth_fee":"1778800000","public_key":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBNDRmYXRieFphd2V0dkhtM2cwdEcKODVWa2NSSWV2NnA4OUszeDhROTBXUmthVFdFZkdvNk1FU08zME40ZTZwNUkvZ0VqbFFXYmFmNWZkOERaTnVqWAp6ek0yRi8rWXVaY3MvVCs5eGlIb3Z2Y2d1NTQ0c0JmTURQb1dVODVVMXlKR3FqSDFCUkhKK3RSR1lyWHN3YjFiClN6WENYSG5DaGFPUFp5Qno0NUx1RGJCUXF5OTdqRSt6L2VPL2pPL01qRkZlT3BRLzM0akJ1Q0czTkJWVWN5SE4KaE5NU2x5dkpMazdMdlRsb1lBRnVyaXkvczgyRVZWaUpuRVhMNXVpVFYzV1JXRlpFYjNKZXhTZFRYKzdCSEdGOApFaE5taHhKWVJacytqaFVhSDhtTW5WWkFuVzVFTzJjSzZJellTR3Fsak55VUo4NDRqczJpN3ErNmRVcUs1bFVtCmt3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K","owner_address":"0x984491297b105548812e0279a679932216E4cd31","address_whitelist":"","is_private":false,"whitelisting_contract":"","whitelist_addresses":[],"is_valid":true,"is_deleted":false,"is_active":-1,"status":"No Validators","validators_count":0,"network":"hoodi","version":"v4","block":4218800,"location":"Germany","setup_provider":"","eth1_node_client":"","eth2_node_client":"","mev_relays":"","description":"","website_url":"https://stakely.io","twitter_url":"","linkedin_url":"","dkg_address":"https://ssv-hoodi-dkg-stakely-01.stakely.io:8443","logo":"https://media-v2.ssv.network/operator_40_v4_hoodi_logo.png","type":"operator","name":"Stakely 01","ssv_client":"Anchor","performance":{"24h":0,"30d":3.082},"created_at":"2026-12-15T09:34:48Z","updated_at":"2026-12-15T15:54:12Z","effective_balance":0,"migrated":true}],"pagination":{"total":3,"pages":1,"page":1,"per_page":3}}`,
  health: String.raw`[{"id":"44","isHealthy":false,"isOutdated":false,"isMultiSig":true,"isEthClientConnected":false,"isMismatchId":true,"version":"v4.0.0-hoodi.0"},{"id":"41","isHealthy":true,"isOutdated":false,"isMultiSig":true,"isEthClientConnected":true,"isMismatchId":false,"version":"v4.0.0-hoodi.0"},{"id":"40","isHealthy":true,"isOutdated":false,"isMultiSig":true,"isEthClientConnected":true,"isMismatchId":false,"version":"v4.0.0-hoodi.0"}]`,
};

describe("the DKG health check against the replies the deployment API gives", () => {
  beforeAll(async () => {
    await loadFor("mac");
  });
  const served = () =>
    (JSON.parse(RECORDED_DKG.operators) as { operators: Operator[] }).operators;
  const health = () => JSON.parse(RECORDED_DKG.health) as unknown[];

  it("accepts the operators that run the pre-release and refuses the one with another ID", () => {
    const byId = (ids: number[]) => served().filter((o) => ids.includes(o.id));
    expect(
      keyshares.checkPopDkgOperators(
        byId([40, 41]),
        health().filter((h) => (h as { id: string }).id !== "44"),
      ),
    ).toEqual({ ok: true, version: DKG_POP_VERSION });
    expect(
      keyshares.checkPopDkgOperators(byId([40, 41, 44]), health()),
    ).toEqual({
      ok: false,
      reason: "operator-issue",
      issues: { 44: "id-mismatch" },
    });
  });
});
