import { LoaderCircleIcon, type LucideProps } from "lucide-react";

// Work in progress. brt-spin turns it, and stops under prefers-reduced-motion.
export const SpinnerIcon = ({ size = 16, className, ...rest }: LucideProps) => <LoaderCircleIcon size={size} className={`brt-spin ${className ?? ""}`} {...rest} />;
