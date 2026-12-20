import { Text } from "@/components/ui/text";
import { useLocalStorage } from "react-use";
import { FaXmark } from "react-icons/fa6";
import type { FC } from "react";
import { Link } from "react-router-dom";

const STORAGE_KEY = "eth-fees-banner-dismissed";

export const EthFeesBanner: FC = () => {
  const [isDismissed, setIsDismissed] = useLocalStorage(STORAGE_KEY, false);

  if (isDismissed) {
    return null;
  }

  const handleDismiss = () => {
    setIsDismissed(true);
  };

  return (
    <div
      data-testid="eth-fees-banner"
      className="bg-orange-400 flex items-center justify-center px-5 py-4 relative w-full"
    >
      <div className="flex-1 flex items-center justify-center">
        <Text
          data-testid="eth-fees-banner-message"
          variant="body-2-medium"
          className="text-white text-center"
        >
          ETH fees are now active. A default ETH fee has been applied to your
          operators. You may update this fee at any time in your dashboard.{" "}
          <Link
            data-testid="eth-fees-banner-read-more-link"
            className={"text-[#7F35BA] underline"}
            target={"_blank"}
            to={"http://docs.ssv.network/operators/operator-onboarding/"}
          >
            Read more.
          </Link>
        </Text>
      </div>
      <button
        data-testid="eth-fees-banner-dismiss-btn"
        onClick={handleDismiss}
        className="absolute right-5 top-1/2 -translate-y-1/2 text-white hover:opacity-80 transition-opacity"
        aria-label="Dismiss banner"
      >
        <FaXmark className="size-6" />
      </button>
    </div>
  );
};

EthFeesBanner.displayName = "EthFeesBanner";
