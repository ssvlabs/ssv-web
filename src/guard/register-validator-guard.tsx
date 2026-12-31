import type { ClusterSize } from "@/components/operator/operator-picker/operator-cluster-size-picker";
import { createGuard } from "@/guard/create-guard";
import { useCluster } from "@/hooks/cluster/use-cluster";
import { useEffect, useMemo, useState, type FC, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { useChainId } from "wagmi";
import { useAccount } from "@/hooks/account/use-account";
import { useActiveTransactionState } from "@/hooks/app/use-transaction-state";
import { useClusterPageParams } from "@/hooks/cluster/use-cluster-page-params";
import { sortNumbers } from "@/lib/utils/number";
import { getOperatorIds } from "@/lib/utils/operator";
import { useKeysharesSchemaValidation } from "@/hooks/keyshares/use-keyshares-schema-validation";
import { getOSName } from "@/lib/utils/os";
import { createFileSetter } from "@/lib/utils/valtio";
import { isFrom } from "@/lib/utils/router.ts";
import type { KeySharesItem } from "@ssv-labs/ssv-sdk/keys";
import type { ShareBinding, SharePayload } from "@/lib/registration/generate";
import { outcomeOpen } from "@/lib/registration/submit-session";
import { submissionScope } from "@/lib/registration/submit";
import { getSSVNetworkDetails } from "@/hooks/use-ssv-network-details";
import { getAccount } from "@wagmi/core";
import { config } from "@/wagmi/config";
import {
  clearImportSelection,
  selectedOperatorIdsFrom,
  type ImportBinding,
} from "@/lib/registration/selection";

const startingRoutes = ["online", "offline", "keyshares", "select-operators"];

export const [RegisterValidatorStateGuard, useRegisterValidatorContext] =
  createGuard(
    {
      started: false,

      clusterSize: 4 as ClusterSize,
      /** From an uploaded keyshares file or generated in the browser. */
      shares: [] as (KeySharesItem["payload"] | SharePayload)[],
      /**
       * What shares generated in the browser were made for: the registration
       * context, mode and nonce. Null for shares from an uploaded file.
       */
      sharesBinding: null as ShareBinding | null,
      /**
       * What shares from a keyshares file with proofs were selected for: the
       * file's digest, the registration context, the account nonce and each
       * validator's nonce. Null otherwise.
       */
      sharesImport: null as ImportBinding | null,

      selectedValidatorsCount: 0,
      depositAmount: 0n,
      fundingDays: 730,
      selectedInitialFundingPeriod: "year" as "year" | "half-year" | "custom",
      effectiveBalance: 0n,

      keystoresFile: createFileSetter(),
      keysharesFile: createFileSetter(),

      _selectedOperatorsIds: [] as number[],
      set selectedOperatorsIds(ids: number[]) {
        this._selectedOperatorsIds = ids;
      },
      get selectedOperatorsIds() {
        return sortNumbers(
          this._selectedOperatorsIds.slice(0, this.clusterSize),
        );
      },
      get hasSelectedOperators() {
        return this.selectedOperatorsIds.length > 0;
      },

      dkgCeremonyState: {
        validatorsAmount: 1,
        withdrawalAddress: "",
        selectedOs: getOSName(),
      },
    },
    {
      "/join/validator": (_, { resetState }) => {
        resetState();
      },
      "/join/validator/:clusterHash/distribution-method": (
        _,
        { resetState },
      ) => {
        resetState();
      },
      "/join/validator/:clusterHash/keyshares": (state) => {
        state.keysharesFile = createFileSetter();
        clearImportSelection(state);
      },
      "/join/validator/keyshares": (state) => {
        state.keysharesFile = createFileSetter();
        clearImportSelection(state);
      },
      "/join/validator/:nested/*": (state, { match }) => {
        if (state.started) return;

        const inCluster = match.params.nested?.startsWith("0x");
        const activeRoute = inCluster ? match.params["*"] : match.params.nested;

        if (inCluster && activeRoute === "distribution-method") return;
        // the outcome of a registration this page session saw included, for
        // the owner and network that sent it only
        if (
          activeRoute === "success" &&
          outcomeOpen(
            submissionScope(
              getSSVNetworkDetails()?.networkId,
              getAccount(config).address,
            ),
          )
        )
          return;

        if (!state.started && startingRoutes.includes(activeRoute ?? "")) {
          state.started = true;
          return;
        }

        return inCluster
          ? `/join/validator/${match.params.nested}/distribution-method`
          : `/join/validator`;
      },
      "*": () => {
        if (isFrom("/join/validator/success")) {
          return "/join/validator";
        }
      },
    },
  );

/**
 * The wizard's state is for one account on one network: the operators chosen,
 * the shares made or imported and the funding all belong to it. When the
 * wallet moves to another network or account, the wizard starts over rather
 * than carry any of it across.
 *
 * While a transaction is pending the page stays: the dashboard blocks
 * navigation then, and the page's own handlers are what close the
 * transaction modal. The wizard starts over once the transaction settles.
 */
const WizardWalletScope: FC<{ children: ReactNode }> = ({ children }) => {
  const { address } = useAccount();
  const chainId = useChainId();
  const navigate = useNavigate();
  const inCluster = Boolean(useClusterPageParams().clusterHash);
  const wallet = address ? `${chainId}|${address.toLowerCase()}` : null;
  const [seen, setSeen] = useState(wallet);
  const moved = wallet !== null && seen !== null && seen !== wallet;
  const pending = useActiveTransactionState().isPending;

  useEffect(() => {
    if (wallet === null) return;
    if (!moved) return setSeen(wallet);
    if (pending) return;
    // one tick later, so the navigation block of a transaction that has
    // just settled is gone
    const timer = setTimeout(() => {
      useRegisterValidatorContext.resetState();
      navigate(inCluster ? "/clusters" : "/join/validator", { replace: true });
      setSeen(wallet);
    }, 0);
    return () => clearTimeout(timer);
    // only the wallet's network or account, or a transaction settling,
    // decides this
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallet, pending]);

  // otherwise no page of the wizard renders with the new wallet and the old
  // state
  return moved && !pending ? null : <>{children}</>;
};

export const RegisterValidatorGuard: FC<{ children: ReactNode }> = ({
  children,
}) => (
  <RegisterValidatorStateGuard>
    <WizardWalletScope>{children}</WizardWalletScope>
  </RegisterValidatorStateGuard>
);

export const useSelectedOperatorIds = () => {
  const inCluster = Boolean(useClusterPageParams().clusterHash);
  const cluster = useCluster();

  const {
    hasSelectedOperators,
    selectedOperatorsIds,
    keysharesFile,
    sharesImport,
  } = useRegisterValidatorContext();

  const { data: shares } = useKeysharesSchemaValidation(
    keysharesFile.files?.at(0) || null,
  );

  return useMemo(() => {
    return selectedOperatorIdsFrom({
      inCluster,
      clusterOperatorIds: getOperatorIds(cluster.data?.operators ?? []),
      hasSelectedOperators,
      selectedOperatorsIds,
      sharesImport,
      legacyShares: shares,
    });
  }, [
    inCluster,
    cluster.data?.operators,
    hasSelectedOperators,
    selectedOperatorsIds,
    sharesImport,
    shares,
  ]);
};
