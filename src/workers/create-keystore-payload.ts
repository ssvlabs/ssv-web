import type { KeySharesItem as KeySharesItemType } from "@ssv-labs/ssv-sdk/keys";
import type { Operator as KeysharesOperator } from "@/types/keyshares";
import {
  generateShares,
  ShareGenerationError,
  type GeneratedShares,
  type GenerationTarget,
  type LegacyShareInput,
} from "@/lib/registration/generate";
import { Buffer } from "buffer";
self.Buffer = Buffer;

type KeySharesPayload = KeySharesItemType["payload"];

const { SSVKeys, KeySharesItem } = await import("@ssv-labs/ssv-sdk/keys");
const ssvKeys = new SSVKeys();

const createAndEncryptShares = async (
  privateKey: string,
  operators: KeysharesOperator[],
) => {
  const threshold = await ssvKeys.createThreshold(privateKey, operators);
  const encryptedShares = await ssvKeys.encryptShares(
    operators,
    threshold.shares,
  );
  return {
    threshold,
    encryptedShares,
  };
};

/** The existing legacy builder. */
const createKeystorePayload = async (data: LegacyShareInput) => {
  const { threshold, encryptedShares } = await createAndEncryptShares(
    data.privateKey,
    data.operators,
  );

  return (await new KeySharesItem().buildPayload(
    {
      publicKey: threshold.publicKey,
      operators: data.operators,
      encryptedShares,
    },
    {
      ownerAddress: data.account,
      ownerNonce: data.nonce,
      privateKey: data.privateKey,
    },
  )) as KeySharesPayload;
};

export type CreateSharesMessage = MessageEvent<{
  /** Echoed in the reply so the page can drop replies of older runs. */
  run: number;
  target: GenerationTarget;
  validatorSecretKey: string;
  publicKey: string;
  declaredPublicKey?: string;
  operators: KeysharesOperator[];
}>;

export type CreateShareSuccess = {
  run: number;
  error: null;
  data: GeneratedShares;
};

export type CreateShareError = {
  run: number;
  /** A refusal reason; never the underlying error. */
  error: string;
  data: null;
};

export type CreateSharesResponseMessage =
  | MessageEvent<CreateShareSuccess>
  | MessageEvent<CreateShareError>;

/**
 * Makes the same shares as the page, for the target in the message. The
 * page decides whether a reply is still current from its run and context.
 */
self.onmessage = async function ({ data: message }: CreateSharesMessage) {
  const { run, ...request } = message;
  try {
    const data = await generateShares({
      ...request,
      isCurrent: () => true,
      buildLegacy: createKeystorePayload,
    });
    self.postMessage({ run, error: null, data });
  } catch (error) {
    const reason =
      error instanceof ShareGenerationError
        ? error.reason
        : "generation-failed";
    self.postMessage({ run, error: reason, data: null });
  }
};
