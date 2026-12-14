import { Component, useMemo, useState, type ErrorInfo, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  Activity,
  AlertOctagon,
  BookOpen,
  FlaskConical,
  Gauge,
  KeyRound,
  Menu,
  Moon,
  Play,
  Sun,
  Trash2,
  X,
} from 'lucide-react';
import { Toaster } from 'sonner';
import { CommandCenterView } from './components/CommandCenterView.tsx';
import { DataResetView } from './components/DataResetView.tsx';
import { DlqWorkbenchView } from './components/DlqWorkbenchView.tsx';
import { EventInspectorDrawer } from './components/EventInspectorDrawer.tsx';
import { EventSimulatorView } from './components/EventSimulatorView.tsx';
import { HowItWorksDrawer } from './components/HowItWorksDrawer.tsx';
import { ResilixBrandMark } from './components/ResilixLogo.tsx';
import { Button } from './components/ui/button.tsx';
import { Input } from './components/ui/primitives.tsx';
import { Sheet } from './components/ui/sheet.tsx';
import {
  setSessionApiKey,
  useMetricsSummary,
  useRateLimitStatus,
  useSessionApiKey,
  useSystemHealth,
} from './lib/api.ts';
import { ThemeProvider, useTheme } from './lib/theme.tsx';

export type NavSection = 'command-center' | 'simulator' | 'dlq' | 'reset';

interface ResilixShellProps {
  initialSection?: NavSection;
}

function ResilixShell({ initialSection = 'command-center' }: ResilixShellProps) {
  const { theme, toggleTheme } = useTheme();
  const [activeSection, setActiveSection] = useState<NavSection>(initialSection);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [simulatorDrawerOpen, setSimulatorDrawerOpen] = useState(false);
  const [howItWorksOpen, setHowItWorksOpen] = useState(false);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [apiKeyPopoverOpen, setApiKeyPopoverOpen] = useState(false);
  const [apiKeyDraft, setApiKeyDraft] = useState('');

  const metricsQuery = useMetricsSummary();
  const healthQuery = useSystemHealth();
  const rateLimit = useRateLimitStatus();
  const activeApiKey = useSessionApiKey();

  const dlqDepth = metricsQuery.data?.dlq_depth ?? 0;
  const pgHealthy = healthQuery.data?.dependencies.postgres.ok;
  const authEnforced = healthQuery.data?.security?.api_key_enforced ?? false;

  const navItems: ReadonlyArray<{
    id: NavSection;
    label: string;
    icon: typeof Activity;
    badge?: number;
  }> = [
    { id: 'command-center', label: 'Command Center', icon: Activity },
    { id: 'simulator', label: 'Event Simulator', icon: FlaskConical },
    { id: 'dlq', label: 'DLQ Workbench', icon: AlertOctagon, badge: dlqDepth },
    { id: 'reset', label: 'Clear Data', icon: Trash2 },
  ];

  const handleSelectNav = (id: NavSection) => {
    setActiveSection(id);
    setMobileNavOpen(false);
  };

  const sectionMeta = useMemo(() => {
    switch (activeSection) {
      case 'command-center':
        return {
          title: 'Command Center',
          subtitle: 'Self-healing ingestion telemetry, state-machine flow, and W3C distributed trace stream',
        };
      case 'simulator':
        return {
          title: 'Event Simulator & Fault Injection',
          subtitle: 'Dispatch valid, duplicate, schema-drifted, malicious, or failing events into /api/v1/events/ingest',
        };
      case 'dlq':
        return {
          title: 'Dead-Letter Queue Workbench',
          subtitle: 'Diagnose exhausted or quarantined events, patch payloads inline, and trigger pipeline replays',
        };
      case 'reset':
        return {
          title: 'Clear & Reset Data',
          subtitle: 'Wipe past ingestion events, audit logs, DLQ records, and duplicate cache to start completely clean',
        };
    }
  }, [activeSection]);

  return (
    <div className="flex min-h-screen bg-slate-50 text-slate-900 transition-colors dark:bg-[#060913] dark:text-slate-100">
      {/* Desktop Sidebar */}
      <aside className="hidden w-60 shrink-0 flex-col border-r border-slate-200 bg-white dark:border-[#1E293B] dark:bg-[#0D1322] lg:flex">
        <div className="flex h-14 items-center gap-2.5 border-b border-slate-200 px-5 dark:border-[#1E293B]">
          <ResilixBrandMark size={26} />
          <div className="min-w-0">
            <div className="truncate text-sm font-bold tracking-tight text-slate-900 dark:text-slate-100">
              RESILIX
            </div>
            <div className="truncate text-[10px] text-slate-500 dark:text-slate-400">
              Infrastructure That Recovers.
            </div>
          </div>
        </div>

        <nav className="flex-1 space-y-1 p-3" aria-label="Primary navigation">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleSelectNav(item.id)}
                className={`flex w-full items-center justify-between gap-2 rounded-md px-3 py-2 text-xs font-medium transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-blue-500/10 text-blue-600 dark:bg-[#3B82F6]/15 dark:text-[#60A5FA]'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800/60 dark:hover:text-slate-100'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{item.label}</span>
                </span>
                {typeof item.badge === 'number' && item.badge > 0 && (
                  <span className="rounded bg-rose-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-rose-600 dark:text-rose-400">
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="border-t border-slate-200 p-4 dark:border-[#1E293B]">
          <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
            <span>PostgreSQL Ledger</span>
            <span className="inline-flex items-center gap-1.5 font-mono">
              <span
                className={`h-2 w-2 rounded-full ${
                  pgHealthy === true
                    ? 'bg-emerald-500'
                    : pgHealthy === false
                      ? 'bg-rose-500'
                      : 'bg-slate-400'
                }`}
              />
              {pgHealthy === true
                ? `${healthQuery.data?.dependencies.postgres.latencyMs ?? 0}ms`
                : pgHealthy === false
                  ? 'Error'
                  : 'Sync'}
            </span>
          </div>
          <div className="mt-2.5 border-t border-slate-200/80 pt-2 text-[10px] leading-relaxed text-slate-400 dark:border-[#1E293B] dark:text-slate-500">
            <span className="font-semibold text-slate-600 dark:text-slate-300">RESILIX</span> · Self-Healing Data Ingestion
          </div>
        </div>
      </aside>

      {/* Mobile Sidebar Drawer */}
      {mobileNavOpen && (
        <div
          className="fixed inset-0 z-50 flex lg:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="Navigation menu"
        >
          <div
            onClick={() => setMobileNavOpen(false)}
            className="fixed inset-0 bg-slate-950/60 backdrop-blur-sm"
          />
          <div className="relative z-10 flex w-64 flex-col border-r border-slate-200 bg-white dark:border-[#1E293B] dark:bg-[#0D1322]">
            <div className="flex h-14 items-center justify-between border-b border-slate-200 px-4 dark:border-[#1E293B]">
              <div className="flex items-center gap-2.5">
                <ResilixBrandMark />
                <div className="min-w-0">
                  <div className="text-sm font-bold tracking-tight">RESILIX</div>
                  <div className="truncate text-[10px] text-slate-500 dark:text-slate-400">
                    Infrastructure That Recovers.
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setMobileNavOpen(false)}
                aria-label="Close navigation menu"
                className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <nav className="space-y-1 p-3">
              {navItems.map((item) => {
                const Icon = item.icon;
                const active = activeSection === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleSelectNav(item.id)}
                    className={`flex w-full items-center justify-between rounded-md px-3 py-2 text-xs font-medium ${
                      active
                        ? 'bg-blue-500/10 text-blue-600 dark:bg-[#3B82F6]/15 dark:text-[#60A5FA]'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    <span className="flex items-center gap-2.5">
                      <Icon className="h-4 w-4" aria-hidden="true" />
                      <span>{item.label}</span>
                    </span>
                    {typeof item.badge === 'number' && item.badge > 0 && (
                      <span className="font-mono text-[10px] font-semibold text-rose-500">
                        {item.badge}
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>
          </div>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-4 border-b border-slate-200 bg-white/80 px-4 backdrop-blur-md dark:border-[#1E293B] dark:bg-[#0D1322]/80 sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation menu"
              className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800 lg:hidden"
            >
              <Menu className="h-4 w-4" />
            </button>
            <div className="min-w-0">
              <h1 className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
                {sectionMeta.title}
              </h1>
              <p className="hidden truncate text-[11px] text-slate-500 dark:text-slate-400 sm:block">
                {sectionMeta.subtitle}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2.5">
            {/* Live Sliding-Window Rate Limit Indicator (from real HTTP response headers) */}
            {rateLimit && (
              <div
                aria-label="Sliding-window rate limit status"
                className={`hidden items-center gap-1.5 rounded-md border px-2.5 py-1 font-mono text-[11px] tabular-nums md:inline-flex ${
                  rateLimit.throttled
                    ? 'border-rose-500/40 bg-rose-500/10 text-rose-600 dark:text-rose-400'
                    : rateLimit.remaining <= Math.ceil(rateLimit.limit * 0.2)
                      ? 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                      : 'border-slate-200 dark:border-[#1E293B] bg-slate-50 dark:bg-[#060913] text-slate-600 dark:text-slate-300'
                }`}
                title="Live sliding-window quota from X-RateLimit-Remaining / X-RateLimit-Limit headers"
              >
                <Gauge className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  Quota {rateLimit.remaining}/{rateLimit.limit}
                  {rateLimit.throttled && rateLimit.retryAfterSeconds
                    ? ` · Retry ${rateLimit.retryAfterSeconds}s`
                    : ''}
                </span>
              </div>
            )}

            {/* Optional Session X-API-Key Header Setter when server auth is enforced */}
            {authEnforced && (
              <div className="relative">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setApiKeyDraft(activeApiKey);
                    setApiKeyPopoverOpen((prev) => !prev);
                  }}
                >
                  <KeyRound
                    className={`h-3.5 w-3.5 ${
                      activeApiKey ? 'text-emerald-500' : 'text-amber-500'
                    }`}
                    aria-hidden="true"
                  />
                  <span>{activeApiKey ? 'Key Set' : 'X-API-Key'}</span>
                </Button>
                {apiKeyPopoverOpen && (
                  <div className="absolute right-0 mt-2 w-72 rounded-md border border-slate-200 dark:border-[#1E293B] bg-white dark:bg-[#0D1322] p-3 shadow-xl">
                    <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                      Session X-API-Key (In-Memory Only)
                    </div>
                    <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                      Sent on ingestion and DLQ mutation requests. Cleared automatically on refresh.
                    </p>
                    <Input
                      type="password"
                      value={apiKeyDraft}
                      onChange={(e) => setApiKeyDraft(e.target.value)}
                      placeholder="Enter operator API key..."
                      className="mt-2 font-mono"
                    />
                    <div className="mt-2.5 flex justify-end gap-2">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setSessionApiKey('');
                          setApiKeyDraft('');
                          setApiKeyPopoverOpen(false);
                        }}
                      >
                        Clear
                      </Button>
                      <Button
                        size="sm"
                        onClick={() => {
                          setSessionApiKey(apiKeyDraft);
                          setApiKeyPopoverOpen(false);
                        }}
                      >
                        Apply
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            )}

            <Button
              variant="outline"
              size="sm"
              onClick={() => setHowItWorksOpen(true)}
            >
              <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">How It Works</span>
            </Button>

            {activeSection !== 'simulator' && (
              <Button size="sm" onClick={() => setSimulatorDrawerOpen(true)}>
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Simulate Event</span>
              </Button>
            )}

            <Button
              variant="outline"
              size="icon"
              onClick={toggleTheme}
              aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            >
              {theme === 'dark' ? (
                <Sun className="h-4 w-4 text-amber-400" aria-hidden="true" />
              ) : (
                <Moon className="h-4 w-4 text-slate-700" aria-hidden="true" />
              )}
            </Button>
          </div>
        </header>

        <main className="mx-auto w-full max-w-[1440px] flex-1 p-4 sm:p-6">
          {activeSection === 'command-center' && (
            <CommandCenterView
              onSelectEvent={(id) => setSelectedEventId(id)}
              onOpenSimulator={() => setSimulatorDrawerOpen(true)}
              onOpenDlq={() => setActiveSection('dlq')}
            />
          )}

          {activeSection === 'simulator' && (
            <EventSimulatorView onInspectEvent={(id) => setSelectedEventId(id)} />
          )}

          {activeSection === 'dlq' && (
            <DlqWorkbenchView
              onInspectEvent={(id) => setSelectedEventId(id)}
              onOpenSimulator={() => setSimulatorDrawerOpen(true)}
            />
          )}

          {activeSection === 'reset' && (
            <DataResetView
              onGoToCommandCenter={() => setActiveSection('command-center')}
              onGoToSimulator={() => setActiveSection('simulator')}
              onWorkspaceCleared={() => setSelectedEventId(null)}
            />
          )}
        </main>
      </div>

      {/* Quick-Launch Fault-Injection Slide-Over Drawer */}
      <Sheet
        open={simulatorDrawerOpen}
        onClose={() => setSimulatorDrawerOpen(false)}
        title="Event Simulator & Fault Injection"
        subtitle="POST /api/v1/events/ingest · Live PostgreSQL Persistence"
        widthClass="max-w-2xl"
      >
        <EventSimulatorView
          compact
          onInspectEvent={(id) => {
            setSimulatorDrawerOpen(false);
            setSelectedEventId(id);
          }}
        />
      </Sheet>

      {/* Event Audit Timeline, W3C Trace Waterfall & Diff Inspector Drawer */}
      <EventInspectorDrawer
        eventId={selectedEventId}
        onClose={() => setSelectedEventId(null)}
        onOpenDlq={() => {
          setSelectedEventId(null);
          setActiveSection('dlq');
        }}
      />

      {/* Interactive "How RESILIX Works" Guide Drawer */}
      <HowItWorksDrawer
        open={howItWorksOpen}
        onClose={() => setHowItWorksOpen(false)}
      />

      <Toaster theme={theme} richColors position="bottom-right" />
    </div>
  );
}

const defaultQueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 1500,
      retry: 1,
    },
  },
});

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class DashboardErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error.message || 'An unexpected rendering error occurred.',
    };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Error captured cleanly by boundary UI without white-screening the workspace
  }

  override render() {
    if (this.state.hasError) {
      return (
        <div className="flex min-h-screen items-center justify-center bg-slate-50 p-6 text-slate-900 dark:bg-[#060913] dark:text-slate-100">
          <div className="w-full max-w-md rounded-lg border border-slate-200 bg-white p-6 shadow-sm dark:border-[#1E293B] dark:bg-[#0D1322]">
            <h1 className="text-base font-semibold">RESILIX Recovery View</h1>
            <p className="mt-2 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
              {this.state.message}
            </p>
            <div className="mt-4 flex gap-2">
              <Button
                size="sm"
                onClick={() => this.setState({ hasError: false, message: '' })}
              >
                Try Again
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => window.location.reload()}
              >
                Reload Dashboard
              </Button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export interface ResilixDashboardProps {
  queryClient?: QueryClient;
  initialSection?: NavSection;
}

export function ResilixDashboard({
  queryClient = defaultQueryClient,
  initialSection = 'command-center',
}: ResilixDashboardProps) {
  return (
    <DashboardErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <ResilixShell initialSection={initialSection} />
        </ThemeProvider>
      </QueryClientProvider>
    </DashboardErrorBoundary>
  );
}

export default function App() {
  return <ResilixDashboard />;
}
