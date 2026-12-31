import { networks } from "@/config/networks";
import { getSSVNetworkDetails } from "@/hooks/use-ssv-network-details";
import urlJoin from "url-join";

/**
 * The API URL of one network. A request made for a chain keeps that chain's
 * host and path even when the wallet moves to another network before the
 * request (or a retry of it) is sent. Without a known chain it is the active
 * network's, as `endpoint` gives.
 */
export const endpointFor = (
  chainId: number | undefined,
  ...paths: (string | number)[]
) => {
  const ssvNetwork =
    networks.find((network) => network.networkId === chainId) ??
    getSSVNetworkDetails();
  return urlJoin(
    ssvNetwork.api,
    ssvNetwork.apiVersion,
    ssvNetwork.apiNetwork,
    ...paths.map(String),
  );
};

export const endpoint = (...paths: (string | number)[]) =>
  endpointFor(undefined, ...paths);
