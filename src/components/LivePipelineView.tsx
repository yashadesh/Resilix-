import { useRef, useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  FileCode2,
  FileText,
  Layers,
  Loader2,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import { truncateHash } from '../engine/hash';
import { SAMPLE_SCENARIOS, type SampleScenario } from '../engine/scenarios';
import {
  formatBytes,
  formatCostUsd,
  formatCurrency,
  formatTimeShort,
  STATUS_META,
} from '../engine/statusMeta';
import { ValidatorEngine } from '../engine/validator';
import type { IngestionJob, JobStatus } from '../types/ingestion';

interface LivePipelineViewProps {
  jobs: IngestionJob[];
  selectedJobId: string | null;
  onSelectJob: (jobId: string) => void;
  onRunScenario: (scenario: SampleScenario) => void;
  onRunAllScenarios: () => void;
  onIngestLiveFile: (file: File) => void;
  onIngestRawText: (fileName: string, rawText: string) => void;
  onOpenDlqJob: (jobId: string) => void;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
}

type QueueFilter = 'ALL' | 'ACTIVE' | 'VERIFIED' | 'DLQ' | 'QUARANTINED';
type InspectorTab = 'trace' | 'ledger' | 'source';

const PIPELINE_STAGES: ReadonlyArray<{
  key: JobStatus;
  label: string;
}> = [
  { key: 'QUEUED', label: 'Queued' },
  { key: 'SANITIZING', label: 'Sanitizing' },
  { key: 'EXTRACTING_TIER1', label: 'Tier-1 Extract' },
  { key: 'VERIFYING', label: 'Verifying' },
  { key: 'HEALING_RETRY_1', label: 'Heal Retry 1' },
  { key: 'HEALING_RETRY_2', label: 'Heal Retry 2' },
];

function StatusIcon({ status, className = 'h-3.5 w-3.5' }: { status: JobStatus; className?: string }) {
  if (status === 'VERIFIED') return <CheckCircle2 className={`${className} text-[#10B981]`} aria-hidden="true" />;
  if (status === 'DEAD_LETTER_QUEUE') return <AlertOctagon className={`${className} text-[#F43F5E]`} aria-hidden="true" />;
  if (status === 'QUARANTINED') return <ShieldAlert className={`${className} text-[#F43F5E]`} aria-hidden="true" />;
  if (status === 'HEALING_RETRY_1' || status === 'HEALING_RETRY_2') {
    return <RefreshCw className={`${className} text-[#F59E0B] animate-spin`} aria-hidden="true" />;
  }
  return <Loader2 className={`${className} text-[#38BDF8] animate-spin`} aria-hidden="true" />;
}

export function LivePipelineView({
  jobs,
  selectedJobId,
  onSelectJob,
  onRunScenario,
  onRunAllScenarios,
  onIngestLiveFile,
  onIngestRawText,
  onOpenDlqJob,
  fileInputRef,
}: LivePipelineViewProps) {
  const [isDragOver, setIsDragOver] = useState(false);
  const [showPasteBox, setShowPasteBox] = useState(false);
  const [pasteFileName, setPasteFileName] = useState('CustomInvoice_2026.txt');
  const [pasteText, setPasteText] = useState('');
  const [queueFilter, setQueueFilter] = useState<QueueFilter>('ALL');
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('trace');
  const [selectedAttemptIdx, setSelectedAttemptIdx] = useState<number | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const lastJobIdRef = useRef<string | null>(null);

  const selectedJob = jobs.find((j) => j.id === selectedJobId) ?? jobs[0] ?? null;

  if (selectedJob && lastJobIdRef.current !== selectedJob.id) {
    lastJobIdRef.current = selectedJob.id;
    if (selectedAttemptIdx !== null) {
      setSelectedAttemptIdx(null);
    }
  }

  const filteredJobs = jobs.filter((job) => {
    if (queueFilter === 'ALL') return true;
    if (queueFilter === 'ACTIVE') return STATUS_META[job.status].isActive;
    if (queueFilter === 'VERIFIED') return job.status === 'VERIFIED';
    if (queueFilter === 'DLQ') return job.status === 'DEAD_LETTER_QUEUE';
    if (queueFilter === 'QUARANTINED') return job.status === 'QUARANTINED';
    return true;
  });

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragOver(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      onIngestLiveFile(file);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      onIngestLiveFile(file);
      e.target.value = '';
    }
  };

  const handlePasteSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!pasteText.trim()) return;
    onIngestRawText(pasteFileName.trim() || 'PastedDocument.txt', pasteText);
    setPasteText('');
    setShowPasteBox(false);
  };

  const copyToClipboard = (key: string, value: string) => {
    navigator.clipboard?.writeText(value);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1500);
  };

  const visitedStatuses = new Set<JobStatus>(
    selectedJob ? selectedJob.auditLog.map((e) => e.toStatus) : []
  );

  const activeAttempt =
    selectedJob && selectedJob.attempts.length > 0
      ? selectedJob.attempts[
          selectedAttemptIdx !== null && selectedAttemptIdx < selectedJob.attempts.length
            ? selectedAttemptIdx
            : selectedJob.attempts.length - 1
        ]
      : null;

  const displayedDoc = activeAttempt?.document ?? selectedJob?.extractedDocument ?? null;
  const displayedValidation = activeAttempt?.validation ?? selectedJob?.validationResult ?? null;
  const checkSummaries = ValidatorEngine.summarizeChecks(displayedValidation);

  const terminalStatus: JobStatus | null =
    selectedJob &&
    (selectedJob.status === 'VERIFIED' ||
      selectedJob.status === 'DEAD_LETTER_QUEUE' ||
      selectedJob.status === 'QUARANTINED')
      ? selectedJob.status
      : null;

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 lg:items-start">
      {/* LEFT COLUMN: Dropzone, Sample Scenarios, Active Worker Queue */}
      <div className="space-y-6 lg:col-span-5">
        {/* Ingestion Dropzone */}
        <section className="rounded-lg border border-[#1E293B] bg-[#0B1120] p-5">
          <div className="mb-3 flex items-center justify-between gap-4">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">Document Ingestion</h2>
              <p className="mt-0.5 text-xs text-slate-400">
                Upload PDF, image, or text ledger for live Gemini Tier-1/Tier-2 pipeline execution
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowPasteBox((v) => !v)}
              className="text-xs font-medium text-[#38BDF8] hover:text-sky-300 transition-colors whitespace-nowrap shrink-0"
            >
              {showPasteBox ? 'Upload File' : 'Paste Text'}
            </button>
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept=".txt,.csv,.json,.pdf,.png,.jpg,.jpeg,.webp"
            onChange={handleFileChange}
            className="hidden"
          />

          {!showPasteBox ? (
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragOver(true);
              }}
              onDragLeave={() => setIsDragOver(false)}
              onDrop={handleDrop}
              onClick={() => fileInputRef.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              className={`flex flex-col items-center justify-center rounded-md border border-dashed px-4 py-6 text-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8] ${
                isDragOver
                  ? 'border-[#38BDF8] bg-[#38BDF8]/10'
                  : 'border-[#1E293B] bg-[#050816]/60 hover:border-slate-600'
              }`}
            >
              <Upload className="mb-2 h-5 w-5 text-[#38BDF8]" aria-hidden="true" />
              <p className="text-sm font-medium text-slate-200">
                Drop invoice, receipt, or financial statement
              </p>
              <p className="mt-1 text-xs text-slate-400">
                PDF, PNG, JPG, TXT · SHA-256 hashed before extraction
              </p>
            </div>
          ) : (
            <form onSubmit={handlePasteSubmit} className="space-y-3">
              <input
                type="text"
                value={pasteFileName}
                onChange={(e) => setPasteFileName(e.target.value)}
                placeholder="Document filename"
                className="w-full rounded-md border border-[#1E293B] bg-[#050816] px-3 py-2 font-mono text-xs text-slate-200 placeholder:text-slate-500 focus:border-[#38BDF8] focus:outline-none"
              />
              <textarea
                rows={4}
                value={pasteText}
                onChange={(e) => setPasteText(e.target.value)}
                placeholder="Paste raw invoice or receipt text here to test live Gemini extraction, deterministic validation, or prompt-injection quarantine..."
                className="w-full rounded-md border border-[#1E293B] bg-[#050816] p-3 font-mono text-xs text-slate-200 placeholder:text-slate-500 focus:border-[#38BDF8] focus:outline-none"
              />
              <div className="flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setShowPasteBox(false)}
                  className="px-3 py-1.5 text-xs font-medium text-slate-400 hover:text-slate-200"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!pasteText.trim()}
                  className="inline-flex items-center gap-1.5 rounded-md bg-[#38BDF8] px-3.5 py-1.5 text-xs font-semibold text-[#050816] transition-opacity hover:opacity-90 disabled:opacity-40"
                >
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Run Live Pipeline</span>
                </button>
              </div>
            </form>
          )}
        </section>

        {/* 1-Click Sample Scenarios */}
        <section className="rounded-lg border border-[#1E293B] bg-[#0B1120]">
          <div className="flex items-center justify-between gap-4 border-b border-[#1E293B] px-5 py-3.5">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">1-Click Sample Scenarios</h2>
              <p className="mt-0.5 text-xs text-slate-400">
                Reproducible test cases exercising every state-machine path
              </p>
            </div>
            <button
              type="button"
              onClick={onRunAllScenarios}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-[#38BDF8] hover:text-sky-300 transition-colors whitespace-nowrap shrink-0"
            >
              <Play className="h-3 w-3" aria-hidden="true" />
              <span>Run All</span>
            </button>
          </div>

          <div className="divide-y divide-[#1E293B]">
            {SAMPLE_SCENARIOS.map((scenario) => {
              const accentClass =
                scenario.expectedOutcome === 'VERIFIED' || scenario.expectedOutcome === 'DUPLICATE'
                  ? 'text-[#10B981]'
                  : scenario.expectedOutcome === 'HEALED_R1' || scenario.expectedOutcome === 'HEALED_R2'
                  ? 'text-[#F59E0B]'
                  : 'text-[#F43F5E]';

              return (
                <button
                  key={scenario.id}
                  type="button"
                  onClick={() => onRunScenario(scenario)}
                  className="group flex w-full items-center justify-between gap-4 px-5 py-3 text-left transition-colors hover:bg-slate-800/35 focus-visible:outline-none focus-visible:bg-slate-800/50"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium text-slate-200 group-hover:text-white">
                        {scenario.title}
                      </span>
                    </div>
                    <p className="mt-0.5 truncate text-xs text-slate-400">
                      <span className={`font-mono font-medium ${accentClass}`}>
                        {scenario.shortLabel}
                      </span>
                      <span className="mx-1.5 text-slate-600" aria-hidden="true">
                        ·
                      </span>
                      <span>{scenario.outcomeSummary}</span>
                    </p>
                  </div>
                  <ArrowRight
                    className="h-4 w-4 shrink-0 text-slate-500 transition-transform group-hover:translate-x-0.5 group-hover:text-[#38BDF8]"
                    aria-hidden="true"
                  />
                </button>
              );
            })}
          </div>
        </section>

        {/* Active Worker Queue */}
        <section className="rounded-lg border border-[#1E293B] bg-[#0B1120]">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#1E293B] px-5 py-3.5">
            <h2 className="text-sm font-semibold text-slate-100">
              Worker Queue{' '}
              <span className="font-mono text-xs font-normal tabular-nums text-slate-400">
                ({filteredJobs.length})
              </span>
            </h2>
            <div className="flex items-center gap-1 rounded-md bg-[#050816] p-0.5 border border-[#1E293B]">
              {(
                [
                  { id: 'ALL', label: 'All' },
                  { id: 'ACTIVE', label: 'Active' },
                  { id: 'VERIFIED', label: 'Verified' },
                  { id: 'DLQ', label: 'DLQ' },
                  { id: 'QUARANTINED', label: 'Quarantined' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setQueueFilter(tab.id)}
                  className={`rounded px-2 py-1 text-[11px] font-medium transition-colors whitespace-nowrap shrink-0 ${
                    queueFilter === tab.id
                      ? 'bg-[#1E293B] text-slate-100'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          {filteredJobs.length === 0 ? (
            <div className="px-5 py-10 text-center">
              <p className="text-sm text-slate-400">No jobs match the selected filter.</p>
              <button
                type="button"
                onClick={() => setQueueFilter('ALL')}
                className="mt-2 text-xs font-medium text-[#38BDF8] hover:underline"
              >
                Show all jobs
              </button>
            </div>
          ) : (
            <div className="max-h-[420px] divide-y divide-[#1E293B] overflow-y-auto">
              {filteredJobs.map((job) => {
                const isSelected = selectedJob?.id === job.id;
                const meta = STATUS_META[job.status];
                return (
                  <button
                    key={job.id}
                    type="button"
                    onClick={() => onSelectJob(job.id)}
                    className={`flex w-full items-center justify-between gap-3 px-5 py-3 text-left transition-colors ${
                      isSelected
                        ? 'bg-[#38BDF8]/10'
                        : 'hover:bg-slate-800/35'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <StatusIcon status={job.status} />
                        <span className="truncate text-sm font-medium text-slate-100">
                          {job.fileName}
                        </span>
                      </div>
                      <div className="mt-1 flex items-center gap-2 font-mono text-[11px] tabular-nums text-slate-400">
                        <span>{job.id}</span>
                        <span aria-hidden="true">·</span>
                        <span className={meta.textClass}>{meta.label}</span>
                        {job.isDuplicateHit && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="text-[#38BDF8]">SHA-256 HIT</span>
                          </>
                        )}
                      </div>
                    </div>
                    <div className="text-right font-mono text-xs tabular-nums shrink-0">
                      <div className="text-slate-200">{job.totalLatencyMs} ms</div>
                      <div className="text-[11px] text-slate-400">
                        {formatCostUsd(job.totalCostUsd)}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {/* RIGHT COLUMN: Live Execution Trace & Document Inspector */}
      <div className="space-y-6 lg:col-span-7">
        {!selectedJob ? (
          <div className="flex min-h-[540px] flex-col items-center justify-center rounded-lg border border-[#1E293B] bg-[#0B1120] p-10 text-center">
            <Layers className="mb-3 h-8 w-8 text-slate-500" aria-hidden="true" />
            <h2 className="text-base font-semibold text-slate-200">No Ingestion Job Selected</h2>
            <p className="mt-1 max-w-md text-sm text-slate-400">
              Drop a document or trigger a 1-click sample scenario on the left to observe live neuro-symbolic extraction, deterministic validation, and self-healing retries.
            </p>
          </div>
        ) : (
          <>
            {/* Job Overview & Live State Machine Bar */}
            <section className="rounded-lg border border-[#1E293B] bg-[#0B1120]">
              <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#1E293B] px-6 py-4">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <StatusIcon status={selectedJob.status} className="h-4 w-4" />
                    <h2 className="truncate text-base font-semibold text-slate-100">
                      {selectedJob.fileName}
                    </h2>
                    <span
                      className={`font-mono text-xs font-semibold ${STATUS_META[selectedJob.status].textClass}`}
                    >
                      {STATUS_META[selectedJob.status].label}
                    </span>
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-2 font-mono text-xs tabular-nums text-slate-400">
                    <span>{selectedJob.id}</span>
                    <span aria-hidden="true">·</span>
                    <span>{formatBytes(selectedJob.fileSizeBytes)}</span>
                    <span aria-hidden="true">·</span>
                    <button
                      type="button"
                      onClick={() => copyToClipboard('sha', selectedJob.sha256Hash)}
                      className="inline-flex items-center gap-1 hover:text-slate-200 transition-colors"
                      title="Copy full SHA-256 hash"
                    >
                      <span>SHA-256: {truncateHash(selectedJob.sha256Hash, 10, 6)}</span>
                      {copiedKey === 'sha' ? (
                        <Check className="h-3 w-3 text-[#10B981]" />
                      ) : (
                        <Copy className="h-3 w-3 text-slate-500" />
                      )}
                    </button>
                  </div>
                </div>

                <div className="flex items-center gap-5 shrink-0">
                  <div className="text-right font-mono tabular-nums">
                    <div className="text-[11px] text-slate-400">Latency</div>
                    <div className="text-sm font-semibold text-slate-100">
                      {selectedJob.totalLatencyMs} ms
                    </div>
                  </div>
                  <div className="text-right font-mono tabular-nums">
                    <div className="text-[11px] text-slate-400">Cost</div>
                    <div className="text-sm font-semibold text-[#10B981]">
                      {formatCostUsd(selectedJob.totalCostUsd)}
                    </div>
                  </div>
                  {selectedJob.status === 'DEAD_LETTER_QUEUE' && (
                    <button
                      type="button"
                      onClick={() => onOpenDlqJob(selectedJob.id)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-[#F43F5E]/50 bg-[#F43F5E]/10 px-3 py-1.5 text-xs font-semibold text-[#F43F5E] transition-colors hover:bg-[#F43F5E]/20 whitespace-nowrap shrink-0"
                    >
                      <span>Review in DLQ</span>
                      <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>

              {/* Live State-Machine Execution Pipeline */}
              <div className="border-b border-[#1E293B] px-6 py-4">
                <div className="mb-2.5 flex items-center justify-between text-xs text-slate-400">
                  <span className="font-medium text-slate-300">State-Machine Execution Trace</span>
                  <span className="font-mono tabular-nums">
                    Retries: {selectedJob.retryCount}/2 · Mode:{' '}
                    {selectedJob.sourceMode === 'LIVE_GEMINI' ? 'Live Gemini API' : 'Verification Scenario'}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-7">
                  {PIPELINE_STAGES.map((stage) => {
                    const isCurrent = selectedJob.status === stage.key;
                    const wasVisited = visitedStatuses.has(stage.key);
                    const isHealingStage =
                      stage.key === 'HEALING_RETRY_1' || stage.key === 'HEALING_RETRY_2';

                    let stateColor = 'border-[#1E293B] bg-[#050816] text-slate-500';
                    if (isCurrent) {
                      stateColor = isHealingStage
                        ? 'border-[#F59E0B] bg-[#F59E0B]/15 text-[#F59E0B]'
                        : 'border-[#38BDF8] bg-[#38BDF8]/15 text-[#38BDF8]';
                    } else if (wasVisited) {
                      stateColor = isHealingStage
                        ? 'border-[#F59E0B]/40 bg-[#F59E0B]/5 text-[#F59E0B]'
                        : 'border-[#10B981]/40 bg-[#10B981]/5 text-slate-200';
                    }

                    return (
                      <div
                        key={stage.key}
                        className={`flex flex-col justify-between rounded-md border px-2.5 py-2 transition-colors ${stateColor}`}
                      >
                        <span className="font-mono text-[10px] opacity-80 truncate">
                          {stage.key}
                        </span>
                        <span className="mt-1 text-xs font-semibold truncate">{stage.label}</span>
                      </div>
                    );
                  })}

                  {/* Terminal Node */}
                  <div
                    className={`flex flex-col justify-between rounded-md border px-2.5 py-2 ${
                      terminalStatus === 'VERIFIED'
                        ? 'border-[#10B981] bg-[#10B981]/15 text-[#10B981]'
                        : terminalStatus === 'DEAD_LETTER_QUEUE' || terminalStatus === 'QUARANTINED'
                        ? 'border-[#F43F5E] bg-[#F43F5E]/15 text-[#F43F5E]'
                        : 'border-[#1E293B] bg-[#050816] text-slate-500'
                    }`}
                  >
                    <span className="font-mono text-[10px] opacity-80 truncate">
                      {terminalStatus ?? 'OUTCOME'}
                    </span>
                    <span className="mt-1 text-xs font-semibold truncate">
                      {terminalStatus === 'VERIFIED'
                        ? 'Verified'
                        : terminalStatus === 'DEAD_LETTER_QUEUE'
                        ? 'DLQ'
                        : terminalStatus === 'QUARANTINED'
                        ? 'Quarantined'
                        : 'Pending'}
                    </span>
                  </div>
                </div>
              </div>

              {/* Security Quarantine Alert Banner (if QUARANTINED) */}
              {selectedJob.status === 'QUARANTINED' && selectedJob.sanitizationResult && (
                <div className="border-b border-[#1E293B] bg-[#F43F5E]/10 px-6 py-4">
                  <div className="flex items-start gap-3">
                    <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[#F43F5E]" aria-hidden="true" />
                    <div className="min-w-0">
                      <h3 className="text-xs font-semibold text-[#F43F5E]">
                        Security Quarantine — {selectedJob.sanitizationResult.threatType ?? 'POLICY_BLOCK'}
                      </h3>
                      <p className="mt-1 text-xs text-slate-200">
                        {selectedJob.sanitizationResult.details}
                      </p>
                      {selectedJob.sanitizationResult.matchedPattern && (
                        <p className="mt-1.5 font-mono text-xs text-rose-300">
                          Matched signature: &ldquo;{selectedJob.sanitizationResult.matchedPattern}&rdquo; · Blocked before Tier-1 invocation ($0.0000 LLM spend).
                        </p>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* API Error Banner if upstream failed */}
              {selectedJob.errorMessage && (
                <div className="border-b border-[#1E293B] bg-[#F43F5E]/10 px-6 py-3.5">
                  <div className="flex items-start gap-2.5 text-xs text-rose-200">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#F43F5E]" aria-hidden="true" />
                    <div>
                      <span className="font-semibold text-[#F43F5E]">Upstream API Error: </span>
                      <span className="font-mono">{selectedJob.errorMessage}</span>
                    </div>
                  </div>
                </div>
              )}

              {/* Deterministic ValidatorEngine 4-Check Strip */}
              <div className="grid grid-cols-1 divide-y divide-[#1E293B] sm:grid-cols-2 sm:divide-y-0 sm:divide-x xl:grid-cols-4">
                {checkSummaries.map((check) => {
                  const hasResult = displayedValidation !== null;
                  const stateText = !hasResult
                    ? 'Pending'
                    : check.passed
                    ? 'Passed'
                    : `${check.errorCount} Failed`;
                  const stateColor = !hasResult
                    ? 'text-slate-500'
                    : check.passed
                    ? 'text-[#10B981]'
                    : 'text-[#F43F5E]';

                  return (
                    <div key={check.id} className="px-4 py-3.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-slate-200">{check.label}</span>
                        <span className={`font-mono text-[11px] font-semibold tabular-nums ${stateColor}`}>
                          {stateText}
                        </span>
                      </div>
                      <p className="mt-1 truncate font-mono text-[11px] text-slate-400" title={check.rule}>
                        {check.rule}
                      </p>
                    </div>
                  );
                })}
              </div>
            </section>

            {/* Detailed Tabbed Inspector */}
            <section className="rounded-lg border border-[#1E293B] bg-[#0B1120]">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#1E293B] px-6 py-3">
                <div className="flex items-center gap-1 rounded-md border border-[#1E293B] bg-[#050816] p-0.5">
                  {(
                    [
                      { id: 'trace', label: 'Immutable Audit Trace' },
                      { id: 'ledger', label: 'Extracted Ledger' },
                      { id: 'source', label: 'Raw Source & JSON' },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setInspectorTab(tab.id)}
                      className={`rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                        inspectorTab === tab.id
                          ? 'bg-[#1E293B] text-slate-100'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>

                {selectedJob.attempts.length > 1 && inspectorTab !== 'trace' && (
                  <div className="flex items-center gap-1.5 text-xs">
                    <span className="text-slate-400">Pass:</span>
                    {selectedJob.attempts.map((att, idx) => {
                      const activeIdx =
                        selectedAttemptIdx !== null ? selectedAttemptIdx : selectedJob.attempts.length - 1;
                      const isCurrent = activeIdx === idx;
                      return (
                        <button
                          key={att.attempt}
                          type="button"
                          onClick={() => setSelectedAttemptIdx(idx)}
                          className={`rounded border px-2 py-0.5 font-mono text-[11px] transition-colors ${
                            isCurrent
                              ? 'border-[#38BDF8] bg-[#38BDF8]/15 text-[#38BDF8]'
                              : 'border-[#1E293B] text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          #{att.attempt} {att.validation.passed ? 'OK' : `Err(${att.validation.errors.length})`}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* TAB 1: Immutable Audit Trace */}
              {inspectorTab === 'trace' && (
                <div className="divide-y divide-[#1E293B]">
                  {selectedJob.auditLog.map((evt) => {
                    const toMeta = STATUS_META[evt.toStatus];
                    return (
                      <div key={evt.id} className="px-6 py-3.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
                            <span className="tabular-nums text-slate-500">
                              {formatTimeShort(evt.timestamp)}
                            </span>
                            <span className="text-slate-500">
                              {evt.fromStatus ?? 'INIT'} →
                            </span>
                            <span className={`font-semibold ${toMeta.textClass}`}>
                              {evt.toStatus}
                            </span>
                          </div>
                          <div className="flex items-center gap-3 font-mono text-[11px] tabular-nums text-slate-400">
                            <span>{evt.modelName}</span>
                            <span aria-hidden="true">·</span>
                            <span className="inline-flex items-center gap-1">
                              <Clock className="h-3 w-3 text-slate-500" aria-hidden="true" />
                              {evt.latencyMs} ms
                            </span>
                            <span aria-hidden="true">·</span>
                            <span>{formatCostUsd(evt.costUsd)}</span>
                          </div>
                        </div>

                        <p className="mt-1.5 text-xs leading-relaxed text-slate-300">
                          {evt.message}
                        </p>

                        {evt.validationErrors.length > 0 && (
                          <div className="mt-2.5 overflow-x-auto rounded-md border border-[#F43F5E]/30 bg-[#050816]">
                            <table className="w-full text-left font-mono text-[11px] tabular-nums">
                              <thead>
                                <tr className="border-b border-[#1E293B] text-slate-400">
                                  <th className="px-3 py-1.5 font-medium">Code</th>
                                  <th className="px-3 py-1.5 font-medium">Field</th>
                                  <th className="px-3 py-1.5 font-medium text-right">Expected</th>
                                  <th className="px-3 py-1.5 font-medium text-right">Actual</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-[#1E293B]/60">
                                {evt.validationErrors.map((err, i) => (
                                  <tr key={`${evt.id}_err_${i}`}>
                                    <td className="px-3 py-1.5 text-[#F43F5E]">{err.code}</td>
                                    <td className="px-3 py-1.5 text-slate-300">{err.field}</td>
                                    <td className="px-3 py-1.5 text-right text-[#10B981]">
                                      {String(err.expected)}
                                    </td>
                                    <td className="px-3 py-1.5 text-right text-[#F59E0B]">
                                      {String(err.actual)}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* TAB 2: Extracted Ledger */}
              {inspectorTab === 'ledger' && (
                <div className="p-6">
                  {!displayedDoc ? (
                    <div className="py-10 text-center text-sm text-slate-400">
                      {selectedJob.status === 'QUARANTINED'
                        ? 'Document was quarantined during sanitization prior to extraction.'
                        : 'Awaiting structured extraction payload...'}
                    </div>
                  ) : (
                    <div className="space-y-6">
                      {/* Header Fields */}
                      <div className="grid grid-cols-2 gap-4 border-b border-[#1E293B] pb-5 sm:grid-cols-5">
                        <div>
                          <div className="text-[11px] text-slate-400">Document Type</div>
                          <div className="mt-1 font-mono text-xs font-semibold text-slate-100">
                            {displayedDoc.document_type}
                          </div>
                        </div>
                        <div className="sm:col-span-2">
                          <div className="text-[11px] text-slate-400">Vendor Name</div>
                          <div className="mt-1 text-sm font-semibold text-slate-100">
                            {displayedDoc.vendor_name}
                          </div>
                        </div>
                        <div>
                          <div className="text-[11px] text-slate-400">Document ID</div>
                          <div className="mt-1 font-mono text-xs font-semibold text-[#38BDF8]">
                            {displayedDoc.document_id}
                          </div>
                        </div>
                        <div>
                          <div className="text-[11px] text-slate-400">Date · Currency</div>
                          <div className="mt-1 font-mono text-xs tabular-nums text-slate-200">
                            {displayedDoc.date} · {displayedDoc.currency}
                          </div>
                        </div>
                      </div>

                      {/* Line Items Table */}
                      <div className="overflow-x-auto">
                        <table className="w-full text-left text-xs">
                          <thead>
                            <tr className="border-b border-[#1E293B] text-slate-400">
                              <th className="pb-2.5 pr-3 font-medium">Description</th>
                              <th className="pb-2.5 px-3 text-right font-medium">Qty</th>
                              <th className="pb-2.5 px-3 text-right font-medium">Unit Price</th>
                              <th className="pb-2.5 px-3 text-right font-medium">Amount</th>
                              <th className="pb-2.5 px-3 text-right font-medium">Conf.</th>
                              <th className="pb-2.5 pl-3 text-right font-medium">Row Check</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[#1E293B]/70 font-mono tabular-nums">
                            {displayedDoc.line_items.map((item) => {
                              const expected = Math.round((item.qty * item.unit_price + Number.EPSILON) * 100) / 100;
                              const rowOk = Math.abs(expected - item.amount) <= 0.01;
                              return (
                                <tr key={item.id} className="hover:bg-slate-800/25">
                                  <td className="py-2.5 pr-3 font-sans text-slate-200">
                                    {item.description}
                                  </td>
                                  <td className="py-2.5 px-3 text-right text-slate-300">
                                    {item.qty}
                                  </td>
                                  <td className="py-2.5 px-3 text-right text-slate-300">
                                    {formatCurrency(item.unit_price, displayedDoc.currency)}
                                  </td>
                                  <td
                                    className={`py-2.5 px-3 text-right font-medium ${
                                      rowOk ? 'text-slate-100' : 'text-[#F43F5E]'
                                    }`}
                                  >
                                    {formatCurrency(item.amount, displayedDoc.currency)}
                                  </td>
                                  <td className="py-2.5 px-3 text-right text-slate-400">
                                    {Math.round(item.confidence * 100)}%
                                  </td>
                                  <td className="py-2.5 pl-3 text-right">
                                    {rowOk ? (
                                      <span className="text-[#10B981]">PASS</span>
                                    ) : (
                                      <span className="text-[#F43F5E]">
                                        EXP {expected.toFixed(2)}
                                      </span>
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>

                      {/* Financial Totals Summary */}
                      <div className="flex flex-col items-end border-t border-[#1E293B] pt-4 font-mono text-xs tabular-nums">
                        <div className="w-full max-w-xs space-y-2">
                          <div className="flex items-center justify-between text-slate-400">
                            <span>Subtotal</span>
                            <span className="text-slate-200">
                              {formatCurrency(displayedDoc.subtotal, displayedDoc.currency)}
                            </span>
                          </div>
                          <div className="flex items-center justify-between text-slate-400">
                            <span>Tax ({(displayedDoc.tax_rate * 100).toFixed(2)}%)</span>
                            <span className="text-slate-200">
                              {formatCurrency(displayedDoc.tax_amount, displayedDoc.currency)}
                            </span>
                          </div>
                          <div className="flex items-center justify-between border-t border-[#1E293B] pt-2 text-sm font-semibold">
                            <span className="text-slate-100">Grand Total</span>
                            <span
                              className={
                                displayedValidation?.passed ? 'text-[#10B981]' : 'text-[#F59E0B]'
                              }
                            >
                              {formatCurrency(displayedDoc.grand_total, displayedDoc.currency)}
                            </span>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* TAB 3: Raw Source & JSON */}
              {inspectorTab === 'source' && (
                <div className="grid grid-cols-1 divide-y divide-[#1E293B] xl:grid-cols-2 xl:divide-x xl:divide-y-0">
                  <div className="p-5">
                    <div className="mb-2.5 flex items-center justify-between">
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                        <FileText className="h-3.5 w-3.5 text-[#38BDF8]" aria-hidden="true" />
                        Raw Extracted Source Text
                      </span>
                      <span className="font-mono text-[11px] tabular-nums text-slate-400">
                        {selectedJob.rawText.length} chars
                      </span>
                    </div>
                    <pre className="max-h-[380px] overflow-auto rounded-md border border-[#1E293B] bg-[#050816] p-3.5 font-mono text-[11px] leading-relaxed text-slate-300 whitespace-pre-wrap">
                      {selectedJob.rawText || '(No raw text captured)'}
                    </pre>
                  </div>

                  <div className="p-5">
                    <div className="mb-2.5 flex items-center justify-between">
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                        <FileCode2 className="h-3.5 w-3.5 text-[#10B981]" aria-hidden="true" />
                        ExtractedDocument JSON
                      </span>
                      {displayedDoc && (
                        <button
                          type="button"
                          onClick={() =>
                            copyToClipboard('json', JSON.stringify(displayedDoc, null, 2))
                          }
                          className="inline-flex items-center gap-1 text-xs font-medium text-[#38BDF8] hover:text-sky-300"
                        >
                          {copiedKey === 'json' ? (
                            <>
                              <ShieldCheck className="h-3.5 w-3.5 text-[#10B981]" />
                              <span>Copied</span>
                            </>
                          ) : (
                            <>
                              <Copy className="h-3.5 w-3.5" />
                              <span>Copy JSON</span>
                            </>
                          )}
                        </button>
                      )}
                    </div>
                    <pre className="max-h-[380px] overflow-auto rounded-md border border-[#1E293B] bg-[#050816] p-3.5 font-mono text-[11px] leading-relaxed text-sky-200">
                      {displayedDoc
                        ? JSON.stringify(displayedDoc, null, 2)
                        : '// No extracted JSON artifact available'}
                    </pre>
                  </div>
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}
