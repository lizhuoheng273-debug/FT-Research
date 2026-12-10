import { useEffect, useState, useSyncExternalStore } from "react";
import { Link, Outlet, useLocation } from "react-router-dom";
import {
  Activity, Radar, Swords, Moon, Sun, ChevronsLeft, ChevronsRight, LineChart, Github, UserRound,
  Star, FileText, Newspaper, LogOut,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useDarkMode } from "@/hooks/useDarkMode";
import { storageGet, storageSet } from "@/lib/storage";
import { AuthGate } from "@/components/auth/AuthGate";
import { useAuth } from "@/components/auth/AuthProvider";
import { LanguageToggle } from "@/components/ui/LanguageToggle";
import { debateStore } from "@/lib/debateStore";
import { useI18n } from "@/lib/i18n";

// 具名导入：只把 version 打进产物，不会把整个 package.json 塞进 bundle
import { version as PKG_VERSION } from "../../../package.json";

// 版本号只从 package.json 读，不再各处写死（发 v0.3.0 时三处忘改停在 v0.2.2，#20）
const APP_VERSION = `v${PKG_VERSION}`;
const REPO_URL = "https://github.com/lizhuoheng273-debug/FT-Research";
// 作者联系方式
const WEBSITE_URL = "https://vincentli-website.com/";
const MAIL_URL = "mailto:1211798171@qq.com";

const NAV = [
  { to: "/ai/news", icon: Radar, label: "AI 热点资讯", labelEn: "AI Trending", section: "AI 板块", sectionEn: "AI" },
  { to: "/ai/daily", icon: FileText, label: "AI 日报", labelEn: "AI Daily" },
  { to: "/finance/review", icon: Activity, label: "每日复盘", labelEn: "Market Review", section: "金融板块", sectionEn: "Finance" },
  { to: "/finance/news", icon: Newspaper, label: "金融日报", labelEn: "Financial Daily" },
  { to: "/finance/watchlist", icon: Star, label: "自选股", labelEn: "Watchlist" },
  { to: "/finance/debate", icon: Swords, label: "多空辩论", labelEn: "Bull vs Bear" },
];

export function Layout() {
  const { pathname } = useLocation();
  const { identity, signOut } = useAuth();
  const { isEn, t } = useI18n();
  const debateRunning = useSyncExternalStore(
    debateStore.subscribe,
    () => debateStore.getSnapshot().running,
    () => false,
  );
  const stockAiWorkspace = /^\/finance\/stocks\/\d{6}\/ai$/.test(pathname);
  const reportPage = pathname === "/ai/daily" || pathname === "/finance/news";
  const { dark, toggle } = useDarkMode();
  const [sidebarPreference, setCollapsed] = useState(() => storageGet("vr-sidebar") === "collapsed");
  const [narrowScreen, setNarrowScreen] = useState(() => window.matchMedia("(max-width: 639px)").matches);
  const compactReport = narrowScreen;
  const collapsed = sidebarPreference || compactReport;
  useEffect(() => {
    storageSet("vr-sidebar", sidebarPreference ? "collapsed" : "expanded");
  }, [sidebarPreference]);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 639px)");
    const onChange = () => setNarrowScreen(query.matches || window.innerWidth <= 639);
    onChange();
    query.addEventListener("change", onChange);
    window.addEventListener("resize", onChange);
    return () => {
      query.removeEventListener("change", onChange);
      window.removeEventListener("resize", onChange);
    };
  }, []);

  if (!identity) return <AuthGate>{null}</AuthGate>;
  return (
    <div className="flex h-screen">
      {/* Sidebar */}
      <aside className={cn(
        "glass z-10 m-2 flex shrink-0 flex-col rounded-2xl transition-all duration-200",
        collapsed ? "w-14" : reportPage ? "w-[186px]" : "w-60",
      )}>
        {/* Brand */}
        <div className={cn("border-b border-border/50", collapsed ? "flex justify-center p-3" : "p-4")}>
          <Link to="/ai/news" className={cn("flex items-center", collapsed ? "justify-center" : "gap-2")}>
            <LineChart className="h-6 w-6 shrink-0 text-primary text-glow" />
            {!collapsed && (
              <span className="text-lg font-extrabold tracking-tight">
                FT-<span className="text-primary">Research</span>
              </span>
            )}
          </Link>
          {!collapsed && <p className="mt-1 text-[11px] text-muted-foreground">{t("个人 AI 投研系统 · A股/美股/港股", "AI Research Desk · CN / US / HK")}</p>}
        </div>

        {/* Nav */}
        <nav className={cn("flex-1 space-y-1 overflow-auto", collapsed ? "p-1.5" : "p-2.5")}>
          {NAV.map(({ to, icon: Icon, label, labelEn, section, sectionEn }, index) => {
            const active = pathname === to || pathname.startsWith(`${to}/`);
            const displayLabel = isEn ? labelEn : label;
            const displaySection = section ? (isEn ? sectionEn : section) : undefined;
            return (
              <div key={to}>
                {displaySection && !collapsed && <p className={cn("px-3 pb-1 text-[10px] font-semibold uppercase tracking-[0.18em] text-muted-foreground/50", index > 0 && "mt-4")}>{displaySection}</p>}
                <Link
                  to={to}
                  title={collapsed ? displayLabel : undefined}
                  className={cn(
                    "relative flex items-center rounded-lg text-sm transition-colors",
                    collapsed ? "justify-center p-2.5" : "gap-2.5 px-3 py-2.5",
                    active
                      ? "bg-primary/15 font-medium text-primary shadow-glow"
                      : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                  )}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  {!collapsed && <span className="flex-1 truncate">{displayLabel}</span>}
                  {to === "/finance/debate" && debateRunning && (
                    <span
                      title={t("多空辩论正在后台运行", "Debate running in background")}
                      className={cn(
                        "flex h-2 w-2 shrink-0",
                        collapsed && "absolute right-1.5 top-1.5",
                      )}
                    >
                      <span className="absolute inline-flex h-2 w-2 animate-ping rounded-full bg-primary opacity-75" />
                      <span className="relative inline-flex h-2 w-2 rounded-full bg-primary" />
                    </span>
                  )}
                </Link>
              </div>
            );
          })}
        </nav>

        {/* Footer */}
        <div className={cn("border-t border-border/50", collapsed ? "flex flex-col items-center gap-2 p-2" : "space-y-2 p-3")}>
          {collapsed ? (
            <>
              <LanguageToggle compact />
              <button onClick={toggle} className="rounded p-1.5 text-muted-foreground transition-colors hover:text-foreground" title={dark ? t("亮色", "Light") : t("暗色", "Dark")}>
                {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
              </button>
              <a href={WEBSITE_URL} target="_blank" rel="noreferrer" className="rounded p-1.5 text-muted-foreground transition-colors hover:text-foreground" title={t("个人网站 · vincentli-website", "Author Website · vincentli-website")}>
                <UserRound className="h-4 w-4" />
              </a>
              {!compactReport && <button onClick={() => setCollapsed(false)} className="rounded p-1.5 text-muted-foreground transition-colors hover:text-foreground" title={t("展开", "Expand")}>
                <ChevronsRight className="h-4 w-4" />
              </button>}
            </>
          ) : (
            <>
              <div className="flex items-center justify-between gap-2">
                <button onClick={toggle} className="flex items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground">
                  {dark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
                  {dark ? t("亮色", "Light") : t("暗色", "Dark")}
                </button>
                <div className="flex items-center gap-2">
                  <a href={WEBSITE_URL} target="_blank" rel="noreferrer" className="text-muted-foreground transition-colors hover:text-foreground" title={t("个人网站 · vincentli-website", "Author Website · vincentli-website")}>
                    <UserRound className="h-3.5 w-3.5" />
                  </a>
                  <a href={REPO_URL} target="_blank" rel="noreferrer" className="text-muted-foreground transition-colors hover:text-foreground" title="GitHub">
                    <Github className="h-3.5 w-3.5" />
                  </a>
                  <button onClick={() => setCollapsed(true)} className="rounded p-1 text-muted-foreground transition-colors hover:text-foreground" title={t("收起", "Collapse")}>
                    <ChevronsLeft className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
              <LanguageToggle className="w-full justify-between" />
              <div className="flex items-center gap-1.5 text-[11px] text-primary/80">
                <span className="text-muted-foreground/60">{t("联系作者", "Contact")}</span>
                <a href={WEBSITE_URL} target="_blank" rel="noreferrer" className="transition-colors hover:text-primary">{t("个人网站", "Website")}</a>
                <span className="text-muted-foreground/40">·</span>
                <a href={MAIL_URL} className="transition-colors hover:text-primary">Email</a>
              </div>
              <p className="text-[11px] leading-relaxed text-muted-foreground/60">
                {APP_VERSION} · {t("不荐股 · 不预测 · 无倾向", "No Picks · No Forecasts · Neutral")}
              </p>
              <button onClick={() => void signOut()} className="flex w-full items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground">
                <LogOut className="h-3.5 w-3.5" />{identity.kind === "guest" ? t("退出访客体验", "Exit Guest Mode") : t("退出管理员登录", "Sign Out")}
              </button>
            </>
          )}
        </div>
      </aside>

      {/* Main */}
      <main className="min-w-0 flex-1 overflow-auto">
        <div className={cn("mx-auto min-w-0", stockAiWorkspace ? "max-w-none px-3 py-3" : reportPage ? "max-w-none" : "max-w-6xl px-3.5 py-4 sm:px-6 sm:py-6")}>
          <Outlet />
        </div>
      </main>
    </div>
  );
}
