import type { ReactNode, RefObject } from "react";
import { motion, useIsPresent } from "motion/react";
import { spring } from "./tokens.js";

/** One page of the panel. A leaving page is inert and hidden from assistive tech while it fades. */
export function RouteSurface({
  children,
  reduced,
  depth,
  reveal,
}: {
  children: ReactNode;
  reduced: boolean;
  depth: number;
  reveal?: RefObject<HTMLDivElement | null>;
}) {
  const present = useIsPresent();
  return (
    <motion.div
      className="page-content"
      inert={!present}
      aria-hidden={!present}
      ref={reveal}
      style={{ zIndex: depth }}
      initial={{ y: reduced ? 0 : 14, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      exit={{
        opacity: 0,
        transition: { duration: reduced ? 0.12 : 0.1, ease: "easeIn" },
      }}
      transition={{
        y: spring(0.34, 0.9),
        opacity: { duration: 0.12, ease: "easeOut" },
      }}
    >
      {children}
    </motion.div>
  );
}
