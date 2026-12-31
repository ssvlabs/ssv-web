import { KeystoreReadError } from "@/lib/registration/generate";

import { SSVKeys } from "@ssv-labs/ssv-sdk/keys";
const ssvKeys = new SSVKeys();

type ExtractedKeys = Awaited<ReturnType<SSVKeys["extractKeys"]>>;

type Params = {
  file: File;
  password: string;
};

/**
 * Opens a keystore with its password. The key pair is returned to the
 * caller only; a failure says whether the password was wrong and nothing
 * else, since the reader's own errors may carry its input.
 */
export const extractKeys = async ({
  file,
  password,
}: Params): Promise<ExtractedKeys> => {
  let text: string;
  try {
    text = await file.text();
  } catch {
    throw new KeystoreReadError("invalid-keystore");
  }
  try {
    return await ssvKeys.extractKeys(text, password);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    throw new KeystoreReadError(
      /password/i.test(message) ? "wrong-password" : "invalid-keystore",
    );
  }
};
