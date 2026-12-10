import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

const TONES = {
  good: "bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200",
  bad: "bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200",
  waiting: "bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200",
} as const;

/**
 * A service's badge: "Running" or "Offline", or `label` with its own tone,
 * such as the Data Server's "Upgrading" and "Update required".
 */
export function StatusBadge({
  online,
  label,
}: {
  online: boolean | null;
  label?: { text: string; tone: keyof typeof TONES } | null;
}) {
  if (online === null && !label) {
    return (
      <span className="size-4 animate-spin rounded-full border-2 border-border border-t-foreground" />
    );
  }
  const shown = label ?? (online ? { text: "Running", tone: "good" as const } : null);
  return (
    <Badge variant="secondary" className={cn("text-xs", TONES[shown?.tone ?? "bad"])}>
      {shown?.text ?? "Offline"}
    </Badge>
  );
}
