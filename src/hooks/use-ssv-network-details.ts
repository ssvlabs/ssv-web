import { useChainId } from "wagmi";
import { getAccount, getChainId } from "@wagmi/core";

import { networks, type Network } from "@/config/networks";
import { config } from "@/wagmi/config";
import { useAccount } from "@/hooks/account/use-account";

const defaultNetworkId = networks[0].networkId;

export const getSSVNetworkDetails = (chainId?: number): Network => {
  const _chainId = chainId ?? getChainId(config);
  const { isConnected } = getAccount(config);
  return networks.find(
    (network) =>
      network.networkId === (isConnected ? _chainId : defaultNetworkId),
  )!;
};

export const useSSVNetworkDetails = () => {
  const { isConnected } = useAccount();
  const chainId = useChainId();

  return networks.find(
    (network) =>
      network.networkId === (isConnected ? chainId : defaultNetworkId),
  )!;
};
