import { FormEvent, useState } from "react";
import { ArrowRight, Github, LineChart, LockKeyhole, Sparkles } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import previewImage from "@/assets/ai-hot-preview-tight.png";
import { useAuth } from "@/components/auth/AuthProvider";
import { LanguageToggle } from "@/components/ui/LanguageToggle";
import { useI18n } from "@/lib/i18n";
import { landingPrimaryAction } from "@/lib/landingState";

const FEATURES_ZH = ["AI 热点", "每日复盘", "个股研究", "可追溯对话"];
const FEATURES_EN = ["AI Trending", "Daily Review", "Stock Research", "Traceable AI Chat"];

const EN_PREVIEW_TOPICS = [
  { rank: 1, title: "OpenAI launches next-gen reasoning model with record benchmark scores", source: "OpenAI Blog", count: "22 src" },
  { rank: 2, title: "Anthropic completes machine-verified Lean proof in 11 days using Claude", source: "Anthropic Research", count: "14 src" },
  { rank: 3, title: "NVIDIA expands open-model ecosystem partnership for enterprise inference", source: "TechCrunch AI", count: "11 src" },
  { rank: 4, title: "OpenAI, NVIDIA, Microsoft & Notion announce cross-agent interoperability spec", source: "The Verge AI", count: "9 src" },
  { rank: 5, title: "Researchers benchmark SSD-offloaded KV cache boosting LLM throughput by 39%", source: "arXiv CS.AI", count: "7 src" },
];

const EN_PREVIEW_FEEDS = [
  {
    name: "TechCrunch AI",
    status: "Healthy · Updated 5m ago",
    items: [
      { title: "Enterprise AI adoption accelerates as inference costs drop 60% year-over-year", summary: "Cloud providers report surging API volume across financial research and developer workflows." },
      { title: "Semiconductor capex outlook rises amid hyperscaler data center buildout", summary: "Memory bandwidth and advanced packaging remain the primary supply bottlenecks through 2027." },
    ],
  },
  {
    name: "Synced / AI Research",
    status: "Healthy · Updated 12m ago",
    items: [
      { title: "Sparse MoE architectures achieve frontier coding quality at one-third the compute", summary: "New routing benchmarks highlight sharp efficiency gains on long-context repository tasks." },
    ],
  },
];

function EnglishWorkspacePreview() {
  return (
    <div className="grid grid-cols-[136px_minmax(0,1fr)] bg-[#070b14] text-left text-slate-200 select-none sm:grid-cols-[156px_minmax(0,1fr)]">
      <div className="border-r border-white/5 bg-[#0a0f1a] p-3">
        <div className="flex items-center gap-1.5 border-b border-white/5 pb-2.5">
          <LineChart className="h-4 w-4 text-primary" />
          <span className="text-xs font-extrabold tracking-tight">FT-<span className="text-primary">Research</span></span>
        </div>
        <p className="mt-1.5 text-[9px] text-slate-500">AI Research Desk · CN/US/HK</p>
        <div className="mt-3 space-y-1 text-[10px]">
          <p className="px-2 pt-1 text-[8px] font-semibold uppercase tracking-widest text-slate-500">AI</p>
          <div className="rounded-md bg-primary/15 px-2 py-1.5 font-medium text-primary">AI Trending</div>
          <div className="px-2 py-1 text-slate-400">AI Daily</div>
          <p className="px-2 pt-2 text-[8px] font-semibold uppercase tracking-widest text-slate-500">Finance</p>
          <div className="px-2 py-1 text-slate-400">Market Review</div>
          <div className="px-2 py-1 text-slate-400">Financial Daily</div>
          <div className="px-2 py-1 text-slate-400">Watchlist</div>
          <div className="px-2 py-1 text-slate-400">Bull vs Bear</div>
        </div>
      </div>

      <div className="min-w-0 p-4 sm:p-5">
        <div className="flex items-start justify-between gap-2">
          <div>
            <p className="text-sm font-bold text-white">AI Trending News</p>
            <p className="text-[10px] text-slate-400">Start with trending AI topics, then browse subscribed tech media</p>
          </div>
          <div className="hidden items-center gap-1.5 sm:flex">
            <span className="rounded-md bg-primary/15 px-2 py-1 text-[10px] font-medium text-primary">Ask AI</span>
            <span className="rounded-md border border-white/10 px-2 py-1 text-[10px] text-slate-300">Refresh</span>
          </div>
        </div>

        <div className="mt-3.5 rounded-xl border border-white/10 bg-white/[0.02] p-3">
          <div className="mb-2 flex items-center justify-between">
            <div>
              <p className="font-mono text-[8px] font-semibold uppercase tracking-[0.18em] text-primary">AI HOT / HOT TOPICS</p>
              <p className="text-xs font-semibold text-white">Hot Topics</p>
            </div>
            <span className="font-mono text-[10px] text-slate-400">Top 10</span>
          </div>
          <div className="divide-y divide-white/5">
            {EN_PREVIEW_TOPICS.map((topic) => (
              <div key={topic.rank} className="flex items-center gap-2 py-1.5 text-[11px]">
                <span className="w-4 shrink-0 text-center font-mono font-bold text-primary">{topic.rank}</span>
                <span className="min-w-0 flex-1 truncate font-medium text-slate-100">{topic.title}</span>
                <span className="hidden shrink-0 text-[9px] text-slate-500 sm:inline">{topic.source}</span>
                <span className="shrink-0 font-mono text-[9px] text-slate-500">{topic.count}</span>
              </div>
            ))}
          </div>
        </div>

        <div className="mt-3.5">
          <div className="mb-2 flex items-center justify-between">
            <div>
              <p className="font-mono text-[8px] font-semibold uppercase tracking-[0.18em] text-primary">MY AI SOURCES</p>
              <p className="text-xs font-semibold text-white">My AI Tech Feeds</p>
            </div>
            <span className="rounded-full bg-primary px-2.5 py-0.5 text-[10px] font-medium text-primary-foreground">+ Add RSS</span>
          </div>
          <div className="space-y-2">
            {EN_PREVIEW_FEEDS.map((feed) => (
              <div key={feed.name} className="rounded-xl border border-white/10 bg-white/[0.02] p-2.5">
                <div className="flex items-center justify-between text-[10px]">
                  <span className="font-semibold text-white">{feed.name}</span>
                  <span className="text-emerald-400">{feed.status}</span>
                </div>
                <div className="mt-1.5 space-y-1.5">
                  {feed.items.map((item) => (
                    <div key={item.title}>
                      <p className="truncate text-[11px] font-medium text-slate-200">{item.title}</p>
                      <p className="truncate text-[10px] text-slate-400">{item.summary}</p>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

export function LandingPage() {
  const { identity, ready, signIn, signInGuest } = useAuth();
  const { lang, isEn, t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const [adminOpen, setAdminOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState<"guest" | "owner" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const action = landingPrimaryAction(identity, lang);
  const features = isEn ? FEATURES_EN : FEATURES_ZH;

  const finishAuthentication = () => {
    if (location.pathname === "/") navigate("/ai/news");
  };
  const enterAsGuest = async () => {
    setBusy("guest"); setError(null);
    try { await signInGuest(); finishAuthentication(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : t("访客入口暂时不可用", "Guest access is temporarily unavailable")); }
    finally { setBusy(null); }
  };
  const submitAdmin = async (event: FormEvent) => {
    event.preventDefault();
    if (!password) return;
    setBusy("owner"); setError(null);
    try { await signIn(password); setPassword(""); finishAuthentication(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : t("管理员登录失败", "Admin sign-in failed")); }
    finally { setBusy(null); }
  };

  return (
    <div className="landing-shell min-h-screen overflow-hidden px-5 py-5 sm:px-8 lg:px-12">
      <header className="mx-auto flex max-w-[1440px] items-center justify-between gap-3">
        <Link to="/" className="flex items-center gap-2.5" aria-label={t("FT-Research 首页", "FT-Research Home")}>
          <span className="grid h-9 w-9 place-items-center rounded-xl border border-primary/30 bg-primary/10 text-primary shadow-glow"><LineChart className="h-5 w-5" /></span>
          <span className="text-base font-extrabold tracking-tight">FT-<span className="text-primary">Research</span></span>
        </Link>
        <div className="flex items-center gap-2.5 text-xs text-muted-foreground sm:gap-3">
          <LanguageToggle />
          <a href="https://vincentli-website.com/" target="_blank" rel="noreferrer" className="hidden transition-colors hover:text-foreground sm:inline">{t("作者主页", "Author")}</a>
          <a href="https://github.com/lizhuoheng273-debug/FT-Research" target="_blank" rel="noreferrer" aria-label="GitHub" className="rounded-lg border border-border/70 p-2 transition-colors hover:border-primary/50 hover:text-primary"><Github className="h-4 w-4" /></a>
        </div>
      </header>

      <main className="mx-auto grid min-h-[calc(100vh-84px)] max-w-[1440px] items-center gap-14 py-12 lg:grid-cols-[minmax(0,0.7fr)_minmax(560px,1.3fr)] lg:gap-8 lg:py-8">
        <section className="relative z-10 max-w-2xl">
          <p className="mb-5 flex items-center gap-2 font-mono text-[11px] font-semibold uppercase tracking-[0.24em] text-primary"><Sparkles className="h-3.5 w-3.5" />AI × MARKET RESEARCH</p>
          <h1 className="text-balance text-5xl font-black leading-[0.98] tracking-[-0.045em] sm:text-6xl lg:text-[4.5rem]">
            {isEn ? (
              <>Personal AI<br /><span className="text-primary text-glow">Research Desk</span></>
            ) : (
              <>个人 AI<br /><span className="text-primary text-glow">投研工作台</span></>
            )}
          </h1>
          <p className="mt-6 max-w-xl text-lg leading-relaxed text-muted-foreground sm:text-xl">
            {t("一个聚合 AI、金融资讯与数据的投研平台", "An integrated workspace for AI intelligence, financial news, and market data")}
          </p>
          <div className="mt-7 flex flex-wrap gap-2">
            {features.map((feature) => <span key={feature} className="rounded-full border border-border/70 bg-card/50 px-3 py-1.5 text-xs text-muted-foreground">{feature}</span>)}
          </div>

          <div className="mt-9 max-w-md">
            {!ready ? (
              <button disabled className="w-full rounded-xl bg-primary px-5 py-3.5 font-semibold text-primary-foreground opacity-60">{t("正在检查登录状态…", "Checking session…")}</button>
            ) : action.kind === "workspace" ? (
              <button onClick={() => navigate(action.to)} className="group flex w-full items-center justify-center gap-2 rounded-xl bg-primary px-5 py-3.5 font-semibold text-primary-foreground shadow-glow transition-transform hover:-translate-y-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background">
                {action.label}<ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-1" />
              </button>
            ) : (
              <>
                <button onClick={() => void enterAsGuest()} disabled={busy !== null} aria-busy={busy === "guest"} className="group flex w-full items-center justify-center gap-2 rounded-xl bg-primary px-5 py-3.5 font-semibold text-primary-foreground shadow-glow transition-transform hover:-translate-y-0.5 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background">
                  {busy === "guest" ? t("正在进入…", "Entering…") : action.label}<ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-1" />
                </button>
                <button type="button" onClick={() => { setAdminOpen((value) => !value); setError(null); }} aria-expanded={adminOpen} className="mt-3 flex w-full items-center justify-center gap-2 rounded-xl border border-border/80 px-5 py-3 text-sm text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
                  <LockKeyhole className="h-4 w-4" />{t("管理员登录", "Admin Sign In")}
                </button>
                {adminOpen && <form onSubmit={submitAdmin} className="mt-3 flex gap-2 rounded-xl border border-border/70 bg-card/70 p-2">
                  <label className="sr-only" htmlFor="landing-password">{t("管理员密码", "Admin password")}</label>
                  <input id="landing-password" autoFocus type="password" value={password} onChange={(event) => setPassword(event.target.value)} placeholder={t("输入管理员密码", "Enter admin password")} className="min-w-0 flex-1 rounded-lg border-0 px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-primary" />
                  <button disabled={!password || busy !== null} className="rounded-lg bg-muted px-4 py-2 text-sm font-medium transition-colors hover:bg-primary hover:text-primary-foreground disabled:opacity-50">{busy === "owner" ? t("登录中…", "Signing in…") : t("登录", "Sign In")}</button>
                </form>}
              </>
            )}
            {error && <p role="alert" className="mt-3 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>}
          </div>
          <p className="mt-5 font-mono text-[11px] tracking-[0.12em] text-muted-foreground/55">
            {t("不荐股 · 不预测 · 无倾向", "No Stock Picks · No Forecasts · Unbiased")}
          </p>
        </section>

        <section className="relative min-w-0" aria-label={t("AI 热点资讯界面预览", "AI Trending News Workspace Preview")}>
          <div className="absolute -inset-12 -z-10 rounded-full bg-primary/10 blur-3xl" />
          <div className="overflow-hidden rounded-2xl border border-border/70 bg-[#070b14] shadow-[0_32px_90px_rgba(0,0,0,0.55)]">
            <div className="flex h-10 items-center gap-2 border-b border-white/5 bg-white/[0.025] px-4">
              <span className="h-2.5 w-2.5 rounded-full bg-primary/80" /><span className="h-2.5 w-2.5 rounded-full bg-amber-400/50" /><span className="h-2.5 w-2.5 rounded-full bg-emerald-400/50" />
              <span className="ml-3 font-mono text-[10px] text-slate-500">
                {t("research.vincentli-website.com · AI 热点资讯", "research.vincentli-website.com · AI Trending News")}
              </span>
            </div>
            <div className="overflow-hidden bg-[#070b14]">
              {isEn ? (
                <EnglishWorkspacePreview />
              ) : (
                <img src={previewImage} alt="FT-Research AI 热点资讯工作台" className="block h-auto w-full" />
              )}
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}
