import { useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Database,
  FileText,
  FlaskConical,
  History,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  type ApiResetWorkspaceResponse,
  useMetricsSummary,
  useResetWorkspace,
} from '../lib/api.ts';
import { Button } from './ui/button.tsx';
import { Card, CardContent, CardHeader, Skeleton } from './ui/primitives.tsx';

const COMPOSER_DRAFT_STORAGE_KEY = 'resilix_event_composer_draft_v1';
const COMPOSER_SYNC_EVENT = 'resilix-composer-draft-updated';
const STORY_MODE_STORAGE_KEY = 'resilix_simple_story_mode';

function hasSavedBrowserDraft(): boolean {
  try {
    return typeof window !== 'undefined' && Boolean(window.localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY));
  } catch {
    return false;
  }
}

export interface DataResetViewProps {
  onGoToCommandCenter: () => void;
  onGoToSimulator: () => void;
  onWorkspaceCleared?: () => void;
}

export function DataResetView({
  onGoToCommandCenter,
  onGoToSimulator,
  onWorkspaceCleared,
}: DataResetViewProps) {
  const metricsQuery = useMetricsSummary(5000);
  const resetMutation = useResetWorkspace();

  const [confirmed, setConfirmed] = useState(false);
  const [clearBrowserDrafts, setClearBrowserDrafts] = useState(true);
  const [draftExists, setDraftExists] = useState<boolean>(() => hasSavedBrowserDraft());
  const [lastResult, setLastResult] = useState<ApiResetWorkspaceResponse | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const metrics = metricsQuery.data;
  const totalEvents = metrics?.total_events ?? 0;
  const succeededCount = metrics?.status_counts.SUCCEEDED ?? 0;
  const dlqDepth = metrics?.dlq_depth ?? 0;
  const quarantinedCount = metrics?.quarantined_count ?? 0;
  const isWorkspaceClean = !metricsQuery.isLoading && totalEvents === 0 && dlqDepth === 0;

  const handleClearBrowserDraftOnly = () => {
    try {
      window.localStorage.removeItem(COMPOSER_DRAFT_STORAGE_KEY);
      window.dispatchEvent(
        new CustomEvent(COMPOSER_SYNC_EVENT, { detail: { senderId: 'data-reset', draft: null } })
      );
      setDraftExists(false);
      toast.success('Saved Event Simulator draft cleared');
    } catch {
      toast.error('Unable to access browser storage');
    }
  };

  const handleResetWorkspace = async () => {
    if (!confirmed) return;
    setErrorMessage(null);

    try {
      const result = await resetMutation.mutateAsync();
      setLastResult(result);
      setConfirmed(false);
      onWorkspaceCleared?.();

      if (clearBrowserDrafts) {
        try {
          window.localStorage.removeItem(COMPOSER_DRAFT_STORAGE_KEY);
          window.localStorage.removeItem(STORY_MODE_STORAGE_KEY);
          window.dispatchEvent(
            new CustomEvent(COMPOSER_SYNC_EVENT, { detail: { senderId: 'data-reset', draft: null } })
          );
          setDraftExists(false);
        } catch {
          // Ignore storage restrictions in sandboxed environments
        }
      }

      toast.success(
        `Workspace cleared: removed ${result.deleted.events} event(s), ${result.deleted.audit_logs} audit log(s), and ${result.deleted.dlq_records} DLQ item(s).`
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Failed to clear past workspace data.';
      setErrorMessage(msg);
      toast.error(msg);
    }
  };

  return (
    <div className="mx-auto max-w-4xl space-y-5">
      {/* Post-reset success confirmation banner */}
      {lastResult && (
        <Card className="border-emerald-500/40 bg-emerald-500/5 dark:border-emerald-500/35 dark:bg-emerald-500/10">
          <CardContent className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3">
              <div className="mt-0.5 rounded-md bg-emerald-500/15 p-2 text-emerald-600 dark:text-emerald-400">
                <CheckCircle2 className="h-5 w-5" aria-hidden="true" />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Workspace Cleared — Ready for a Fresh Start
                </h2>
                <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                  Removed{' '}
                  <span className="font-mono font-semibold">{lastResult.deleted.events}</span>{' '}
                  ingestion events,{' '}
                  <span className="font-mono font-semibold">{lastResult.deleted.audit_logs}</span>{' '}
                  audit logs, and{' '}
                  <span className="font-mono font-semibold">{lastResult.deleted.dlq_records}</span>{' '}
                  DLQ items. Duplicate-check caches and trace spans are reset.
                </p>
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <Button size="sm" onClick={onGoToCommandCenter}>
                <span>Go to Command Center</span>
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
              <Button variant="outline" size="sm" onClick={onGoToSimulator}>
                <FlaskConical className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Open Simulator</span>
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Current Stored Data Overview */}
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2.5">
            <div className="rounded-md bg-blue-500/10 p-1.5 text-blue-600 dark:bg-[#3B82F6]/15 dark:text-[#60A5FA]">
              <Database className="h-4 w-4" aria-hidden="true" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Current Stored Workspace Data
              </h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Live counts from PostgreSQL before clearing past records
              </p>
            </div>
          </div>

          <Button
            variant="outline"
            size="sm"
            onClick={() => void metricsQuery.refetch()}
            disabled={metricsQuery.isFetching}
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${metricsQuery.isFetching ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>Refresh Counts</span>
          </Button>
        </CardHeader>

        <CardContent className="space-y-4">
          {metricsQuery.isLoading ? (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {Array.from({ length: 4 }).map((_, idx) => (
                <Skeleton key={idx} className="h-20 w-full" />
              ))}
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="rounded-md border border-slate-200 bg-slate-50/70 p-3.5 dark:border-[#1E293B] dark:bg-[#060913]">
                <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  Total Past Events
                </div>
                <div
                  data-testid="reset-count-total"
                  className="mt-1 font-mono text-2xl font-bold tabular-nums text-slate-900 dark:text-slate-100"
                >
                  {totalEvents}
                </div>
              </div>

              <div className="rounded-md border border-slate-200 bg-slate-50/70 p-3.5 dark:border-[#1E293B] dark:bg-[#060913]">
                <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  Succeeded
                </div>
                <div
                  data-testid="reset-count-succeeded"
                  className="mt-1 font-mono text-2xl font-bold tabular-nums text-emerald-600 dark:text-emerald-400"
                >
                  {succeededCount}
                </div>
              </div>

              <div className="rounded-md border border-slate-200 bg-slate-50/70 p-3.5 dark:border-[#1E293B] dark:bg-[#060913]">
                <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  Active DLQ Items
                </div>
                <div
                  data-testid="reset-count-dlq"
                  className="mt-1 font-mono text-2xl font-bold tabular-nums text-amber-600 dark:text-amber-400"
                >
                  {dlqDepth}
                </div>
              </div>

              <div className="rounded-md border border-slate-200 bg-slate-50/70 p-3.5 dark:border-[#1E293B] dark:bg-[#060913]">
                <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  Quarantined
                </div>
                <div
                  data-testid="reset-count-quarantined"
                  className="mt-1 font-mono text-2xl font-bold tabular-nums text-rose-600 dark:text-rose-400"
                >
                  {quarantinedCount}
                </div>
              </div>
            </div>
          )}

          {isWorkspaceClean && (
            <div className="flex items-center gap-2 rounded-md border border-emerald-500/25 bg-emerald-500/5 px-3.5 py-2.5 text-xs text-emerald-700 dark:text-emerald-300">
              <Sparkles className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                Your database is already completely clean with zero past events or DLQ items.
              </span>
            </div>
          )}
        </CardContent>
      </Card>

      {/* What Will Be Cleared vs Preserved */}
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2.5">
            <div className="rounded-md bg-rose-500/10 p-1.5 text-rose-600 dark:text-rose-400">
              <Trash2 className="h-4 w-4" aria-hidden="true" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Clear All Past Data &amp; Start Fresh
              </h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Wipe historical runs, uploaded documents, and duplicate fingerprints in one clean transaction
              </p>
            </div>
          </div>
        </CardHeader>

        <CardContent className="space-y-5">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-md border border-slate-200 bg-slate-50/60 p-3.5 dark:border-[#1E293B] dark:bg-[#060913]">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-slate-100">
                <FileText className="h-3.5 w-3.5 text-rose-500" aria-hidden="true" />
                <span>What gets cleared</span>
              </div>
              <ul className="mt-2.5 space-y-1.5 text-xs text-slate-600 dark:text-slate-400">
                <li>• All past ingestion events, PDF/CSV/JSON uploads, and receipts</li>
                <li>• Immutable state-transition audit logs and retry timelines</li>
                <li>• Active and historical Dead-Letter Queue (DLQ) records</li>
                <li>• Duplicate-detection cache and in-memory trace spans (so re-uploading the same file works fresh)</li>
              </ul>
            </div>

            <div className="rounded-md border border-slate-200 bg-slate-50/60 p-3.5 dark:border-[#1E293B] dark:bg-[#060913]">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-slate-100">
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-500" aria-hidden="true" />
                <span>What stays safe</span>
              </div>
              <ul className="mt-2.5 space-y-1.5 text-xs text-slate-600 dark:text-slate-400">
                <li>• Database schema, tables, and indexes remain intact</li>
                <li>• User accounts and authentication settings are untouched</li>
                <li>• Light / Dark display theme preference is preserved</li>
                <li>• Sample templates and built-in self-healing rules stay ready</li>
              </ul>
            </div>
          </div>

          {/* Browser-local draft option */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-slate-200 bg-white px-4 py-3 dark:border-[#1E293B] dark:bg-[#060913]">
            <label className="flex cursor-pointer items-start gap-2.5 text-xs text-slate-700 dark:text-slate-300">
              <input
                type="checkbox"
                checked={clearBrowserDrafts}
                onChange={(e) => setClearBrowserDrafts(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-slate-300 text-[#3B82F6] focus:ring-[#3B82F6] dark:border-slate-700 dark:bg-[#0D1322]"
              />
              <span>
                <span className="font-medium text-slate-900 dark:text-slate-100">
                  Also reset saved Event Simulator custom draft in this browser
                </span>
                <span className="mt-0.5 block text-[11px] text-slate-500 dark:text-slate-400">
                  {draftExists
                    ? 'A custom payload draft is currently saved in local storage.'
                    : 'No custom draft is currently saved in this browser.'}
                </span>
              </span>
            </label>

            {draftExists && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={handleClearBrowserDraftOnly}
              >
                <History className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Clear Draft Only</span>
              </Button>
            )}
          </div>

          {errorMessage && (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-md border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{errorMessage}</span>
            </div>
          )}

          {/* Confirmation & Destructive Action */}
          <div className="rounded-md border border-rose-500/30 bg-rose-500/5 p-4 dark:border-rose-500/25 dark:bg-rose-500/[0.06]">
            <label className="flex cursor-pointer items-start gap-2.5 text-xs text-slate-800 dark:text-slate-200">
              <input
                type="checkbox"
                aria-label="Confirm permanent deletion of all past data"
                checked={confirmed}
                onChange={(e) => setConfirmed(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-rose-400 text-rose-600 focus:ring-rose-500 dark:border-rose-500/50 dark:bg-[#060913]"
              />
              <span>
                I understand this action permanently clears all past ingestion events, audit logs,
                DLQ records, and duplicate-check cache from this workspace.
              </span>
            </label>

            <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                Runs inside a single PostgreSQL transaction via{' '}
                <code className="font-mono text-slate-700 dark:text-slate-300">
                  POST /api/v1/admin/reset
                </code>
              </span>

              <Button
                type="button"
                variant="destructive"
                disabled={!confirmed || resetMutation.isPending}
                onClick={() => void handleResetWorkspace()}
              >
                {resetMutation.isPending ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    <span>Clearing Data...</span>
                  </>
                ) : (
                  <>
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Clear All Past Data</span>
                  </>
                )}
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
