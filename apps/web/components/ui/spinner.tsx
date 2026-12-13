import { Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";

/** A small spinning ring for work in progress; it holds still for people who ask for reduced motion. Always pair it with words. */
export function Spinner({ className }: { className?: string }) {
  return <Loader2 data-spinner aria-hidden className={cn("size-3.5 shrink-0 motion-safe:animate-spin", className)} />;
}
