import type { FC, MouseEvent } from "react";
import { useLayoutEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { Tooltip } from "@/components/ui/tooltip";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Link, useNavigate } from "react-router-dom";
import { getOSName, OSName } from "@/lib/utils/os";
import type { OfflineCommandTarget } from "@/lib/utils/keyshares";
import {
  generateSSVKeysCMD,
  offlineCommandKey,
  ssvKeysCommandFor,
  ssvKeysReleaseUrlFor,
  SSV_KEYS_VERSIONS,
} from "@/lib/utils/keyshares";
import type { Operator } from "@/types/api";
import { LuCheck, LuCopy } from "react-icons/lu";
import { useRegisterValidatorContext } from "@/guard/register-validator-guard";
import type { OfflineCommandState } from "@/app/routes/create-cluster/distribute-offline";
import { Spinner } from "@/components/ui/spinner";
import { useSSVAccount } from "@/hooks/use-ssv-account";
import { useAccount } from "@/hooks/account/use-account";
import { useCopyToClipboard } from "react-use";

interface SSVKeysInstructionsProps {
  operators: Operator[];
  offline: OfflineCommandState;
  target: OfflineCommandTarget;
}

const commandFor = (target: OfflineCommandTarget, operators: Operator[]) => {
  try {
    return { command: ssvKeysCommandFor(target, operators, getOSName()) };
  } catch (error) {
    return { error: (error as { reason?: string }).reason ?? "invalid" };
  }
};

export const SSVKeysInstructions: FC<SSVKeysInstructionsProps> = ({
  operators,
  offline,
  target,
}) => {
  const isPop = target.kind === "pop";
  const built = commandFor(target, operators);
  const cmd = built.command ?? "";
  const shownKey =
    built.command !== undefined ? offlineCommandKey(target, cmd) : null;
  const copied = shownKey !== null && offline.copiedKey === shownKey;
  const { show } = offline;
  useLayoutEffect(() => {
    show(shownKey);
    return () => show(null);
  }, [show, shownKey]);

  // Next on a proof command reads the account again at the click, as the
  // copy did, and goes on only for the command that is shown and copied
  const navigate = useNavigate();
  const [checkingNext, setCheckingNext] = useState(false);
  const goNext = async () => {
    if (built.command === undefined) return;
    setCheckingNext(true);
    await offline
      .next(
        { target, command: built.command, tool: "ssv-keys", operators },
        () => {
          useRegisterValidatorContext.state.keysharesFile.files = null;
          navigate("../keyshares");
        },
      )
      .finally(() => setCheckingNext(false));
  };

  if (built.error) {
    return (
      <Alert variant="error">
        <AlertDescription>
          {built.error === "operator-key"
            ? "One selected operator has no usable public key. Choose other operators to get the command."
            : "The selected operators cannot be used for this command. Choose 4, 7, 10 or 13 distinct operators."}
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <ol className="list-decimal list-inside flex flex-col gap-4 font-medium">
      <Text variant="body-2-medium">Instructions</Text>
      <li>
        Download the <b>{OSName}</b> executable
        {isPop && (
          <>
            {" "}
            of ssv-keys <b>{SSV_KEYS_VERSIONS.HOODI_POP}</b>
          </>
        )}{" "}
        from{" "}
        <Button
          as="a"
          href={ssvKeysReleaseUrlFor(target)}
          variant="link"
          target="_blank"
        >
          SSV-Keys Github
        </Button>
      </li>
      <li>Launch your terminal</li>
      <li>Navigate to the directory you downloaded the CLI tool</li>
      <li>Run the tool with the following command:</li>
      {offline.notice && (
        <Alert variant="warning">
          <AlertDescription>{offline.notice}</AlertDescription>
        </Alert>
      )}
      <div className="flex bg-gray-700 text-gray-50 text-sm p-4 py-2 pr-2 rounded-lg items-center gap-4">
        <Text className="flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
          {cmd}
        </Text>
        <Button
          size="sm"
          className="h-8"
          variant={copied ? "success" : "secondary"}
          onClick={() =>
            void offline.copy({
              target,
              command: cmd,
              tool: "ssv-keys",
              operators,
            })
          }
        >
          <Text>{copied ? "Copied" : "Copy"}</Text>
          {copied ? (
            <LuCheck className="size-3 text-inherit" strokeWidth="3" />
          ) : (
            <LuCopy className="size-3 text-inherit" strokeWidth="2.5" />
          )}
        </Button>
      </div>
      {checkingNext && (
        <Text variant="body-2-medium">Checking your account nonce…</Text>
      )}
      <Tooltip content={copied ? undefined : "First, copy the command above"}>
        <Button
          as={Link}
          onClick={(event: MouseEvent) => {
            if (isPop) {
              event.preventDefault();
              void goNext();
              return;
            }
            useRegisterValidatorContext.state.keysharesFile.files = null;
          }}
          to="../keyshares"
          size="xl"
          className="w-full"
          disabled={!copied || checkingNext}
        >
          Next
        </Button>
      </Tooltip>
    </ol>
  );
};

SSVKeysInstructions.displayName = "SSVKeysInstructions";

// ---------------------------------------------------------------------------
// Today's ssv-keys instructions, unchanged (mainnet)
// ---------------------------------------------------------------------------

interface LegacySSVKeysInstructionsProps {
  operators: Operator[];
}

export const LegacySSVKeysInstructions: FC<LegacySSVKeysInstructionsProps> = ({
  operators,
}) => {
  const [copyState, copy] = useCopyToClipboard();

  const ssvAccount = useSSVAccount();
  const account = useAccount();

  if (!ssvAccount || !account)
    return (
      <div className="flex justify-center items-center h-32">
        <Spinner />
      </div>
    );

  const cmd = generateSSVKeysCMD({
    operators,
    nonce: ssvAccount?.data?.nonce ?? 0,
    account: account.address!,
  });

  return (
    <ol className="list-decimal list-inside flex flex-col gap-4 font-medium">
      <Text variant="body-2-medium">Instructions</Text>
      <li>
        Download the <b>{OSName}</b> executable from{" "}
        <Button
          as="a"
          href="https://github.com/ssvlabs/ssv-keys/releases"
          variant="link"
          target="_blank"
        >
          SSV-Keys Github
        </Button>
      </li>
      <li>Launch your terminal</li>
      <li>Navigate to the directory you downloaded the CLI tool</li>
      <li>Run the tool with the following command:</li>
      <div className="flex bg-gray-700 text-gray-50 text-sm p-4 py-2 pr-2 rounded-lg items-center gap-4">
        <Text className="flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
          {cmd}
        </Text>
        <Button
          size="sm"
          className="h-8"
          variant={copyState.value ? "success" : "secondary"}
          onClick={() => copy(cmd)}
        >
          <Text>{copyState.value ? "Copied" : "Copy"}</Text>
          {copyState.value ? (
            <LuCheck className="size-3 text-inherit" strokeWidth="3" />
          ) : (
            <LuCopy className="size-3 text-inherit" strokeWidth="2.5" />
          )}
        </Button>
      </div>
      <Tooltip
        content={copyState.value ? undefined : "First, copy the command above"}
      >
        <Button
          as={Link}
          onClick={() =>
            (useRegisterValidatorContext.state.keysharesFile.files = null)
          }
          to="../keyshares"
          size="xl"
          className="w-full"
          disabled={!copyState.value}
        >
          Next
        </Button>
      </Tooltip>
    </ol>
  );
};

LegacySSVKeysInstructions.displayName = "LegacySSVKeysInstructions";
