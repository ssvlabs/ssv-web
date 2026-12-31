import { Buffer } from "buffer";
import type { SSVKeys as SSVKeysType } from "@ssv-labs/ssv-sdk/keys";
import { describeGenerationError } from "@/lib/registration/generate";
self.Buffer = Buffer;

type ExtractedKeys = Awaited<ReturnType<SSVKeysType["extractKeys"]>>;

const { extractKeys } = await import("@/hooks/use-extract-keystore-data");

export type KeystoreDataMessage = MessageEvent<{
  file: File;
  password: string;
}>;

export type KeystoreResponseMessage = MessageEvent<
  | {
      /** A message for the person; never the password or the reader's error. */
      error: string;
      data: null;
    }
  | {
      error: null;
      data: ExtractedKeys;
    }
>;

self.onmessage = async function (e: KeystoreDataMessage) {
  const { file, password } = e.data;
  try {
    const data = await extractKeys({ file, password });
    self.postMessage({ error: null, data });
  } catch (error) {
    self.postMessage({
      error: describeGenerationError(error),
      data: null,
    });
  }
};
