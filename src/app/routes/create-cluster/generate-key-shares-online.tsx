import { getOwnerNonce } from "@/api/account";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Container } from "@/components/ui/container";
import { JSONFileUploader } from "@/components/ui/file-upload";
import { Input } from "@/components/ui/input";
import { NavigateBackBtn } from "@/components/ui/navigate-back-btn";
import {
  useRegisterValidatorContext,
  useSelectedOperatorIds,
} from "@/guard/register-validator-guard";
import { useOperators } from "@/hooks/operator/use-operators";
import { useCreateShares } from "@/hooks/use-create-shares";
import { extractKeys } from "@/hooks/use-extract-keystore-data";
import { useKeystoreValidation } from "@/hooks/use-keystores-validation";
import { useRegistrationContext } from "@/hooks/use-registration-context";
import { useSSVNetworkDetails } from "@/hooks/use-ssv-network-details";
import {
  boundTargetFor,
  declaredPublicKeyOf,
  describeGenerationError,
  ShareGenerationError,
  usesUnboundPath,
  type GenerationTarget,
} from "@/lib/registration/generate";
import { prepareOperatorsForShares } from "@/lib/utils/operator";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type FC,
} from "react";
import { useForm } from "react-hook-form";
import { useNavigate } from "react-router-dom";
import { ref } from "valtio";
import { useAccount } from "@/hooks/account/use-account";
import { useAccount as useWalletAccount } from "wagmi";
import { z } from "zod";
import { Text } from "@/components/ui/text";
import { CiLock } from "react-icons/ci";
import { cn } from "@/lib/utils/tw";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { FaCircleInfo } from "react-icons/fa6";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";

export type GenerateKeySharesOnlineProps = {
  // TODO: Add props or remove this type
};

type FCProps = FC<
  Omit<ComponentPropsWithoutRef<"div">, keyof GenerateKeySharesOnlineProps> &
    GenerateKeySharesOnlineProps
>;

const schema = z.object({
  password: z.string().min(1, "Password is required"),
});

/** How the page finds what the shares are made for. */
type TargetSource = {
  /** Identity of the registration the shares are for; null when none. */
  contextKey: string | null;
  /**
   * The wallet account and network now, for a page whose registration may
   * only become known while `prepare` waits (the network's latest data being
   * late); null when no wallet is connected, or when nothing is waited for.
   */
  walletKey: string | null;
  /** Shown above the form when no registration can start now. */
  notice: string | null;
  /** Checked before the keystore is opened: a refusal or what to finish. */
  prepare: () => Promise<
    | { ok: true; finish: () => Promise<GenerationTarget> }
    | { ok: false; error: unknown }
  >;
  /** Whether the keystore's stated public key must match the key it holds. */
  checkDeclaredKey: boolean;
};

const MAINNET_ACCOUNT_MISSING = new ShareGenerationError("not-ready");

/** Mainnet: the existing path, unbound, with the nonce read by the page. */
const MainnetKeySharesOnline: FCProps = (props) => {
  const { address, chainId } = useAccount();
  const contextKey = address
    ? `mainnet|${chainId}|${address.toLowerCase()}`
    : null;
  const prepare = useCallback(async () => {
    if (!address) return { ok: false as const, error: MAINNET_ACCOUNT_MISSING };
    const owner = address;
    return {
      ok: true as const,
      finish: async (): Promise<GenerationTarget> => ({
        kind: "unbound",
        owner,
        nonce: await getOwnerNonce(owner),
      }),
    };
  }, [address]);
  return (
    <KeySharesForm
      {...props}
      source={{
        contextKey,
        walletKey: null,
        notice: null,
        prepare,
        checkDeclaredKey: false,
      }}
    />
  );
};

/** A wallet account on a network, as `TargetSource.walletKey` names it. */
const walletKeyOf = (chainId: number, owner: string) =>
  `${chainId}|${owner.toLowerCase()}`;

const READY_WAIT_MS = 20_000;
const READY_POLL_MS = 200;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Hoodi: shares bound to the registration context and the nonce read for
 * it. The account read starts on its own; a submit made while it is still
 * loading waits for it.
 */
const BoundKeySharesOnline: FCProps = (props) => {
  const registration = useRegistrationContext();
  const { result, account, requestAccount } = registration;
  const latest = useRef(registration);
  latest.current = registration;

  useEffect(() => {
    if (
      result.ok &&
      result.context.mode !== "hold" &&
      account.status === "idle"
    ) {
      void requestAccount();
    }
  }, [result, account.status, requestAccount]);

  const contextKey = result.ok ? result.context.key : null;
  // the same wallet account and network the registration context is made for
  const wallet = useWalletAccount();
  const walletKey =
    wallet.address && wallet.chainId !== undefined
      ? walletKeyOf(wallet.chainId, wallet.address)
      : null;
  const hold = result.ok && result.context.mode === "hold";
  const prepare = useCallback(async () => {
    const until = Date.now() + READY_WAIT_MS;
    // A failure the page already had is not this click's answer: the account
    // is read again once, and the result of that read is the one judged.
    const before = latest.current.account;
    let asked: unknown = null;
    for (;;) {
      const { result, ready, account } = latest.current;
      const target = boundTargetFor({ result, ready });
      if (target.ok) {
        const found = target.target;
        return { ok: true as const, finish: async () => found };
      }
      if (target.reason === "hold" || Date.now() > until) {
        return {
          ok: false as const,
          error: new ShareGenerationError(
            target.reason === "hold" ? "hold" : "not-ready",
          ),
        };
      }
      // Data that is behind does not catch up within this wait, and every
      // further read would count toward taking its lower nonce as current.
      if (
        account !== before &&
        account.status === "failed" &&
        account.reason === "nonce-behind"
      ) {
        return {
          ok: false as const,
          error: new ShareGenerationError("account-behind"),
        };
      }
      // one read for each failed result, not one every poll
      if (result.ok && account.status === "failed" && account !== asked) {
        asked = account;
        void latest.current.requestAccount();
      }
      await sleep(READY_POLL_MS);
    }
  }, []);
  return (
    <KeySharesForm
      {...props}
      source={{
        contextKey,
        walletKey,
        notice: hold
          ? describeGenerationError(new ShareGenerationError("hold"))
          : null,
        prepare,
        checkDeclaredKey: true,
      }}
    />
  );
};

export const GenerateKeySharesOnline: FCProps = (props) => {
  const network = useSSVNetworkDetails();
  return usesUnboundPath(network?.networkId) ? (
    <MainnetKeySharesOnline {...props} />
  ) : (
    <BoundKeySharesOnline {...props} />
  );
};

const KeySharesForm: FC<{ source: TargetSource }> = ({ source }) => {
  const navigate = useNavigate();

  const { state } = useRegisterValidatorContext;
  const { keystoresFile } = useRegisterValidatorContext();

  const form = useForm({
    defaultValues: { password: "" },
    resolver: zodResolver(schema),
  });

  const { status, isError, isLoading } = useKeystoreValidation(
    keystoresFile.files?.[0] ?? null,
  );

  const errors = useMemo(
    () => ({
      "invalid-schema": "Invalid keystore file",
      "validator-registered":
        "Validator is already registered to the network, please try a different keystore file.",
    }),
    [],
  );

  const createShares = useCreateShares(source.contextKey);
  const contextKeyRef = useRef(source.contextKey);
  contextKeyRef.current = source.contextKey;
  const walletKeyRef = useRef(source.walletKey);
  walletKeyRef.current = source.walletKey;
  const [isGenerating, setGenerating] = useState(false);

  const operatorsIds = useSelectedOperatorIds();
  const operators = useOperators(operatorsIds);

  const onSubmit = async (data: z.infer<typeof schema>) => {
    const file = keystoresFile.files?.[0];
    const selected = operators.data;
    if (!file || !selected) return;
    // the registration the shares are for, fixed before the key is read
    const clickedKey = contextKeyRef.current;
    const clickedWallet = walletKeyRef.current;
    // The shares are for the keystore of this click only: once the owner
    // replaces or removes the file, this run makes and hands on nothing, and
    // has nothing to tell about the file now on the page.
    const sameFile = () => state.keystoresFile.files?.[0] === file;
    setGenerating(true);
    try {
      const prepared = await source.prepare();
      if (!prepared.ok) throw prepared.error;
      const keys = await extractKeys({ file, password: data.password });
      const target = await prepared.finish();
      if (!sameFile()) return;
      // With no registration known at the click (the network's latest data
      // was late), `prepare` waited for one. It is used only if it is for the
      // wallet account and network of the click; from here on any change of
      // it is refused like every other.
      let contextKey = clickedKey;
      if (contextKey === null && target.kind === "bound") {
        if (
          clickedWallet === null ||
          clickedWallet !==
            walletKeyOf(target.context.chainId, target.context.owner)
        ) {
          throw new ShareGenerationError("context-changed");
        }
        contextKey = target.context.key;
      }
      const shares = await createShares.generate(
        {
          target,
          validatorSecretKey: keys.privateKey,
          publicKey: keys.publicKey,
          declaredPublicKey: source.checkDeclaredKey
            ? declaredPublicKeyOf(await file.text())
            : undefined,
          operators: prepareOperatorsForShares(selected),
        },
        contextKey,
      );
      if (!sameFile()) return;
      state.shares = [shares.payload];
      state.sharesBinding = shares.binding ? ref(shares.binding) : null;
      navigate("../effective-balance");
    } catch (error) {
      if (!sameFile()) return;
      form.setValue("password", "");
      form.setError("password", { message: describeGenerationError(error) });
    } finally {
      setGenerating(false);
    }
  };

  return (
    <Container
      data-testid="create-cluster-generate-online-page"
      variant="vertical"
      className="py-6"
    >
      <NavigateBackBtn
        data-testid="create-cluster-generate-online-back-btn"
        by="history"
      />
      <Card className="flex flex-col w-full">
        <CardHeader
          title="Enter Validator Key"
          description={
            <Text variant="body-2-medium">
              Upload your validator <b>keystore</b> file below
            </Text>
          }
        />
        {source.notice && (
          <Alert variant="warning" className="flex gap-4 items-center">
            <FaCircleInfo className="size-8 text-warning-500" />
            <AlertDescription>{source.notice}</AlertDescription>
          </Alert>
        )}
        <JSONFileUploader
          files={keystoresFile.files || []}
          onValueChange={(files) => {
            state.keystoresFile.files = files ? ref(files) : null;
            state.shares = [];
            state.sharesBinding = null;
            createShares.restart();
          }}
          onFileRemoved={form.reset}
          isError={isError}
          error={errors[status as keyof typeof errors]}
          isLoading={isLoading}
          loadingText="Validating keystore file..."
        />
        <Form {...form}>
          <form
            className="flex flex-col gap-6"
            onSubmit={form.handleSubmit(onSubmit)}
          >
            <FormField
              control={form.control}
              name="password"
              render={({ field }) => (
                <FormItem>
                  <FormLabel className="font-medium text-gray-500">
                    Keystore Password
                  </FormLabel>
                  <FormControl>
                    <Input
                      data-testid="create-cluster-generate-online-password-input"
                      {...field}
                      disabled={status !== "validator-not-registered"}
                      type="password"
                      className={cn("pl-3", {
                        "bg-gray-300 opacity-70":
                          status !== "validator-not-registered",
                      })}
                      leftSlot={
                        <CiLock
                          className="size-6 mr-2 text-gray-500"
                          strokeWidth="0.5"
                        />
                      }
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <Alert variant="warning" className="flex gap-4 items-center">
              <FaCircleInfo className="size-8 text-warning-500" />
              <AlertDescription>
                Please never perform online key splitting on testnet with a
                private key that you intend to use on mainnet, as doing so may
                put your validators at risk.
              </AlertDescription>
            </Alert>
            <Button
              data-testid="create-cluster-generate-online-submit-btn"
              size="xl"
              type="submit"
              disabled={
                status !== "validator-not-registered" ||
                !form.watch("password").length ||
                Boolean(source.notice)
              }
              isLoading={isGenerating || operators.isPending}
            >
              Generate Key Shares
            </Button>
          </form>
        </Form>
      </Card>
    </Container>
  );
};

GenerateKeySharesOnline.displayName = "GenerateKeySharesOnline";
