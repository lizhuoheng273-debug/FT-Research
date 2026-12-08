import { lazy, Suspense, type ComponentType } from "react";
import { createBrowserRouter, Navigate, useSearchParams } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { Layout } from "@/components/layout/Layout";
import { LandingPage } from "@/pages/LandingPage";

function lazyPage(
  loader: () => Promise<Record<string, unknown>>,
  exportName: string,
) {
  const Comp = lazy(async () => {
    const mod = await loader();
    return { default: mod[exportName] as ComponentType };
  });
  return function LazyRoute() {
    return (
      <Suspense
        fallback={
          <div className="flex min-h-[45vh] items-center justify-center text-muted-foreground">
            <Loader2 className="h-5 w-5 animate-spin" />
          </div>
        }
      >
        <Comp />
      </Suspense>
    );
  };
}

const DailyReview = lazyPage(() => import("@/pages/DailyReview"), "DailyReview");
const Intel = lazyPage(() => import("@/pages/Intel"), "Intel");
const Signals = lazyPage(() => import("@/pages/Signals"), "Signals");
const Sectors = lazyPage(() => import("@/pages/Sectors"), "Sectors");
const SectorDetail = lazyPage(() => import("@/pages/SectorDetail"), "SectorDetail");
const Debate = lazyPage(() => import("@/pages/Debate"), "Debate");
const Portfolio = lazyPage(() => import("@/pages/Portfolio"), "Portfolio");
const StockData = lazyPage(() => import("@/pages/StockData"), "StockData");
const Watchlist = lazyPage(() => import("@/pages/Watchlist"), "Watchlist");
const MyReports = lazyPage(() => import("@/pages/MyReports"), "MyReports");
const Notes = lazyPage(() => import("@/pages/Notes"), "Notes");
const Settings = lazyPage(() => import("@/pages/Settings"), "Settings");
const AINews = lazyPage(() => import("@/pages/AINews"), "AINews");
const AIDaily = lazyPage(() => import("@/pages/AIDaily"), "AIDaily");
const AIDailyItemDetail = lazyPage(() => import("@/pages/AIDailyItemDetail"), "AIDailyItemDetail");
const AINewsDetail = lazyPage(() => import("@/pages/AINewsDetail"), "AINewsDetail");
const StockDetail = lazyPage(() => import("@/pages/StockDetail"), "StockDetail");
const IndexDetail = lazyPage(() => import("@/pages/IndexDetail"), "IndexDetail");
const FinanceAiWorkspace = lazyPage(() => import("@/pages/FinanceAiWorkspace"), "FinanceAiWorkspace");
const AiConversationWorkspace = lazyPage(() => import("@/pages/AiConversationWorkspace"), "AiConversationWorkspace");
const FinancialNews = lazyPage(() => import("@/pages/FinancialNews"), "FinancialNews");
const FinancialNewsDetail = lazyPage(() => import("@/pages/FinancialNewsDetail"), "FinancialNewsDetail");
const FinancialEventDetail = lazyPage(() => import("@/pages/FinancialEventDetail"), "FinancialEventDetail");

function LegacyResearch() {
  const [params] = useSearchParams();
  const code = params.get("code");
  if (code && /^\d{6}$/.test(code)) return <Navigate to={`/finance/stocks/${code}`} replace />;
  return <StockData />;
}

function RetiredResearch() {
  const [params] = useSearchParams();
  return params.get("code") ? <LegacyResearch /> : <Navigate to="/finance/debate" replace />;
}

export const router = createBrowserRouter([
  { path: "/", element: <LandingPage /> },
  {
    element: <Layout />,
    children: [
      { path: "/ai/news", element: <AINews /> },
      { path: "/ai/news/story/:storyId", element: <AINewsDetail /> },
      { path: "/ai/news/:tab", element: <AINews /> },
      { path: "/ai/daily", element: <AIDaily /> },
      { path: "/ai/daily/item/:itemId", element: <AIDailyItemDetail /> },
      { path: "/ai/conversations", element: <AiConversationWorkspace /> },
      { path: "/finance/news", element: <FinancialNews /> },
      { path: "/finance/news/story/:eventId", element: <FinancialNewsDetail /> },
      { path: "/finance/news/event/:storyId", element: <FinancialEventDetail /> },
      { path: "/finance/news/:tab", element: <FinancialNews /> },
      { path: "/finance/review", element: <DailyReview /> },
      { path: "/finance/ai", element: <FinanceAiWorkspace /> },
      { path: "/finance/watchlist", element: <Watchlist /> },
      { path: "/finance/stocks/:code", element: <StockDetail /> },
      { path: "/finance/stocks/:code/ai", element: <FinanceAiWorkspace /> },
      { path: "/finance/indices/:code", element: <IndexDetail /> },
      { path: "/finance/research", element: <RetiredResearch /> },
      { path: "/finance/debate", element: <Debate /> },
      // Legacy deep links remain available for existing bookmarks.
      { path: "/daily-review", element: <DailyReview /> },
      { path: "/intel", element: <Intel /> },
      { path: "/intel/:tab", element: <Intel /> },
      { path: "/signals", element: <Signals /> },
      { path: "/signals/:tab", element: <Signals /> },
      { path: "/sectors", element: <Sectors /> },
      { path: "/sectors/:key", element: <SectorDetail /> },
      { path: "/portfolio", element: <Portfolio /> },
      { path: "/stock-data", element: <LegacyResearch /> },
      { path: "/debate", element: <Navigate to="/finance/debate" replace /> },
      { path: "/watchlist", element: <Watchlist /> },
      { path: "/my-reports", element: <MyReports /> },
      { path: "/notes", element: <Notes /> },
      { path: "/settings", element: <Settings /> },
    ],
  },
]);
