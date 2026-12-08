import { Globe } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { cn } from "@/lib/utils";

interface LanguageToggleProps {
  compact?: boolean;
  className?: string;
}

export function LanguageToggle({ compact = false, className }: LanguageToggleProps) {
  const { lang, setLang, toggleLang, t } = useI18n();

  if (compact) {
    return (
      <button
        type="button"
        onClick={toggleLang}
        aria-label={t("切换为英文", "Switch to Chinese")}
        title={t("切换为 English", "Switch to 中文")}
        className={cn(
          "rounded p-1.5 font-mono text-[11px] font-semibold text-muted-foreground transition-colors hover:text-foreground",
          className,
        )}
      >
        {lang === "en" ? "中" : "EN"}
      </button>
    );
  }

  return (
    <div
      role="group"
      aria-label={t("选择界面语言", "Select interface language")}
      className={cn(
        "inline-flex items-center rounded-lg border border-border/70 bg-card/70 p-0.5 text-xs",
        className,
      )}
    >
      <Globe className="ml-1.5 mr-1 h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
      <button
        type="button"
        onClick={() => setLang("zh")}
        aria-pressed={lang === "zh"}
        className={cn(
          "rounded-md px-2 py-1 font-medium transition-colors",
          lang === "zh"
            ? "bg-primary/15 text-primary"
            : "text-muted-foreground hover:text-foreground",
        )}
      >
        中文
      </button>
      <button
        type="button"
        onClick={() => setLang("en")}
        aria-pressed={lang === "en"}
        className={cn(
          "rounded-md px-2 py-1 font-medium transition-colors",
          lang === "en"
            ? "bg-primary/15 text-primary"
            : "text-muted-foreground hover:text-foreground",
        )}
      >
        EN
      </button>
    </div>
  );
}
