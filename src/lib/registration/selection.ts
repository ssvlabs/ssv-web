/**
 * Which validators of an imported file can be registered now, and the page
 * model of the import with proofs.
 *
 * Validators are taken in order of their full logical nonce (never the value
 * the proofs sign, which wraps at 65536). Registered validators are skipped
 * and take no nonce; the rest must continue the account's nonce without a
 * gap, one validator per nonce. The count is bounded by the per-transaction
 * limit and the operators' remaining capacity: when more are eligible than
 * the bound allows, nothing is chosen for the owner until they choose a
 * count, and a count above the bound is ignored rather than reduced.
 *
 * What the page shows as selected is the payload Next hands on, built in one
 * place from the same values. The page's own wiring (the file reader, the
 * run, the count field and its buttons, Next, the account reads) is made of
 * the functions below, which the page calls with its raw inputs.
 */
import { globals } from "@/config";
import { sortNumbers } from "@/lib/utils/number";
import { ref } from "valtio";
import type { ContextResult, RegistrationContext } from "./context";
import type { AccountState } from "./context-session";
import { usesUnboundPath, type SharePayload } from "./generate";
import {
  describeImportRefusal,
  importRunKey,
  keysharesDigest,
  readImportOperators,
  readValidatorRegistration,
  runProofImport,
  type ImportedFile,
  type ImportedValidator,
  type ImportEvent,
  type ImportOutcome,
  type ImportServices,
  type ImportState,
  type ImportTarget,
  type LookupOptions,
  type OperatorsReply,
  type RegistrationLookup,
} from "./import";

export type CapMode = "legacy" | "pop";

const CAPS: Record<CapMode, Record<number, number>> = {
  pop: {
    [globals.CLUSTER_SIZES.QUAD_CLUSTER]:
      globals.PROOF_VALIDATORS_COUNT_PER_CLUSTER_SIZE.QUAD_CLUSTER,
    [globals.CLUSTER_SIZES.SEPT_CLUSTER]:
      globals.PROOF_VALIDATORS_COUNT_PER_CLUSTER_SIZE.SEPT_CLUSTER,
    [globals.CLUSTER_SIZES.DECA_CLUSTER]:
      globals.PROOF_VALIDATORS_COUNT_PER_CLUSTER_SIZE.DECA_CLUSTER,
    [globals.CLUSTER_SIZES.TRISKAIDEKA_CLUSTER]:
      globals.PROOF_VALIDATORS_COUNT_PER_CLUSTER_SIZE.TRISKAIDEKA_CLUSTER,
  },
  legacy: {
    [globals.CLUSTER_SIZES.QUAD_CLUSTER]:
      globals.FIXED_VALIDATORS_COUNT_PER_CLUSTER_SIZE.QUAD_CLUSTER,
    [globals.CLUSTER_SIZES.SEPT_CLUSTER]:
      globals.FIXED_VALIDATORS_COUNT_PER_CLUSTER_SIZE.SEPT_CLUSTER,
    [globals.CLUSTER_SIZES.DECA_CLUSTER]:
      globals.FIXED_VALIDATORS_COUNT_PER_CLUSTER_SIZE.DECA_CLUSTER,
    [globals.CLUSTER_SIZES.TRISKAIDEKA_CLUSTER]:
      globals.FIXED_VALIDATORS_COUNT_PER_CLUSTER_SIZE.TRISKAIDEKA_CLUSTER,
  },
};

/** Validators one registration transaction can carry for a cluster size. */
export const registrationCap = (
  mode: CapMode,
  operatorCount: number,
): number | null => CAPS[mode][operatorCount] ?? null;

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

export type ValidatorStatus = "registered" | "eligible" | "incorrect";

export type Classification =
  | {
      ok: true;
      rows: { validator: ImportedValidator; status: ValidatorStatus }[];
      /** In nonce order, contiguous from the account's nonce. */
      eligible: ImportedValidator[];
    }
  | { ok: false; reason: "lookup-failed" };

export const classifyValidators = (
  validators: readonly ImportedValidator[],
  registered: Readonly<Record<string, boolean>>,
  accountNonce: number,
): Classification => {
  if (validators.some((v) => typeof registered[v.publicKey] !== "boolean"))
    return { ok: false, reason: "lookup-failed" };
  const ordered = [...validators].sort(
    (a, b) => a.ownerNonce - b.ownerNonce || a.index - b.index,
  );
  const rows: { validator: ImportedValidator; status: ValidatorStatus }[] = [];
  const eligible: ImportedValidator[] = [];
  let expected = accountNonce;
  for (const validator of ordered) {
    if (registered[validator.publicKey]) {
      rows.push({ validator, status: "registered" });
    } else if (validator.ownerNonce === expected) {
      rows.push({ validator, status: "eligible" });
      eligible.push(validator);
      expected += 1;
    } else {
      rows.push({ validator, status: "incorrect" });
    }
  }
  return { ok: true, rows, eligible };
};

// ---------------------------------------------------------------------------
// Page model
// ---------------------------------------------------------------------------

export type Capacity =
  | { status: "loading" }
  | { status: "failed" }
  | {
      status: "ok";
      /** Validators every chosen operator can still take. */
      maxAddable: number;
      permissioned: boolean;
      deleted: boolean;
      exceeded: boolean;
    };

/** The owner's choice belongs to one run and one account nonce. */
export const selectionKey = (runKey: string, nonce: number) =>
  JSON.stringify([runKey, nonce]);

export interface ImportBinding {
  readonly fileDigest: string;
  readonly contextKey: string;
  readonly deployment: ImportedFile["deployment"];
  readonly owner: string;
  readonly operatorIds: readonly number[];
  readonly accountNonce: number;
  readonly validators: readonly {
    readonly index: number;
    readonly publicKey: string;
    readonly ownerNonce: number;
  }[];
}

export interface ProofImportInput {
  registration: {
    result: ContextResult;
    account: AccountState;
    ready: {
      context: RegistrationContext;
      nonce: number;
      exists: boolean;
    } | null;
  };
  operatorIds: readonly number[];
  state: ImportState;
  capacity: Capacity;
}

export type ImportPhase = "blocked" | "hold" | "waiting" | "refused" | "ready";

export interface ImportNotice {
  kind: "info" | "warning" | "error";
  text: string;
  retry?: "account" | "import" | "capacity";
}

export interface ImportRow {
  publicKey: string;
  ownerNonce: number;
  status: ValidatorStatus;
  selected: boolean;
}

export interface ProofImportModel {
  phase: ImportPhase;
  notice: ImportNotice | null;
  /** The run the current file, context and operators need, if any. */
  run: {
    key: string;
    context: RegistrationContext;
    operatorIds: readonly number[];
  } | null;
  operatorIds: readonly number[];
  rows: ImportRow[];
  eligibleCount: number;
  /** Largest count that can be chosen now. */
  limit: number;
  limitBy: "cap" | "capacity" | null;
  /** More are eligible than can be registered in one transaction now. */
  overflow: boolean;
  selectionKey: string | null;
  selectedCount: number;
  /** A typed count above the limit that was not applied, for this selection. */
  typedOver: string | null;
  canProceed: boolean;
  payload: SharePayload[];
  binding: ImportBinding | null;
}

const BLOCK_TEXT: Record<string, string> = {
  disconnected: "Connect your wallet to upload a keyshares file.",
  "wrong-chain":
    "Switch your wallet to this network to upload a keyshares file.",
  "stalled-head":
    "The latest block of the network looks too old to tell which keyshares the network accepts now. Uploads continue once the network's blocks are current. If this does not pass, check that this device's clock is right.",
  "no-chain-data":
    "Reading the network's latest block to tell which keyshares the network accepts now.",
};
const blockText = (reason: string) =>
  BLOCK_TEXT[reason] ??
  "This network's details could not be confirmed, so keyshares cannot be imported now.";

const HOLD_TEXT =
  "Registrations are paused while the network switches to keyshares with proofs. Please try again in a few minutes.";

const ACCOUNT_TEXT: Record<string, string> = {
  "nonce-behind":
    "The account's registration nonce was read lower than an earlier read, so the network data is behind. Retry once it has caught up.",
};

const empty = (
  phase: ImportPhase,
  notice: ImportNotice | null,
  operatorIds: readonly number[],
  run: ProofImportModel["run"] = null,
): ProofImportModel => ({
  phase,
  notice,
  run,
  operatorIds,
  rows: [],
  eligibleCount: 0,
  limit: 0,
  limitBy: null,
  overflow: false,
  selectionKey: null,
  selectedCount: 0,
  typedOver: null,
  canProceed: false,
  payload: [],
  binding: null,
});

export const proofImportModel = (input: ProofImportInput): ProofImportModel => {
  const { registration, state, capacity } = input;
  const operatorIds = [...input.operatorIds].sort((a, b) => a - b);
  const { result } = registration;
  if (!result.ok)
    return empty(
      "blocked",
      { kind: "warning", text: blockText(result.reason) },
      operatorIds,
    );
  const context = result.context;
  if (context.mode === "hold")
    return empty("hold", { kind: "warning", text: HOLD_TEXT }, operatorIds);
  if (context.mode !== "pop" || context.deployment === "mainnet")
    return empty(
      "blocked",
      { kind: "warning", text: describeImportRefusal("not-proof-mode") },
      operatorIds,
    );

  const file = state.file;
  if (file.status === "none") return empty("waiting", null, operatorIds);
  if (file.status === "reading")
    return empty(
      "waiting",
      { kind: "info", text: "Reading the keyshares file…" },
      operatorIds,
    );
  if (file.status === "unreadable")
    return empty(
      "refused",
      { kind: "error", text: describeImportRefusal("unreadable") },
      operatorIds,
    );

  const run = {
    key: importRunKey(file.digest, context.key, operatorIds),
    context,
    operatorIds,
  };
  if (state.run.status !== "done" || state.run.key !== run.key)
    return empty(
      "waiting",
      { kind: "info", text: "Checking the keyshares file…" },
      operatorIds,
      run,
    );
  const outcome = state.run.outcome;
  if (!outcome.ok)
    return empty(
      "refused",
      {
        kind: "error",
        text: describeImportRefusal(outcome.reason),
        retry: outcome.reason === "context-changed" ? undefined : "import",
      },
      operatorIds,
      run,
    );
  if (
    outcome.keyshares.digest !== file.digest ||
    outcome.keyshares.contextKey !== context.key
  )
    return empty("waiting", null, operatorIds, run);

  const account = registration.account;
  if (account.status === "failed" && account.contextKey === context.key)
    return empty(
      "blocked",
      {
        kind: "error",
        text:
          ACCOUNT_TEXT[account.reason] ??
          "The account's registration nonce could not be read, so no validator can be selected. Please retry.",
        retry: "account",
      },
      operatorIds,
      run,
    );
  const ready = registration.ready;
  if (
    !ready ||
    ready.context.key !== context.key ||
    account.status !== "ready" ||
    account.contextKey !== context.key ||
    account.nonce !== ready.nonce
  )
    return empty(
      "waiting",
      { kind: "info", text: "Reading the account's registration nonce…" },
      operatorIds,
      run,
    );
  const nonce = ready.nonce;

  const classification = classifyValidators(
    outcome.keyshares.validators,
    outcome.registered,
    nonce,
  );
  if (!classification.ok)
    return empty(
      "refused",
      {
        kind: "error",
        text: describeImportRefusal("lookup-failed"),
        retry: "import",
      },
      operatorIds,
      run,
    );
  const key = selectionKey(run.key, nonce);
  const eligible = classification.eligible;
  const rowsOf = (count: number): ImportRow[] => {
    const chosen = new Set(eligible.slice(0, count).map((v) => v.index));
    return classification.rows.map(({ validator, status }) => ({
      publicKey: validator.publicKey,
      ownerNonce: validator.ownerNonce,
      status,
      selected: chosen.has(validator.index),
    }));
  };
  const base = {
    ...empty("ready", null, operatorIds, run),
    rows: rowsOf(0),
    eligibleCount: eligible.length,
    selectionKey: key,
  };

  if (capacity.status === "loading")
    return {
      ...base,
      phase: "waiting",
      notice: { kind: "info", text: "Reading the operators' capacity…" },
    };
  if (capacity.status === "failed")
    return {
      ...base,
      phase: "blocked",
      notice: {
        kind: "error",
        text: "The operators' remaining capacity could not be read, so no validator can be selected. Please try again.",
        retry: "capacity",
      },
    };
  if (capacity.permissioned || capacity.deleted)
    return {
      ...base,
      phase: "blocked",
      notice: {
        kind: "error",
        text: capacity.deleted
          ? describeImportRefusal("operator-removed")
          : "One of your chosen operators is a permissioned operator. Please select an alternative operator.",
      },
    };

  if (eligible.length === 0)
    return {
      ...base,
      notice: {
        kind: "error",
        text: `No validator in this file continues your account's registration nonce ${nonce}. Either split your validator keystore again for nonce ${nonce}, or run a DKG resign with your existing validator key for it.`,
      },
    };

  // the file's operators carry the registration, whether or not any were
  // chosen before the upload
  const clusterSize = outcome.keyshares.operatorIds.length;
  const cap = registrationCap("pop", clusterSize) ?? 0;
  const room = capacity.exceeded ? 0 : Math.max(0, capacity.maxAddable);
  const bound = Math.min(cap, room);
  const limitBy = room < cap ? "capacity" : "cap";
  const limit = Math.min(bound, eligible.length);
  const overflow = eligible.length > bound;
  const choice = state.choice;
  // an explicit "none" stays none: withdrawing never falls back to all
  const withdrawn = choice !== null && choice.key === key && choice.count === 0;
  const chosen =
    choice !== null &&
    choice.key === key &&
    Number.isSafeInteger(choice.count) &&
    choice.count >= 1 &&
    choice.count <= limit
      ? choice.count
      : null;
  const count = withdrawn ? 0 : chosen ?? (overflow ? 0 : eligible.length);
  const selected = eligible.slice(0, count);
  const typed =
    state.typedOver && state.typedOver.key === key
      ? state.typedOver.text
      : null;
  const typedOver =
    typed !== null &&
    limit >= 1 &&
    !(Number.isSafeInteger(Number(typed)) && Number(typed) <= limit)
      ? typed
      : null;

  let notice: ImportNotice | null = null;
  if (overflow) {
    const why =
      limitBy === "cap"
        ? `one registration can carry at most ${cap} validators for ${clusterSize} operators`
        : bound === 0
          ? "the chosen operators have no room for more validators"
          : `the chosen operators have room for only ${bound} more validators`;
    notice = {
      kind: count > 0 ? "info" : "warning",
      text:
        bound === 0
          ? `${eligible.length} validators in this file can be registered, but ${why}. Choose operators with remaining capacity.`
          : `${eligible.length} validators in this file can be registered, but ${why}. Choose how many to register now, up to ${bound}${count > 0 ? `; ${count} chosen` : ""}.`,
    };
  } else if (withdrawn) {
    notice = {
      kind: "warning",
      text: `No validator is selected. Choose how many to register, up to ${limit}.`,
    };
  }

  const payload: SharePayload[] = selected.map((v) => ({
    publicKey: v.publicKey,
    operatorIds: [...v.operatorIds],
    sharesData: v.sharesData,
  }));
  const binding: ImportBinding | null =
    selected.length === 0
      ? null
      : Object.freeze({
          fileDigest: outcome.keyshares.digest,
          contextKey: context.key,
          deployment: outcome.keyshares.deployment,
          owner: context.owner,
          operatorIds: Object.freeze([...outcome.keyshares.operatorIds]),
          accountNonce: nonce,
          validators: Object.freeze(
            selected.map((v) =>
              Object.freeze({
                index: v.index,
                publicKey: v.publicKey,
                ownerNonce: v.ownerNonce,
              }),
            ),
          ),
        });

  return {
    ...base,
    notice,
    rows: rowsOf(count),
    limit,
    limitBy,
    overflow,
    selectedCount: count,
    typedOver,
    canProceed: count > 0,
    payload,
    binding,
  };
};

// ---------------------------------------------------------------------------
// Next
// ---------------------------------------------------------------------------

export type ImportNextDecision =
  | { ok: true; payload: SharePayload[]; binding: ImportBinding }
  | { ok: false; reason: "not-ready" | "changed" | "file-changed" };

const sameJson = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * Next hands on what was shown when it was clicked, and only when the page
 * at the click (`current`, built after the file was read again) shows the
 * same and the file's bytes are still the ones that were checked.
 */
export const decideImportNext = (
  clicked: ProofImportModel,
  current: ProofImportModel,
  digestNow: string | null,
): ImportNextDecision => {
  if (!clicked.canProceed || clicked.binding === null)
    return { ok: false, reason: "not-ready" };
  if (digestNow === null || digestNow !== clicked.binding.fileDigest)
    return { ok: false, reason: "file-changed" };
  if (!current.canProceed || current.binding === null)
    return { ok: false, reason: "not-ready" };
  if (
    current.selectionKey !== clicked.selectionKey ||
    !sameJson(current.payload, clicked.payload) ||
    !sameJson(current.binding, clicked.binding)
  )
    return { ok: false, reason: "changed" };
  return { ok: true, payload: clicked.payload, binding: clicked.binding };
};

export const confirmImportNext = async (
  clicked: ProofImportModel,
  io: {
    readDigest: () => Promise<string | null>;
    current: () => ProofImportModel;
  },
): Promise<ImportNextDecision> => {
  let digest: string | null;
  try {
    digest = await io.readDigest();
  } catch {
    digest = null;
  }
  return decideImportNext(clicked, io.current(), digest);
};

/** The wizard state Next writes. */
export const importNextState = (
  decision: Extract<ImportNextDecision, { ok: true }>,
) => ({
  shares: decision.payload,
  sharesImport: decision.binding,
  sharesBinding: null,
  selectedValidatorsCount: decision.payload.length,
});

const NEXT_REFUSAL: Record<
  Extract<ImportNextDecision, { ok: false }>["reason"],
  string
> = {
  "file-changed":
    "The keyshares file changed since it was checked. Remove it and choose the file again.",
  changed:
    "The selection changed before Next. Please review it and continue again.",
  "not-ready":
    "The selection changed before Next. Please review it and continue again.",
};

/** A chosen file, as the page holds it. */
export interface ReadableFile {
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** The wizard state the import reads its file from and Next writes. */
export interface ImportWizard {
  readonly keysharesFile: {
    readonly files: readonly ReadableFile[] | null | undefined;
  };
  shares: unknown;
  sharesImport: unknown;
  sharesBinding: unknown;
  selectedValidatorsCount: number;
}

/**
 * Next for the page: `see` is called with every model the page renders;
 * `click` takes the model shown at the click, reads the chosen file again,
 * and writes the wizard state only when the page after that read still shows
 * the same selection for the same bytes. It returns why it refused, or null.
 */
export const createImportNext = (io: {
  wizard: ImportWizard;
  navigate: (to: string) => void;
  keep?: <T extends object>(value: T) => T;
}) => {
  const keep = io.keep ?? ref;
  let latest: ProofImportModel | null = null;
  return {
    see(model: ProofImportModel) {
      latest = model;
    },
    async click(): Promise<string | null> {
      const clicked = latest;
      if (clicked === null) return NEXT_REFUSAL["not-ready"];
      const decision = await confirmImportNext(clicked, {
        readDigest: async () => {
          const now = io.wizard.keysharesFile.files?.[0];
          return now
            ? keysharesDigest(new Uint8Array(await now.arrayBuffer()))
            : null;
        },
        current: () => latest ?? clicked,
      });
      if (!decision.ok) return NEXT_REFUSAL[decision.reason];
      const patch = importNextState(decision);
      io.wizard.shares = patch.shares;
      io.wizard.sharesImport = keep(patch.sharesImport);
      io.wizard.sharesBinding = patch.sharesBinding;
      io.wizard.selectedValidatorsCount = patch.selectedValidatorsCount;
      io.navigate("../effective-balance");
      return null;
    },
  };
};

// ---------------------------------------------------------------------------
// The page's file, run and account reads
// ---------------------------------------------------------------------------

/** Reads each chosen file once; a later choice supersedes an earlier read. */
export const createImportFileReader = (dispatch: (e: ImportEvent) => void) => {
  let tokens = 0;
  return (file: ReadableFile | null | undefined) => {
    if (!file) {
      dispatch({ type: "file-cleared" });
      return;
    }
    tokens += 1;
    const token = tokens;
    dispatch({ type: "file-selected", token });
    let reading: Promise<ArrayBuffer>;
    try {
      reading = file.arrayBuffer();
    } catch {
      dispatch({ type: "file-unreadable", token });
      return;
    }
    reading.then(
      (buffer) =>
        dispatch({ type: "file-read", token, bytes: new Uint8Array(buffer) }),
      () => dispatch({ type: "file-unreadable", token }),
    );
  };
};

export interface ImportRunServices {
  run: (
    bytes: Uint8Array,
    target: ImportTarget,
    services: ImportServices,
  ) => Promise<ImportOutcome>;
  readOperators: (
    context: RegistrationContext,
    operatorIds: readonly number[],
  ) => Promise<OperatorsReply>;
  readRegistration: (
    context: RegistrationContext,
    publicKey: string,
    options: LookupOptions,
  ) => Promise<RegistrationLookup>;
}

/**
 * The run the page's model needs that has not been started yet.
 *
 * A run that stopped with "context-changed" was cut short because the page
 * stopped needing it for a moment (a blocked context, a wallet that reported
 * another network). It decided nothing about the file, so when the page
 * needs the same run again it is started again.
 */
export const importRunToStart = (
  model: ProofImportModel,
  state: ImportState,
) => {
  const run = model.run;
  if (!run || state.file.status !== "read") return null;
  if (state.run.status !== "idle" && state.run.key === run.key) {
    const cutShort =
      state.run.status === "done" &&
      !state.run.outcome.ok &&
      state.run.outcome.reason === "context-changed";
    if (!cutShort) return null;
  }
  return { run, bytes: state.file.bytes };
};

/**
 * Runs the import for the page: each run is for the model's file, context
 * and cluster operators, and it and its lookups count as current only while
 * the page's latest model still needs that run.
 */
export const createImportRunner = (
  dispatch: (e: ImportEvent) => void,
  services: Partial<ImportRunServices> = {},
) => {
  const io: ImportRunServices = {
    run: runProofImport,
    readOperators: readImportOperators,
    readRegistration: readValidatorRegistration,
    ...services,
  };
  let runs = 0;
  let current: string | null = null;
  const start = (
    run: NonNullable<ProofImportModel["run"]>,
    bytes: Uint8Array,
  ) => {
    runs += 1;
    const runId = runs;
    dispatch({ type: "run-started", runId, key: run.key });
    const isCurrent = () => current === run.key;
    void io
      .run(
        bytes,
        { context: run.context, operatorIds: run.operatorIds },
        {
          readOperators: (ids) => io.readOperators(run.context, ids),
          readRegistration: (publicKey) =>
            io.readRegistration(run.context, publicKey, { isCurrent }),
          isCurrent,
        },
      )
      .then(
        (outcome) =>
          dispatch({ type: "run-finished", runId, key: run.key, outcome }),
        // The check itself broke, such as when the proof SDK's chunk does not
        // load (a network error, an old tab after a deploy). The run ends
        // with a refusal that offers Retry instead of never ending.
        () =>
          dispatch({
            type: "run-finished",
            runId,
            key: run.key,
            outcome: { ok: false, reason: "check-failed" },
          }),
      );
  };
  return {
    /** Called with every model the page renders. */
    see(model: ProofImportModel) {
      current = model.run?.key ?? null;
    },
    /** Starts the run the model needs, once. */
    sync(model: ProofImportModel, state: ImportState) {
      current = model.run?.key ?? null;
      const todo = importRunToStart(model, state);
      if (todo) start(todo.run, todo.bytes);
    },
    /** Runs the model's import again (Retry). */
    retry(model: ProofImportModel, state: ImportState) {
      current = model.run?.key ?? null;
      if (model.run && state.file.status === "read")
        start(model.run, state.file.bytes);
    },
  };
};

/** The account is read when the context takes proofs and has no read yet. */
export const needsAccountRead = (
  result: ContextResult,
  account: AccountState,
) => result.ok && result.context.mode === "pop" && account.status === "idle";

/** Reads the account again when the owner comes back to the page. */
export const watchAccountRereads = (
  target: {
    window: EventTarget;
    document: EventTarget & { readonly visibilityState: string };
  },
  requestAccount: () => unknown,
) => {
  const again = () => {
    if (target.document.visibilityState === "hidden") return;
    void requestAccount();
  };
  target.window.addEventListener("focus", again);
  target.document.addEventListener("visibilitychange", again);
  return () => {
    target.window.removeEventListener("focus", again);
    target.document.removeEventListener("visibilitychange", again);
  };
};

// ---------------------------------------------------------------------------
// The count field, its buttons and the row badges
// ---------------------------------------------------------------------------

export interface CountControl {
  /** The field's text: the selected count, empty when none is selected. */
  value: string;
  /** Why a typed count was not applied, while it is the last thing typed. */
  alert: string | null;
  disabled: boolean;
  canDecrease: boolean;
  canIncrease: boolean;
}

export const countControl = (model: ProofImportModel): CountControl => {
  const off = model.selectionKey === null || model.limit < 1;
  return {
    value: model.selectedCount > 0 ? String(model.selectedCount) : "",
    alert:
      model.typedOver === null
        ? null
        : `At most ${model.limit} validators can be registered now; ${model.typedOver} is not selected.`,
    disabled: off,
    canDecrease: !off && model.selectedCount > 1,
    canIncrease: !off && model.selectedCount < model.limit,
  };
};

/**
 * What the count field's new text does: a count within the limit selects
 * that many, 0 or an empty field withdraws the selection, a count above the
 * limit is not applied (and is named), anything else is ignored.
 */
export const countFieldEvent = (
  model: ProofImportModel,
  text: string,
): ImportEvent | null => {
  const key = model.selectionKey;
  if (key === null || model.limit < 1 || !/^\d*$/.test(text)) return null;
  const digits = text.replace(/^0+(?=\d)/, "");
  const count = digits === "" ? 0 : Number(digits);
  if (count === 0) return { type: "choose-none", key };
  if (Number.isSafeInteger(count) && count <= model.limit)
    return { type: "choose", key, count };
  return { type: "refuse-count", key, text: digits };
};

/** What + (1) and − (-1) do: one more or one fewer, within 1 and the limit. */
export const countStepEvent = (
  model: ProofImportModel,
  step: 1 | -1,
): ImportEvent | null => {
  const control = countControl(model);
  if (step > 0 ? !control.canIncrease : !control.canDecrease) return null;
  return {
    type: "choose",
    key: model.selectionKey!,
    count: model.selectedCount + step,
  };
};

export type BadgeVariant = "success" | "error" | "primary" | "info";

/** A row's status badge: "Selected" exactly on the rows Next hands on. */
export const proofRowBadge = (
  row: ImportRow,
): { text: string; variant: BadgeVariant } =>
  row.status === "registered"
    ? { text: "Registered", variant: "success" }
    : row.status === "incorrect"
      ? { text: "Incorrect owner-nonce", variant: "error" }
      : row.selected
        ? { text: "Selected", variant: "primary" }
        : { text: "Available", variant: "info" };

// ---------------------------------------------------------------------------
// The wizard's operators and the import's binding
// ---------------------------------------------------------------------------

/**
 * The cluster's operators for the registration pages: the cluster's own, the
 * operators chosen, the operators the imported file was selected for, or the
 * first share of a file read by today's reader.
 */
export const selectedOperatorIdsFrom = (input: {
  inCluster: boolean;
  clusterOperatorIds: number[];
  hasSelectedOperators: boolean;
  selectedOperatorsIds: number[];
  sharesImport: Pick<ImportBinding, "operatorIds"> | null;
  legacyShares: readonly { payload: { operatorIds: number[] } }[] | undefined;
}): number[] =>
  sortNumbers(
    input.inCluster
      ? input.clusterOperatorIds
      : input.hasSelectedOperators
        ? input.selectedOperatorsIds
        : input.sharesImport
          ? [...input.sharesImport.operatorIds]
          : input.legacyShares?.[0].payload.operatorIds ?? [],
  );

/**
 * On the upload page, nothing of an earlier selection is kept: not its
 * binding, and not the shares, count and funding that came with it. Shares
 * left without their binding would look like today's file to the pages after.
 */
export const clearImportSelection = (state: {
  sharesBinding: unknown;
  sharesImport: unknown;
  shares: unknown[];
  selectedValidatorsCount: number;
  depositAmount: bigint;
  effectiveBalance: bigint;
}) => {
  state.sharesBinding = null;
  state.sharesImport = null;
  state.shares = [];
  state.selectedValidatorsCount = 0;
  state.depositAmount = 0n;
  state.effectiveBalance = 0n;
};

/**
 * Which upload the page shows: today's on mainnet, today's before the hold on
 * Hoodi, a notice on hold or when the context is blocked, and the import with
 * proofs in proof mode.
 */
export const uploadPathFor = (
  networkId: number | undefined,
  result: ContextResult,
): "unbound" | "blocked" | "hold" | "legacy" | "pop" => {
  if (usesUnboundPath(networkId)) return "unbound";
  if (networkId === undefined || !result.ok) return "blocked";
  return result.context.mode;
};

/**
 * The operators' remaining capacity from the contract's limit per operator
 * and the operator records: loading until both are in, failed when either
 * read failed or does not cover every operator.
 */
export const importCapacity = (input: {
  limit: { status: "loading" | "failed" | "ok"; value?: number | bigint };
  operators: {
    status: "loading" | "failed" | "ok";
    records?: readonly {
      id: number;
      validators_count: number;
      is_deleted?: boolean;
    }[];
  };
  operatorIds: readonly number[];
  permitted: {
    status: "loading" | "failed" | "ok";
    value?: readonly boolean[];
  };
}): Capacity => {
  const { limit, operators, permitted, operatorIds } = input;
  if (
    limit.status === "failed" ||
    operators.status === "failed" ||
    permitted.status === "failed"
  )
    return { status: "failed" };
  if (
    limit.status !== "ok" ||
    operators.status !== "ok" ||
    permitted.status !== "ok"
  )
    return { status: "loading" };
  const max = Number(limit.value);
  const records = operators.records ?? [];
  if (
    !Number.isSafeInteger(max) ||
    operatorIds.length === 0 ||
    records.length !== operatorIds.length ||
    !operatorIds.every((id) => records.some((r) => r.id === id)) ||
    records.some((r) => !Number.isSafeInteger(r.validators_count)) ||
    permitted.value?.length !== records.length
  )
    return { status: "failed" };
  const maxAddable = Math.min(...records.map((r) => max - r.validators_count));
  return {
    status: "ok",
    maxAddable: Math.max(0, maxAddable),
    permissioned: permitted.value.some((ok) => !ok),
    deleted: records.some((r) => r.is_deleted === true),
    exceeded: records.some((r) => r.validators_count >= max),
  };
};

/** The operators whose capacity is read, in id order. */
export const importCapacityIds = (operatorIds: readonly number[]): number[] =>
  [...operatorIds].sort((a, b) => a - b);

type RawRead<T> = { isError: boolean; isSuccess: boolean; data?: T };
const readStatus = (read: RawRead<unknown>) =>
  read.isError ? "failed" : read.isSuccess ? "ok" : "loading";

/** The capacity from the page's raw reads of the limit, operators and permission. */
export const importCapacityFrom = (input: {
  operatorIds: readonly number[];
  limit: RawRead<number | bigint>;
  operators: RawRead<
    readonly {
      id: number | string;
      validators_count: number;
      is_deleted?: boolean;
    }[]
  >;
  permitted: RawRead<readonly boolean[]>;
}): Capacity =>
  importCapacity({
    limit: { status: readStatus(input.limit), value: input.limit.data },
    operators: {
      status: readStatus(input.operators),
      records: input.operators.data?.map((o) => ({
        id: Number(o.id),
        validators_count: o.validators_count,
        is_deleted: o.is_deleted,
      })),
    },
    operatorIds: importCapacityIds(input.operatorIds),
    permitted: {
      status: readStatus(input.permitted),
      value: input.permitted.data,
    },
  });
