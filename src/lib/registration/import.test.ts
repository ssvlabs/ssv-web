/**
 * Keyshares import and selection of the validators to register.
 *
 * Expected values come from outside the code under test:
 * - the reviewed deployment addresses and the build configuration in the
 *   deployment workflow, read from the file,
 * - the node's fork schedule (proofs from the start of Hoodi epoch 143616,
 *   registrations held two epochs before it) and its share layouts: a 96-byte
 *   signature followed, per operator, by a 48-byte share public key and a
 *   256-byte encrypted key, plus a 96-byte proof per operator in the proof
 *   layout,
 * - the registration limits per transaction: with proofs 65, 40, 28 and 20
 *   validators for 4, 7, 10 and 13 operators, without proofs 80, 40, 30 and
 *   20,
 * - keyshares files written by the released SDK's own writer (the writer the
 *   offline ssv-keys release uses), the same file shape the DKG release
 *   writes, and real files from both producers with what each producer was
 *   given and the node verifier's verdict on every item, recorded when the
 *   files were made,
 * - validator public keys derived by the legacy SDK, not by the code under
 *   test.
 *
 * Tests named "legacy: ..." use only modules that already exist before the
 * import changes, so the same file also measures the base revision. The new
 * modules are imported dynamically for that reason.
 */
import { createHash, createPublicKey, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { SSVKeys } from "@ssv-labs/ssv-sdk/keys";
import {
  createShares as releaseCreateShares,
  KeyShares as ReleaseKeyShares,
  KeySharesItem as ReleaseKeySharesItem,
} from "ssv-sdk-hoodi/keys";
import { getAddress, type Address } from "viem";

import type * as ContextExports from "./context";
import type * as ImportExports from "./import";
import type * as SelectionExports from "./selection";

type ContextModule = typeof ContextExports;
type ImportModule = typeof ImportExports;
type SelectionModule = typeof SelectionExports;
type RegistrationContext = ContextExports.RegistrationContext;
type ImportedValidator = ImportExports.ImportedValidator;
type ImportState = ImportExports.ImportState;

// The existing file reader's imports reach browser-only modules; they are
// replaced here.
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
/** The registry an older DKG build signs for; no deployment uses it. */
const OLD_DKG_REGISTRY = "0x58410Bef803ECd7E63B23664C586A6DB72DAf59c";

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
const LEGACY_CAPS: Record<number, number> = { 4: 80, 7: 40, 10: 30, 13: 20 };

const PROOF_FILE_VERSION = "v2.0.0";
const LEGACY_FILE_VERSION = "v1.1.0";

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

const DEPLOYMENTS = {
  hoodi: { entry: PROD_HOODI, registry: PROD_REGISTRY, other: "hoodi-stage" },
  "hoodi-stage": {
    entry: STAGE_HOODI,
    registry: STAGE_REGISTRY,
    other: "hoodi",
  },
} as const;
type DeploymentName = keyof typeof DEPLOYMENTS;

const CLOCKS = {
  legacy: { head: HOLD_START - 1, finalized: HOLD_START - 800 },
  hold: { head: HOLD_START, finalized: HOLD_START - 800 },
  pop: { head: ACTIVATION + 900, finalized: ACTIVATION },
} as const;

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

const sha256Hex = (bytes: Uint8Array | string) =>
  `0x${createHash("sha256").update(bytes).digest("hex")}`;
const utf8 = (text: string) => new TextEncoder().encode(text);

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
/** Registered operator keys are base64 of a PKCS#1 PEM. */
const OPERATOR_KEYS = rsaPool.map((k) =>
  Buffer.from(k.publicKey).toString("base64"),
);
const operatorsFor = (count: number) =>
  OPERATOR_IDS.slice(0, count).map((id, i) => ({
    id,
    operatorKey: OPERATOR_KEYS[i],
  }));
const idsFor = (count: number) => OPERATOR_IDS.slice(0, count);

/** What the operator API serves for one operator. */
const apiOperator = (
  id: number,
  publicKey: string,
  extra: Record<string, unknown> = {},
) => ({
  id,
  public_key: publicKey,
  is_deleted: false,
  validators_count: 0,
  is_private: false,
  ...extra,
});
const apiOperatorsFor = (count: number) =>
  operatorsFor(count).map((o) => apiOperator(o.id, o.operatorKey));

/** A disposable validator secret below the group order, from the seed. */
const validatorSecret = (label: string) => {
  const secret = createHash("sha256")
    .update(`${SEED}:validator:${label}`)
    .digest();
  secret[0] &= 0x3f;
  return `0x${secret.toString("hex")}`;
};

/** The validator public key by the legacy SDK, independent of the code under test. */
const publicKeys = new Map<string, string>();
const legacyPublicKey = async (label: string) => {
  const known = publicKeys.get(label);
  if (known) return known;
  const threshold = await new SSVKeys().createThreshold(
    validatorSecret(label),
    operatorsFor(4),
  );
  const key = threshold.publicKey.toLowerCase();
  publicKeys.set(label, key);
  return key;
};

type FileItem = {
  data: Record<string, unknown> & {
    operators: { id: number; operatorKey: string }[];
  };
  payload: { publicKey: string; operatorIds: number[]; sharesData: string };
};
type KeysharesFile = { version: string; createdAt: string; shares: FileItem[] };

const created = new Map<string, FileItem>();
/** One item from the released SDK's creation and writer. */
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

const proofFile = (
  shares: FileItem[],
  version = PROOF_FILE_VERSION,
): KeysharesFile => ({
  version,
  createdAt: "2026-12-16T00:00:00.000Z",
  shares,
});

/** A multi-validator file with consecutive nonces from `first`, labels `${prefix}-i`. */
const multiFile = async (
  prefix: string,
  network: DeploymentName,
  count: number,
  first: number,
  validators: number,
) =>
  proofFile(
    await Promise.all(
      Array.from({ length: validators }, (_, i) =>
        releaseItem(`${prefix}-${i}`, network, count, first + i),
      ),
    ),
  );

/** The same item without its proofs: the legacy layout, a valid signature. */
const withoutProofs = (item: FileItem): FileItem => {
  const n = item.payload.operatorIds.length;
  const copy = structuredClone(item);
  copy.payload.sharesData = item.payload.sharesData.slice(
    0,
    2 + 2 * legacyLength(n),
  );
  delete copy.data.chainId;
  delete copy.data.contractAddress;
  return copy;
};
const legacyFile = (shares: FileItem[]): KeysharesFile =>
  proofFile(shares, LEGACY_FILE_VERSION);

const bytesOf = (content: unknown) => utf8(JSON.stringify(content, null, 2));

/** Flips one byte of the shares data at a byte offset. */
const flipByte = (hex: string, offset: number) => {
  const at = 2 + offset * 2;
  const byte = (parseInt(hex.slice(at, at + 2), 16) ^ 0x01)
    .toString(16)
    .padStart(2, "0");
  return `${hex.slice(0, at)}${byte}${hex.slice(at + 2)}`;
};

// ---------------------------------------------------------------------------
// Real producer files
// ---------------------------------------------------------------------------

/**
 * Files written by the offline ssv-keys release and by DKG ceremonies of the
 * DKG release (and once by an older DKG build that signs for an old registry),
 * with disposable operators and keys, and one legacy file from the legacy SDK.
 * The record holds what each producer was given and the node verifier's
 * verdict per item and deployment, measured when the files were made.
 */
const PRODUCER_OPERATOR_KEYS: Record<number, string> = {};
const PRODUCER_FILES: Record<
  string,
  {
    record: {
      producer: string;
      owner: string;
      nonce: number;
      network: DeploymentName | null;
      registry: string | null;
      operatorIds: number[];
      validatorKeys: string[];
      nodeVerdicts: Record<string, boolean[]>;
      sha256: string;
    };
    text: string;
  }
> = {
  "c-hoodi-single-4": {
    record: {
      producer: "C",
      owner: "0x1111111111111111111111111111111111111111",
      nonce: 65535,
      network: "hoodi",
      registry: "0x80b1D93D1b27d0C2f6Bf11F8A29337537De575d2",
      operatorIds: [11, 25, 37, 42],
      validatorKeys: [
        "0x91c93dc29743848b6e76daba8fe76a096f2a854766cfd9f3f7d36f02b36bea6eeaeffffbeaa51ce588b26c35fdfb7a2f",
      ],
      nodeVerdicts: { hoodi: [true], "hoodi-stage": [false] },
      sha256:
        "23d2809a3867aba7a4317431bd6dde64f3316bab5ec8bdc897251d4fb3d8997d",
    },
    text: '{\n  "version": "v2.0.0",\n  "createdAt": "2026-12-16T05:54:20.676Z",\n  "shares": [\n    {\n      "data": {\n        "ownerNonce": 65535,\n        "ownerAddress": "0x1111111111111111111111111111111111111111",\n        "publicKey": "0x91c93dc29743848b6e76daba8fe76a096f2a854766cfd9f3f7d36f02b36bea6eeaeffffbeaa51ce588b26c35fdfb7a2f",\n        "operators": [\n          {\n            "id": 11,\n            "operatorKey": "LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBb0RSdTc1aHNERWd4a0duU1M3RmMKTWpzMURrc3VMdXpXdVpzL0RGN1BYSzJ2cy9qTzQyNjJXMTFPbHgxQ0VKclN3Sk1XYlRRUjd0NFJsYnVQNC9taAp2emdsRjFJSUVsc0JNZGw5bnZJdFFRd1hONnJGVlN5QVhZV05jKzJMbEV1UmNTZDhlbGU1OEVrbDJ1YkRKcGpZClpaR2FmUHk2dWFkdEdvNHR0N3E4UEZnREtsSHRoY1d1MmE0NE5lQ3QxdkczZGNqOHR6M1pHdUp5S1B4emJXalQKVlNXckkrYWtwc09JdE9icGh3b3VKQXBVdGJ3MTc4QnZLdE4yMXZORDlQcmhoTUw0QlJXUVNqdVlaNTRQeHNSLwpncEdkY2dLZitVNjAyOE5aa0VvWEEwc0F6dDBvZ0JId2xvZlFJOExhYUhWZ3ZVcXlXV1pPa2hVcVlNSGFIOHk0Cnp3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"\n          },\n          {\n            "id": 25,\n            "operatorKey": "LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBb0xLQU95MndjZElRMWV4L25Cc2kKemdFSHVqbHMra2l0SlU1SmR3c1pCMkliU2Y4RjdoY0FaMTY5Znh0R1BNT2lpL1FzRmtNdk9za2p0YWpvUUJOVwpKU09FNGRpdzcxYjNDN1pyVjV0TWl1dUtJaTRkSHl6R2RXSmhUclQzN2R5UXRDVDd3cE85SlpnUmFvZ3VHSTBpCjhsK3RqVVM5WlNtVG8vd1BXcFB2VXJ0OWlYaUlqVGswamV0SmZWdXNCaU1UUDY4NSttL0NMeXZEakxldm5RQ2wKcWw1NUhzZHlOR2V3M1VRY2FxSmhnQVVsMkJ6YTEyREhtVENSUE1PY2YwaDVWMHBEak9zV0l1dHVRRXJEUm91ZgoxOGpqdXFOSndMYUhDUnZNaDBBeXNGTTFTS3RBeXZibVhkdWJ5SmxVQXR2WjVlT2VLWHpKcGJjZGJucnk3Mm5JCkVRSURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"\n          },\n          {\n            "id": 37,\n            "operatorKey": "LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBd05aRFVObjVCc1JtNXVGTG1BMS8KZWNLdGdta3JYSzdLZGM2K0twNUZRZTR1SGNCUHdhRzNtK21wMFpET09iUklSRGlvUmNKU1lEaWJGb1M1aXIyMApNSFQ1WUxpd2I0b0RrY2p6Rm1qS1NsaHVid1lvcjFGa1dzVHlOdVNtY05pVXpIcndZNjJhZlQ4YzBlazk0c2FKCjdVbjRkaVhseUFRYU5yTXNEbSswZTdScHVjMSsyMXhHRGhKSEc0SlpDNHBEL1c2U0ZCeUV1Nm91VkJuWVRKWkYKOWk1ajE5amZKNFM2RXl1UzJwMXpaOVhGZFlIUjArY25hOGE4TElnUEd1RG5XMmpXd2Nka1BXbjQ2elV2NmJLOApNMGRIWkFPd2NiR2ZTVHh2OXREaFpiMDlTTzVOVkxQSDIyUDVrelRVTHM5NXdLNkcvWXkwM1R0TEphUDNKQW10CkJ3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"\n          },\n          {\n            "id": 42,\n            "operatorKey": "LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBcXFQRjYwdHZNcDkwMkE0MmpLLzAKbVpOcHlNSHVFUW9sQm5CRmJ5aitmaWdTWjROSU5GdURFazIreGFreEZxWHhRZlJ5ckdZR3poZDNnYnFTVFNQMAo0dWw4M1g0UVNsdlJvQmZ6ckcyenRMK2JvSy9zZDltd1JpTUxhNEhnVlhmUWZNOGNJT2FoalEzUXRtREE3MXJVCnlpRlYxVlAxd0I3YTFJcXVnRm9lWVNzbEZQNC9JVUhrZEtsTEJ4dXdET2JxM29YdDBDemtTRXJOQUdiQWtLK0kKV2lVNFVCQlJHcVhRTmJ4YUpPeHNPclVQL1laTUV3TDR6b2t3SHlQL0tTUm1Ma0xkL2V6WDJGVHdqY1NpWVNxMApDalJnSmZBcHhMUVJoZmNxR2FSTnNZZ1NJejhwcWpyNkwxZDh4UXRoYTFzTjdGWkYzNVZwdC9kV0xXK292Y3c1CmR3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"\n          }\n        ],\n        "chainId": 560048,\n        "contractAddress": "0x80b1D93D1b27d0C2f6Bf11F8A29337537De575d2"\n      },\n      "payload": {\n        "sharesData": "0x88e9556098989c0019bae33582759c9ef6410ba78e85d70cd5f12510b2e593abd3447bd53bae0ae737ba30ad21aff780067130b1c1e5dbe41a81922eb5467dd8415c16d1c9a20026030ee6668abb77df0878324054b0093408a2ebbe7314f2b198a6dcd73c63707167003f8db97643a765f6a1a39babaacdb9f01e9c60349f83be57150d5558e9659b8a09f12af225d0b724141cdf40402f71ade0feb720a7f92753f4fa7ec78e9b1170364d82435535c7007f01cdba82b27dd6297e389903f7b59fb1da5ab89b888bcafccabcc9e70ed4f197ea0242853389d88e40c643964c2a2a06b4a7630bde6fdee02c9f78de83a565146549365dd0ca45f1924235bc3448e8b022412c2fb6958c2aeabea478d772978ddb476ddff666ad12e4a55e5d0930c6146d5d7dcb8d8c8849540dc4937707461c17b3278bd0a633166620a6c326d1361042976bb10587660126bd57cf6110fa18982967da0ab5a092de384d5183267c3caeae1d9ed82c00a593c7151e08a14755e512dab8a4118c97808f39b54e7845e57ba1ac262cba9704d85c8084174561a3c857eb0eda3d99ebdc19e42eb45dbc2aa176afee20feb7ba2d59f885493424cdb80ba8a1d12f9449aa503dc6e117752a840319b559032742906711f5d9881c52fe3fb859198eb2ee70581224a44d75089206d480519bfe5e58695d04285003904cd93b05348999de808f1caa268f68633e05add53e69746746182625f73dad2cd8d56a29230961d7241f1160c083b0a9d82fe72388508b5534ee98e85c5ad0f915851605c576b402ecd363c46895f5f7cf054ce9cae690acffb9a96c7c0c046da4988ae96c9bbcfd815b987600d3efe927d4725011fd200338ff12bbb2fe627133186c091beeac42846004bbecedaac58d7c1182e50a6d6f3aa9fbe8f7b429c9d790fb2139a89457602109e8ce8a32ff533e955cd1f1549c444aa954e237fe86f52e6ef9d4a1c230bfb740322b0161ad051929c643f77316a10907c3346ec91a6451acc9a2cc915aa45e6f69a41015b470552747815d7df2e1329bc13d8b5859ed03104e90b31c3fa42ba4a023b774742bc7321943001258af81013b93915bf947887d83e1a3d7af0f70937e05123a6ec85d23245751d5e8df053453a3d05bcf4f75d425985c026a8fbb9455c13fdd75c5c98eab69ac6053d4469317716a61170786aed933ed1dc319de0e7c48f1f1acca7896d8b438ebb8649d3e5f35868a28dd4b8115c579d4793b4507cca051d5f383da7adf369896befaa5e96c8c8e2d1f5508616236542b5088d0a4f33eecbce757d12c4b27caa4d72253dd42a4ac22cad1fb1a4f48860e3e8ab5f8746e123f55b2620ecdf6493315888d45ff2215c2b8d4d8cea3bcd723cbcea95612bf19c38019868e7f7ca8f9e499366d660f4de1c373525e4aea66456e7d39990f385ad8bbbf946a50243119572ae4895a90e1cd3692d807184b9356c036eee9d6fe224b6629bf9b9595d2f090bc5799d6afc11e265a64108d57dee6e6b47e6f09ef43a6c44b2a6b72c1bac9d4f2ba449e37976705acc7b04edbf23c691ea8a6c1d64a69221d345ebc0def54dd2fb021913a8035de37d03f49b9f6e155792c04bdabf2d309d0692711b1643471eebb203cb95a81c6a1801d350dd00473b55839ce9bf7b8c0d893cceaa9ab9e36cc4c01587b30714172582099d80b60873370c4a51be64afe7720798e95c73d660a77e3ad57ca5ec4d7cee945924e1d21e4ed9e56d133150fc9d15efc925e407a7186a5aa6ef105f72790b0a2403f196a21bf8fcf888f87fcb17bbcd41347f6ca9a4a0d6befc0a732544b26d04afe5ec72b0ac9254c8d8a5b0f8ef2df1ad6b0d1b38c6071e4e0f103ce55b3835b1a138f7100aa13f6299386601dc5f90d21fca5f789c76cec1206f9c77d9acd3fc7510b8fc792de7959d53e6f1903f4248601e43664b42fb66e7da170067fd8ff9a33dfc50991f5ea94e3de34bed0384c36d35b9cd82d682e3ed894e2fd5bb5cbca97c1efc02fa0bd4897cba8a49f06b51d5580c642df7a110b4c9dc41a856d5ddb6349f4078ef5723987ef201d2d7186cd59997fe063a5e343b2db07eecae79a5cffe856459f0b35b2d294974f8dc046aa3cdf0781912afb851a8e75e58dedd261f62cff6d4f781ed545d3bb0f49b1ce0ebbcaf9eae410570db14eeb362af3e8604cfe303263c02a5980813620746ac83d85ca5650f2bd58caad878f0eb0a84959f2d02e7d178c63a1a930e2604a894ee3ccdb2b9b4fc0884353310cde5767fdda381df6650ce9dc83abc4e01273ab89093a3015db64def00090c323e3ae2f1dab8524a0fc1bacf4436cdbc23f6ee3881255d4a566ebf550e74af640c5df499866b85a86400c2165",\n        "publicKey": "0x91c93dc29743848b6e76daba8fe76a096f2a854766cfd9f3f7d36f02b36bea6eeaeffffbeaa51ce588b26c35fdfb7a2f",\n        "operatorIds": [\n          11,\n          25,\n          37,\n          42\n        ]\n      }\n    }\n  ]\n}',
  },
  "d-hoodi-multi-4": {
    record: {
      producer: "D",
      owner: "0x1111111111111111111111111111111111111111",
      nonce: 65535,
      network: "hoodi",
      registry: "0x80b1D93D1b27d0C2f6Bf11F8A29337537De575d2",
      operatorIds: [11, 25, 37, 42],
      validatorKeys: [
        "0xa8ccd4d3c2820e3c176a6c00081d8c3c89be93cb3713ccea932aa4113a91bbcded66cbcf134d5abebd3162ffd27e7799",
        "0xb6c7fa7acc0dba1b08f9be2d4945c69125213112c79e68be864662ca5f6a0e421437ffcbe7512d08b30c44f9863830ef",
      ],
      nodeVerdicts: { hoodi: [true, true], "hoodi-stage": [false, false] },
      sha256:
        "3819153a4158ebdde115043bc52c673604e2e284afa9265bf587921578ab0b3e",
    },
    text: '{"version":"v2.0.0","createdAt":"2026-12-16T05:55:18.219484719Z","shares":[{"data":{"ownerNonce":65535,"ownerAddress":"0x1111111111111111111111111111111111111111","publicKey":"0xa8ccd4d3c2820e3c176a6c00081d8c3c89be93cb3713ccea932aa4113a91bbcded66cbcf134d5abebd3162ffd27e7799","operators":[{"id":11,"operatorKey":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBb0RSdTc1aHNERWd4a0duU1M3RmMKTWpzMURrc3VMdXpXdVpzL0RGN1BYSzJ2cy9qTzQyNjJXMTFPbHgxQ0VKclN3Sk1XYlRRUjd0NFJsYnVQNC9taAp2emdsRjFJSUVsc0JNZGw5bnZJdFFRd1hONnJGVlN5QVhZV05jKzJMbEV1UmNTZDhlbGU1OEVrbDJ1YkRKcGpZClpaR2FmUHk2dWFkdEdvNHR0N3E4UEZnREtsSHRoY1d1MmE0NE5lQ3QxdkczZGNqOHR6M1pHdUp5S1B4emJXalQKVlNXckkrYWtwc09JdE9icGh3b3VKQXBVdGJ3MTc4QnZLdE4yMXZORDlQcmhoTUw0QlJXUVNqdVlaNTRQeHNSLwpncEdkY2dLZitVNjAyOE5aa0VvWEEwc0F6dDBvZ0JId2xvZlFJOExhYUhWZ3ZVcXlXV1pPa2hVcVlNSGFIOHk0Cnp3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"},{"id":25,"operatorKey":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBb0xLQU95MndjZElRMWV4L25Cc2kKemdFSHVqbHMra2l0SlU1SmR3c1pCMkliU2Y4RjdoY0FaMTY5Znh0R1BNT2lpL1FzRmtNdk9za2p0YWpvUUJOVwpKU09FNGRpdzcxYjNDN1pyVjV0TWl1dUtJaTRkSHl6R2RXSmhUclQzN2R5UXRDVDd3cE85SlpnUmFvZ3VHSTBpCjhsK3RqVVM5WlNtVG8vd1BXcFB2VXJ0OWlYaUlqVGswamV0SmZWdXNCaU1UUDY4NSttL0NMeXZEakxldm5RQ2wKcWw1NUhzZHlOR2V3M1VRY2FxSmhnQVVsMkJ6YTEyREhtVENSUE1PY2YwaDVWMHBEak9zV0l1dHVRRXJEUm91ZgoxOGpqdXFOSndMYUhDUnZNaDBBeXNGTTFTS3RBeXZibVhkdWJ5SmxVQXR2WjVlT2VLWHpKcGJjZGJucnk3Mm5JCkVRSURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"},{"id":37,"operatorKey":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBd05aRFVObjVCc1JtNXVGTG1BMS8KZWNLdGdta3JYSzdLZGM2K0twNUZRZTR1SGNCUHdhRzNtK21wMFpET09iUklSRGlvUmNKU1lEaWJGb1M1aXIyMApNSFQ1WUxpd2I0b0RrY2p6Rm1qS1NsaHVid1lvcjFGa1dzVHlOdVNtY05pVXpIcndZNjJhZlQ4YzBlazk0c2FKCjdVbjRkaVhseUFRYU5yTXNEbSswZTdScHVjMSsyMXhHRGhKSEc0SlpDNHBEL1c2U0ZCeUV1Nm91VkJuWVRKWkYKOWk1ajE5amZKNFM2RXl1UzJwMXpaOVhGZFlIUjArY25hOGE4TElnUEd1RG5XMmpXd2Nka1BXbjQ2elV2NmJLOApNMGRIWkFPd2NiR2ZTVHh2OXREaFpiMDlTTzVOVkxQSDIyUDVrelRVTHM5NXdLNkcvWXkwM1R0TEphUDNKQW10CkJ3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"},{"id":42,"operatorKey":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBcXFQRjYwdHZNcDkwMkE0MmpLLzAKbVpOcHlNSHVFUW9sQm5CRmJ5aitmaWdTWjROSU5GdURFazIreGFreEZxWHhRZlJ5ckdZR3poZDNnYnFTVFNQMAo0dWw4M1g0UVNsdlJvQmZ6ckcyenRMK2JvSy9zZDltd1JpTUxhNEhnVlhmUWZNOGNJT2FoalEzUXRtREE3MXJVCnlpRlYxVlAxd0I3YTFJcXVnRm9lWVNzbEZQNC9JVUhrZEtsTEJ4dXdET2JxM29YdDBDemtTRXJOQUdiQWtLK0kKV2lVNFVCQlJHcVhRTmJ4YUpPeHNPclVQL1laTUV3TDR6b2t3SHlQL0tTUm1Ma0xkL2V6WDJGVHdqY1NpWVNxMApDalJnSmZBcHhMUVJoZmNxR2FSTnNZZ1NJejhwcWpyNkwxZDh4UXRoYTFzTjdGWkYzNVZwdC9kV0xXK292Y3c1CmR3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"}],"chainId":560048,"contractAddress":"0x80b1D93D1b27d0C2f6Bf11F8A29337537De575d2"},"payload":{"publicKey":"0xa8ccd4d3c2820e3c176a6c00081d8c3c89be93cb3713ccea932aa4113a91bbcded66cbcf134d5abebd3162ffd27e7799","operatorIds":[11,25,37,42],"sharesData":"0x911fb7e28f20dfc79f2da6f2acd169a8ec0cc52d07a51464604059ae8530809edb26075a0f856a7fcde88610b7845e850ff021584f22d49bbf05b1ee4551fe41903fc7352a4f77c344ca3469601c1354e40f1d8ecf395a4725a049b2e3b6815c922deecd8a4075ce809b665f799dc1d7cbd50567dc035ca000088852eebc8e46a7c43d0a80f2f9cc78c6b6e2b181c96fb750a939cf3cd7b725444d3b3a40f2c1eb126851319dfbada93215d3dd275119f135c3b5e0eb931d5fba7107bf79729ab58451d1a8cf41051901eaa53b19b532844db3148499009e580b710b0cf0a17e75448f08e83cabfd6fc0021554f8a4d8a28ddbeb7d560cf0777dcb5ea7992f61ff411435261e3749b4fe8b02982583f933df3c714085fd1ed9d53381b065665d0df56bf6b82762d7dfb6505ee21af822032d7f8343327954476260160130fb84849f2783566f0715804c69336659836a617691d769bc606e3573340f5ea7c2b63f1604e083ebc5fff5a7c8d004422016799c0a0439679330900bedda032c18f6f83737e978f32043076d6e67dd10aa235ba8a92c2f298e1a7846ccf29e2a06df3acc127191612a5bcbb4692e3efb7454e2d8f21d2929d242fbdb3f6397401737c28c5a5c2ef41d2bd14031cbb56e6df5eb220af09daeaf376a9dc84a66a30ae523ba3f188bfea5e40b1bbf5b9f495bb30f8cf2c3c284673f38fda756ea228b4138eb9331fd5313b5822282bfb3baf478e56ed1b6f2739d3512b90c23b1feb7bd94ece0648db965bf4d38e61929c3d8ff4a840df38322e65e3008a9a1e9a06be837f25992f6102b80fd97692b25cab77b9f0641a0201a36d1f556ce07f3184004b5a39448fec6ed9f21ef854d0e141f2b468a3405e11d2bb2b0732185c320cddd3d15ec7c9b3718e4c2612e81f5e91e2070bc2f2c294e49c2cf45aea8339af91ddf51880cdec348eba5669929f42693c0ecacfdd28ebdff872c2a21eb08eaea3660cbc1016d005cbedcbc36f711ededfedbcb99d8675003dfc1b55bfd898507332dc9cf11628c26ec5046ebb5240bbfabda9c5b9d6c3a04cc3b04014b4c70ea2c49ab3a355c45d855a137baa23281b634d9a59cf068ec93638b7c1de88338804b0c0173b7da12e18f837fe80f9e907bd8ed0719186c60525061d354503dbe7dddcf35b96947b802b38cbd008fa5b59d1ad970534f62f8851191e5b5e711525b1438ea370efac04ae91c5caa148a9ae150d2a94cb99b601d6f241458fee05a3d11d6bca654e92401bda2c74581dc2541bf63558f2d9a36de308685e258af545f325c99f1a49b9c93d054c3b05a3fd713b1d9c366854a92da94bfd7835665e0503f8bd6af9ab0dbf6fad4bc1161f9f169f4bddb324de574fb7a72494125efcc03278181177eb6b049102d79633368b8101eb26adf66358f38c126f4308510b7688970ebb4afa5a78075143f981394366e7936f3abf81c893a1b1c9daf31bc0ce59d9c581791083f462422205166c8fa1563c20d2894c416ba78aabf10923855d9180376d09c3888213d04749179aade7ff759425e83387047771d4a1697062ec1205e4a8932f4aaab996cc6be36c960c1def70845db6758c536ceacde03d696641cc77024e78e69759ffe6cc6c72121c1264398770f0e2a698798bfd811ecdb7506b0c99f87a2c9cc1dd5d014b8d10a1ba6672d03e6587b5c459ab6fb13d670b6ad9bc105f5754d6a72624823e69fe5763e521aa083eaacee09fe37c656d38de84daba2f3d61e32158406994fbeafcc5862b0b0f1dcab002dc49cd49015866b4b9b6aaebbb633dc76fe5b969b3ca02f6e48709b119d72306ceb19f05a2cfbd591cda37dc97dbeaa2e17a9cf3642b330ef5ef5943ed2608ce1838a562c82078f0782c8e974c1f5558cf6fac9ea99aaa75d4f17842fe107cddc19cd7978c92e85462a5cb9949a24089c9924bce5ae756816efc691640c0be9c26866da00fe8eda9700b4529e999bfa30d6154745f9de3c6ec6f72f0c478e877eadcd1b8c09b3738c398fa1305d60dd20275a91e41c439e372f02269bb3107d18854edfc78b9e417fcd3234536b504e1bec13ee649f4fea549c51378a5555d67971bab1fe7152e1b34280f78b281541badc9331f290f5aca3fadaa71a3d0123f3b9e33d7a9df0c6e1d82a44446c74b92e6c9856c7980fafcc830c5b765e8d3d4fb0874684468009751d329eb9dcf4ce905b584084dc855bb64ceeadd6fa36f474ad7620aa38bc07d939a107ec0c5cada714e0613696d37a0e33c1627cbff8f05a49e9e9792ee7e36c4a6de76f1fc1be3da48cc76b3a554fc969139af7130a18f1cb120115a24e84d8dad7c5e987198365a9c4ce28b06bc44384fde66704b0cb8b6df3e1cd24973e8cc4"}},{"data":{"ownerNonce":65536,"ownerAddress":"0x1111111111111111111111111111111111111111","publicKey":"0xb6c7fa7acc0dba1b08f9be2d4945c69125213112c79e68be864662ca5f6a0e421437ffcbe7512d08b30c44f9863830ef","operators":[{"id":11,"operatorKey":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBb0RSdTc1aHNERWd4a0duU1M3RmMKTWpzMURrc3VMdXpXdVpzL0RGN1BYSzJ2cy9qTzQyNjJXMTFPbHgxQ0VKclN3Sk1XYlRRUjd0NFJsYnVQNC9taAp2emdsRjFJSUVsc0JNZGw5bnZJdFFRd1hONnJGVlN5QVhZV05jKzJMbEV1UmNTZDhlbGU1OEVrbDJ1YkRKcGpZClpaR2FmUHk2dWFkdEdvNHR0N3E4UEZnREtsSHRoY1d1MmE0NE5lQ3QxdkczZGNqOHR6M1pHdUp5S1B4emJXalQKVlNXckkrYWtwc09JdE9icGh3b3VKQXBVdGJ3MTc4QnZLdE4yMXZORDlQcmhoTUw0QlJXUVNqdVlaNTRQeHNSLwpncEdkY2dLZitVNjAyOE5aa0VvWEEwc0F6dDBvZ0JId2xvZlFJOExhYUhWZ3ZVcXlXV1pPa2hVcVlNSGFIOHk0Cnp3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"},{"id":25,"operatorKey":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBb0xLQU95MndjZElRMWV4L25Cc2kKemdFSHVqbHMra2l0SlU1SmR3c1pCMkliU2Y4RjdoY0FaMTY5Znh0R1BNT2lpL1FzRmtNdk9za2p0YWpvUUJOVwpKU09FNGRpdzcxYjNDN1pyVjV0TWl1dUtJaTRkSHl6R2RXSmhUclQzN2R5UXRDVDd3cE85SlpnUmFvZ3VHSTBpCjhsK3RqVVM5WlNtVG8vd1BXcFB2VXJ0OWlYaUlqVGswamV0SmZWdXNCaU1UUDY4NSttL0NMeXZEakxldm5RQ2wKcWw1NUhzZHlOR2V3M1VRY2FxSmhnQVVsMkJ6YTEyREhtVENSUE1PY2YwaDVWMHBEak9zV0l1dHVRRXJEUm91ZgoxOGpqdXFOSndMYUhDUnZNaDBBeXNGTTFTS3RBeXZibVhkdWJ5SmxVQXR2WjVlT2VLWHpKcGJjZGJucnk3Mm5JCkVRSURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"},{"id":37,"operatorKey":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBd05aRFVObjVCc1JtNXVGTG1BMS8KZWNLdGdta3JYSzdLZGM2K0twNUZRZTR1SGNCUHdhRzNtK21wMFpET09iUklSRGlvUmNKU1lEaWJGb1M1aXIyMApNSFQ1WUxpd2I0b0RrY2p6Rm1qS1NsaHVid1lvcjFGa1dzVHlOdVNtY05pVXpIcndZNjJhZlQ4YzBlazk0c2FKCjdVbjRkaVhseUFRYU5yTXNEbSswZTdScHVjMSsyMXhHRGhKSEc0SlpDNHBEL1c2U0ZCeUV1Nm91VkJuWVRKWkYKOWk1ajE5amZKNFM2RXl1UzJwMXpaOVhGZFlIUjArY25hOGE4TElnUEd1RG5XMmpXd2Nka1BXbjQ2elV2NmJLOApNMGRIWkFPd2NiR2ZTVHh2OXREaFpiMDlTTzVOVkxQSDIyUDVrelRVTHM5NXdLNkcvWXkwM1R0TEphUDNKQW10CkJ3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"},{"id":42,"operatorKey":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBcXFQRjYwdHZNcDkwMkE0MmpLLzAKbVpOcHlNSHVFUW9sQm5CRmJ5aitmaWdTWjROSU5GdURFazIreGFreEZxWHhRZlJ5ckdZR3poZDNnYnFTVFNQMAo0dWw4M1g0UVNsdlJvQmZ6ckcyenRMK2JvSy9zZDltd1JpTUxhNEhnVlhmUWZNOGNJT2FoalEzUXRtREE3MXJVCnlpRlYxVlAxd0I3YTFJcXVnRm9lWVNzbEZQNC9JVUhrZEtsTEJ4dXdET2JxM29YdDBDemtTRXJOQUdiQWtLK0kKV2lVNFVCQlJHcVhRTmJ4YUpPeHNPclVQL1laTUV3TDR6b2t3SHlQL0tTUm1Ma0xkL2V6WDJGVHdqY1NpWVNxMApDalJnSmZBcHhMUVJoZmNxR2FSTnNZZ1NJejhwcWpyNkwxZDh4UXRoYTFzTjdGWkYzNVZwdC9kV0xXK292Y3c1CmR3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"}],"chainId":560048,"contractAddress":"0x80b1D93D1b27d0C2f6Bf11F8A29337537De575d2"},"payload":{"publicKey":"0xb6c7fa7acc0dba1b08f9be2d4945c69125213112c79e68be864662ca5f6a0e421437ffcbe7512d08b30c44f9863830ef","operatorIds":[11,25,37,42],"sharesData":"0xb3236504e3f90cf556cc4dfc648cbbc051d084439a0bff4842c42babb19c181e5974c1cbbb0229b9b77546b6e71f7e1714239528bf8e0b8b90ec0ec2a387633a079b6457c07d36fd543f562efb7b822d74be41c6b4a2c5f79203d18871b8fd5d82da4b984e0370f20b88fe642d113e2483e4dc6b99f1c3639fe15ef74ac6fe3b982533077b90dbb4c8d87aa682be6477b8e61f3e17e89169d909ca51fe4dc7b85e5eadb7e45ed1d073ab0b0a3d1cc44b06b212aba12fa4c64231895e6bce681e803a64817724d293ccdd3b532d54908ec23aa1c10106f703e421beac51951f5f17a0e2a7b005f7c853fe224d685948e6b0440c630310af6f7cc199127275d6ce911a415690df4d265e7a8807e83acd9804f9b97050a70b948c642c76e6ae0ad77fa7ab4cbea4087d5532bd003c5ab92cb561b1669a1cb0157a31d6584a158c87f059cc28360d3b221bcfd479f39154ebdee55330aa42d564081bd2ff84c663a62ed0643a5c4c7de40ff200482e37c7677a113da53ca8726d2af26a1b85e7cd8679412e2e62a7d30b5063fedf1f1176f1f6375d735d32103bab0816eacca47ea47a98eff384eabcf781dfae8894ddec698613823e2efddfec889478e73c0d24f5d8eb6b92a97ab05a5fbf2a99ab7a963b3273374dbf2f6b22440e694a897bbe2979c4119b3aa4eb9e94719b6674ab61ab42b8ba71ff3ec67bd2516b4ff0b0428e249f36f8a15716962566bce6b4352b2f5ea3c671c0471eaad183abf12e47fc621d4b56473ebe8e05537facbf058966b1840036f22d7c61c761d91b55885e25e2391902ed0d71238fa199f8c5f79ab27e182cf551361f99f28524dc76deec1471feffd8c65bbdebaf6d97b80b0ec42e12b213756dceab9e13575b1b2e74989c3a95344daa7c7475b0034f0b57af8f659d96587cf1a5ea2a589a4fb7fd36e82d2173d1bfff6e006706899ed908d1607c118ab0e0584f02883b7b8430e1e1960a4e25044480b8dca2a3e58ff6a46e5b702fccef5484d82c80711f19135ca6ad36432bc5ebf1b4c374679944e2afc1504bcfcec85db5e2ff7b7c3deebe6d0edd5379fffaffa7bd067e5488fe420e9dc4b6d62044daedf347b9aef9774ddefe10ec830d1ad569405a6b6c979f2e84e5290ede454037a5f9b66f3212085e7840568aa76f92cba62ef8ea57d33800586deff074f722d23cca18f7dd13f3a3c2352e990f11847fbec026662651b836df8a7df0f5005da3436b690fe0a4ecef34fb4bcb79182c59224c59d18be3ef182cf016be42c60162bdbaab71e3acbd0d60fd3550087c6406ce567bb5899753a800e5cec0e65f359106796b42c3b51f272b516321d26d2d3d9d64129784b423d838743ee197e4f1df138ea925b7a8afeacc80243ded83066f941cec0087b83bcd22cf12d766557f3e2a063b45693b92b565914ff1bebe5eeabb8e4fae2f41160d27488a01f9f79125e7a1594dbf334afe8059ae90304e0b1a70509acdeec2048cd32cf2b014bd47ca845f55ba21e5b7c92e5806b37d2fdd5485d2651799dba5ed7881d18bfcec7fbf97703427d793b699e7813e950a16ca439ed47df71d27ef5f142ca134c0b0fff6f0598541a8155b4fb48749b7ec410d831489b840280632bcc617d80cf77727d649d7ce3dcdc990ede0fb7baf057c5340955966aac3413f99f9378f6bd4f6602d4fefbe7d36b083fb1f65e1e59e8a4669151a9367dee3840c1c420281374b2b8b9c5de75b7ec367613e34cb99c6c27edcd4868861a13cf11a856e000cd0c3ca90382f4f5ad98d445de53f7472deaa62b53260ec1280ad8f16361612c1407dde6995ec5a7559227c0f45fe5dcebc891280edac4beab93be2c1a9fc38c8a7679ce7d217e6a6d1eace4390cf3fb16a070d62c276c2347ed5551cade8a71f030068a74df5b7f3358a3cb6895482a62f0fc16794de6c2a6d73155ca85b966a7c5ae0bcf73056be8cca331b19077dab31abf6519871b7b2e0b8f0630fb9c242d35888c55739ceec2af34eadd2d6918aca3eec738be21e0535bd9489f0e293c5c806398553afaafe53bb0197365fe0707846dcc49e926895231bed701a9bf80eea4478d554e4dd183d7e8ab5afc0b98c94b186c4dd788239949bbc57c2e6cd290cfc7fa20ce6fef1f525c764578f6202263eb79185cfc7add066686f66a6afc181026d687f27655310e7fd7292e9c80f129515bf53f351d5978325b829fc6cea0b69c66563b352522c40a80b9313dc1ec8874f307ee7bb2aa7037f91cf78002aaf843964dc671acc2fd5874cb8e5b94ec8b0c667109a68f98c4c065c0fc03ba75e0fb39d4da8c1e5246e9eb89e3d7e38237a1ffbef920d300bb29cc3c97e5f9a773177da937a2aa34c1a7d5656a31c0c99"}}]}\n',
  },
  "d-stage-single-4": {
    record: {
      producer: "D",
      owner: "0x1111111111111111111111111111111111111111",
      nonce: 65536,
      network: "hoodi-stage",
      registry: "0xA1563c18f5d95E82c5BA0512416722EA8243Ae27",
      operatorIds: [11, 25, 37, 42],
      validatorKeys: [
        "0x88c688b97a9dfc585dabd9b8b956d1fc5b19e7a66d5e706e75029313b2e9d7dd131b77855dd553a8c5ba932c638a2ad6",
      ],
      nodeVerdicts: { hoodi: [false], "hoodi-stage": [true] },
      sha256:
        "ebcfa13c0cfd6e1f4d62b738a4a0a55cdf00648bbd321466032ceaa8398d7e21",
    },
    text: '{"version":"v2.0.0","createdAt":"2026-12-16T05:56:15.329564217Z","shares":[{"data":{"ownerNonce":65536,"ownerAddress":"0x1111111111111111111111111111111111111111","publicKey":"0x88c688b97a9dfc585dabd9b8b956d1fc5b19e7a66d5e706e75029313b2e9d7dd131b77855dd553a8c5ba932c638a2ad6","operators":[{"id":11,"operatorKey":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBb0RSdTc1aHNERWd4a0duU1M3RmMKTWpzMURrc3VMdXpXdVpzL0RGN1BYSzJ2cy9qTzQyNjJXMTFPbHgxQ0VKclN3Sk1XYlRRUjd0NFJsYnVQNC9taAp2emdsRjFJSUVsc0JNZGw5bnZJdFFRd1hONnJGVlN5QVhZV05jKzJMbEV1UmNTZDhlbGU1OEVrbDJ1YkRKcGpZClpaR2FmUHk2dWFkdEdvNHR0N3E4UEZnREtsSHRoY1d1MmE0NE5lQ3QxdkczZGNqOHR6M1pHdUp5S1B4emJXalQKVlNXckkrYWtwc09JdE9icGh3b3VKQXBVdGJ3MTc4QnZLdE4yMXZORDlQcmhoTUw0QlJXUVNqdVlaNTRQeHNSLwpncEdkY2dLZitVNjAyOE5aa0VvWEEwc0F6dDBvZ0JId2xvZlFJOExhYUhWZ3ZVcXlXV1pPa2hVcVlNSGFIOHk0Cnp3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"},{"id":25,"operatorKey":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBb0xLQU95MndjZElRMWV4L25Cc2kKemdFSHVqbHMra2l0SlU1SmR3c1pCMkliU2Y4RjdoY0FaMTY5Znh0R1BNT2lpL1FzRmtNdk9za2p0YWpvUUJOVwpKU09FNGRpdzcxYjNDN1pyVjV0TWl1dUtJaTRkSHl6R2RXSmhUclQzN2R5UXRDVDd3cE85SlpnUmFvZ3VHSTBpCjhsK3RqVVM5WlNtVG8vd1BXcFB2VXJ0OWlYaUlqVGswamV0SmZWdXNCaU1UUDY4NSttL0NMeXZEakxldm5RQ2wKcWw1NUhzZHlOR2V3M1VRY2FxSmhnQVVsMkJ6YTEyREhtVENSUE1PY2YwaDVWMHBEak9zV0l1dHVRRXJEUm91ZgoxOGpqdXFOSndMYUhDUnZNaDBBeXNGTTFTS3RBeXZibVhkdWJ5SmxVQXR2WjVlT2VLWHpKcGJjZGJucnk3Mm5JCkVRSURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"},{"id":37,"operatorKey":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBd05aRFVObjVCc1JtNXVGTG1BMS8KZWNLdGdta3JYSzdLZGM2K0twNUZRZTR1SGNCUHdhRzNtK21wMFpET09iUklSRGlvUmNKU1lEaWJGb1M1aXIyMApNSFQ1WUxpd2I0b0RrY2p6Rm1qS1NsaHVid1lvcjFGa1dzVHlOdVNtY05pVXpIcndZNjJhZlQ4YzBlazk0c2FKCjdVbjRkaVhseUFRYU5yTXNEbSswZTdScHVjMSsyMXhHRGhKSEc0SlpDNHBEL1c2U0ZCeUV1Nm91VkJuWVRKWkYKOWk1ajE5amZKNFM2RXl1UzJwMXpaOVhGZFlIUjArY25hOGE4TElnUEd1RG5XMmpXd2Nka1BXbjQ2elV2NmJLOApNMGRIWkFPd2NiR2ZTVHh2OXREaFpiMDlTTzVOVkxQSDIyUDVrelRVTHM5NXdLNkcvWXkwM1R0TEphUDNKQW10CkJ3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"},{"id":42,"operatorKey":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBcXFQRjYwdHZNcDkwMkE0MmpLLzAKbVpOcHlNSHVFUW9sQm5CRmJ5aitmaWdTWjROSU5GdURFazIreGFreEZxWHhRZlJ5ckdZR3poZDNnYnFTVFNQMAo0dWw4M1g0UVNsdlJvQmZ6ckcyenRMK2JvSy9zZDltd1JpTUxhNEhnVlhmUWZNOGNJT2FoalEzUXRtREE3MXJVCnlpRlYxVlAxd0I3YTFJcXVnRm9lWVNzbEZQNC9JVUhrZEtsTEJ4dXdET2JxM29YdDBDemtTRXJOQUdiQWtLK0kKV2lVNFVCQlJHcVhRTmJ4YUpPeHNPclVQL1laTUV3TDR6b2t3SHlQL0tTUm1Ma0xkL2V6WDJGVHdqY1NpWVNxMApDalJnSmZBcHhMUVJoZmNxR2FSTnNZZ1NJejhwcWpyNkwxZDh4UXRoYTFzTjdGWkYzNVZwdC9kV0xXK292Y3c1CmR3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"}],"chainId":560048,"contractAddress":"0xA1563c18f5d95E82c5BA0512416722EA8243Ae27"},"payload":{"publicKey":"0x88c688b97a9dfc585dabd9b8b956d1fc5b19e7a66d5e706e75029313b2e9d7dd131b77855dd553a8c5ba932c638a2ad6","operatorIds":[11,25,37,42],"sharesData":"0xb75a7629c3b133c87d70bf642929be04e663388972f6744b2ac80fc153afd766dc5a2fb5aea8cace75fc7b1d674db5fc064e1f5b2d02e56d921641c71c7981edf37c8a0092ef1fefcd80c177d00cc156dd3241b2579a51a208e2da5535da419986b726175db7600fb303eca27ddc04a32d62e7c2c70ce06dc0a69e749a63ab8c4dfff5c40dc3ed6341252b597057fad6a99ba6e84e02c775a521eb3fc6b7945ac725c884e3e7c17474fe5953746d0f044551425844061d607e2deae07cd31b40b21ef8f5343ec0d238cd03ab7c889b9a5d7f769da223d71f2249327ddb783bdee8990b9806e52e857f14af5002c3e6bf963ee31384e6128513e76722a5c4eaf4ef5e323e4ee9d55f67dd89961e738ba0ca8923c42098e6fb87ac2d424aefc95b74b2baaf47f5f859613fe8a4b3201ee127b8f0d88db5a7b6ca30adf87dd1e758454704ebbd6d2937ebd9d7f962cb81ddb3cf6def624c4677677d0c301e56ab8a18e3a9342830a1ed685f50616c8cde332302413267840877ad314c6ca4f6f2768b09dc5eb640990f3c8863f5eb4d3a0b3b90892e1d6572676d878147c09799843288d6fd75d5808b4468a43ded860edd0fe92a8602437537b72e052181e68d7d4790d4aa059463b2dd07d209287de1ac94b365f0e071f27846f3e9d6bbc0ea03af99ebaa831da93c7e651beb2747ae5643ba0b13c1c43e21fe93d63ccffa0d72855d6cfc65910df861f2805b75387fa9860d6c55edc33442016aefc6b684264f8bd6a0e34138a2065bcd596c86f7d86a548bf60ac3c4e7071820f78e5ddd13f0071ae5acc01c3f0f3aea877acf414ac08343ffb718aaa958263888b7ed258054c3094e8177e1666ad685c1455ba5fdee50c9c35f66ece23221c5471aadcb2d60950bec44b6c6c96d0d7ddffb36adc3e106a19b959ee64c0ce6f4bf19f22a4072c990ddb3631e59bad13f30160670fd2704539634cb17d57bf73b2a7a6a04c2feb85a7fd2515f969f02f58536742001d0ee13f5191f63c1998f0eec8ec66c8533610bfbf9c1bf3d2d5d8dbc39dc09244bb80fac0d73d661d1675660f4d9b5f7f7d8b48988936ef364dbe5fecc2161f688bd22f3d985a5582e06cc3b1c7f8c29e5a46e5ae06ab07fb529bcf7fbe23a623fc0d0daf49424385b0cc800690316aca47fb57047fcaf34d1b9e67c026b1a9ca8c7afbbffba9a734378edeb633682536323424511e0243c274dec8fdbe765872d2a8e2fa0122b472dda5c218f34f8f2d62c3d31129af1719ebf2259ec96fed54262c227a94667b607395fffa50745c07a2f81c86e1c668686f755cef96f57186e64d9f86467e6fd618fe0c19010505b9b535da5688068cbcd92527670f6161e347e1d9be67d952800a4efd7653cf710f60d9127224e70eed315bfc7fa291e825823c8243427d039bf9ad16392d9ef21bbcadf95d026ea4608287e0558fc2d4776ddd9ca63467875daddf8b413f2bc4ae05af0fdeaf26a370b98066d0f534fb9e35a433ffb93c3f46173036466a71d8f34d54c1737cb08b92dc5805699c04554f0f40d17eed52c50cf36e498e70ecea162d9a7ffc40a63105f654f133c3426c06d203a5c29b026e68ca0040fc8839ded82badb593d60ea2529d24b005fc50703b1d86c01c30b05382ecc793f70e256b6e4494c1a9516a818a4178540258578e54bbfdda60d4ef36c6c1dc4f76d651395fb974f1e8864f6c4e68f5f8a286459599e81fd660396c231956d7ffbb553737cdbd586f7f502724ed70025779fb496f622daa7d3ea2d78fda780e6ba32a0df2ee2963822480e93e32002621b65ff225d7d25de916ef2ea307e76f2c22652dad0d0aa60785488a4c361924d6fc968dedce4c43dd2bd03b8b510a8a026b33975d33cbd068df71507ae677023480a904b6011071cb216212563076b62ab91c39df04a39b31f82d8a6e98a2dbd8477abde255b7831a4bb53f17f155029948d4657b93c85bbcd4a8b9e8efaf6412660304d2bb1ec4479bf583f184537cdf7fe14add70a074e18de717a48d5f17a67758b681cca16b25036b9d20aadf31c55f1c64e2781caef3c910297f2beddd4d7d912cee7c3417a4e6d6a074ebcbeed4993e24b6152b253477fa4f004ec494084e42f37a7b5365e71919673393fd4ea1f0a988da054ae810ac7db3dc79e104daee37545b76602d630ee201e188395f80558ad1f234a847d8944f18200ae28a0b6ec2d0f9ddcc27228fcf5f2e9c21f49bd41f86f1257b3cdc88db2cc73d86bc93fedf7aa2b8ff1f2cf12518d5fe9c02f928fca57d11dcfe41bbf7fce1a2a04545bc5f80bd0470e140f70b9e732fab5693f2a2729f7820dc1596486d6f994b3606a55037af6b3238cfc05ef33c56f2f139468da88d4bc"}}]}\n',
  },
  "d-pinned-hoodi-single-4": {
    record: {
      producer: "D-pinned",
      owner: "0x1111111111111111111111111111111111111111",
      nonce: 65536,
      network: "hoodi",
      registry: "0x58410Bef803ECd7E63B23664C586A6DB72DAf59c",
      operatorIds: [11, 25, 37, 42],
      validatorKeys: [
        "0x881d2f4680d274c1e8ed6496ebf1dbfa2c03a6644d3599e0813a2285fb0b3fc923793187d744488fc6f713ec31c8fb7b",
      ],
      nodeVerdicts: { hoodi: [false], "hoodi-stage": [false] },
      sha256:
        "db2a5337fd2c80b43b1e76efbcd329664f1f34974feb0e8a50de471698f1e6f1",
    },
    text: '{"version":"v2.0.0","createdAt":"2026-12-16T05:57:11.838283507Z","shares":[{"data":{"ownerNonce":65536,"ownerAddress":"0x1111111111111111111111111111111111111111","publicKey":"0x881d2f4680d274c1e8ed6496ebf1dbfa2c03a6644d3599e0813a2285fb0b3fc923793187d744488fc6f713ec31c8fb7b","operators":[{"id":11,"operatorKey":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBb0RSdTc1aHNERWd4a0duU1M3RmMKTWpzMURrc3VMdXpXdVpzL0RGN1BYSzJ2cy9qTzQyNjJXMTFPbHgxQ0VKclN3Sk1XYlRRUjd0NFJsYnVQNC9taAp2emdsRjFJSUVsc0JNZGw5bnZJdFFRd1hONnJGVlN5QVhZV05jKzJMbEV1UmNTZDhlbGU1OEVrbDJ1YkRKcGpZClpaR2FmUHk2dWFkdEdvNHR0N3E4UEZnREtsSHRoY1d1MmE0NE5lQ3QxdkczZGNqOHR6M1pHdUp5S1B4emJXalQKVlNXckkrYWtwc09JdE9icGh3b3VKQXBVdGJ3MTc4QnZLdE4yMXZORDlQcmhoTUw0QlJXUVNqdVlaNTRQeHNSLwpncEdkY2dLZitVNjAyOE5aa0VvWEEwc0F6dDBvZ0JId2xvZlFJOExhYUhWZ3ZVcXlXV1pPa2hVcVlNSGFIOHk0Cnp3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"},{"id":25,"operatorKey":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBb0xLQU95MndjZElRMWV4L25Cc2kKemdFSHVqbHMra2l0SlU1SmR3c1pCMkliU2Y4RjdoY0FaMTY5Znh0R1BNT2lpL1FzRmtNdk9za2p0YWpvUUJOVwpKU09FNGRpdzcxYjNDN1pyVjV0TWl1dUtJaTRkSHl6R2RXSmhUclQzN2R5UXRDVDd3cE85SlpnUmFvZ3VHSTBpCjhsK3RqVVM5WlNtVG8vd1BXcFB2VXJ0OWlYaUlqVGswamV0SmZWdXNCaU1UUDY4NSttL0NMeXZEakxldm5RQ2wKcWw1NUhzZHlOR2V3M1VRY2FxSmhnQVVsMkJ6YTEyREhtVENSUE1PY2YwaDVWMHBEak9zV0l1dHVRRXJEUm91ZgoxOGpqdXFOSndMYUhDUnZNaDBBeXNGTTFTS3RBeXZibVhkdWJ5SmxVQXR2WjVlT2VLWHpKcGJjZGJucnk3Mm5JCkVRSURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"},{"id":37,"operatorKey":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBd05aRFVObjVCc1JtNXVGTG1BMS8KZWNLdGdta3JYSzdLZGM2K0twNUZRZTR1SGNCUHdhRzNtK21wMFpET09iUklSRGlvUmNKU1lEaWJGb1M1aXIyMApNSFQ1WUxpd2I0b0RrY2p6Rm1qS1NsaHVid1lvcjFGa1dzVHlOdVNtY05pVXpIcndZNjJhZlQ4YzBlazk0c2FKCjdVbjRkaVhseUFRYU5yTXNEbSswZTdScHVjMSsyMXhHRGhKSEc0SlpDNHBEL1c2U0ZCeUV1Nm91VkJuWVRKWkYKOWk1ajE5amZKNFM2RXl1UzJwMXpaOVhGZFlIUjArY25hOGE4TElnUEd1RG5XMmpXd2Nka1BXbjQ2elV2NmJLOApNMGRIWkFPd2NiR2ZTVHh2OXREaFpiMDlTTzVOVkxQSDIyUDVrelRVTHM5NXdLNkcvWXkwM1R0TEphUDNKQW10CkJ3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"},{"id":42,"operatorKey":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBcXFQRjYwdHZNcDkwMkE0MmpLLzAKbVpOcHlNSHVFUW9sQm5CRmJ5aitmaWdTWjROSU5GdURFazIreGFreEZxWHhRZlJ5ckdZR3poZDNnYnFTVFNQMAo0dWw4M1g0UVNsdlJvQmZ6ckcyenRMK2JvSy9zZDltd1JpTUxhNEhnVlhmUWZNOGNJT2FoalEzUXRtREE3MXJVCnlpRlYxVlAxd0I3YTFJcXVnRm9lWVNzbEZQNC9JVUhrZEtsTEJ4dXdET2JxM29YdDBDemtTRXJOQUdiQWtLK0kKV2lVNFVCQlJHcVhRTmJ4YUpPeHNPclVQL1laTUV3TDR6b2t3SHlQL0tTUm1Ma0xkL2V6WDJGVHdqY1NpWVNxMApDalJnSmZBcHhMUVJoZmNxR2FSTnNZZ1NJejhwcWpyNkwxZDh4UXRoYTFzTjdGWkYzNVZwdC9kV0xXK292Y3c1CmR3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"}],"chainId":560048,"contractAddress":"0x58410Bef803ECd7E63B23664C586A6DB72DAf59c"},"payload":{"publicKey":"0x881d2f4680d274c1e8ed6496ebf1dbfa2c03a6644d3599e0813a2285fb0b3fc923793187d744488fc6f713ec31c8fb7b","operatorIds":[11,25,37,42],"sharesData":"0x9320becf2d857973394125d87a88af01f75dcc2d2dbb44910152787d2cd25f207dc63f7982349da6b60ce19cd811b4cc157cc4b78c33a397672cdfd99f527d479976e1a498815d33288e89c443f71980d031b793857fcfc7ddb15d7227703d94a158b14e33d5779ff3f6dc885065c03f6b6b234adcac32de65ba0994a34a1338555d3f5721382a6cc553d67493b25f12aee4a56ab57c1a3c404ae4f2d1c5b8ae91920d37dd03d4ca992ad7dced6630a39447ac8f0460115fc4e04283ad51bc3b96864b2f215fc7bdb7915314bffd774eca906f863cbf84612e44b00360fa0cb7b6bda7bd8a80a97abfb2c0e59ccc6d37b5b95ebf36a8219f8705940407bf7e7a9d00d4b037d75b7520029d0ca15a3b13a009c70ecfcb88adbb4b2fd1aabd88be40563aecc3db3e2be4c050267dc0380db5a263bde5dd3bd65fe3f72bb639b4b2a07890e174924c5d99c2c134b2d4e3d179cc4798ba3f122506b4f0b729a25778392a9bbb60f0d916e21f1c7be09d3e95be875d5ec74d6dbe2fe31155810c5bd58451b62975e658dac705059ab512e4a98fdc99fc1f357e74c4f729818c0d391f8491fddaefd3792c55ebbae9db75e8b3da77d3525c44c8f307733d2f393a7d5d20299c3e8dfe09c78feb1e7c24712c8662866b0b312f7ce04ce28e7019875a11eb6aa2b142c20ca2c2d0e2dbb2be005e82db65cfd5acb3cfab2dfad4cb008f3f0fb24f36e7d19edfd43f0e375312bae1c5a9fc2bdbc2de7628799698c05c526f9ed37477e00dd0fca5c73eb85a620a98613e71888e220b9a0c1d03aedc94cdb961773af6e02abee89ea4a339d65976be30aa69dbf46d57ad94822c91be6e87a825ea578f6b9862e5ce74a02580fbd419e79e022f29b2442016f340e6e777ccf35d9b267c5077b36834cb37bf1d4742b02903228e9e8cca3ba6a4aef615184cbf6b0a1da0b5fddc84b2e33335dbaabb78e6a0ed415c771274427dc52c872ea3c97d136528d30a54510dd7d868a2beacd4609229094306dddc76b9ecebd2693992a55842096566e603e480c9ffffee96f64784775c3da1226c1d06d8328520f6ae36e7c8d10752c2741d3e508b8a5032b1cbdda5276002799e01555199c88322dc96ac44d40d7a164bc36e3e0b7d85b87d77624025d9a4c67077e7d933f5d8f27a639f02f719b850aabb01398c5623b73d416c85c05293bcd8c639d6b68b4c9a7a7eca5cf9af02e7b87c4ba46411146ed0cacc239e5270c21429e84a682d8c25ba4d0408efdc0989de8c4039f3ee541f01556b9a32a5767a5baa72cf194fb4acbd816590f50220f7f299e7981ce0d5e8aaf11eafd6cf270bcce5bc6b3b9b78b998320b7edbb20d8597dff547fdd0a7bbd9df8cd0b0d575f28e50032514f5e99503739262ec9416bd4dc823f1801287b50bef8a6ab421b8fca10ed1d6ab91f85eadbb363382e08bf39a10702990e911cf0c06bb1eebff3f57f915eeb8475f2922ad51c406749366816e62ad526ec579cc8759fb7008c2b20c370c4140ba6f4fe2efc7eccfca2d7c19f894f06f85964288a8ffbbb297c3d2258dc5204ae29c8f5c682f3acc1000c56f9be1ee378cad82ff273e4b30125ae8c0899ad79a135d17baac1541008ba68ab7f76a9100ab76259295f251a40cbb060d5163cb3a56b06684addca2c3106be0114ae6cd13c842aaa90ba7e162d583b304c6b9b4f0306b4e5f37dd06b18ab7ad48c93c26278d3af7fe2fb03fc70266f3f0d120882fd77115eccc3b3e984eea87141df6c04032b6a9c7de58140b55b78cff80348730ef9c5b195b09d458ca9481095f0b4689c1ed616e954f9937aedc36e19ef574b6b6b594f0388c7644f07df929b174aed8a2c6c0ea8190e8706b582474fdac78719b6916f77efc761e21e4d129dc65d10ea27f0fe0be02411250923f6ca3819f2f2a54c98dd2e8e123a9ff40906bb2ab4e4daeb1e6cd8646fa0509f0f62290fad9fce5a8d8c6a3f2d6fd230a13c9266ba6340b391033987a4495ac22700b540f7c77f965395ea50d63b6f71115c9969f399a208b14c516daea08e18ac1fc641b1480f4aa832c7dac20484d3115507f66f4494c256d916384b59d7af7387c9cc65e277f48bc8e8515d321fe2f9c14f761aa3b83c3b1d6ac318b20c660dd41af06f8c616122106ea3ff4f24508f00f359f298f00244fa600c55c3739de7c51ebbbef765c7b93bf0bf3eb9ae36f168c8fc4d0ad69784be8bc15db409e16d82479b5d9f7f30886c393e69e75be327a1ea082647838f52ec3a7b0ad9373a2b329763bd82b5ed5ee039b3aa12f17b975e916cca4129c933a3c18db9f0d7235f2918f4791b044155cde3602adf456d201690735a7ec6a98db53c516face6568fc17dd835fde8323a8a1"}}]}\n',
  },
  "legacy-4": {
    record: {
      producer: "legacy-sdk",
      owner: "0x1111111111111111111111111111111111111111",
      nonce: 7,
      network: null,
      registry: null,
      operatorIds: [11, 25, 37, 42],
      validatorKeys: [
        "0xb15053e0e678d9155d5ab9331269d68d52b5a664410c5211500c098fe51a7af4f988afedc3102a60a36cb2f88612176d",
      ],
      nodeVerdicts: { legacy: [true] },
      sha256:
        "b09095f9678545bc613ad16a00c7afa785f13d4f5f5fef84209ce0076b2f2585",
    },
    text: '{\n  "version": "v1.1.0",\n  "createdAt": "2026-12-16T00:00:00.000Z",\n  "shares": [\n    {\n      "data": {\n        "ownerNonce": 7,\n        "ownerAddress": "0x1111111111111111111111111111111111111111",\n        "publicKey": "0xb15053e0e678d9155d5ab9331269d68d52b5a664410c5211500c098fe51a7af4f988afedc3102a60a36cb2f88612176d",\n        "operators": [\n          {\n            "id": 11,\n            "operatorKey": "LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBb0RSdTc1aHNERWd4a0duU1M3RmMKTWpzMURrc3VMdXpXdVpzL0RGN1BYSzJ2cy9qTzQyNjJXMTFPbHgxQ0VKclN3Sk1XYlRRUjd0NFJsYnVQNC9taAp2emdsRjFJSUVsc0JNZGw5bnZJdFFRd1hONnJGVlN5QVhZV05jKzJMbEV1UmNTZDhlbGU1OEVrbDJ1YkRKcGpZClpaR2FmUHk2dWFkdEdvNHR0N3E4UEZnREtsSHRoY1d1MmE0NE5lQ3QxdkczZGNqOHR6M1pHdUp5S1B4emJXalQKVlNXckkrYWtwc09JdE9icGh3b3VKQXBVdGJ3MTc4QnZLdE4yMXZORDlQcmhoTUw0QlJXUVNqdVlaNTRQeHNSLwpncEdkY2dLZitVNjAyOE5aa0VvWEEwc0F6dDBvZ0JId2xvZlFJOExhYUhWZ3ZVcXlXV1pPa2hVcVlNSGFIOHk0Cnp3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"\n          },\n          {\n            "id": 25,\n            "operatorKey": "LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBb0xLQU95MndjZElRMWV4L25Cc2kKemdFSHVqbHMra2l0SlU1SmR3c1pCMkliU2Y4RjdoY0FaMTY5Znh0R1BNT2lpL1FzRmtNdk9za2p0YWpvUUJOVwpKU09FNGRpdzcxYjNDN1pyVjV0TWl1dUtJaTRkSHl6R2RXSmhUclQzN2R5UXRDVDd3cE85SlpnUmFvZ3VHSTBpCjhsK3RqVVM5WlNtVG8vd1BXcFB2VXJ0OWlYaUlqVGswamV0SmZWdXNCaU1UUDY4NSttL0NMeXZEakxldm5RQ2wKcWw1NUhzZHlOR2V3M1VRY2FxSmhnQVVsMkJ6YTEyREhtVENSUE1PY2YwaDVWMHBEak9zV0l1dHVRRXJEUm91ZgoxOGpqdXFOSndMYUhDUnZNaDBBeXNGTTFTS3RBeXZibVhkdWJ5SmxVQXR2WjVlT2VLWHpKcGJjZGJucnk3Mm5JCkVRSURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"\n          },\n          {\n            "id": 37,\n            "operatorKey": "LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBd05aRFVObjVCc1JtNXVGTG1BMS8KZWNLdGdta3JYSzdLZGM2K0twNUZRZTR1SGNCUHdhRzNtK21wMFpET09iUklSRGlvUmNKU1lEaWJGb1M1aXIyMApNSFQ1WUxpd2I0b0RrY2p6Rm1qS1NsaHVid1lvcjFGa1dzVHlOdVNtY05pVXpIcndZNjJhZlQ4YzBlazk0c2FKCjdVbjRkaVhseUFRYU5yTXNEbSswZTdScHVjMSsyMXhHRGhKSEc0SlpDNHBEL1c2U0ZCeUV1Nm91VkJuWVRKWkYKOWk1ajE5amZKNFM2RXl1UzJwMXpaOVhGZFlIUjArY25hOGE4TElnUEd1RG5XMmpXd2Nka1BXbjQ2elV2NmJLOApNMGRIWkFPd2NiR2ZTVHh2OXREaFpiMDlTTzVOVkxQSDIyUDVrelRVTHM5NXdLNkcvWXkwM1R0TEphUDNKQW10CkJ3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"\n          },\n          {\n            "id": 42,\n            "operatorKey": "LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBcXFQRjYwdHZNcDkwMkE0MmpLLzAKbVpOcHlNSHVFUW9sQm5CRmJ5aitmaWdTWjROSU5GdURFazIreGFreEZxWHhRZlJ5ckdZR3poZDNnYnFTVFNQMAo0dWw4M1g0UVNsdlJvQmZ6ckcyenRMK2JvSy9zZDltd1JpTUxhNEhnVlhmUWZNOGNJT2FoalEzUXRtREE3MXJVCnlpRlYxVlAxd0I3YTFJcXVnRm9lWVNzbEZQNC9JVUhrZEtsTEJ4dXdET2JxM29YdDBDemtTRXJOQUdiQWtLK0kKV2lVNFVCQlJHcVhRTmJ4YUpPeHNPclVQL1laTUV3TDR6b2t3SHlQL0tTUm1Ma0xkL2V6WDJGVHdqY1NpWVNxMApDalJnSmZBcHhMUVJoZmNxR2FSTnNZZ1NJejhwcWpyNkwxZDh4UXRoYTFzTjdGWkYzNVZwdC9kV0xXK292Y3c1CmR3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K"\n          }\n        ]\n      },\n      "payload": {\n        "publicKey": "0xb15053e0e678d9155d5ab9331269d68d52b5a664410c5211500c098fe51a7af4f988afedc3102a60a36cb2f88612176d",\n        "operatorIds": [\n          11,\n          25,\n          37,\n          42\n        ],\n        "sharesData": "0xab0c6bd0b8d777f9c9ab40e9c456278959aac5584a79f73eef332ce3ce7de4bfb79019886fad5e28282744800fec8fe4127ddf0640e86080bf8b1b85975ad91afcecdeb05629b9afb29038d538552cd66c2eb3dbd875a3320f265f1bfb50bd8facad9facab67d9d2f5a4d54ea29e5144be16bd6a68d10bec41c64eeb823b0548a5a4075646b4b10160d52c6a5f96e744b14bc73ee10304e39b352cf6ea53b8253811acedbada776bc4edafd0727da7dcebcc715223ca791fed199218d777c720ae93682403c7319f387f2cafd6d62ab2a647843ae541c5f2d3cea2159ed6a94a2da300e8d1115a520311b637722409a3b26b42aa33e2bc23002f08b2e617f84198161277d68f99195a73e5d0eb60e8fcafce4c33255197f2b0ba9fd05d48c66d22276ccae7fb4909754279f3d65fcf6a1d17a41d58ded2b2b6e24ed442dc3959c0eba217c908ff56212fcf9d211ea78443e7374a2aad0e4d334c9566d58b3e3f356329080ff89a16c5024aee1be67ffb1203f19d9d33d0cd850cbfcc48f2678345d42b9a15811e77296e23d5c3c17ea01bf39e1d788e5bdd95232f0cc63e6b0dad69594811b71aceb180c2ab45e37057aa6d9ac3d3b53e0e0cc1641dc9ced63aa9b21e6c3e42040b1065449b8fb18f38b0b7b43f327f44a866b5f41dc3341808a763e2f7c5c04096de1a8d7bd37cb87c104c28916269c669718e0681c701a17342cc3ad8fa16602cfff06668f8f2b807728b041ffd2a490a403e47224906c83a21b42fff3fe40ba855332e34d17bb0af7aa265fc9c1066e77472e539825ea41738b1243ce770255bec7a969ad1998ad324a0936a70d5878b30ab76c474290bbf1d31343601f505942c54fca04ca8c8ecf81129f2ffa11f7b6d211e29ba69878675807ed4ecf50fff08dedf4e75e074ce7d59d341c72f33ca6a6b1424a7c97784a52d4ee793bf241e316d401cab689f01b4562f0cc93821bf3bddbcd81631e669fbea5187bf1774a32aa0e56138719e615010ddc9648b06d25b4ed4efa0c1acaf751f8cee41af66f3df1020be6c85516f2ac41b1a0ae85743854a1e24321f9b87ac2cd947c6978ae060b4da17f4406d36f3cb26c89955c4cdb88b4bf0fc62e63f72a4f7bf56e8b60fe65ad8d8a2511e730f3cd2603099bd6f021b04eafeeba1b787e63470e76d1238ed6dcad518aaa5ba435201ecebffd79fa5a6118fcc8e2d5b042255d0ff88aa0c902bd0ed4cc34e3fb346a35c520d4ac8441ac66eb75b8105ed31564b8497ad5b9b76a263f03d70a56752cb49636b8d45c3fe51d2e69d6486de8098960a5c1c462fbc31a8dcaf4e64265691e6f838547df25f222c2989a8c2c35730997765e07a4a1dcdab592c217996b61fe4402751d0d3ed8f116766ed6c30504547e39ceb031b1948de89be574f20fa04e86a956c758cefc4596c6033040f3c1785dc69f4d9d456b83790f41d3b6c39ca47a3ef988d18e535014ea345e2a59994548e7e7654ac1d3c587f27fe850e320b3ece4bfd74df0eed5e3424299719c7a55f4ac1ccba16f74388739ae2471285018b22bd76d76879b7767028ca49606229c8d21121f5e8624aa5d79899f1e812184aa9209b4faaa23225011de796419be43b60cf941a5cd4d2c31a70e6b17a4b35cefc4ec919ced3765434099168c67d526b19e595b1b587f2a8e7d6fc8d1ad06b37c362b48e62e244b058e8948a4d765d9cd54bf27f4a8e9758b83663b7b10dd6110a074db5871e541ec2b80c3be28d1e1513dee56b9c24b32643222083c4a23b8411b9f793a6959efc60268a867e0e2b2b3b1b0262bdef153bf4c28a88b549b550708cedfe897d90b20af9cd34"\n      }\n    }\n  ]\n}',
  },
};
for (const { text } of Object.values(PRODUCER_FILES)) {
  for (const share of (JSON.parse(text) as KeysharesFile).shares) {
    for (const o of share.data.operators)
      PRODUCER_OPERATOR_KEYS[o.id] ??= o.operatorKey;
  }
}

// ---------------------------------------------------------------------------
// Module loading and helpers
// ---------------------------------------------------------------------------

let ctx: ContextModule;
let imp: ImportModule;
let sel: SelectionModule;

const loadAll = async () => {
  ctx = await import("@/lib/registration/context");
  imp = await import("@/lib/registration/import");
  sel = await import("@/lib/registration/selection");
};

const contextResult = (
  network: DeploymentName | "mainnet",
  mode: keyof typeof CLOCKS,
  owner: Address = OWNER_A,
) => {
  const entry =
    network === "mainnet" ? PROD_MAINNET : DEPLOYMENTS[network].entry;
  const clock = CLOCKS[mode];
  return ctx.createRegistrationContext({
    entry: entry as never,
    walletChainId: entry.networkId,
    owner,
    isConnected: true,
    observation: observation(clock.head, clock.finalized),
    chainReadFailed: false,
    hostNow: clock.head + 5,
  });
};
const contextFor = (
  network: DeploymentName | "mainnet",
  mode: keyof typeof CLOCKS = "pop",
  owner: Address = OWNER_A,
): RegistrationContext => {
  const result = contextResult(network, mode, owner);
  if (!result.ok) throw new Error(`context blocked: ${result.reason}`);
  return result.context;
};

const readFor = (
  content: unknown,
  network: DeploymentName,
  operatorIds: number[] = [],
  owner: Address = OWNER_A,
) =>
  imp.readProofKeyshares(bytesOf(content), {
    context: contextFor(network, "pop", owner),
    operatorIds,
  });
const readBytes = (
  bytes: Uint8Array,
  network: DeploymentName,
  operatorIds: number[] = [],
) =>
  imp.readProofKeyshares(bytes, { context: contextFor(network), operatorIds });

const refusal = (result: { ok: boolean; reason?: string }) =>
  result.ok ? "accepted" : result.reason;

/** A validator for selection only: metadata, no real shares. */
const synthetic = (
  index: number,
  nonce: number,
  count = 4,
): ImportedValidator => ({
  index,
  publicKey: `0x${createHash("sha256").update(`synthetic:${index}:${nonce}`).digest("hex").padEnd(96, "0").slice(0, 96)}`,
  ownerNonce: nonce,
  operatorIds: idsFor(count),
  sharesData: `0x${"ab".repeat(proofLength(count))}`,
});

const syntheticFile = (
  validators: ImportedValidator[],
  context: RegistrationContext,
  count = 4,
) => ({
  digest: sha256Hex(
    `synthetic:${validators.map((v) => v.publicKey).join(",")}`,
  ),
  contextKey: context.key,
  deployment: context.deployment as "hoodi" | "hoodi-stage",
  chainId: context.chainId,
  registry: context.registry,
  owner: context.owner,
  operatorIds: idsFor(count),
  operatorKeys: operatorsFor(count).map((o) => o.operatorKey),
  validators,
});

const capacityOk = (
  maxAddable: number,
  extra: Partial<{
    permissioned: boolean;
    deleted: boolean;
    exceeded: boolean;
  }> = {},
) => ({
  status: "ok" as const,
  maxAddable,
  permissioned: false,
  deleted: false,
  exceeded: maxAddable <= 0,
  ...extra,
});

/** An import state whose run finished for `context` with the given outcome. */
const doneState = (
  bytes: Uint8Array,
  context: RegistrationContext,
  outcome: ImportExports.ImportOutcome,
  operatorIds: readonly number[] = [],
  choice: ImportState["choice"] = null,
): ImportState => {
  let s = imp.importReducer(imp.initialImportState, {
    type: "file-selected",
    token: 1,
  });
  s = imp.importReducer(s, { type: "file-read", token: 1, bytes });
  const key = imp.importRunKey(
    imp.keysharesDigest(bytes),
    context.key,
    operatorIds,
  );
  s = imp.importReducer(s, { type: "run-started", runId: 1, key });
  s = imp.importReducer(s, { type: "run-finished", runId: 1, key, outcome });
  return choice ? imp.importReducer(s, { type: "choose", ...choice }) : s;
};

const readyRegistration = (context: RegistrationContext, nonce: number) => ({
  result: { ok: true as const, context },
  account: {
    status: "ready" as const,
    contextKey: context.key,
    nonce,
    exists: true,
  },
  ready: { context, nonce, exists: true },
});

const SYNTHETIC_BYTES = utf8("synthetic keyshares file");

/** A page model for synthetic validators, all unregistered unless listed. */
const modelFor = (
  validators: ImportedValidator[],
  options: {
    nonce: number;
    count?: number;
    capacity?: SelectionExports.Capacity;
    registered?: string[];
    choice?: number;
    context?: RegistrationContext;
    bytes?: Uint8Array;
  },
) => {
  const context = options.context ?? contextFor("hoodi");
  const count = options.count ?? 4;
  const file = syntheticFile(validators, context, count);
  const registered = Object.fromEntries(
    validators.map((v) => [
      v.publicKey,
      (options.registered ?? []).includes(v.publicKey),
    ]),
  );
  const bytes = options.bytes ?? SYNTHETIC_BYTES;
  const runKey = imp.importRunKey(
    imp.keysharesDigest(bytes),
    context.key,
    idsFor(count),
  );
  const selectionKey = sel.selectionKey(runKey, options.nonce);
  const state = doneState(
    bytes,
    context,
    {
      ok: true,
      keyshares: { ...file, digest: imp.keysharesDigest(bytes) },
      registered,
    },
    idsFor(count),
    options.choice === undefined
      ? null
      : { key: selectionKey, count: options.choice },
  );
  return sel.proofImportModel({
    registration: readyRegistration(context, options.nonce),
    operatorIds: idsFor(count),
    state,
    capacity: options.capacity ?? capacityOk(1000),
  });
};

/** The rows the page shows as selected, in order. */
const displayedSelection = (model: SelectionExports.ProofImportModel) =>
  model.rows.filter((r) => r.selected).map((r) => r.publicKey);

// ===========================================================================
// Legacy behaviour (base and candidate)
// ===========================================================================

describe("legacy: existing limits and file reader", () => {
  it("legacy: the per-transaction limits without proofs stay 80, 40, 30 and 20", async () => {
    const { globals } = await import("@/config");
    expect(globals.FIXED_VALIDATORS_COUNT_PER_CLUSTER_SIZE).toEqual({
      QUAD_CLUSTER: LEGACY_CAPS[4],
      SEPT_CLUSTER: LEGACY_CAPS[7],
      DECA_CLUSTER: LEGACY_CAPS[10],
      TRISKAIDEKA_CLUSTER: LEGACY_CAPS[13],
    });
    expect(globals.CLUSTER_SIZES).toEqual({
      QUAD_CLUSTER: 4,
      SEPT_CLUSTER: 7,
      DECA_CLUSTER: 10,
      TRISKAIDEKA_CLUSTER: 13,
    });
  });

  it("legacy: the existing reader accepts a legacy file and refuses a file with proofs", async () => {
    const { createKeysharesFromFile } = await import(
      "@/hooks/keyshares/use-keyshares-schema-validation"
    );
    const asFile = (text: string) =>
      ({ text: async () => text }) as unknown as File;
    const legacy = await createKeysharesFromFile(
      asFile(PRODUCER_FILES["legacy-4"].text),
    );
    expect(legacy).toHaveLength(1);
    expect(legacy[0].payload.publicKey.toLowerCase()).toBe(
      PRODUCER_FILES["legacy-4"].record.validatorKeys[0],
    );
    await expect(
      createKeysharesFromFile(asFile(PRODUCER_FILES["c-hoodi-single-4"].text)),
    ).rejects.toThrow();
    await expect(
      createKeysharesFromFile(asFile(PRODUCER_FILES["d-hoodi-multi-4"].text)),
    ).rejects.toThrow();
  });

  it("legacy: duplicate validators in a file are refused by the existing check", async () => {
    const { ensureValidatorsUniqueness } = await import(
      "@/lib/utils/keyshares"
    );
    const item = { payload: { publicKey: "0xaa" } } as never;
    expect(() => ensureValidatorsUniqueness([item, item])).toThrow();
  });
});

// ===========================================================================
// Candidate: import
// ===========================================================================

describe("import of keyshares files with proofs", () => {
  beforeAll(loadAll, 60_000);

  it("the limits with proofs are 65, 40, 28 and 20, without proofs unchanged", () => {
    for (const n of OPERATOR_COUNTS) {
      expect(sel.registrationCap("pop", n)).toBe(PROOF_CAPS[n]);
      expect(sel.registrationCap("legacy", n)).toBe(LEGACY_CAPS[n]);
    }
    for (const n of [0, 1, 3, 5, 6, 8, 12, 14]) {
      expect(sel.registrationCap("pop", n)).toBeNull();
      expect(sel.registrationCap("legacy", n)).toBeNull();
    }
  });

  it("the file identity is the digest of its bytes", () => {
    const a = utf8('{"version":"x"}');
    expect(imp.keysharesDigest(a)).toBe(sha256Hex(a));
    expect(imp.keysharesDigest(utf8('{"version":"x"} '))).not.toBe(
      sha256Hex(a),
    );
  });

  describe.each(Object.keys(DEPLOYMENTS) as DeploymentName[])(
    "on %s",
    (network) => {
      const other = DEPLOYMENTS[network].other;

      it.each(OPERATOR_COUNTS)(
        "accepts a single-validator file for %i operators across nonce 65535 to 65536",
        async (n) => {
          for (const nonce of [0, 1, 65535, 65536, 65537]) {
            const file = proofFile([
              await releaseItem(`single-${n}-${nonce}`, network, n, nonce),
            ]);
            const bytes = bytesOf(file);
            const result = await readBytes(bytes, network, idsFor(n));
            expect(result.ok, `nonce ${nonce}`).toBe(true);
            if (!result.ok) continue;
            const context = contextFor(network);
            expect(result.keyshares.digest).toBe(sha256Hex(bytes));
            expect(result.keyshares.contextKey).toBe(context.key);
            expect(result.keyshares.deployment).toBe(network);
            expect(result.keyshares.chainId).toBe(HOODI_CHAIN_ID);
            expect(getAddress(result.keyshares.registry)).toBe(
              DEPLOYMENTS[network].registry,
            );
            expect(getAddress(result.keyshares.owner)).toBe(OWNER_A);
            expect(result.keyshares.operatorIds).toEqual(idsFor(n));
            expect(result.keyshares.operatorKeys).toEqual(
              operatorsFor(n).map((o) => o.operatorKey),
            );
            const [v] = result.keyshares.validators;
            expect(v.publicKey).toBe(
              await legacyPublicKey(`single-${n}-${nonce}`),
            );
            expect(v.ownerNonce).toBe(nonce);
            expect(v.operatorIds).toEqual(idsFor(n));
            expect(v.sharesData).toBe(file.shares[0].payload.sharesData);
            expect((v.sharesData.length - 2) / 2).toBe(proofLength(n));
          }
        },
      );

      it.each(OPERATOR_COUNTS)(
        "accepts a multi-validator file for %i operators and keeps every pair",
        async (n) => {
          const file = await multiFile(`multi-${n}`, network, n, 65534, 4);
          const result = await readFor(file, network, idsFor(n));
          expect(result.ok).toBe(true);
          if (!result.ok) return;
          expect(result.keyshares.validators.map((v) => v.ownerNonce)).toEqual([
            65534, 65535, 65536, 65537,
          ]);
          for (const [i, v] of result.keyshares.validators.entries()) {
            expect(v.index).toBe(i);
            expect(v.publicKey).toBe(await legacyPublicKey(`multi-${n}-${i}`));
            expect(v.sharesData).toBe(file.shares[i].payload.sharesData);
          }
        },
      );

      it("refuses the same file for the other Hoodi deployment", async () => {
        const file = proofFile([await releaseItem("cross", other, 4, 65536)]);
        expect(refusal(await readFor(file, network))).toBe("cross-domain");
        expect(
          refusal(
            await readFor(
              proofFile([await releaseItem("cross", network, 4, 65536)]),
              network,
            ),
          ),
        ).toBe("accepted");
      });

      it("refuses an envelope relabelled to this deployment", async () => {
        const item = await releaseItem("relabel", other, 4, 65536);
        item.data.contractAddress = DEPLOYMENTS[network].registry;
        expect(refusal(await readFor(proofFile([item]), network))).not.toBe(
          "accepted",
        );
        const chain = await releaseItem("relabel-chain", network, 4, 65536);
        chain.data.chainId = 17000;
        expect(refusal(await readFor(proofFile([chain]), network))).not.toBe(
          "accepted",
        );
      });

      it("refuses a file for another owner", async () => {
        const file = proofFile([
          await releaseItem("owner", network, 4, 7, OWNER_B),
        ]);
        expect(refusal(await readFor(file, network))).toBe("owner-mismatch");
        expect(refusal(await readFor(file, network, [], OWNER_B))).toBe(
          "accepted",
        );
      });

      it("refuses a file for other operators than the cluster's", async () => {
        const file = proofFile([await releaseItem("ops", network, 4, 7)]);
        expect(refusal(await readFor(file, network, idsFor(7).slice(3)))).toBe(
          "operator-mismatch",
        );
        expect(
          refusal(await readFor(file, network, [...idsFor(4)].reverse())),
        ).toBe("accepted");
      });

      it("refuses mixed operator sets in one file", async () => {
        const file = proofFile([
          await releaseItem("mix-a", network, 4, 7),
          await releaseItem("mix-b", network, 7, 8),
        ]);
        expect(refusal(await readFor(file, network))).toBe("operator-mismatch");
      });

      it("refuses a duplicate validator", async () => {
        const item = await releaseItem("dup", network, 4, 7);
        expect(
          refusal(
            await readFor(proofFile([item, structuredClone(item)]), network),
          ),
        ).toBe("duplicate-validator");
        const upper = structuredClone(item);
        upper.payload.publicKey = upper.payload.publicKey
          .toUpperCase()
          .replace(/^0X/, "0x");
        upper.data.publicKey = upper.payload.publicKey;
        expect(refusal(await readFor(proofFile([item, upper]), network))).toBe(
          "duplicate-validator",
        );
      });

      it.each(OPERATOR_COUNTS)(
        "refuses altered encrypted bytes, share keys, proofs and signature for %i operators",
        async (n) => {
          const item = await releaseItem(`alter-${n}`, network, n, 65536);
          const encStart = SIGNATURE_BYTES + 48 * n;
          const proofStart = SIGNATURE_BYTES + (48 + 256) * n;
          for (const [what, offset] of [
            ["signature", 3],
            ["share key", SIGNATURE_BYTES + 5],
            ["first ciphertext", encStart + 17],
            ["last ciphertext", encStart + 256 * (n - 1) + 255],
            ["first proof", proofStart + 9],
            ["last proof", proofStart + 96 * n - 1],
          ] as const) {
            const altered = structuredClone(item);
            altered.payload.sharesData = flipByte(
              item.payload.sharesData,
              offset,
            );
            expect(
              refusal(await readFor(proofFile([altered]), network)),
              what,
            ).not.toBe("accepted");
          }
        },
      );

      it("refuses inconsistent metadata", async () => {
        const item = await releaseItem("meta", network, 4, 7);
        const otherKey = await releaseItem("meta-other", network, 4, 7);
        const cases: [string, (i: FileItem) => void][] = [
          [
            "data key differs from payload key",
            (i) => (i.data.publicKey = otherKey.payload.publicKey),
          ],
          [
            "data operators differ from payload operators",
            (i) => (i.data.operators = [...i.data.operators].reverse()),
          ],
          ["chain missing", (i) => delete i.data.chainId],
          ["contract missing", (i) => delete i.data.contractAddress],
          ["owner missing", (i) => delete i.data.ownerAddress],
          ["nonce changed", (i) => (i.data.ownerNonce = 8)],
          [
            "payload operators reordered",
            (i) =>
              (i.payload.operatorIds = [...i.payload.operatorIds].reverse()),
          ],
          [
            "payload key swapped",
            (i) => (i.payload.publicKey = otherKey.payload.publicKey),
          ],
        ];
        for (const [what, mutate] of cases) {
          const altered = structuredClone(item);
          mutate(altered);
          expect(
            refusal(await readFor(proofFile([altered]), network)),
            what,
          ).not.toBe("accepted");
        }
      });

      it.each(OPERATOR_COUNTS)(
        "refuses missing proofs in a file with proofs for %i operators",
        async (n) => {
          const item = await releaseItem(`noproof-${n}`, network, n, 7);
          const stripped = structuredClone(item);
          stripped.payload.sharesData = item.payload.sharesData.slice(
            0,
            2 + 2 * legacyLength(n),
          );
          expect(refusal(await readFor(proofFile([stripped]), network))).toBe(
            "mixed-layout",
          );
          expect(
            refusal(
              await readFor(
                proofFile([
                  await releaseItem(`ok-${n}`, network, n, 8),
                  stripped,
                ]),
                network,
              ),
            ),
          ).toBe("mixed-layout");
        },
      );

      it.each(OPERATOR_COUNTS)(
        "refuses shares data of a length neither layout has for %i operators",
        async (n) => {
          const item = await releaseItem(`length-${n}`, network, n, 7);
          const legacyHex = item.payload.sharesData.slice(
            0,
            2 + 2 * legacyLength(n),
          );
          const proofHex = item.payload.sharesData;
          for (const [what, hex] of [
            ["proof layout truncated by one byte", proofHex.slice(0, -2)],
            ["proof layout padded by one byte", `${proofHex}00`],
            ["proof layout missing one proof", proofHex.slice(0, -2 * 96)],
            ["legacy layout truncated by one byte", legacyHex.slice(0, -2)],
            ["legacy layout padded by one byte", `${legacyHex}00`],
          ] as const) {
            const altered = structuredClone(item);
            altered.payload.sharesData = hex;
            const result = await readFor(proofFile([altered]), network);
            expect(refusal(result), what).toBe("length");
            expect(imp.describeImportRefusal("length")).toMatch(/size|length/i);
          }
        },
      );

      it("refuses shares data that is not hex bytes", async () => {
        const item = await releaseItem("hex", network, 4, 7);
        for (const hex of [
          item.payload.sharesData.slice(2),
          `${item.payload.sharesData.slice(0, -1)}`,
          `${item.payload.sharesData.slice(0, -2)}zz`,
          "",
        ]) {
          const altered = structuredClone(item);
          altered.payload.sharesData = hex;
          expect(
            refusal(await readFor(proofFile([altered]), network)),
          ).not.toBe("accepted");
        }
      });

      it("refuses a legacy file and explains both ways forward", async () => {
        const item = withoutProofs(await releaseItem("legacy", network, 4, 7));
        const result = await readFor(legacyFile([item]), network);
        expect(refusal(result)).toBe("legacy-file");
        const text = imp.describeImportRefusal("legacy-file");
        expect(text).toMatch(/split/i);
        expect(text).toMatch(/keystore/i);
        expect(text).toMatch(/resign/i);
        expect(text).toMatch(/deposit/i);
        expect(text).toMatch(/existing/i);
      });

      it("never upgrades a legacy file by relabelling its version", async () => {
        const item = withoutProofs(
          await releaseItem("relabel-version", network, 4, 7),
        );
        expect(refusal(await readFor(proofFile([item]), network))).toBe(
          "mixed-layout",
        );
        const proofItem = await releaseItem("relabel-down", network, 4, 8);
        expect(
          refusal(await readFor(legacyFile([proofItem]), network)),
        ).not.toBe("accepted");
      });

      it("refuses unknown versions, empty files and malformed JSON", async () => {
        const item = await releaseItem("version", network, 4, 7);
        for (const [what, bytes] of [
          ["unknown version", bytesOf(proofFile([item], "9.9.9"))],
          ["no version", bytesOf({ createdAt: "x", shares: [item] })],
          ["no shares", bytesOf(proofFile([]))],
          [
            "shares not a list",
            bytesOf({
              version: PROOF_FILE_VERSION,
              createdAt: "x",
              shares: {},
            }),
          ],
          ["not JSON", utf8("{not json")],
          ["empty", new Uint8Array()],
          ["not UTF-8", new Uint8Array([0x7b, 0xff, 0xfe, 0x7d])],
          ["a JSON array", utf8("[]")],
        ] as const) {
          expect(refusal(await readBytes(bytes, network)), what).not.toBe(
            "accepted",
          );
        }
      });

      it("refuses nonces that cannot be represented exactly", async () => {
        const item = await releaseItem("nonce", network, 4, 7);
        for (const bad of [-1, 1.5, 2 ** 53, "7", null]) {
          const altered = structuredClone(item);
          (altered.data as Record<string, unknown>).ownerNonce = bad;
          expect(
            refusal(await readFor(proofFile([altered]), network)),
            String(bad),
          ).not.toBe("accepted");
        }
      });

      it("refuses operator keys the release would refuse to create shares for", async () => {
        // the release itself refuses both
        const der = createPublicKey(rsaPool[1].publicKey).export({
          type: "spki",
          format: "pem",
        }) as string;
        const sameKeySpki = Buffer.from(der).toString("base64");
        const twoBlocks = Buffer.from(
          `${rsaPool[0].publicKey}${rsaPool[2].publicKey}`,
        ).toString("base64");
        const base = operatorsFor(4);
        await expect(
          releaseCreateShares({
            validatorSecretKey: validatorSecret("dupkey"),
            operators: [
              base[0],
              base[1],
              { id: base[2].id, operatorKey: sameKeySpki },
              base[3],
            ],
            ownerAddress: OWNER_A,
            nonce: 1,
            network,
          }),
        ).rejects.toThrow();
        await expect(
          releaseCreateShares({
            validatorSecretKey: validatorSecret("twoblocks"),
            operators: [
              base[0],
              base[1],
              { id: base[2].id, operatorKey: twoBlocks },
              base[3],
            ],
            ownerAddress: OWNER_A,
            nonce: 1,
            network,
          }),
        ).rejects.toThrow();
        // import applies the same rules to the operator keys it is given
        expect(
          imp.operatorKeyProblem(base.map((o) => o.operatorKey)),
        ).toBeNull();
        expect(
          imp.operatorKeyProblem([
            base[0].operatorKey,
            base[1].operatorKey,
            sameKeySpki,
            base[3].operatorKey,
          ]),
        ).toBe("duplicate-operator-key");
        expect(
          imp.operatorKeyProblem([
            base[0].operatorKey,
            base[1].operatorKey,
            base[1].operatorKey,
            base[3].operatorKey,
          ]),
        ).toBe("duplicate-operator-key");
        expect(
          imp.operatorKeyProblem([
            base[0].operatorKey,
            base[1].operatorKey,
            twoBlocks,
            base[3].operatorKey,
          ]),
        ).toBe("operator-key-invalid");
        expect(
          imp.operatorKeyProblem([
            base[0].operatorKey,
            "not a key",
            base[2].operatorKey,
            base[3].operatorKey,
          ]),
        ).toBe("operator-key-invalid");
        const item = await releaseItem("keys", network, 4, 7);
        const altered = structuredClone(item);
        altered.data.operators[2] = {
          id: altered.data.operators[2].id,
          operatorKey: twoBlocks,
        };
        expect(refusal(await readFor(proofFile([altered]), network))).toBe(
          "operator-key-invalid",
        );
        const dup = structuredClone(item);
        dup.data.operators[2] = {
          id: dup.data.operators[2].id,
          operatorKey: Buffer.from(der).toString("base64"),
        };
        dup.data.operators[1] = {
          id: dup.data.operators[1].id,
          operatorKey: base[1].operatorKey,
        };
        expect(refusal(await readFor(proofFile([dup]), network))).toBe(
          "duplicate-operator-key",
        );
        for (const reason of [
          "duplicate-operator-key",
          "operator-key-invalid",
        ] as const) {
          expect(imp.describeImportRefusal(reason)).toMatch(/operator/i);
        }
      });

      it("keeps the exact bytes of every item and owns its copy", async () => {
        const file = await multiFile("own", network, 4, 10, 2);
        const bytes = bytesOf(file);
        const result = await readBytes(bytes, network);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        bytes.fill(0x20);
        expect(result.keyshares.validators.map((v) => v.sharesData)).toEqual(
          file.shares.map((s) => s.payload.sharesData),
        );
        expect(Object.isFrozen(result.keyshares)).toBe(true);
        expect(Object.isFrozen(result.keyshares.validators)).toBe(true);
        expect(Object.isFrozen(result.keyshares.validators[0])).toBe(true);
      });
    },
  );

  it("refuses outside the proof mode of a reviewed Hoodi deployment", async () => {
    const bytes = bytesOf(
      proofFile([await releaseItem("mode", "hoodi", 4, 7)]),
    );
    expect(
      refusal(
        await imp.readProofKeyshares(bytes, {
          context: contextFor("hoodi", "hold"),
          operatorIds: [],
        }),
      ),
    ).toBe("hold");
    expect(
      refusal(
        await imp.readProofKeyshares(bytes, {
          context: contextFor("hoodi", "legacy"),
          operatorIds: [],
        }),
      ),
    ).toBe("not-proof-mode");
    expect(
      refusal(
        await imp.readProofKeyshares(bytes, {
          context: contextFor("mainnet", "legacy"),
          operatorIds: [],
        }),
      ),
    ).toBe("not-proof-mode");
  });

  describe("real producer files", () => {
    const deploymentsOf = (id: string) =>
      Object.keys(PRODUCER_FILES[id].record.nodeVerdicts).filter(
        (d) => d !== "legacy",
      ) as DeploymentName[];

    it.each(Object.keys(PRODUCER_FILES))(
      "%s: matches its producer's inputs and the node verifier on each deployment",
      async (id) => {
        const { record, text } = PRODUCER_FILES[id];
        const bytes = utf8(text);
        expect(sha256Hex(bytes).slice(2)).toBe(record.sha256);
        for (const network of Object.keys(DEPLOYMENTS) as DeploymentName[]) {
          const verdicts = record.nodeVerdicts[network];
          const result = await readBytes(bytes, network);
          if (record.producer === "legacy-sdk") {
            expect(refusal(result)).toBe("legacy-file");
            continue;
          }
          expect(verdicts, `${network} verdicts recorded`).toBeDefined();
          const nodeAccepts = verdicts.every(Boolean);
          expect(
            result.ok,
            `${network}: node ${nodeAccepts ? "accepts" : "rejects"}`,
          ).toBe(nodeAccepts);
          if (!result.ok) {
            expect(result.reason).toBe("cross-domain");
            continue;
          }
          expect(network).toBe(record.network);
          expect(getAddress(result.keyshares.registry)).toBe(
            getAddress(record.registry!),
          );
          expect(getAddress(result.keyshares.owner)).toBe(
            getAddress(record.owner),
          );
          expect(result.keyshares.operatorIds).toEqual(record.operatorIds);
          expect(result.keyshares.operatorKeys).toEqual(
            record.operatorIds.map((x) => PRODUCER_OPERATOR_KEYS[x]),
          );
          expect(
            result.keyshares.validators.map((v) => v.publicKey).sort(),
          ).toEqual(
            [...record.validatorKeys].map((k) => k.toLowerCase()).sort(),
          );
          expect(result.keyshares.validators.map((v) => v.ownerNonce)).toEqual(
            record.validatorKeys.map((_, i) => record.nonce + i),
          );
          const parsed = JSON.parse(text) as KeysharesFile;
          expect(result.keyshares.validators.map((v) => v.sharesData)).toEqual(
            parsed.shares.map((s) => s.payload.sharesData),
          );
        }
        if (record.producer !== "legacy-sdk")
          expect(deploymentsOf(id).sort()).toEqual(["hoodi", "hoodi-stage"]);
      },
    );

    it("the older DKG build's file is refused on both deployments as signed for another registry", async () => {
      const { record, text } = PRODUCER_FILES["d-pinned-hoodi-single-4"];
      expect(getAddress(record.registry!)).toBe(getAddress(OLD_DKG_REGISTRY));
      for (const network of Object.keys(DEPLOYMENTS) as DeploymentName[]) {
        expect(refusal(await readBytes(utf8(text), network))).toBe(
          "cross-domain",
        );
      }
      // the released reader alone does not catch it: it checks the file against itself
      const read = await ReleaseKeyShares.fromJson(text);
      expect(read.list().every((i) => i.error === undefined)).toBe(true);
      expect(imp.describeImportRefusal("cross-domain")).toMatch(
        /deployment|network|contract/i,
      );
    });

    it("the released verifier refuses every proof item for the other deployment", async () => {
      const parsed = JSON.parse(
        PRODUCER_FILES["d-hoodi-multi-4"].text,
      ) as KeysharesFile;
      for (const s of parsed.shares) {
        const check = (network: DeploymentName) =>
          new ReleaseKeySharesItem().validateSingleShares(
            s.payload.sharesData,
            {
              ownerAddress: s.data.ownerAddress as string,
              ownerNonce: s.data.ownerNonce as number,
              publicKey: s.payload.publicKey,
              pop: { operatorIds: s.payload.operatorIds, network },
            },
          );
        await expect(check("hoodi")).resolves.toBeUndefined();
        await expect(check("hoodi-stage")).rejects.toThrow();
      }
    });
  });

  describe("operators, registered validators and the whole import", () => {
    const fileFor = async () => {
      const file = await multiFile("svc", "hoodi", 4, 65535, 2);
      const result = await readFor(file, "hoodi");
      if (!result.ok) throw new Error(result.reason);
      return result.keyshares;
    };

    it("checks the operators the API serves against the file", async () => {
      const file = await fileFor();
      const ok = apiOperatorsFor(4);
      expect(
        imp.checkImportOperators(file, { ok: true, operators: ok }),
      ).toEqual({ ok: true });
      expect(
        imp.checkImportOperators(file, {
          ok: true,
          operators: [...ok].reverse(),
        }),
      ).toEqual({ ok: true });
      const cases: [string, ImportExports.OperatorsReply, string][] = [
        ["timeout", { ok: false, reason: "timeout" }, "operators-unavailable"],
        [
          "unavailable",
          { ok: false, reason: "unavailable" },
          "operators-unavailable",
        ],
        [
          "malformed",
          { ok: true, operators: { operators: ok } },
          "operators-unavailable",
        ],
        [
          "malformed entry",
          { ok: true, operators: [null, ...ok.slice(1)] },
          "operators-unavailable",
        ],
        [
          "partial",
          { ok: true, operators: ok.slice(0, 3) },
          "operators-unavailable",
        ],
        [
          "duplicate entry",
          { ok: true, operators: [...ok, ok[0]] },
          "operators-unavailable",
        ],
        [
          "empty key",
          {
            ok: true,
            operators: ok.map((o, i) =>
              i === 2 ? { ...o, public_key: "" } : o,
            ),
          },
          "operators-unavailable",
        ],
        [
          "stale key",
          {
            ok: true,
            operators: ok.map((o, i) =>
              i === 1 ? { ...o, public_key: OPERATOR_KEYS[9] } : o,
            ),
          },
          "operator-key-mismatch",
        ],
        [
          "removed",
          {
            ok: true,
            operators: ok.map((o, i) =>
              i === 3 ? { ...o, is_deleted: true } : o,
            ),
          },
          "operator-removed",
        ],
        [
          "other ids",
          { ok: true, operators: apiOperatorsFor(5).slice(1) },
          "operators-unavailable",
        ],
        [
          "duplicate key served",
          {
            ok: true,
            operators: ok.map((o, i) =>
              i === 3 ? { ...o, public_key: ok[0].public_key } : o,
            ),
          },
          "operator-key-mismatch",
        ],
      ];
      for (const [what, reply, reason] of cases) {
        const r = imp.checkImportOperators(file, reply);
        expect(r.ok ? "accepted" : r.reason, what).toBe(reason);
      }
      for (const reason of [
        "operators-unavailable",
        "operator-key-mismatch",
        "operator-removed",
      ] as const) {
        expect(imp.describeImportRefusal(reason)).toMatch(/operator/i);
      }
    });

    it("reads the registered state of a validator from the context's API and never guesses", async () => {
      const context = contextFor("hoodi");
      const pk = `0x${"e5".repeat(48)}`;
      const calls: { url: string; init: RequestInit | undefined }[] = [];
      const reply = (status: number, body: unknown, delay = 0) =>
        (async (url: string, init?: RequestInit) => {
          calls.push({ url, init });
          if (delay)
            await new Promise((r, j) => {
              const t = setTimeout(r, delay);
              init?.signal?.addEventListener("abort", () => {
                clearTimeout(t);
                j(new Error("aborted"));
              });
            });
          return new Response(
            typeof body === "string" ? body : JSON.stringify(body),
            { status },
          );
        }) as unknown as typeof fetch;
      const registered = {
        ownerAddress: OWNER_A,
        publicKey: pk,
        isDeleted: false,
        network: "hoodi",
      };
      const read = (f: typeof fetch, isCurrent = () => true, timeoutMs = 200) =>
        imp.readValidatorRegistration(context, pk, {
          fetch: f,
          isCurrent,
          timeoutMs,
        });
      expect(await read(reply(200, registered))).toEqual({
        ok: true,
        registered: true,
      });
      expect(calls[0].url).toBe(
        `${context.apiBase}/validators/isRegisteredValidator/${pk}`,
      );
      expect(calls[0].init?.cache).toBe("no-store");
      expect(
        await read(
          reply(200, {
            ...registered,
            publicKey: pk.slice(2),
          }),
        ),
      ).toEqual({ ok: true, registered: true });
      expect(
        await read(
          reply(500, {
            statusCode: 500,
            message: {
              status: 500,
              message: "Failed to fetch validator by public key",
            },
          }),
        ),
      ).toEqual({
        ok: true,
        registered: false,
      });
      const fails: [string, typeof fetch, string, (() => boolean)?][] = [
        ["server error", reply(500, { error: "x" }), "unavailable"],
        ["rate limited", reply(429, { error: "x" }), "unavailable"],
        ["timeout", reply(200, registered, 2000), "unavailable"],
        [
          "network error",
          (async () => {
            throw new TypeError("Failed to fetch");
          }) as unknown as typeof fetch,
          "unavailable",
        ],
        ["malformed", reply(200, "<html>"), "malformed"],
        ["empty body", reply(200, ""), "malformed"],
        ["no data", reply(200, { type: "validator" }), "malformed"],
        [
          "another validator",
          reply(200, {
            ...registered,
            publicKey: "b2".repeat(48),
          }),
          "mismatch",
        ],
        [
          "another network",
          reply(200, {
            ...registered,
            network: "mainnet",
          }),
          "mismatch",
        ],
      ];
      for (const [what, f, reason] of fails) {
        const r = await read(f);
        expect(r.ok ? `registered ${r.registered}` : r.reason, what).toBe(
          reason,
        );
      }
      let current = true;
      const late = reply(404, { error: "not found" }, 50);
      const pending = read(late, () => current, 1000);
      current = false;
      expect(await pending).toEqual({ ok: false, reason: "context-changed" });
    });

    it("a failed lookup holds the import instead of counting the validator as unregistered", async () => {
      const file = await multiFile("lookup", "hoodi", 4, 65535, 3);
      const bytes = bytesOf(file);
      const target = {
        context: contextFor("hoodi"),
        operatorIds: [] as number[],
      };
      const readOperators = async () => ({
        ok: true as const,
        operators: apiOperatorsFor(4),
      });
      const ok = await imp.runProofImport(bytes, target, {
        readOperators,
        readRegistration: async () => ({ ok: true, registered: false }),
        isCurrent: () => true,
      });
      expect(ok.ok).toBe(true);
      if (ok.ok)
        expect(Object.values(ok.registered)).toEqual([false, false, false]);
      for (const reason of ["unavailable", "malformed", "mismatch"] as const) {
        let n = 0;
        const r = await imp.runProofImport(bytes, target, {
          readOperators,
          readRegistration: async () =>
            n++ === 1 ? { ok: false, reason } : { ok: true, registered: false },
          isCurrent: () => true,
        });
        expect(r.ok ? "accepted" : r.reason, reason).toBe("lookup-failed");
      }
      const opFail = await imp.runProofImport(bytes, target, {
        readOperators: async () => ({ ok: false, reason: "timeout" }),
        readRegistration: async () => ({ ok: true, registered: false }),
        isCurrent: () => true,
      });
      expect(opFail.ok ? "accepted" : opFail.reason).toBe(
        "operators-unavailable",
      );
      let current = true;
      const changed = await imp.runProofImport(bytes, target, {
        readOperators,
        readRegistration: async () => {
          current = false;
          return { ok: true, registered: false };
        },
        isCurrent: () => current,
      });
      expect(changed.ok ? "accepted" : changed.reason).toBe("context-changed");
      const refused = await imp.runProofImport(utf8("{"), target, {
        readOperators,
        readRegistration: async () => ({ ok: true, registered: false }),
        isCurrent: () => true,
      });
      expect(refused.ok).toBe(false);
      expect(imp.describeImportRefusal("lookup-failed")).toMatch(/registered/i);
    });
  });

  describe("import session", () => {
    it("a replaced file with the same name, size and time never reuses the earlier result", async () => {
      const context = contextFor("hoodi");
      const a = bytesOf(
        proofFile([await releaseItem("same-a", "hoodi", 4, 7)]),
      );
      const b = bytesOf(
        proofFile([await releaseItem("same-b", "hoodi", 4, 7)]),
      );
      expect(a.length).toBe(b.length);
      let s = imp.importReducer(imp.initialImportState, {
        type: "file-selected",
        token: 1,
      });
      s = imp.importReducer(s, { type: "file-read", token: 1, bytes: a });
      const keyA = imp.importRunKey(imp.keysharesDigest(a), context.key, []);
      s = imp.importReducer(s, { type: "run-started", runId: 1, key: keyA });
      // the second file is chosen while the first is still being checked
      s = imp.importReducer(s, { type: "file-selected", token: 2 });
      expect(s.file.status).toBe("reading");
      expect(s.run.status).toBe("idle");
      s = imp.importReducer(s, {
        type: "run-finished",
        runId: 1,
        key: keyA,
        outcome: { ok: false, reason: "proof" },
      });
      expect(s.run.status).toBe("idle");
      // the first file's late read is ignored
      s = imp.importReducer(s, { type: "file-read", token: 1, bytes: a });
      expect(s.file.status).toBe("reading");
      s = imp.importReducer(s, { type: "file-read", token: 2, bytes: b });
      expect(s.file.status === "read" && s.file.digest).toBe(sha256Hex(b));
      const keyB = imp.importRunKey(imp.keysharesDigest(b), context.key, []);
      expect(keyB).not.toBe(keyA);
      s = imp.importReducer(s, { type: "run-started", runId: 2, key: keyB });
      s = imp.importReducer(s, {
        type: "run-finished",
        runId: 1,
        key: keyA,
        outcome: { ok: false, reason: "proof" },
      });
      expect(s.run.status).toBe("running");
      s = imp.importReducer(s, {
        type: "run-finished",
        runId: 2,
        key: keyB,
        outcome: { ok: false, reason: "signature" },
      });
      expect(s.run.status === "done" && s.run.key).toBe(keyB);
    });

    it("the run key changes with the bytes, the context and the operators", async () => {
      const ctxA = contextFor("hoodi");
      const ctxB = contextFor("hoodi", "pop", OWNER_B);
      const ctxC = contextFor("hoodi-stage");
      const d = sha256Hex("x");
      const keys = new Set([
        imp.importRunKey(d, ctxA.key, []),
        imp.importRunKey(sha256Hex("y"), ctxA.key, []),
        imp.importRunKey(d, ctxB.key, []),
        imp.importRunKey(d, ctxC.key, []),
        imp.importRunKey(d, ctxA.key, idsFor(4)),
        imp.importRunKey(d, ctxA.key, idsFor(7)),
      ]);
      expect(keys.size).toBe(6);
      expect(imp.importRunKey(d, ctxA.key, [42, 11, 37, 25])).toBe(
        imp.importRunKey(d, ctxA.key, [11, 25, 37, 42]),
      );
    });

    it("a new file, a cleared file or a withdrawn choice clears the explicit selection", () => {
      const s0 = doneState(
        SYNTHETIC_BYTES,
        contextFor("hoodi"),
        { ok: false, reason: "proof" },
        [],
        { key: "k", count: 3 },
      );
      expect(s0.choice).toEqual({ key: "k", count: 3 });
      expect(imp.importReducer(s0, { type: "withdraw" }).choice).toBeNull();
      expect(
        imp.importReducer(s0, { type: "file-selected", token: 9 }).choice,
      ).toBeNull();
      expect(imp.importReducer(s0, { type: "file-cleared" }).file.status).toBe(
        "none",
      );
      expect(imp.importReducer(s0, { type: "file-cleared" }).choice).toBeNull();
      expect(
        imp.importReducer(s0, { type: "choose", key: "k", count: 0 }).choice,
      ).toBeNull();
      expect(
        imp.importReducer(s0, { type: "choose", key: "k", count: 1.5 }).choice,
      ).toBeNull();
    });

    it("an unreadable file is reported only for its own selection", () => {
      let s = imp.importReducer(imp.initialImportState, {
        type: "file-selected",
        token: 1,
      });
      s = imp.importReducer(s, { type: "file-selected", token: 2 });
      expect(
        imp.importReducer(s, { type: "file-unreadable", token: 1 }).file.status,
      ).toBe("reading");
      expect(
        imp.importReducer(s, { type: "file-unreadable", token: 2 }).file.status,
      ).toBe("unreadable");
    });
  });
});

// ===========================================================================
// Candidate: selection
// ===========================================================================

describe("selection of the validators to register", () => {
  beforeAll(loadAll, 60_000);

  const classify = (
    validators: ImportedValidator[],
    nonce: number,
    registered: string[] = [],
  ) => {
    const r = sel.classifyValidators(
      validators,
      Object.fromEntries(
        validators.map((v) => [v.publicKey, registered.includes(v.publicKey)]),
      ),
      nonce,
    );
    if (!r.ok) throw new Error(r.reason);
    return r;
  };
  const statuses = (r: ReturnType<typeof classify>) =>
    r.rows.map((x) => `${x.validator.ownerNonce}:${x.status}`);

  it("takes the contiguous run of nonces from the account's nonce", () => {
    const vs = [5, 6, 7, 8].map((n, i) => synthetic(i, n));
    expect(statuses(classify(vs, 5))).toEqual([
      "5:eligible",
      "6:eligible",
      "7:eligible",
      "8:eligible",
    ]);
    expect(statuses(classify(vs, 6))).toEqual([
      "5:incorrect",
      "6:eligible",
      "7:eligible",
      "8:eligible",
    ]);
    expect(statuses(classify(vs, 4))).toEqual([
      "5:incorrect",
      "6:incorrect",
      "7:incorrect",
      "8:incorrect",
    ]);
  });

  it("registered entries consume no new nonce", () => {
    const vs = [5, 6, 7, 8].map((n, i) => synthetic(i, n));
    // the first two were registered; the account moved on to 7
    expect(
      statuses(classify(vs, 7, [vs[0].publicKey, vs[1].publicKey])),
    ).toEqual(["5:registered", "6:registered", "7:eligible", "8:eligible"]);
    // interleaved: 5 and 7 registered (by other files), account at 7
    expect(
      statuses(classify(vs, 7, [vs[0].publicKey, vs[2].publicKey])),
    ).toEqual(["5:registered", "6:incorrect", "7:registered", "8:incorrect"]);
    // a registered entry inside the eligible run does not take the nonce
    expect(statuses(classify(vs, 5, [vs[1].publicKey]))).toEqual([
      "5:eligible",
      "6:registered",
      "7:incorrect",
      "8:incorrect",
    ]);
  });

  it("never skips a gap", () => {
    const vs = [5, 6, 8, 9].map((n, i) => synthetic(i, n));
    expect(statuses(classify(vs, 5))).toEqual([
      "5:eligible",
      "6:eligible",
      "8:incorrect",
      "9:incorrect",
    ]);
  });

  it("takes one validator per nonce", () => {
    const vs = [5, 5, 6].map((n, i) => synthetic(i, n));
    const r = classify(vs, 5);
    expect(statuses(r)).toEqual(["5:eligible", "5:incorrect", "6:eligible"]);
    expect(r.eligible.map((v) => v.index)).toEqual([0, 2]);
  });

  it("orders by the full nonce, never by its value modulo 65536", () => {
    const order = [65537, 0, 65536, 1, 65535];
    const vs = order.map((n, i) => synthetic(i, n));
    const r = classify(vs, 65535);
    expect(statuses(r)).toEqual([
      "0:incorrect",
      "1:incorrect",
      "65535:eligible",
      "65536:eligible",
      "65537:eligible",
    ]);
    expect(r.eligible.map((v) => v.ownerNonce)).toEqual([65535, 65536, 65537]);
  });

  it("a reordered file gives the same rows", () => {
    const vs = [5, 6, 7, 8, 9].map((n, i) => synthetic(i, n));
    const shuffled = [vs[3], vs[0], vs[4], vs[2], vs[1]];
    expect(statuses(classify(shuffled, 6, [vs[2].publicKey]))).toEqual(
      statuses(classify(vs, 6, [vs[2].publicKey])),
    );
  });

  it("a validator without a lookup result blocks the classification", () => {
    const vs = [5, 6].map((n, i) => synthetic(i, n));
    expect(sel.classifyValidators(vs, { [vs[0].publicKey]: false }, 5)).toEqual(
      { ok: false, reason: "lookup-failed" },
    );
  });

  describe.each(OPERATOR_COUNTS)("limits for %i operators", (n) => {
    const cap = PROOF_CAPS[n];
    const nonce = 65530;
    const batch = (count: number) =>
      Array.from({ length: count }, (_, i) => synthetic(i, nonce + i, n));

    it.each([-1, 0, 1])(
      "cap %s: limited by the per-transaction cap",
      (delta) => {
        const vs = batch(cap + delta);
        const m = modelFor(vs, {
          nonce,
          count: n,
          capacity: capacityOk(10_000),
        });
        expect(m.phase).toBe("ready");
        expect(m.eligibleCount).toBe(cap + delta);
        expect(m.limit).toBe(Math.min(cap, cap + delta));
        expect(m.overflow).toBe(delta > 0);
        if (delta > 0) {
          // explained, and nothing chosen for the owner
          expect(m.limitBy).toBe("cap");
          expect(m.selectedCount).toBe(0);
          expect(m.canProceed).toBe(false);
          expect(m.payload).toEqual([]);
          expect(m.notice?.text).toContain(String(cap));
          expect(m.notice?.text).toContain(String(cap + delta));
        } else {
          expect(m.selectedCount).toBe(cap + delta);
          expect(m.canProceed).toBe(true);
        }
        expect(displayedSelection(m)).toEqual(
          m.payload.map((p) => p.publicKey),
        );
      },
    );

    it.each([-1, 0, 1])(
      "cap %s with an explicit choice: never more than the cap, never clipped silently",
      (delta) => {
        const vs = batch(cap + delta);
        for (const choice of [1, cap - 1, cap, cap + 1]) {
          const m = modelFor(vs, {
            nonce,
            count: n,
            capacity: capacityOk(10_000),
            choice,
          });
          const valid = choice <= Math.min(cap, cap + delta);
          if (valid) {
            expect(m.selectedCount, `choice ${choice}`).toBe(choice);
            expect(m.payload.map((p) => p.publicKey)).toEqual(
              vs.slice(0, choice).map((v) => v.publicKey),
            );
            expect(m.canProceed).toBe(true);
          } else {
            expect(m.selectedCount, `choice ${choice}`).toBe(
              delta > 0 ? 0 : cap + delta,
            );
            expect(m.payload.length).toBe(m.selectedCount);
          }
          expect(displayedSelection(m)).toEqual(
            m.payload.map((p) => p.publicKey),
          );
          expect(m.payload.length).toBeLessThanOrEqual(cap);
        }
      },
    );

    it("limited by the operators' remaining capacity", () => {
      const vs = batch(cap);
      for (const room of [cap - 1, 1]) {
        const m = modelFor(vs, { nonce, count: n, capacity: capacityOk(room) });
        expect(m.limit).toBe(room);
        expect(m.limitBy).toBe("capacity");
        expect(m.overflow).toBe(true);
        expect(m.selectedCount).toBe(0);
        expect(m.notice?.text).toMatch(/capacity|room/i);
        const chosen = modelFor(vs, {
          nonce,
          count: n,
          capacity: capacityOk(room),
          choice: room,
        });
        expect(chosen.payload.length).toBe(room);
        expect(chosen.canProceed).toBe(true);
      }
      const full = modelFor(vs, { nonce, count: n, capacity: capacityOk(0) });
      expect(full.canProceed).toBe(false);
      expect(full.limit).toBe(0);
    });
  });

  it("the legacy limits apply to nothing on the proof path", () => {
    // 66 eligible on 4 operators: the legacy limit (80) would take all of them
    const vs = Array.from({ length: 66 }, (_, i) => synthetic(i, 100 + i, 4));
    const m = modelFor(vs, { nonce: 100, count: 4, choice: 66 });
    expect(m.selectedCount).toBe(0);
    expect(m.limit).toBe(65);
  });

  it("the payload keeps each validator with its own shares, in nonce order", () => {
    const vs = [9, 7, 8].map((n, i) => ({
      ...synthetic(i, n),
      sharesData: `0x${String(i).repeat(2 * proofLength(4))}`,
    }));
    const m = modelFor(vs, { nonce: 7 });
    expect(m.payload).toEqual(
      [vs[1], vs[2], vs[0]].map((v) => ({
        publicKey: v.publicKey,
        operatorIds: [...v.operatorIds],
        sharesData: v.sharesData,
      })),
    );
    expect(m.binding?.validators.map((v) => v.ownerNonce)).toEqual([7, 8, 9]);
    expect(m.binding?.accountNonce).toBe(7);
  });

  it("nothing eligible explains the account's nonce and both ways forward", () => {
    const vs = [3, 4].map((n, i) => synthetic(i, n));
    const m = modelFor(vs, { nonce: 9 });
    expect(m.canProceed).toBe(false);
    expect(m.eligibleCount).toBe(0);
    expect(m.notice?.text).toContain("9");
    expect(m.notice?.text).toMatch(/split/i);
    expect(m.notice?.text).toMatch(/resign/i);
  });

  it("permissioned or removed operators block the selection", () => {
    const vs = [5, 6].map((n, i) => synthetic(i, n));
    for (const extra of [{ permissioned: true }, { deleted: true }]) {
      const m = modelFor(vs, { nonce: 5, capacity: capacityOk(100, extra) });
      expect(m.canProceed).toBe(false);
      expect(m.payload).toEqual([]);
      expect(m.notice?.kind).not.toBe("info");
    }
    expect(
      modelFor(vs, { nonce: 5, capacity: { status: "loading" } }).canProceed,
    ).toBe(false);
    const failed = modelFor(vs, { nonce: 5, capacity: { status: "failed" } });
    expect(failed.canProceed).toBe(false);
    expect(failed.phase).toBe("blocked");
  });

  describe("page model across the registration context", () => {
    const vs = [5, 6].map((n, i) => synthetic(i, n));
    const base = (overrides: Partial<SelectionExports.ProofImportInput>) => {
      const context = contextFor("hoodi");
      const file = syntheticFile(vs, context);
      const state = doneState(
        SYNTHETIC_BYTES,
        context,
        {
          ok: true,
          keyshares: { ...file, digest: imp.keysharesDigest(SYNTHETIC_BYTES) },
          registered: { [vs[0].publicKey]: false, [vs[1].publicKey]: false },
        },
        idsFor(4),
      );
      return sel.proofImportModel({
        registration: readyRegistration(context, 5),
        operatorIds: idsFor(4),
        state,
        capacity: capacityOk(100),
        ...overrides,
      });
    };

    it("ready with a fresh account read for the same context", () => {
      const m = base({});
      expect(m.phase).toBe("ready");
      expect(m.canProceed).toBe(true);
      expect(m.payload.length).toBe(2);
    });

    it("no selection while the context is blocked, on hold or not in proof mode", () => {
      for (const result of [
        { ok: false as const, reason: "stalled-head" as const },
        { ok: false as const, reason: "no-chain-data" as const },
        { ok: false as const, reason: "disconnected" as const },
      ]) {
        const m = base({
          registration: { result, account: { status: "idle" }, ready: null },
        });
        expect(m.phase).toBe("blocked");
        expect(m.canProceed).toBe(false);
        expect(m.run).toBeNull();
      }
      const hold = contextFor("hoodi", "hold");
      const h = base({
        registration: {
          result: { ok: true, context: hold },
          account: { status: "idle" },
          ready: null,
        },
      });
      expect(h.phase).toBe("hold");
      expect(h.canProceed).toBe(false);
      expect(h.run).toBeNull();
      const legacy = contextFor("hoodi", "legacy");
      const l = base({ registration: readyRegistration(legacy, 5) });
      expect(l.canProceed).toBe(false);
      expect(l.run).toBeNull();
    });

    it("an account read that is missing, loading, failed or behind holds the selection", () => {
      const context = contextFor("hoodi");
      const accounts = [
        { status: "idle" as const },
        { status: "loading" as const, requestId: 1, contextKey: context.key },
        {
          status: "failed" as const,
          contextKey: context.key,
          reason: "unavailable" as const,
        },
        {
          status: "failed" as const,
          contextKey: context.key,
          reason: "malformed" as const,
        },
        {
          status: "failed" as const,
          contextKey: context.key,
          reason: "nonce-behind" as const,
        },
      ];
      for (const account of accounts) {
        const m = base({
          registration: { result: { ok: true, context }, account, ready: null },
        });
        expect(m.canProceed, account.status).toBe(false);
        expect(m.payload).toEqual([]);
        if (account.status === "failed") {
          expect(m.phase).toBe("blocked");
          expect(m.notice?.retry).toBe("account");
        }
      }
      const behind = base({
        registration: {
          result: { ok: true, context },
          account: accounts[4],
          ready: null,
        },
      });
      expect(behind.notice?.text).toMatch(/lower|behind|earlier/i);
      // a ready read made for another context is not used
      const other = contextFor("hoodi", "pop", OWNER_B);
      const m = base({
        registration: {
          result: { ok: true, context },
          account: {
            status: "ready",
            contextKey: other.key,
            nonce: 5,
            exists: true,
          },
          ready: { context: other, nonce: 5, exists: true },
        },
      });
      expect(m.canProceed).toBe(false);
    });

    it("a result for another file, context or operators is not shown as current", () => {
      const context = contextFor("hoodi");
      const otherOwner = contextFor("hoodi", "pop", OWNER_B);
      const m = base({ registration: readyRegistration(otherOwner, 5) });
      expect(m.canProceed).toBe(false);
      expect(m.phase).toBe("waiting");
      expect(m.run?.key).toBe(
        imp.importRunKey(
          imp.keysharesDigest(SYNTHETIC_BYTES),
          otherOwner.key,
          idsFor(4),
        ),
      );
      const ops = base({ operatorIds: idsFor(7) });
      expect(ops.canProceed).toBe(false);
      expect(ops.run?.operatorIds).toEqual(idsFor(7));
      void context;
    });

    it("a refused file shows its explanation and selects nothing", () => {
      const context = contextFor("hoodi");
      const state = doneState(
        SYNTHETIC_BYTES,
        context,
        { ok: false, reason: "legacy-file" },
        idsFor(4),
      );
      const m = sel.proofImportModel({
        registration: readyRegistration(context, 5),
        operatorIds: idsFor(4),
        state,
        capacity: capacityOk(100),
      });
      expect(m.phase).toBe("refused");
      expect(m.notice?.text).toBe(imp.describeImportRefusal("legacy-file"));
      expect(m.payload).toEqual([]);
      const lookup = doneState(
        SYNTHETIC_BYTES,
        context,
        { ok: false, reason: "lookup-failed" },
        idsFor(4),
      );
      const l = sel.proofImportModel({
        registration: readyRegistration(context, 5),
        operatorIds: idsFor(4),
        state: lookup,
        capacity: capacityOk(100),
      });
      expect(l.canProceed).toBe(false);
      expect(l.notice?.text).toBe(imp.describeImportRefusal("lookup-failed"));
    });

    it("a nonce change voids the explicit choice and recomputes eligibility", () => {
      const many = Array.from({ length: 70 }, (_, i) => synthetic(i, 100 + i));
      const chosen = modelFor(many, { nonce: 100, choice: 10 });
      expect(chosen.selectedCount).toBe(10);
      // same state, the account read moved to 101: the choice was made for 100
      const context = contextFor("hoodi");
      const runKey = imp.importRunKey(
        imp.keysharesDigest(SYNTHETIC_BYTES),
        context.key,
        idsFor(4),
      );
      const file = syntheticFile(many, context);
      const state = doneState(
        SYNTHETIC_BYTES,
        context,
        {
          ok: true,
          keyshares: { ...file, digest: imp.keysharesDigest(SYNTHETIC_BYTES) },
          registered: Object.fromEntries(many.map((v) => [v.publicKey, false])),
        },
        idsFor(4),
        { key: sel.selectionKey(runKey, 100), count: 10 },
      );
      const moved = sel.proofImportModel({
        registration: readyRegistration(context, 101),
        operatorIds: idsFor(4),
        state,
        capacity: capacityOk(1000),
      });
      expect(moved.selectedCount).toBe(0);
      expect(moved.eligibleCount).toBe(69);
      expect(moved.rows[0].status).toBe("incorrect");
      expect(moved.selectionKey).not.toBe(chosen.selectionKey);
    });
  });

  describe("Next hands on exactly what is shown", () => {
    const vs = [5, 6, 7].map((n, i) => synthetic(i, n));

    it("the payload and binding of an unchanged model", async () => {
      const m = modelFor(vs, { nonce: 5 });
      const d = sel.decideImportNext(
        m,
        modelFor(vs, { nonce: 5 }),
        imp.keysharesDigest(SYNTHETIC_BYTES),
      );
      expect(d.ok).toBe(true);
      if (!d.ok) return;
      expect(d.payload.map((p) => p.publicKey)).toEqual(displayedSelection(m));
      expect(d.binding.fileDigest).toBe(imp.keysharesDigest(SYNTHETIC_BYTES));
      expect(d.binding.validators.map((v) => v.ownerNonce)).toEqual([5, 6, 7]);
      const patch = sel.importNextState(d);
      expect(patch.shares).toEqual(d.payload);
      expect(patch.sharesImport).toEqual(d.binding);
      expect(patch.sharesBinding).toBeNull();
      expect(patch.selectedValidatorsCount).toBe(3);
      const confirmed = await sel.confirmImportNext(m, {
        readDigest: async () => imp.keysharesDigest(SYNTHETIC_BYTES),
        current: () => modelFor(vs, { nonce: 5 }),
      });
      expect(confirmed).toEqual(d);
    });

    it("refuses when the nonce, the selection, the context or the file changed at the click", async () => {
      const m = modelFor(vs, { nonce: 5 });
      const digest = imp.keysharesDigest(SYNTHETIC_BYTES);
      const reason = (d: SelectionExports.ImportNextDecision) =>
        d.ok ? "ok" : d.reason;
      expect(
        reason(sel.decideImportNext(m, modelFor(vs, { nonce: 6 }), digest)),
      ).toBe("changed");
      expect(
        reason(
          sel.decideImportNext(
            m,
            modelFor(vs, { nonce: 5, choice: 2 }),
            digest,
          ),
        ),
      ).toBe("changed");
      expect(
        reason(
          sel.decideImportNext(
            m,
            modelFor(vs, {
              nonce: 5,
              context: contextFor("hoodi", "pop", OWNER_B),
            }),
            digest,
          ),
        ),
      ).toBe("changed");
      expect(
        reason(
          sel.decideImportNext(
            m,
            modelFor(vs, { nonce: 5, capacity: { status: "loading" } }),
            digest,
          ),
        ),
      ).toBe("not-ready");
      expect(
        reason(
          sel.decideImportNext(
            m,
            modelFor(vs, { nonce: 5 }),
            sha256Hex("another file"),
          ),
        ),
      ).toBe("file-changed");
      expect(
        reason(sel.decideImportNext(m, modelFor(vs, { nonce: 5 }), null)),
      ).toBe("file-changed");
      const blocked = modelFor(vs, { nonce: 5, capacity: capacityOk(0) });
      expect(reason(sel.decideImportNext(blocked, blocked, digest))).toBe(
        "not-ready",
      );
      // the current model is read after the file, so a change while it is read counts
      let nonce = 5;
      const confirmed = await sel.confirmImportNext(m, {
        readDigest: async () => {
          nonce = 6;
          return digest;
        },
        current: () => modelFor(vs, { nonce }),
      });
      expect(reason(confirmed)).toBe("changed");
    });
  });

  it("the page takes the existing path on mainnet and before the hold, and the proof path only in proof mode", () => {
    expect(sel.uploadPathFor(1, contextResult("mainnet", "legacy"))).toBe(
      "unbound",
    );
    expect(sel.uploadPathFor(1, { ok: false, reason: "no-chain-data" })).toBe(
      "unbound",
    );
    expect(
      sel.uploadPathFor(HOODI_CHAIN_ID, contextResult("hoodi", "legacy")),
    ).toBe("legacy");
    expect(
      sel.uploadPathFor(HOODI_CHAIN_ID, contextResult("hoodi-stage", "legacy")),
    ).toBe("legacy");
    expect(
      sel.uploadPathFor(HOODI_CHAIN_ID, contextResult("hoodi", "hold")),
    ).toBe("hold");
    expect(
      sel.uploadPathFor(HOODI_CHAIN_ID, contextResult("hoodi", "pop")),
    ).toBe("pop");
    expect(
      sel.uploadPathFor(HOODI_CHAIN_ID, contextResult("hoodi-stage", "pop")),
    ).toBe("pop");
    for (const reason of [
      "no-chain-data",
      "stalled-head",
      "registry-mismatch",
      "disconnected",
    ] as const) {
      expect(sel.uploadPathFor(HOODI_CHAIN_ID, { ok: false, reason })).toBe(
        "blocked",
      );
    }
    expect(
      sel.uploadPathFor(undefined, { ok: false, reason: "unknown-network" }),
    ).toBe("blocked");
  });

  // -------------------------------------------------------------------------
  // Seeded traces against a separately written transition table
  // -------------------------------------------------------------------------

  /**
   * Reference: what the page may hand on after any sequence of events, from
   * the rules alone. Files are lists of nonces; lookups either all succeed
   * or one fails; the account nonce and capacity move; the owner may choose
   * a count or withdraw it.
   */
  type RefState = {
    selected: number | null; // which file
    read: boolean;
    runDone: boolean;
    lookupFails: boolean;
    nonce: number;
    room: number;
    choice: { of: number; nonce: number; count: number } | null;
  };
  const refPayload = (
    s: RefState,
    files: number[][],
    registeredFor: (which: number, i: number) => boolean,
  ) => {
    if (s.selected === null || !s.read || !s.runDone || s.lookupFails)
      return [];
    const nonces = files[s.selected];
    const order = nonces
      .map((n, i) => ({ n, i }))
      .sort((a, b) => a.n - b.n || a.i - b.i);
    const eligible: number[] = [];
    let expected = s.nonce;
    for (const { n, i } of order) {
      if (registeredFor(s.selected, i)) continue;
      if (n === expected) {
        eligible.push(i);
        expected += 1;
      }
    }
    const limit = Math.min(PROOF_CAPS[4], Math.max(0, s.room), eligible.length);
    const overflow =
      eligible.length > Math.min(PROOF_CAPS[4], Math.max(0, s.room));
    let count = overflow ? 0 : eligible.length;
    if (
      s.choice &&
      s.choice.of === s.selected &&
      s.choice.nonce === s.nonce &&
      s.choice.count >= 1 &&
      s.choice.count <= limit
    )
      count = s.choice.count;
    return eligible.slice(0, count);
  };

  it("32 seeded traces of 1 to 12 events keep the page's selection equal to the reference", () => {
    const random = rng(SEED);
    const context = contextFor("hoodi");
    // four files of synthetic validators, some with gaps, duplicates and nonces across 65536
    const files: number[][] = [
      [65534, 65535, 65536, 65537],
      Array.from({ length: 70 }, (_, i) => 65500 + i),
      [65535, 65537, 65536, 65536],
      [65538, 65535, 65539, 65536, 65537],
    ];
    const validatorsOf = (f: number) =>
      files[f].map((n, i) => synthetic(1000 * f + i, n));
    const bytesFor = (f: number) => utf8(`file ${f}`);
    const registeredFor = (f: number, i: number) => (f + i) % 5 === 4;
    const coverage = new Set<string>();
    for (let trace = 0; trace < 32; trace += 1) {
      let s: ImportState = imp.initialImportState;
      const ref: RefState = {
        selected: null,
        read: false,
        runDone: false,
        lookupFails: false,
        nonce: 65535,
        room: 1000,
        choice: null,
      };
      let token = 0;
      let runId = 0;
      const steps = 1 + Math.floor(random() * 12);
      const lookupFailFiles = new Set<number>();
      for (let step = 0; step < steps; step += 1) {
        const kind = Math.floor(random() * 8);
        const f = Math.floor(random() * files.length);
        let event = "";
        if (kind === 0) {
          token += 1;
          s = imp.importReducer(s, { type: "file-selected", token });
          s = imp.importReducer(s, {
            type: "file-read",
            token,
            bytes: bytesFor(f),
          });
          Object.assign(ref, {
            selected: f,
            read: true,
            runDone: false,
            choice: null,
          });
          event = "file";
        } else if (kind === 1 && s.file.status === "read") {
          // the run finishes (lookups fail for some files)
          const fail = random() < 0.5;
          if (fail) lookupFailFiles.add(ref.selected!);
          const key = imp.importRunKey(s.file.digest, context.key, idsFor(4));
          runId += 1;
          s = imp.importReducer(s, { type: "run-started", runId, key });
          const vs = validatorsOf(ref.selected!);
          const outcome: ImportExports.ImportOutcome = fail
            ? { ok: false, reason: "lookup-failed" }
            : {
                ok: true,
                keyshares: {
                  ...syntheticFile(vs, context),
                  digest: (s.file as { digest: string }).digest,
                },
                registered: Object.fromEntries(
                  vs.map((v, i) => [
                    v.publicKey,
                    registeredFor(ref.selected!, i),
                  ]),
                ),
              };
          s = imp.importReducer(s, {
            type: "run-finished",
            runId,
            key,
            outcome,
          });
          Object.assign(ref, { runDone: true, lookupFails: fail });
          event = fail ? "run-failed" : "run";
        } else if (kind === 2) {
          ref.nonce = 65530 + Math.floor(random() * 10);
          event = "nonce";
        } else if (kind === 3) {
          ref.room = [0, 3, 64, 65, 66, 1000][Math.floor(random() * 6)];
          event = "room";
        } else if (kind === 4 && s.file.status === "read") {
          const count = [1, 2, 3, 64, 65, 66][Math.floor(random() * 6)];
          const key = sel.selectionKey(
            imp.importRunKey(s.file.digest, context.key, idsFor(4)),
            ref.nonce,
          );
          s = imp.importReducer(s, { type: "choose", key, count });
          ref.choice = { of: ref.selected!, nonce: ref.nonce, count };
          event = "choose";
        } else if (kind === 5) {
          s = imp.importReducer(s, { type: "withdraw" });
          ref.choice = null;
          event = "withdraw";
        } else if (kind === 6 && s.run.status === "done") {
          // a late result of an earlier run arrives
          s = imp.importReducer(s, {
            type: "run-finished",
            runId: runId - 1,
            key: "stale",
            outcome: { ok: false, reason: "proof" },
          });
          event = "late";
        } else {
          // a late read of an earlier selection arrives
          s = imp.importReducer(s, {
            type: "file-read",
            token: token - 1,
            bytes: bytesFor((f + 1) % files.length),
          });
          event = "late-read";
        }
        coverage.add(event);
        const m = sel.proofImportModel({
          registration: readyRegistration(context, ref.nonce),
          operatorIds: idsFor(4),
          state: s,
          capacity: capacityOk(ref.room),
        });
        const expected = refPayload(ref, files, registeredFor).map(
          (i) => validatorsOf(ref.selected!)[i].publicKey,
        );
        const where = `seed ${SEED} trace ${trace} step ${step} (${event})`;
        expect(
          m.payload.map((p) => p.publicKey),
          where,
        ).toEqual(expected);
        expect(displayedSelection(m), where).toEqual(expected);
        expect(m.canProceed, where).toBe(expected.length > 0);
        // invariants: contiguous from the account nonce, within both limits
        const nonces = m.binding?.validators.map((v) => v.ownerNonce) ?? [];
        expect(nonces, where).toEqual(nonces.map((_, i) => ref.nonce + i));
        expect(m.payload.length, where).toBeLessThanOrEqual(
          Math.min(PROOF_CAPS[4], Math.max(0, ref.room)),
        );
      }
    }
    expect([...coverage].sort()).toEqual(
      [
        "choose",
        "file",
        "late",
        "late-read",
        "nonce",
        "room",
        "run",
        "run-failed",
        "withdraw",
      ].sort(),
    );
  });
});

// ===========================================================================
// The count field, the row badges and the page's wiring
// ===========================================================================

describe("the count field and every display of the selection", () => {
  beforeAll(loadAll, 60_000);

  /**
   * A page over synthetic validators: the import state the page holds, the
   * model it renders and the events its count field and buttons dispatch.
   */
  const page = (
    validators: ImportedValidator[],
    options: { nonce: number; capacity?: SelectionExports.Capacity },
  ) => {
    const context = contextFor("hoodi");
    const file = syntheticFile(validators, context, 4);
    let state = doneState(
      SYNTHETIC_BYTES,
      context,
      {
        ok: true,
        keyshares: { ...file, digest: imp.keysharesDigest(SYNTHETIC_BYTES) },
        registered: Object.fromEntries(
          validators.map((v) => [v.publicKey, false]),
        ),
      },
      idsFor(4),
    );
    let nonce = options.nonce;
    let capacity = options.capacity ?? capacityOk(1000);
    const model = () =>
      sel.proofImportModel({
        registration: readyRegistration(context, nonce),
        operatorIds: idsFor(4),
        state,
        capacity,
      });
    const dispatch = (event: ImportExports.ImportEvent | null) => {
      if (event) state = imp.importReducer(state, event);
    };
    return {
      model,
      control: () => sel.countControl(model()),
      type: (text: string) => dispatch(sel.countFieldEvent(model(), text)),
      plus: () => dispatch(sel.countStepEvent(model(), 1)),
      minus: () => dispatch(sel.countStepEvent(model(), -1)),
      setNonce: (n: number) => {
        nonce = n;
      },
      setCapacity: (c: SelectionExports.Capacity) => {
        capacity = c;
      },
    };
  };
  type Page = ReturnType<typeof page>;

  /** Every display of the selection names exactly what Next would hand on. */
  const expectTruthful = (p: Page, where: string) => {
    const m = p.model();
    const c = sel.countControl(m);
    const shown = displayedSelection(m);
    expect(c.value, `${where}: field`).toBe(
      shown.length > 0 ? String(shown.length) : "",
    );
    expect(m.selectedCount, `${where}: count`).toBe(shown.length);
    expect(
      m.payload.map((v) => v.publicKey),
      `${where}: payload`,
    ).toEqual(shown);
    expect(
      (m.binding?.validators ?? []).map((v) => v.publicKey),
      `${where}: binding`,
    ).toEqual(shown);
    expect(m.canProceed, `${where}: Next`).toBe(shown.length > 0);
    expect(
      m.rows
        .filter((r) => sel.proofRowBadge(r).text === "Selected")
        .map((r) => r.publicKey),
      `${where}: badges`,
    ).toEqual(shown);
    const chosen = m.notice?.text.match(/(\d+) chosen/);
    if (chosen)
      expect(Number(chosen[1]), `${where}: notice`).toBe(shown.length);
    return { m, c, shown };
  };

  const fit = () => [5, 6, 7].map((n, i) => synthetic(i, n));
  const many = () =>
    Array.from({ length: 66 }, (_, i) => synthetic(i, 70_000 + i));

  it("shows the selected count, and a typed count replaces it", () => {
    const p = page(fit(), { nonce: 5 });
    expect(expectTruthful(p, "opened").c.value).toBe("3");
    p.type("2");
    expect(expectTruthful(p, "typed 2").shown.length).toBe(2);
    p.type("1");
    expect(expectTruthful(p, "typed 1").shown.length).toBe(1);
    p.type("03");
    expect(expectTruthful(p, "typed 03").c.value).toBe("3");
    p.type("x");
    expect(expectTruthful(p, "typed x").c.value).toBe("3");
  });

  it("+ and − move the selection and the field together", () => {
    const p = page(fit(), { nonce: 5 });
    p.type("2");
    p.plus();
    expect(expectTruthful(p, "typed 2, +").c.value).toBe("3");
    p.minus();
    p.minus();
    expect(expectTruthful(p, "−, −").c.value).toBe("1");
    expect(sel.countControl(p.model()).canDecrease).toBe(false);
    p.minus();
    expect(expectTruthful(p, "− at 1").c.value).toBe("1");
    const o = page(many(), { nonce: 70_000 });
    o.type("5");
    o.plus();
    expect(expectTruthful(o, "typed 5, +").c.value).toBe("6");
    o.minus();
    o.minus();
    const { m } = expectTruthful(o, "typed 5, +, −, −");
    expect(m.payload.map((v) => v.publicKey)).toEqual(
      many()
        .slice(0, 4)
        .map((v) => v.publicKey),
    );
    expect(m.binding?.validators.map((v) => v.ownerNonce)).toEqual([
      70_000, 70_001, 70_002, 70_003,
    ]);
  });

  it("a typed 0 or an emptied field withdraws the selection, and the page says so", () => {
    for (const withdraw of ["0", "", "000"]) {
      const p = page(fit(), { nonce: 5 });
      p.type("2");
      p.type(withdraw);
      const { m, c } = expectTruthful(
        p,
        `withdrawn by ${JSON.stringify(withdraw)}`,
      );
      expect(m.selectedCount).toBe(0);
      expect(m.canProceed).toBe(false);
      expect(m.binding).toBeNull();
      expect(c.value).toBe("");
      expect(c.alert).toBeNull();
      expect(m.notice?.text ?? "").toMatch(/no validator is selected/i);
      // the explicit "none" holds across a re-render, never back to all
      expect(p.model().selectedCount).toBe(0);
      p.plus();
      expect(expectTruthful(p, "+ after withdrawal").c.value).toBe("1");
      expect(p.model().notice).toBeNull();
    }
  });

  it("a count above the limit is not applied: the field keeps the selection and an alert names the count", () => {
    const p = page(fit(), { nonce: 5 });
    p.type("2");
    p.type("5");
    let { c, shown } = expectTruthful(p, "typed 5 of 3");
    expect(shown.length).toBe(2);
    expect(c.value).toBe("2");
    expect(c.alert ?? "").toMatch(/at most 3\b/i);
    expect(c.alert ?? "").toMatch(/\b5 is not selected/);
    p.plus();
    ({ c } = expectTruthful(p, "+ after the alert"));
    expect(c.alert).toBeNull();
    expect(c.value).toBe("3");
    const o = page(many(), { nonce: 70_000 });
    o.type("66");
    ({ c, shown } = expectTruthful(o, "typed 66 of 65"));
    expect(shown.length).toBe(0);
    expect(c.value).toBe("");
    expect(c.alert ?? "").toMatch(/at most 65\b/i);
    expect(c.alert ?? "").toMatch(/\b66 is not selected/);
    o.plus();
    ({ c } = expectTruthful(o, "+ after 66"));
    expect(c.value).toBe("1");
    expect(c.alert).toBeNull();
    o.type("0066");
    ({ c } = expectTruthful(o, "typed 0066"));
    expect(c.value).toBe("1");
    expect(c.alert ?? "").toMatch(/\b66 is not selected/);
    o.type("2");
    expect(expectTruthful(o, "typed 2").c.alert).toBeNull();
    o.type("99999999999999999999");
    ({ c } = expectTruthful(o, "typed an unsafe count"));
    expect(c.value).toBe("2");
    expect(c.alert ?? "").toMatch(/is not selected/);
    o.minus();
    expect(expectTruthful(o, "− after the alert").c.alert).toBeNull();
  });

  it("the alert belongs to the selection it was typed for", () => {
    const o = page(many(), { nonce: 70_000 });
    o.type("66");
    expect(sel.countControl(o.model()).alert).not.toBeNull();
    // the account's nonce moves: a new selection, no alert from the old one
    o.setNonce(70_001);
    expect(expectTruthful(o, "nonce moved").c.alert).toBeNull();
    const p = page(fit(), { nonce: 5 });
    p.type("4");
    expect(sel.countControl(p.model()).alert).not.toBeNull();
    p.type("");
    expect(expectTruthful(p, "emptied").c.alert).toBeNull();
  });

  it("the field and buttons are off while nothing can be chosen", () => {
    const p = page(fit(), { nonce: 5, capacity: capacityOk(0) });
    const c = sel.countControl(p.model());
    expect(c.disabled).toBe(true);
    expect(c.canIncrease).toBe(false);
    expect(c.canDecrease).toBe(false);
    expect(sel.countFieldEvent(p.model(), "1")).toBeNull();
    expect(sel.countStepEvent(p.model(), 1)).toBeNull();
    expectTruthful(p, "no room");
    const full = page(fit(), { nonce: 5 });
    expect(sel.countControl(full.model()).canIncrease).toBe(false);
    expect(sel.countStepEvent(full.model(), 1)).toBeNull();
  });

  it("row badges name the selection: Selected exactly on the selected rows", () => {
    const row = (
      status: SelectionExports.ValidatorStatus,
      selected: boolean,
    ): SelectionExports.ImportRow => ({
      publicKey: "0xab",
      ownerNonce: 1,
      status,
      selected,
    });
    expect(sel.proofRowBadge(row("eligible", true)).text).toBe("Selected");
    expect(sel.proofRowBadge(row("eligible", false)).text).toBe("Available");
    expect(sel.proofRowBadge(row("registered", false)).text).toBe("Registered");
    expect(sel.proofRowBadge(row("incorrect", false)).text).toBe(
      "Incorrect owner-nonce",
    );
    const vs = [5, 6, 7, 9].map((n, i) => synthetic(i, n));
    const m = modelFor(vs, { nonce: 5, choice: 2, registered: [] });
    expect(m.rows.map((r) => sel.proofRowBadge(r).text)).toEqual([
      "Selected",
      "Selected",
      "Available",
      "Incorrect owner-nonce",
    ]);
  });

  it(`a seeded sweep of typing, +, −, nonce and capacity keeps every display equal to the payload (seed ${SEED})`, () => {
    const random = rng(SEED);
    const vs = Array.from({ length: 70 }, (_, i) => synthetic(i, 100 + i));
    const texts = [
      "",
      "0",
      "1",
      "2",
      "3",
      "007",
      "59",
      "60",
      "64",
      "65",
      "66",
      "69",
      "70",
      "71",
      "abc",
      "-1",
      "1.5",
      "99999999999999999999",
    ];
    const coverage = new Set<string>();
    for (let trace = 0; trace < 32; trace += 1) {
      const p = page(vs, { nonce: 100 });
      // reference: the explicit choice (0 is "none") and the nonce it was made for
      let nonce = 100;
      let room = 1000;
      let choice: { nonce: number; count: number } | null = null;
      let lastTyped: { text: string; refused: boolean; nonce: number } | null =
        null;
      const steps = 1 + Math.floor(random() * 12);
      for (let step = 0; step < steps; step += 1) {
        const before = p.model();
        const bound = Math.min(PROOF_CAPS[4], Math.max(0, room));
        const eligible = 70 - (nonce - 100);
        const limit = Math.min(bound, eligible);
        const kind = Math.floor(random() * 5);
        let event = "";
        if (kind === 0) {
          const text = texts[Math.floor(random() * texts.length)];
          p.type(text);
          event = "type";
          // the field dispatches only while a count can be chosen, and only digits
          if (limit >= 1 && /^\d*$/.test(text)) {
            lastTyped = null;
            const n = text === "" ? 0 : Number(text);
            if (n === 0) choice = { nonce, count: 0 };
            else if (Number.isSafeInteger(n) && n <= limit)
              choice = { nonce, count: n };
            else {
              lastTyped = { text, refused: true, nonce };
              event = "type-over";
            }
          }
        } else if (kind === 1) {
          p.plus();
          event = "plus";
          if (limit >= 1 && before.selectedCount < limit) {
            choice = { nonce, count: before.selectedCount + 1 };
            lastTyped = null;
          }
        } else if (kind === 2) {
          p.minus();
          event = "minus";
          if (limit >= 1 && before.selectedCount > 1) {
            choice = { nonce, count: before.selectedCount - 1 };
            lastTyped = null;
          }
        } else if (kind === 3) {
          nonce = [100, 101, 110][Math.floor(random() * 3)];
          p.setNonce(nonce);
          event = "nonce";
        } else {
          room = [1000, 3, 64, 66, 0][Math.floor(random() * 5)];
          p.setCapacity(capacityOk(room));
          event = "room";
        }
        coverage.add(event);
        const where = `seed ${SEED} trace ${trace} step ${step} (${event})`;
        const { m, c } = expectTruthful(p, where);
        // the reference count
        const nowBound = Math.min(PROOF_CAPS[4], Math.max(0, room));
        const nowEligible = 70 - (nonce - 100);
        const nowLimit = Math.min(nowBound, nowEligible);
        const valid =
          choice !== null &&
          choice.nonce === nonce &&
          (choice.count === 0 || choice.count <= nowLimit);
        const expected = valid
          ? choice!.count
          : nowEligible > nowBound
            ? 0
            : nowEligible;
        expect(m.selectedCount, where).toBe(expected);
        // the alert: only for a typed count that was not applied, for this selection
        if (c.alert !== null) {
          expect(
            lastTyped,
            `${where}: alert without a refused count`,
          ).not.toBeNull();
          expect(lastTyped!.nonce, where).toBe(nonce);
          expect(c.alert, where).toContain(
            `${lastTyped!.text.replace(/^0+(?=\d)/, "")} is not selected`,
          );
        } else if (event === "type-over") {
          throw new Error(
            `${where}: a count above the limit was dropped without an alert`,
          );
        }
      }
    }
    expect([...coverage].sort()).toEqual(
      ["minus", "nonce", "plus", "room", "type", "type-over"].sort(),
    );
  });
});

describe("the page's wiring, held by the functions the page calls", () => {
  beforeAll(loadAll, 60_000);

  const readState = (bytes: Uint8Array): ImportState => {
    let s = imp.importReducer(imp.initialImportState, {
      type: "file-selected",
      token: 1,
    });
    s = imp.importReducer(s, { type: "file-read", token: 1, bytes });
    return s;
  };
  const modelOf = (
    state: ImportState,
    operatorIds: readonly number[],
    nonce = 65535,
    capacity: SelectionExports.Capacity = capacityOk(1000),
    context = contextFor("hoodi"),
  ) =>
    sel.proofImportModel({
      registration: readyRegistration(context, nonce),
      operatorIds,
      state,
      capacity,
    });
  const fileLike = (bytes: Uint8Array, reads = { n: 0 }) => ({
    reads,
    arrayBuffer: async () => {
      reads.n += 1;
      return bytes.slice().buffer;
    },
  });

  it("the file reader reads each chosen file once, by its bytes, and ignores a superseded read", async () => {
    let state = imp.initialImportState;
    const events: ImportExports.ImportEvent[] = [];
    const read = sel.createImportFileReader((e) => {
      events.push(e);
      state = imp.importReducer(state, e);
    });
    const a = utf8("file a");
    const b = utf8("file b");
    let release: () => void = () => undefined;
    const slow = {
      arrayBuffer: () =>
        new Promise<ArrayBuffer>((done) => {
          release = () => done(a.slice().buffer);
        }),
    };
    read(slow);
    read(fileLike(b));
    await new Promise((r) => setTimeout(r, 0));
    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(state.file.status).toBe("read");
    if (state.file.status === "read")
      expect(state.file.digest).toBe(imp.keysharesDigest(b));
    read(null);
    expect(state.file.status).toBe("none");
    read({ arrayBuffer: async () => Promise.reject(new Error("gone")) });
    await new Promise((r) => setTimeout(r, 0));
    expect(state.file.status).toBe("unreadable");
    expect(events.map((e) => e.type)).toContain("file-selected");
  });

  it("the run is for the page's file, context and cluster operators, and is current only while the page needs it", async () => {
    const bytes = utf8("wired file");
    let state = readState(bytes);
    const cluster = [58, 11, 37, 25];
    const m = modelOf(state, cluster);
    expect(m.run?.operatorIds).toEqual([11, 25, 37, 58]);
    const calls: {
      bytes: Uint8Array;
      target: ImportExports.ImportTarget;
      services: ImportExports.ImportServices;
      finish: (o: ImportExports.ImportOutcome) => void;
    }[] = [];
    const readOperators = vi.fn(async () => ({
      ok: true as const,
      operators: [] as unknown[],
    }));
    const readRegistration = vi.fn(async () => ({
      ok: true as const,
      registered: false,
    }));
    const events: ImportExports.ImportEvent[] = [];
    const runner = sel.createImportRunner(
      (e) => {
        events.push(e);
        state = imp.importReducer(state, e);
      },
      {
        run: (b, target, services) =>
          new Promise((finish) =>
            calls.push({ bytes: b, target, services, finish }),
          ),
        readOperators,
        readRegistration,
      },
    );
    runner.see(m);
    runner.sync(m, state);
    expect(calls.length).toBe(1);
    expect(calls[0].target.operatorIds).toEqual([11, 25, 37, 58]);
    expect(calls[0].target.context).toEqual(m.run!.context);
    expect(imp.keysharesDigest(calls[0].bytes)).toBe(
      imp.keysharesDigest(bytes),
    );
    expect(events[0]).toMatchObject({ type: "run-started", key: m.run!.key });
    // the same page again starts nothing
    runner.see(modelOf(state, cluster));
    runner.sync(modelOf(state, cluster), state);
    expect(calls.length).toBe(1);
    // the services carry the run's context and its currency
    expect(calls[0].services.isCurrent()).toBe(true);
    await calls[0].services.readOperators([11, 25, 37, 58]);
    expect(readOperators).toHaveBeenCalledWith(
      m.run!.context,
      [11, 25, 37, 58],
    );
    await calls[0].services.readRegistration("0xabc");
    const [lookupContext, lookupKey, lookupOptions] = readRegistration.mock
      .calls[0] as unknown as [unknown, string, ImportExports.LookupOptions];
    expect(lookupContext).toEqual(m.run!.context);
    expect(lookupKey).toBe("0xabc");
    expect(lookupOptions.isCurrent()).toBe(true);
    // the page moves to other operators: the first run and its lookups are stale
    const moved = modelOf(state, idsFor(4));
    runner.see(moved);
    expect(calls[0].services.isCurrent()).toBe(false);
    expect(lookupOptions.isCurrent()).toBe(false);
    runner.sync(moved, state);
    expect(calls.length).toBe(2);
    expect(calls[1].target.operatorIds).toEqual(idsFor(4));
    // the stale run's result is dropped; the current one's is kept
    calls[0].finish({ ok: false, reason: "proof" });
    calls[1].finish({ ok: false, reason: "metadata" });
    await new Promise((r) => setTimeout(r, 0));
    expect(state.run.status).toBe("done");
    if (state.run.status === "done") {
      expect(state.run.key).toBe(moved.run!.key);
      expect(state.run.outcome).toEqual({ ok: false, reason: "metadata" });
    }
    // a refusal is not run again by itself, only by Retry
    runner.sync(modelOf(state, idsFor(4)), state);
    expect(calls.length).toBe(2);
    runner.retry(modelOf(state, idsFor(4)), state);
    expect(calls.length).toBe(3);
  });

  it("a run whose check breaks ends with a refusal that offers Retry, and Retry runs it again", async () => {
    const bytes = utf8("a file whose check breaks");
    let state = readState(bytes);
    const cluster = idsFor(4);
    const outcomes: (() => Promise<ImportExports.ImportOutcome>)[] = [
      // the proof SDK's chunk did not load
      () =>
        Promise.reject(
          new TypeError("Failed to fetch dynamically imported module"),
        ),
      async () => ({ ok: false, reason: "metadata" }),
    ];
    let calls = 0;
    const runner = sel.createImportRunner(
      (e) => {
        state = imp.importReducer(state, e);
      },
      { run: () => outcomes[calls++]() },
    );
    const m = modelOf(state, cluster);
    runner.see(m);
    runner.sync(m, state);
    expect(state.run.status).toBe("running");
    await new Promise((r) => setTimeout(r, 0));
    expect(state.run).toMatchObject({
      status: "done",
      key: m.run!.key,
      outcome: { ok: false, reason: "check-failed" },
    });
    const refused = modelOf(state, cluster);
    expect(refused.phase).toBe("refused");
    expect(refused.notice).toEqual({
      kind: "error",
      text: imp.describeImportRefusal("check-failed"),
      retry: "import",
    });
    expect(refused.notice!.text).toMatch(/could not be checked.*try again/);
    expect(refused.canProceed).toBe(false);
    // it is not run again by itself, only by Retry
    runner.sync(refused, state);
    expect(calls).toBe(1);
    runner.retry(refused, state);
    expect(calls).toBe(2);
    await new Promise((r) => setTimeout(r, 0));
    expect(state.run).toMatchObject({
      status: "done",
      outcome: { ok: false, reason: "metadata" },
    });
  });

  it("a run cut short while the context was blocked starts again when the same context comes back", async () => {
    const bytes = utf8("blip file");
    let state = readState(bytes);
    const cluster = idsFor(4);
    const calls: {
      services: ImportExports.ImportServices;
      finish: (o: ImportExports.ImportOutcome) => void;
    }[] = [];
    const runner = sel.createImportRunner(
      (e) => {
        state = imp.importReducer(state, e);
      },
      {
        run: (_b, _target, services) =>
          new Promise((finish) => calls.push({ services, finish })),
      },
    );
    const blocked = () =>
      sel.proofImportModel({
        registration: {
          result: { ok: false, reason: "stalled-head" },
          account: { status: "idle" },
          ready: null,
        },
        operatorIds: cluster,
        state,
        capacity: capacityOk(1000),
      });
    const settle = () => new Promise((r) => setTimeout(r, 0));

    const first = modelOf(state, cluster);
    runner.sync(first, state);
    expect(calls.length).toBe(1);

    // the context is blocked for a moment: the page needs no run
    expect(blocked().run).toBeNull();
    runner.sync(blocked(), state);
    expect(calls[0].services.isCurrent()).toBe(false);
    calls[0].finish({ ok: false, reason: "context-changed" });
    await settle();
    expect(state.run.status).toBe("done");

    // still blocked: nothing starts
    runner.sync(blocked(), state);
    expect(calls.length).toBe(1);

    // the same context is back: the page shows the check and it runs again
    const back = modelOf(state, cluster);
    expect(back.run?.key).toBe(first.run!.key);
    expect(back.phase).toBe("refused");
    runner.sync(back, state);
    expect(calls.length).toBe(2);
    expect(state.run.status).toBe("running");
    expect(modelOf(state, cluster).phase).toBe("waiting");
    // while it runs, the same page starts nothing more
    runner.sync(modelOf(state, cluster), state);
    expect(calls.length).toBe(2);

    // its own verdict is kept and is not run again by itself
    calls[1].finish({ ok: false, reason: "metadata" });
    await settle();
    runner.sync(modelOf(state, cluster), state);
    expect(calls.length).toBe(2);
    expect(state.run.status === "done" && state.run.outcome).toEqual({
      ok: false,
      reason: "metadata",
    });
  });

  it("with the real import, the run refuses a file made for other operators than the cluster's and holds on a thrown lookup", async () => {
    const file = await multiFile("wiring", "hoodi", 4, 65535, 2);
    const bytes = bytesOf(file);
    const outcomeFor = async (
      cluster: number[],
      readRegistration: () => Promise<ImportExports.RegistrationLookup>,
    ) => {
      let state = readState(bytes);
      const runner = sel.createImportRunner(
        (e) => {
          state = imp.importReducer(state, e);
        },
        {
          readOperators: async () => ({
            ok: true,
            operators: apiOperatorsFor(4),
          }),
          readRegistration,
        },
      );
      const m = modelOf(state, cluster);
      runner.see(m);
      runner.sync(m, state);
      for (let i = 0; i < 2000 && state.run.status !== "done"; i += 1)
        await new Promise((r) => setTimeout(r, 5));
      return state.run.status === "done" ? state.run.outcome : null;
    };
    const unregistered = async () => ({ ok: true as const, registered: false });
    const other = await outcomeFor([11, 25, 37, 58], unregistered);
    expect(other?.ok ? "accepted" : other?.reason).toBe("operator-mismatch");
    const own = await outcomeFor(idsFor(4), unregistered);
    expect(own?.ok).toBe(true);
    const thrown = await outcomeFor(idsFor(4), async () => {
      throw new Error("network");
    });
    expect(thrown?.ok ? "accepted" : thrown?.reason).toBe("lookup-failed");
  }, 60_000);

  it("a lookup that throws holds the import instead of counting the validator as unregistered", async () => {
    const file = await multiFile("thrown", "hoodi", 4, 65535, 2);
    const r = await imp.runProofImport(
      bytesOf(file),
      { context: contextFor("hoodi"), operatorIds: [] },
      {
        readOperators: async () => ({
          ok: true,
          operators: apiOperatorsFor(4),
        }),
        readRegistration: async () => {
          throw new Error("network");
        },
        isCurrent: () => true,
      },
    );
    expect(r.ok ? "accepted" : r.reason).toBe("lookup-failed");
  }, 30_000);

  it("a context that changed while the file was read stops the import before any read", async () => {
    const file = await multiFile("stale-read", "hoodi", 4, 65535, 2);
    const readOperators = vi.fn(async () => ({
      ok: true as const,
      operators: apiOperatorsFor(4),
    }));
    const readRegistration = vi.fn(async () => ({
      ok: true as const,
      registered: false,
    }));
    const r = await imp.runProofImport(
      bytesOf(file),
      { context: contextFor("hoodi"), operatorIds: [] },
      { readOperators, readRegistration, isCurrent: () => false },
    );
    expect(r.ok ? "accepted" : r.reason).toBe("context-changed");
    expect(readOperators).not.toHaveBeenCalled();
    expect(readRegistration).not.toHaveBeenCalled();
  }, 30_000);

  it("an outcome for other bytes than the page's file is never shown", () => {
    const vs = [5, 6].map((n, i) => synthetic(i, n));
    const context = contextFor("hoodi");
    const file = syntheticFile(vs, context, 4);
    const state = doneState(
      SYNTHETIC_BYTES,
      context,
      {
        ok: true,
        keyshares: { ...file, digest: imp.keysharesDigest(utf8("other")) },
        registered: Object.fromEntries(vs.map((v) => [v.publicKey, false])),
      },
      idsFor(4),
    );
    const m = sel.proofImportModel({
      registration: readyRegistration(context, 5),
      operatorIds: idsFor(4),
      state,
      capacity: capacityOk(1000),
    });
    expect(m.phase).toBe("waiting");
    expect(m.rows).toEqual([]);
    expect(m.canProceed).toBe(false);
    expect(m.payload).toEqual([]);
  });

  it("Next refuses a clicked model that is not ready, even with a binding", () => {
    const vs = [5, 6].map((n, i) => synthetic(i, n));
    const m = modelFor(vs, { nonce: 5 });
    const d = sel.decideImportNext(
      { ...m, canProceed: false },
      m,
      imp.keysharesDigest(SYNTHETIC_BYTES),
    );
    expect(d.ok ? "ok" : d.reason).toBe("not-ready");
  });

  it("Next reads the file again at the click, compares the page after the read, and writes exactly the selection shown", async () => {
    const vs = [5, 6, 7].map((n, i) => synthetic(i, n));
    const shown = modelFor(vs, { nonce: 5, choice: 2 });
    const reads = { n: 0 };
    const wizard = {
      keysharesFile: { files: [fileLike(SYNTHETIC_BYTES, reads)] },
      shares: [] as unknown[],
      sharesImport: null as unknown,
      sharesBinding: "earlier" as unknown,
      selectedValidatorsCount: 0,
    };
    const navigate = vi.fn();
    const next = sel.createImportNext({ wizard: wizard as never, navigate });
    next.see(shown);
    expect(await next.click()).toBeNull();
    expect(reads.n).toBe(1);
    expect(navigate).toHaveBeenCalledWith("../effective-balance");
    expect(
      (wizard.shares as { publicKey: string }[]).map((s) => s.publicKey),
    ).toEqual(displayedSelection(shown));
    expect(wizard.shares).toEqual(shown.payload);
    expect(wizard.sharesImport).toEqual(shown.binding);
    expect(wizard.sharesBinding).toBeNull();
    expect(wizard.selectedValidatorsCount).toBe(2);
    expect(String(wizard.selectedValidatorsCount)).toBe(
      sel.countControl(shown).value,
    );
  });

  it("Next writes nothing when the file, the page or the readiness changed by the click", async () => {
    const vs = [5, 6, 7].map((n, i) => synthetic(i, n));
    const shown = modelFor(vs, { nonce: 5 });
    const fresh = () => ({
      keysharesFile: { files: [fileLike(SYNTHETIC_BYTES)] } as {
        files: { arrayBuffer: () => Promise<ArrayBuffer> }[];
      },
      shares: [] as unknown[],
      sharesImport: null as unknown,
      sharesBinding: null as unknown,
      selectedValidatorsCount: 0,
    });
    const untouched = (w: ReturnType<typeof fresh>) => {
      expect(w.shares).toEqual([]);
      expect(w.sharesImport).toBeNull();
      expect(w.selectedValidatorsCount).toBe(0);
    };
    // another file with the same name, size and time replaced it
    {
      const w = fresh();
      const navigate = vi.fn();
      const next = sel.createImportNext({ wizard: w as never, navigate });
      next.see(shown);
      w.keysharesFile.files = [fileLike(utf8("synthetic keyshares filf"))];
      expect(await next.click()).toMatch(/file changed/i);
      untouched(w);
      expect(navigate).not.toHaveBeenCalled();
    }
    // the file is gone or cannot be read
    for (const files of [
      [],
      [{ arrayBuffer: () => Promise.reject(new Error("x")) }],
    ]) {
      const w = fresh();
      w.keysharesFile.files = files;
      const navigate = vi.fn();
      const next = sel.createImportNext({ wizard: w as never, navigate });
      next.see(shown);
      expect(await next.click()).toMatch(/file changed/i);
      untouched(w);
      expect(navigate).not.toHaveBeenCalled();
    }
    // the page changed while the file was read again
    {
      const w = fresh();
      const navigate = vi.fn();
      const next = sel.createImportNext({ wizard: w as never, navigate });
      w.keysharesFile.files = [
        {
          arrayBuffer: async () => {
            next.see(modelFor(vs, { nonce: 6 }));
            return SYNTHETIC_BYTES.slice().buffer;
          },
        },
      ];
      next.see(shown);
      expect(await next.click()).toMatch(/selection changed/i);
      untouched(w);
      expect(navigate).not.toHaveBeenCalled();
    }
    // the page shows nothing to hand on
    {
      const w = fresh();
      const navigate = vi.fn();
      const next = sel.createImportNext({ wizard: w as never, navigate });
      next.see(modelFor(vs, { nonce: 5, capacity: { status: "loading" } }));
      expect(await next.click()).not.toBeNull();
      untouched(w);
      expect(navigate).not.toHaveBeenCalled();
    }
  });

  it("the account is read when the context needs it and again when the owner comes back", () => {
    const context = contextFor("hoodi");
    const ok = { ok: true as const, context };
    expect(sel.needsAccountRead(ok, { status: "idle" } as never)).toBe(true);
    expect(
      sel.needsAccountRead(ok, readyRegistration(context, 5).account as never),
    ).toBe(false);
    expect(
      sel.needsAccountRead({ ok: true, context: contextFor("hoodi", "hold") }, {
        status: "idle",
      } as never),
    ).toBe(false);
    expect(
      sel.needsAccountRead(
        { ok: false, reason: "disconnected" } as never,
        {
          status: "idle",
        } as never,
      ),
    ).toBe(false);
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), {
      visibilityState: "visible",
    });
    let reads = 0;
    const stop = sel.watchAccountRereads({ window: win, document: doc }, () => {
      reads += 1;
    });
    win.dispatchEvent(new Event("focus"));
    expect(reads).toBe(1);
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(reads).toBe(1);
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(reads).toBe(2);
    stop();
    win.dispatchEvent(new Event("focus"));
    expect(reads).toBe(2);
  });

  it("the import's binding is cleared on the upload page and names the operators afterwards", () => {
    const state = {
      sharesBinding: "x" as unknown,
      sharesImport: { operatorIds: [1] } as unknown,
    };
    sel.clearImportSelection(state as never);
    expect(state.sharesBinding).toBeNull();
    expect(state.sharesImport).toBeNull();
    const binding = { operatorIds: Object.freeze([42, 11, 37, 25]) };
    const base = {
      inCluster: false,
      clusterOperatorIds: [] as number[],
      hasSelectedOperators: false,
      selectedOperatorsIds: [] as number[],
      sharesImport: null as unknown,
      legacyShares: undefined as unknown,
    };
    const ids = (over: Partial<typeof base>) =>
      sel.selectedOperatorIdsFrom({ ...base, ...over } as never);
    expect(ids({ sharesImport: binding })).toEqual([11, 25, 37, 42]);
    expect(
      ids({
        sharesImport: binding,
        legacyShares: [{ payload: { operatorIds: [1, 2, 3, 4] } }],
      }),
    ).toEqual([11, 25, 37, 42]);
    expect(
      ids({ legacyShares: [{ payload: { operatorIds: [4, 3, 2, 1] } }] }),
    ).toEqual([1, 2, 3, 4]);
    expect(
      ids({
        hasSelectedOperators: true,
        selectedOperatorsIds: [9, 5],
        sharesImport: binding,
      }),
    ).toEqual([5, 9]);
    expect(
      ids({
        inCluster: true,
        clusterOperatorIds: [8, 6],
        hasSelectedOperators: true,
        selectedOperatorsIds: [9, 5],
      }),
    ).toEqual([6, 8]);
    expect(ids({})).toEqual([]);
  });

  describe("the operators' capacity", () => {
    const records = (
      counts: Record<number, number>,
      extra: Record<number, object> = {},
    ) =>
      Object.entries(counts).map(([id, validators_count]) => ({
        id: Number(id),
        validators_count,
        ...(extra[Number(id)] ?? {}),
      }));
    const ok = <T>(value: T) => ({ status: "ok" as const, value });
    const cap = (
      over: Partial<Parameters<SelectionModule["importCapacity"]>[0]>,
    ) =>
      sel.importCapacity({
        limit: ok(3000),
        operators: {
          status: "ok",
          records: records({ 11: 0, 25: 0, 37: 0, 42: 0 }),
        },
        operatorIds: [11, 25, 37, 42],
        permitted: ok([true, true, true, true]),
        ...over,
      });

    it("is failed when any read failed and loading until every read is in", () => {
      for (const failed of ["limit", "operators", "permitted"] as const)
        expect(
          cap({ [failed]: { status: "failed" } } as never).status,
          failed,
        ).toBe("failed");
      for (const loading of ["limit", "operators", "permitted"] as const)
        expect(
          cap({ [loading]: { status: "loading" } } as never).status,
          loading,
        ).toBe("loading");
      expect(cap({ limit: { status: "ok" } }).status).toBe("failed");
    });

    it("is limited by every operator's own count, not by one of them", () => {
      const c = cap({
        operators: {
          status: "ok",
          records: records({ 11: 100, 25: 2000, 37: 2998, 42: 10 }),
        },
      });
      expect(c).toMatchObject({ status: "ok", maxAddable: 2, exceeded: false });
      const full = cap({
        operators: {
          status: "ok",
          records: records({ 11: 0, 25: 0, 37: 3000, 42: 0 }),
        },
      });
      expect(full).toMatchObject({
        status: "ok",
        maxAddable: 0,
        exceeded: true,
      });
      expect(cap({ limit: ok(0) })).toMatchObject({
        status: "ok",
        maxAddable: 0,
        exceeded: true,
      });
      expect(sel.importCapacityIds([42, 11, 37, 25])).toEqual([11, 25, 37, 42]);
    });

    it("is failed unless the records cover exactly the file's operators", () => {
      expect(
        cap({
          operators: {
            status: "ok",
            records: records({ 11: 0, 25: 0, 37: 0 }),
          },
        }).status,
      ).toBe("failed");
      expect(
        cap({
          operators: {
            status: "ok",
            records: records({ 11: 0, 25: 0, 37: 0, 58: 0 }),
          },
        }).status,
      ).toBe("failed");
      expect(
        cap({
          operatorIds: [],
          operators: { status: "ok", records: [] },
          permitted: ok([]),
        }).status,
      ).toBe("failed");
      expect(cap({ permitted: ok([true, true, true]) }).status).toBe("failed");
      expect(
        cap({
          operators: {
            status: "ok",
            records: records({ 11: 0, 25: 1.5, 37: 0, 42: 0 }),
          },
        }).status,
      ).toBe("failed");
    });

    it("reports a permissioned or removed operator", () => {
      expect(cap({ permitted: ok([true, false, true, true]) })).toMatchObject({
        status: "ok",
        permissioned: true,
      });
      expect(cap({})).toMatchObject({
        status: "ok",
        permissioned: false,
        deleted: false,
      });
      expect(
        cap({
          operators: {
            status: "ok",
            records: records(
              { 11: 0, 25: 0, 37: 0, 42: 0 },
              { 37: { is_deleted: true } },
            ),
          },
        }),
      ).toMatchObject({ status: "ok", deleted: true });
    });

    it("is built from the page's raw reads, the permission read included", () => {
      const q = <T>(data: T) => ({ isError: false, isSuccess: true, data });
      const operators = q(
        [11, 25, 37, 42].map((id) => ({
          id: String(id),
          validators_count: id === 37 ? 2999 : 5,
          is_deleted: false,
        })),
      );
      const from = (over: object) =>
        sel.importCapacityFrom({
          operatorIds: [42, 11, 37, 25],
          limit: q(3000n),
          operators,
          permitted: q([true, true, true, true]),
          ...over,
        } as never);
      expect(from({})).toMatchObject({
        status: "ok",
        maxAddable: 1,
        permissioned: false,
      });
      expect(from({ permitted: q([true, true, false, true]) })).toMatchObject({
        status: "ok",
        permissioned: true,
      });
      expect(
        from({
          permitted: { isError: true, isSuccess: false, data: undefined },
        }).status,
      ).toBe("failed");
      expect(
        from({
          permitted: { isError: false, isSuccess: false, data: undefined },
        }).status,
      ).toBe("loading");
      expect(
        from({ limit: { isError: true, isSuccess: false, data: undefined } })
          .status,
      ).toBe("failed");
      expect(from({ operatorIds: [11, 25, 37, 42, 58] }).status).toBe("failed");
    });
  });

  describe.each(Object.keys(DEPLOYMENTS) as DeploymentName[])(
    "on %s",
    (network) => {
      it("a nonce that cannot be represented exactly is refused as an invalid nonce", async () => {
        const item = await releaseItem("nonce-reason", network, 4, 7);
        for (const bad of [-1, 1.5, 2 ** 53, "7", null]) {
          const altered = structuredClone(item);
          (altered.data as Record<string, unknown>).ownerNonce = bad;
          expect(
            refusal(await readFor(proofFile([altered]), network)),
            String(bad),
          ).toBe("invalid-nonce");
        }
      }, 30_000);
    },
  );
});

// ---------------------------------------------------------------------------
// The registered lookup against the replies the deployment APIs give
// ---------------------------------------------------------------------------

/**
 * Replies the deployment APIs gave, byte for byte (public on-chain data, read
 * on 2026-12-17). A registered key gets its validator record at the top
 * level; an unknown key and a malformed key both get the same 500; a route
 * the API does not serve gets a 404. From ssv-api#671 on, an unknown key gets
 * a 404 of its own instead.
 */
const RECORDED_LOOKUP = {
  registeredHoodi: `{"ownerAddress":"0xAAA8ef3449d58c6848a6FE477D79fb4E345B08F8","publicKey":"0x81a554d2ae46c92f59050e0c288be56a485e066f8fdfacb93e736fa56bd20515f43ee95b2ecb66f53ada995cf43e7260","isDeleted":false,"network":"hoodi","version":"v4","addedAtBlockNumber":"4191771","addedAtLogIndex":"1","addedAtTransactionIndex":"1","blockNumber":"4191771","cluster":"0x3134f276766ecb6745139f30c4b90ab07137c75c7f916650447948d49f6f6f3f","createdAt":"2026-12-11T13:14:36.000Z","ignoreOnSync":false,"isLiquidated":false,"isOperatorsValid":true,"isPublicKeyValid":true,"isSharesValid":true,"isValid":true,"logIndex":"1","operators":["5","6","7","8"],"transactionIndex":"1","updatedAt":"2026-12-11T13:14:36.000Z"}`,
  registeredMainnet: `{"ownerAddress":"0x3187a42658417a4d60866163A4534Ce00D40C0C8","publicKey":"0x849d44839ba6dcb18d351c3a9e3c66cabef2f7132c7854785b3f14472c1f8cfe4e7337fe6cd7edf254acc7025ffd8f2a","isDeleted":false,"network":"mainnet","version":"v4","addedAtBlockNumber":"17508204","addedAtLogIndex":"124","addedAtTransactionIndex":"82","blockNumber":"23274369","cluster":"0xe9a5b0fb62ec5a4a0b4614bf7a6313a65e3713d487657749c816123b07222fba","createdAt":"2023-06-18T17:39:59.000Z","ignoreOnSync":false,"isLiquidated":false,"isOperatorsValid":true,"isPublicKeyValid":true,"isSharesValid":true,"isValid":true,"logIndex":"124","operators":["1","2","3","4"],"transactionIndex":"82","updatedAt":"2025-09-02T08:56:35.000Z"}`,
  registeredStage: `{"ownerAddress":"0x693e99e1345896830fE3a4b701e7680858B9EbF5","publicKey":"0x8356f22e5e0756cbf9a4dac1997a79ca29ae9f17063b6b18fdddbf9d5369164ef34988f73237cd3669d8f49de60dd71b","isDeleted":false,"network":"hoodi","version":"v4","addedAtBlockNumber":"4187553","addedAtLogIndex":"23","addedAtTransactionIndex":"42","blockNumber":"4187553","cluster":"0x92757514cb8a857c930b4f7400b773187cbc04f8db39ab0bdb97704bfc5371d1","createdAt":"2026-12-10T21:42:24.000Z","ignoreOnSync":false,"isLiquidated":false,"isOperatorsValid":true,"isPublicKeyValid":true,"isSharesValid":true,"isValid":true,"logIndex":"23","operators":["1","2","3","4"],"transactionIndex":"42","updatedAt":"2026-12-10T21:42:24.000Z"}`,
  notRegistered: `{"statusCode":500,"message":{"status":500,"message":"Failed to fetch validator by public key"}}`,
  // The reply from ssv-api#671 on, as its exception filter writes it.
  notRegistered404: `{"statusCode":404,"message":{"status":404,"message":"validator not found"}}`,
  routeMissing: `{"statusCode":404,"message":{"message":"Cannot GET /api/v4/hoodi/","error":"Not Found","statusCode":404}}`,
  postRouteMissing: `{"statusCode":404,"message":{"message":"Cannot POST /api/v4/hoodi/validators/registeredByPublicKeys","error":"Not Found","statusCode":404}}`,
};
const RECORDED_KEY = {
  hoodi:
    "0x81a554d2ae46c92f59050e0c288be56a485e066f8fdfacb93e736fa56bd20515f43ee95b2ecb66f53ada995cf43e7260",
  mainnet:
    "0x849d44839ba6dcb18d351c3a9e3c66cabef2f7132c7854785b3f14472c1f8cfe4e7337fe6cd7edf254acc7025ffd8f2a",
  stage:
    "0x8356f22e5e0756cbf9a4dac1997a79ca29ae9f17063b6b18fdddbf9d5369164ef34988f73237cd3669d8f49de60dd71b",
  unknown:
    "0xaf864fb74a521cfd1d72fda3f76381ef3ebf9ac6517830eaf82ff857b4ce858c8cb01505a0e1addec4bc15b2951e5744",
};

describe("the registered lookup against the replies the deployment APIs give", () => {
  beforeAll(loadAll, 60_000);

  const answer = (status: number, body: string): typeof fetch =>
    (async () => new Response(body, { status })) as unknown as typeof fetch;
  const lookup = (
    network: DeploymentName | "mainnet",
    publicKey: string,
    status: number,
    body: string,
  ) =>
    imp.readValidatorRegistration(contextFor(network), publicKey, {
      fetch: answer(status, body),
      isCurrent: () => true,
      timeoutMs: 1000,
    });
  const verdict = (r: ImportExports.RegistrationLookup) =>
    r.ok ? (r.registered ? "registered" : "not registered") : r.reason;

  it("counts a registered key's reply as registered on each deployment, with or without 0x", async () => {
    const cases: [DeploymentName | "mainnet", string, string][] = [
      ["hoodi", RECORDED_KEY.hoodi, RECORDED_LOOKUP.registeredHoodi],
      ["mainnet", RECORDED_KEY.mainnet, RECORDED_LOOKUP.registeredMainnet],
      ["hoodi-stage", RECORDED_KEY.stage, RECORDED_LOOKUP.registeredStage],
    ];
    for (const [network, key, body] of cases) {
      expect(verdict(await lookup(network, key, 200, body)), network).toBe(
        "registered",
      );
      expect(
        verdict(await lookup(network, key.slice(2), 200, body)),
        network,
      ).toBe("registered");
    }
  });

  it("counts the API's reply for an unknown key as not registered, for a well-formed key only", async () => {
    for (const network of ["hoodi", "hoodi-stage", "mainnet"] as const) {
      for (const key of [RECORDED_KEY.unknown, RECORDED_KEY.unknown.slice(2)])
        expect(
          verdict(
            await lookup(network, key, 500, RECORDED_LOOKUP.notRegistered),
          ),
          network,
        ).toBe("not registered");
    }
    for (const key of [
      "0x1234",
      "",
      `0x${"zz".repeat(48)}`,
      `${RECORDED_KEY.unknown}00`,
    ])
      expect(
        verdict(await lookup("hoodi", key, 500, RECORDED_LOOKUP.notRegistered)),
        key,
      ).toBe("unavailable");
  });

  it("counts the API's 404 for an unknown key as not registered, for a well-formed key only", async () => {
    for (const network of ["hoodi", "hoodi-stage", "mainnet"] as const) {
      for (const key of [RECORDED_KEY.unknown, RECORDED_KEY.unknown.slice(2)])
        expect(
          verdict(
            await lookup(network, key, 404, RECORDED_LOOKUP.notRegistered404),
          ),
          network,
        ).toBe("not registered");
    }
    for (const key of ["0x1234", "", `${RECORDED_KEY.unknown}00`])
      expect(
        verdict(
          await lookup("hoodi", key, 404, RECORDED_LOOKUP.notRegistered404),
        ),
        key,
      ).toBe("unavailable");
  });

  it("does not count either not-registered body under the other's status", async () => {
    const cases: [number, string][] = [
      [500, RECORDED_LOOKUP.notRegistered404],
      [404, RECORDED_LOOKUP.notRegistered],
      [500, RECORDED_LOOKUP.notRegistered404.replace(/404/g, "500")],
      [
        404,
        RECORDED_LOOKUP.notRegistered404.replace(
          '"status":404',
          '"status":500',
        ),
      ],
      [404, RECORDED_LOOKUP.notRegistered404.replace("validator", "Validator")],
      [
        404,
        RECORDED_LOOKUP.notRegistered404.replace(
          '"statusCode":404',
          '"statusCode":404,"extra":1',
        ),
      ],
      [404, '{"statusCode":404,"message":"validator not found"}'],
    ];
    for (const [status, body] of cases)
      expect(
        verdict(await lookup("hoodi", RECORDED_KEY.unknown, status, body)),
        `${status} ${body}`,
      ).toBe("unavailable");
  });

  it("never counts a missing route or any other 404 as not registered", async () => {
    for (const body of [
      RECORDED_LOOKUP.routeMissing,
      RECORDED_LOOKUP.postRouteMissing,
      '{"error":"not found"}',
      RECORDED_LOOKUP.notRegistered.replace(/500/g, "404"),
    ])
      expect(
        verdict(await lookup("hoodi", RECORDED_KEY.unknown, 404, body)),
        body,
      ).toBe("unavailable");
  });

  it("treats every other 500, and the same body with another status, as an outage", async () => {
    const other = [
      '{"error":"x"}',
      "",
      "<html>",
      RECORDED_LOOKUP.notRegistered.replace(
        "Failed to fetch",
        "Failed to read",
      ),
      RECORDED_LOOKUP.notRegistered.replace('"status":500', '"status":503'),
      RECORDED_LOOKUP.notRegistered.replace(
        '{"statusCode":500,',
        '{"statusCode":503,',
      ),
      RECORDED_LOOKUP.notRegistered.replace(
        '"statusCode":500',
        '"statusCode":500,"extra":1',
      ),
      '{"statusCode":500,"message":"Failed to fetch validator by public key"}',
    ];
    for (const body of other)
      expect(
        verdict(await lookup("hoodi", RECORDED_KEY.unknown, 500, body)),
        body,
      ).toBe("unavailable");
    for (const status of [200, 400, 404, 502, 503])
      expect(
        verdict(
          await lookup(
            "hoodi",
            RECORDED_KEY.unknown,
            status,
            RECORDED_LOOKUP.notRegistered,
          ),
        ),
        String(status),
      ).not.toBe("not registered");
  });

  it("refuses a registered reply for another key or another network", async () => {
    expect(
      verdict(
        await lookup(
          "hoodi",
          RECORDED_KEY.unknown,
          200,
          RECORDED_LOOKUP.registeredHoodi,
        ),
      ),
    ).toBe("mismatch");
    expect(
      verdict(
        await lookup(
          "hoodi",
          RECORDED_KEY.mainnet,
          200,
          RECORDED_LOOKUP.registeredMainnet,
        ),
      ),
    ).toBe("mismatch");
  });

  it("counts a removed validator's record as registered", async () => {
    const removed = RECORDED_LOOKUP.registeredHoodi.replace(
      '"isDeleted":false',
      '"isDeleted":true',
    );
    expect(removed).not.toBe(RECORDED_LOOKUP.registeredHoodi);
    expect(
      verdict(await lookup("hoodi", RECORDED_KEY.hoodi, 200, removed)),
    ).toBe("registered");
  });

  it("does not take a record wrapped in a data field as an answer", async () => {
    const wrapped = `{"type":"validator","data":${RECORDED_LOOKUP.registeredHoodi}}`;
    expect(
      verdict(await lookup("hoodi", RECORDED_KEY.hoodi, 200, wrapped)),
    ).toBe("malformed");
  });

  describe("a file's lookups", () => {
    const COUNT = 12;
    const readOperators = async () => ({
      ok: true as const,
      operators: apiOperatorsFor(4),
    });
    const target = () => ({
      context: contextFor("hoodi"),
      operatorIds: [] as number[],
    });
    const run = async (
      bytes: Uint8Array,
      answerFor: (
        publicKey: string,
        index: number,
      ) => {
        delay: number;
        lookup: ImportExports.RegistrationLookup;
      },
      isCurrent: () => boolean = () => true,
    ) => {
      let inFlight = 0;
      let most = 0;
      const asked: string[] = [];
      const outcome = await imp.runProofImport(bytes, target(), {
        readOperators,
        readRegistration: async (publicKey) => {
          const index = asked.push(publicKey) - 1;
          inFlight += 1;
          most = Math.max(most, inFlight);
          const { delay, lookup } = answerFor(publicKey, index);
          await new Promise((r) => setTimeout(r, delay));
          inFlight -= 1;
          return lookup;
        },
        isCurrent,
      });
      return { outcome, most, asked };
    };
    const summary = (o: ImportExports.ImportOutcome) =>
      o.ok ? { registered: o.registered } : { reason: o.reason };

    it("run several at once, never more than eight, and ask for every validator once", async () => {
      const bytes = bytesOf(
        await multiFile("parallel", "hoodi", 4, 65535, COUNT),
      );
      const { outcome, most, asked } = await run(bytes, () => ({
        delay: 20,
        lookup: { ok: true, registered: false },
      }));
      expect(outcome.ok).toBe(true);
      expect(most).toBeGreaterThan(1);
      expect(most).toBeLessThanOrEqual(8);
      expect(new Set(asked).size).toBe(COUNT);
      expect(asked).toHaveLength(COUNT);
    }, 120_000);

    it("give the same outcome whatever order the answers come back in", async () => {
      const bytes = bytesOf(
        await multiFile("parallel", "hoodi", 4, 65535, COUNT),
      );
      const registeredAt = new Set([1, 4, 9]);
      const keys: string[] = [];
      const byKey = (publicKey: string) => {
        if (!keys.includes(publicKey)) keys.push(publicKey);
        return keys.indexOf(publicKey);
      };
      const outcomes = [];
      for (const delays of [
        (i: number) => 5 + i * 7,
        (i: number) => 5 + (COUNT - i) * 7,
        (i: number) => 5 + ((i * 5) % COUNT) * 7,
      ]) {
        const { outcome } = await run(bytes, (publicKey) => {
          const i = byKey(publicKey);
          return {
            delay: delays(i),
            lookup: { ok: true, registered: registeredAt.has(i) },
          };
        });
        outcomes.push(summary(outcome));
      }
      expect(outcomes[0]).toMatchObject({ registered: expect.any(Object) });
      expect(outcomes[1]).toEqual(outcomes[0]);
      expect(outcomes[2]).toEqual(outcomes[0]);
      const first = outcomes[0] as { registered?: Record<string, boolean> };
      expect(
        Object.values(first.registered ?? {}).filter(Boolean),
      ).toHaveLength(3);
    }, 120_000);

    it("hold the import on any failed lookup, whether it answers first or last", async () => {
      const bytes = bytesOf(
        await multiFile("parallel", "hoodi", 4, 65535, COUNT),
      );
      for (const failing of [0, COUNT - 1]) {
        for (const failFirst of [true, false]) {
          const keys: string[] = [];
          const { outcome } = await run(bytes, (publicKey) => {
            if (!keys.includes(publicKey)) keys.push(publicKey);
            const i = keys.indexOf(publicKey);
            const fail = i === failing;
            return {
              delay: fail === failFirst ? 5 : 60,
              lookup: fail
                ? { ok: false, reason: "unavailable" }
                : { ok: true, registered: false },
            };
          });
          expect(summary(outcome), `${failing} ${failFirst}`).toEqual({
            reason: "lookup-failed",
          });
        }
      }
    }, 120_000);

    it("report a changed context over a failed lookup, whichever answers first", async () => {
      const bytes = bytesOf(await multiFile("parallel", "hoodi", 4, 65535, 2));
      for (const changedFirst of [true, false]) {
        const keys: string[] = [];
        const { outcome } = await run(bytes, (publicKey) => {
          if (!keys.includes(publicKey)) keys.push(publicKey);
          const i = keys.indexOf(publicKey);
          return {
            delay: (i === 0) === changedFirst ? 5 : 40,
            lookup:
              i === 0
                ? { ok: false, reason: "context-changed" }
                : { ok: false, reason: "unavailable" },
          };
        });
        expect(summary(outcome), String(changedFirst)).toEqual({
          reason: "context-changed",
        });
      }
    }, 120_000);

    it("stop when the context changes while lookups are out", async () => {
      const bytes = bytesOf(
        await multiFile("parallel", "hoodi", 4, 65535, COUNT),
      );
      let current = true;
      const { outcome, asked } = await run(
        bytes,
        (_, index) => {
          if (index === 2) current = false;
          return { delay: 10, lookup: { ok: true, registered: false } };
        },
        () => current,
      );
      expect(summary(outcome)).toEqual({ reason: "context-changed" });
      expect(asked.length).toBeLessThan(COUNT);
    }, 120_000);
  });
});

// ---------------------------------------------------------------------------
// The operators read against the replies the deployment APIs give
// ---------------------------------------------------------------------------

/**
 * Replies the deployment APIs gave, byte for byte (public on-chain data, read
 * on 2026-12-17): four operators by ID, and an ID no operator has.
 */
const RECORDED_OPERATORS = {
  hoodi: String.raw`{"operators":[{"id":8,"id_str":"8","declared_fee":"0","previous_fee":"0","fee":"0","eth_fee":"1770000000","public_key":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBd3J6R0IwR2Z5T3R2YzVyM1daOU8KTnpmU3JkdStyZWVNQk00SlpxbktPY0JvZHpVMnIzRW5lbUJBM0dYeTJkUGFtcTlSNytEWVB5bEhsV1pINjJIUQo1aFNZU0hjVTN3RWNmUzZjWWdSMnQrS2Y3S2d2UGkvRXRtaFlzWHFMSWZkeVpuL2VLZUZyUkdvM3laazN6QTd5CjBuNzBCZlYrUnAxdFNMVmZnMmpablRkRmZJN0R1Y1lZRVVBSjJJZlRydzd3MUo0UHQ3Mlc4eUJiTWhPeWlqMnYKNVA5TzhRQjFTdGZwZ3QrS2ZyaGZMdmlWSzlud1BJTnFUVXhMcjBxaDNYd3hROXN6c1o4bnJCWS9hUlEyeHFDRQpXYjBoQTJPYy8ralNjRWhRc2ZMb3J2TUdiTXBvSXpaYUc0UXFYWTlZbjAzV3dWVU0yT2JFdDlUUnhFNWRpR29mCnRRSURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K","owner_address":"0x68c8ca7a3433d60D327cDEB5b5D3fc2bB93da981","address_whitelist":"","is_private":false,"whitelisting_contract":"","whitelist_addresses":[],"is_valid":true,"is_deleted":false,"is_active":1,"status":"Active","validators_count":312,"network":"hoodi","version":"v4","block":4224283,"location":"","setup_provider":"","eth1_node_client":"","eth2_node_client":"","mev_relays":"","description":"","website_url":"","twitter_url":"","linkedin_url":"","dkg_address":"","logo":"","type":"operator","name":"Operator 8","ssv_client":"","performance":{"24h":99.981,"30d":99.986},"created_at":"2026-12-11T10:33:12Z","updated_at":"2026-12-16T12:24:36Z","effective_balance":14315,"migrated":true},{"id":7,"id_str":"7","declared_fee":"0","previous_fee":"0","fee":"0","eth_fee":"1770000000","public_key":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBd2pxNElDQTFoUXRQakRQRjZEVlgKL3dqWGhKb1J5M3JQcFBZWm5DQWkzMFhQVE1PeVR3VzEzYmxxblYvRlY4aWFtRmc5bnZ6UldDdGJsY0V4VkZrMQpvVlR6dEQwSnMvblo5bmQ1Q2x2V3JqVzZxQXE2cHpVVHA5TXJJbXBhTmRVUVBRUFJnQXpLYlc1aDYvSTQwckQrCjQ3WFFPL2xaaytwYzFqNXhNRHNBcWFUai9EN21qekFyMTlUeTdkMFUzcG4wMnZkeXhIOTZvNkcyd0tzRXNkZlEKNXdBOVNVcnJiOGtHaEszbkdBRm1jQlVySi9sYVYzUG80LzljcEJXTldWM3ZtS3lnM1NRZ0FQZ3JoQ0dMN2ZFawp5MGhDMVpUeS9LZnl0b2w4bkJMbnpvYUFzUFBXZXN2ejZQem5MM3BkZklDYitudGQ2WlNwbzZ2ZEZSVzhRelgyCitRSURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K","owner_address":"0x68c8ca7a3433d60D327cDEB5b5D3fc2bB93da981","address_whitelist":"","is_private":false,"whitelisting_contract":"","whitelist_addresses":[],"is_valid":true,"is_deleted":false,"is_active":1,"status":"Active","validators_count":305,"network":"hoodi","version":"v4","block":4224283,"location":"","setup_provider":"","eth1_node_client":"","eth2_node_client":"","mev_relays":"","description":"","website_url":"","twitter_url":"","linkedin_url":"","dkg_address":"","logo":"","type":"operator","name":"Operator 7","ssv_client":"","performance":{"24h":99.99,"30d":99.988},"created_at":"2026-12-11T10:33:00Z","updated_at":"2026-12-16T12:24:36Z","effective_balance":14159,"migrated":true},{"id":6,"id_str":"6","declared_fee":"0","previous_fee":"0","fee":"0","eth_fee":"1770000000","public_key":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBdU8vblRPSzUzSGdkcHNocFRxS3cKSjVNeUduSmJkZkk3TGNYczB3YzdWV0I5RCtQMDdPajkyN0c5eWQ3QmdqRWV6Z0E1TGRDd293U1FySFhPNlE3OQpsTWpUWWFTeWRpTHNpSnZsVDlkYitUSzhrWTBoRUVwRVlpWW5OeEkrVWNiTVJXdHIvRStJME5Hdnlzc3NYOFYzCmZUcHJ3ZzI0UUZEWll2UDFka0tOSGtoZ3lBS2I3c1d5ekdjMFJFUHNrekw5aUFrQ3JtTDVqdHE3bncrNU85Q0UKaDVvajdKR3Z6dlhFZ3RaamtiUUpkUVZSajZMeWpMNHphQlh4RmFzTE5CeFZqUjFTOE1RVmJKbHpyb0lkaVkyQgpIeFErYWxpUFBVK1pTaFA1cnovWVZzVVIyYWNZZGtRUTI4TzlvYjBNbCsxWkRKQTdLMzhOMm81eTdMMUh3SG1IClpRSURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K","owner_address":"0x68c8ca7a3433d60D327cDEB5b5D3fc2bB93da981","address_whitelist":"","is_private":false,"whitelisting_contract":"","whitelist_addresses":[],"is_valid":true,"is_deleted":false,"is_active":1,"status":"Active","validators_count":338,"network":"hoodi","version":"v4","block":4224283,"location":"","setup_provider":"","eth1_node_client":"","eth2_node_client":"","mev_relays":"","description":"","website_url":"","twitter_url":"","linkedin_url":"","dkg_address":"","logo":"","type":"operator","name":"Operator 6","ssv_client":"","performance":{"24h":99.97,"30d":99.991},"created_at":"2026-12-11T10:32:48Z","updated_at":"2026-12-16T12:24:36Z","effective_balance":15215,"migrated":true},{"id":5,"id_str":"5","declared_fee":"0","previous_fee":"0","fee":"0","eth_fee":"1770000000","public_key":"LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJJakFOQmdrcWhraUc5dzBCQVFFRkFBT0NBUThBTUlJQkNnS0NBUUVBMDRjMXQwdFQyOHptN1pIUUY1b0UKOEpTOEp3bDBBVXk5NHZheHJwT1JvZGpDN1RHTjNPQUlEZDZYc0hvb2VNdHNzTnpOZnkvTEhDUzYrNlE3akl6RwplcVEzWHJJNkxYZ24vOXR4KzNMWk1kcVJUUG91WnIyd2JVK0IzNWZ3ZUxJUmk0T3VCb054TXJxSWFzaGNOVkdpCm54cmRoMStWbExwU3F5K3RMS1VUWUl5RnhUbWdQRGJuNzVaRytPblVMT1pEbHN1ZFJ5OVBBb3dUVGpOeDNINzEKcE4vWnNvNExUdHhaQXJVUkd1Rlc1QmdGczAwam5DMTVDNmxCUEF1MjNyN1RINUFzcEE2OG54cmorSVRYc1NaTApaN0ZSTjBRb0FUT084Y3pIdWFnVVU1SFFkUlV2RVhuYjBObDhJcXRob2pwMGl4WXBiZHZ3MnRxRGNZSUFLUnBZCjR3SURBUUFCCi0tLS0tRU5EIFJTQSBQVUJMSUMgS0VZLS0tLS0K","owner_address":"0x68c8ca7a3433d60D327cDEB5b5D3fc2bB93da981","address_whitelist":"","is_private":false,"whitelisting_contract":"","whitelist_addresses":[],"is_valid":true,"is_deleted":false,"is_active":1,"status":"Active","validators_count":304,"network":"hoodi","version":"v4","block":4224283,"location":"","setup_provider":"","eth1_node_client":"","eth2_node_client":"","mev_relays":"","description":"","website_url":"","twitter_url":"","linkedin_url":"","dkg_address":"","logo":"","type":"operator","name":"Operator 5","ssv_client":"","performance":{"24h":99.998,"30d":99.981},"created_at":"2026-12-11T10:32:36Z","updated_at":"2026-12-16T12:24:36Z","effective_balance":14127,"migrated":true}],"pagination":{"total":4,"pages":1,"page":1,"per_page":4}}`,
  unknown: String.raw`{"operators":[],"pagination":{"total":0,"pages":0,"page":1,"per_page":1}}`,
};

describe("the operators read against the replies the deployment APIs give", () => {
  beforeAll(loadAll, 60_000);

  const read = (body: string, ids: number[]) =>
    imp.readImportOperators(contextFor("hoodi"), ids, {
      fetch: (async () =>
        new Response(body, { status: 200 })) as unknown as typeof fetch,
    });

  it("takes the served records, and checks a file's operators against their IDs, keys and state", async () => {
    const reply = await read(RECORDED_OPERATORS.hoodi, [5, 6, 7, 8]);
    expect(reply.ok).toBe(true);
    if (!reply.ok) return;
    const served = reply.operators as { id: number; public_key: string }[];
    expect(served.map((o) => o.id).sort()).toEqual([5, 6, 7, 8]);
    const byId = new Map(served.map((o) => [o.id, o.public_key]));
    const ids = [5, 6, 7, 8];
    expect(
      imp.checkImportOperators(
        { operatorIds: ids, operatorKeys: ids.map((id) => byId.get(id)!) },
        reply,
      ),
    ).toEqual({ ok: true });
    expect(
      imp.checkImportOperators(
        {
          operatorIds: ids,
          operatorKeys: ids.map((id) => byId.get(id === 5 ? 6 : id)!),
        },
        reply,
      ),
    ).toEqual({ ok: false, reason: "operator-key-mismatch" });
  });

  it("checks no file against an answer without its operators", async () => {
    const reply = await read(RECORDED_OPERATORS.unknown, [999999]);
    expect(reply).toEqual({ ok: true, operators: [] });
    expect(
      imp.checkImportOperators(
        { operatorIds: [999999], operatorKeys: ["x"] },
        reply,
      ),
    ).toEqual({ ok: false, reason: "operators-unavailable" });
  });
});
