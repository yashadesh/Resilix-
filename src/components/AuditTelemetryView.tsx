import { useMemo, useState } from 'react';
import { Download, Search } from 'lucide-react';
import { truncateHash } from '../engine/hash';
import { formatCostUsd, formatTimeShort, STATUS_META } from '../engine/statusMeta';
import type { IngestionJob, JobStatus } from '../types/ingestion';

interface AuditTelemetryViewProps {
  jobs: IngestionJob[];
  onInspectJob: (jobId: string) => void;
}

const STAGE_ORDER: readonly JobStatus[] = [
  'SANITIZING',
  'EXTRACTING_TIER1',
  'VERIFYING',
  'HEALING_RETRY_1',
  'HEALING_RETRY_2',
];

export function AuditTelemetryView({ jobs, onInspectJob }: AuditTelemetryViewProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [hashFilter, setHashFilter] = useState<'ALL' | 'DUPLICATES' | 'QUARANTINED'>('ALL');

  const metrics = useMemo(() => {
    const totalJobs = jobs.length;
    const totalActualCost = jobs.reduce((sum, j) => sum + j.totalCostUsd, 0);
    const totalBaselineCost = jobs.reduce((sum, j) => sum + j.baselineTier2CostUsd, 0);
    const costSavedUsd = Math.max(0, totalBaselineCost - totalActualCost);
    const costSavingsPct =
      totalBaselineCost > 0 ? (costSavedUsd / totalBaselineCost) * 100 : 0;

    // Jobs that required healing (retryCount > 0)
    const healingAttempted = jobs.filter((j) => j.retryCount > 0);
    const healingSucceeded = healingAttempted.filter(
      (j) => j.status === 'VERIFIED' && !j.humanResolutionNotes
    );
    const healingSuccessRate =
      healingAttempted.length > 0
        ? (healingSucceeded.length / healingAttempted.length) * 100
        : 100;

    // Latency metrics
    const latencies = jobs.map((j) => j.totalLatencyMs).sort((a, b) => a - b);
    const medianLatency =
      latencies.length === 0
        ? 0
        : latencies.length % 2 === 1
        ? latencies[Math.floor(latencies.length / 2)]
        : Math.round((latencies[latencies.length / 2 - 1] + latencies[latencies.length / 2]) / 2);

    const tier1FastJobs = jobs.filter(
      (j) => j.status === 'VERIFIED' && j.retryCount === 0 && !j.isDuplicateHit
    );
    const avgTier1Latency =
      tier1FastJobs.length > 0
        ? Math.round(
            tier1FastJobs.reduce((sum, j) => sum + j.totalLatencyMs, 0) / tier1FastJobs.length
          )
        : 0;

    const duplicateHits = jobs.filter((j) => j.isDuplicateHit).length;
    const quarantinedCount = jobs.filter((j) => j.status === 'QUARANTINED').length;
    const dlqCount = jobs.filter((j) => j.status === 'DEAD_LETTER_QUEUE').length;
    const verifiedCount = jobs.filter((j) => j.status === 'VERIFIED').length;

    // Path distribution
    const pathCounts = [
      {
        label: 'Tier-1 Direct Verified',
        count: tier1FastJobs.length,
        color: '#10B981',
      },
      {
        label: 'Self-Healed (Tier-2 R1/R2)',
        count: healingSucceeded.length,
        color: '#F59E0B',
      },
      {
        label: 'SHA-256 Idempotency Hit',
        count: duplicateHits,
        color: '#38BDF8',
      },
      {
        label: 'DLQ / Quarantined',
        count: dlqCount + quarantinedCount,
        color: '#F43F5E',
      },
    ];

    // Stage average latency from immutable AuditEvents
    const stageStats = STAGE_ORDER.map((stage) => {
      const events = jobs.flatMap((j) => j.auditLog.filter((e) => e.toStatus === stage));
      const avgMs =
        events.length > 0
          ? Math.round(events.reduce((s, e) => s + e.latencyMs, 0) / events.length)
          : 0;
      return {
        stage,
        avgMs,
        count: events.length,
      };
    });

    const maxStageMs = Math.max(100, ...stageStats.map((s) => s.avgMs));

    return {
      totalJobs,
      totalActualCost,
      totalBaselineCost,
      costSavedUsd,
      costSavingsPct,
      healingAttemptedCount: healingAttempted.length,
      healingSucceededCount: healingSucceeded.length,
      healingSuccessRate,
      medianLatency,
      avgTier1Latency,
      duplicateHits,
      quarantinedCount,
      verifiedCount,
      pathCounts,
      stageStats,
      maxStageMs,
    };
  }, [jobs]);

  const filteredLedger = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return jobs.filter((job) => {
      if (hashFilter === 'DUPLICATES' && !job.isDuplicateHit) return false;
      if (hashFilter === 'QUARANTINED' && job.status !== 'QUARANTINED') return false;
      if (!q) return true;
      return (
        job.id.toLowerCase().includes(q) ||
        job.fileName.toLowerCase().includes(q) ||
        job.sha256Hash.toLowerCase().includes(q) ||
        job.status.toLowerCase().includes(q)
      );
    });
  }, [jobs, searchQuery, hashFilter]);

  const exportAuditLog = () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      engine: 'VeriFlow AI',
      summary: {
        totalJobs: metrics.totalJobs,
        actualCostUsd: Number(metrics.totalActualCost.toFixed(6)),
        baselineTier2CostUsd: Number(metrics.totalBaselineCost.toFixed(6)),
        costSavingsPct: Number(metrics.costSavingsPct.toFixed(2)),
        healingSuccessRatePct: Number(metrics.healingSuccessRate.toFixed(2)),
        medianLatencyMs: metrics.medianLatency,
      },
      jobs: jobs.map((j) => ({
        id: j.id,
        fileName: j.fileName,
        sha256Hash: j.sha256Hash,
        isDuplicateHit: j.isDuplicateHit,
        status: j.status,
        retryCount: j.retryCount,
        totalLatencyMs: j.totalLatencyMs,
        totalCostUsd: j.totalCostUsd,
        auditLog: j.auditLog,
      })),
    };

    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `veriflow-audit-ledger-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6">
      {/* 4-Column KPI Strip */}
      <section className="grid grid-cols-1 divide-y divide-[#1E293B] rounded-lg border border-[#1E293B] bg-[#0B1120] sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
        <div className="p-5">
          <div className="text-xs font-medium text-slate-400">
            Tier-1 Routing Cost Savings
          </div>
          <div className="mt-2 flex items-baseline gap-2 font-mono tabular-nums">
            <span className="text-2xl font-semibold text-[#10B981]">
              {metrics.costSavingsPct.toFixed(1)}%
            </span>
            <span className="text-xs text-slate-400">
              saved ({formatCostUsd(metrics.costSavedUsd)})
            </span>
          </div>
          <p className="mt-1.5 font-mono text-[11px] tabular-nums text-slate-400">
            Actual {formatCostUsd(metrics.totalActualCost)} vs Tier-2{' '}
            {formatCostUsd(metrics.totalBaselineCost)}
          </p>
        </div>

        <div className="p-5">
          <div className="text-xs font-medium text-slate-400">
            Self-Healing Success Rate
          </div>
          <div className="mt-2 flex items-baseline gap-2 font-mono tabular-nums">
            <span className="text-2xl font-semibold text-[#F59E0B]">
              {metrics.healingSuccessRate.toFixed(1)}%
            </span>
            <span className="text-xs text-slate-400">
              ({metrics.healingSucceededCount}/{metrics.healingAttemptedCount} auto-healed)
            </span>
          </div>
          <p className="mt-1.5 text-[11px] text-slate-400">
            Automated convergence across Tier-2 Retry 1 &amp; Retry 2
          </p>
        </div>

        <div className="p-5">
          <div className="text-xs font-medium text-slate-400">
            Median End-to-End Latency
          </div>
          <div className="mt-2 flex items-baseline gap-2 font-mono tabular-nums">
            <span className="text-2xl font-semibold text-[#38BDF8]">
              {metrics.medianLatency} ms
            </span>
            <span className="text-xs text-slate-400">p50</span>
          </div>
          <p className="mt-1.5 font-mono text-[11px] tabular-nums text-slate-400">
            Tier-1 direct avg: {metrics.avgTier1Latency} ms
          </p>
        </div>

        <div className="p-5">
          <div className="text-xs font-medium text-slate-400">
            Idempotency &amp; Firewall Saves
          </div>
          <div className="mt-2 flex items-baseline gap-2 font-mono tabular-nums">
            <span className="text-2xl font-semibold text-slate-100">
              {metrics.duplicateHits + metrics.quarantinedCount}
            </span>
            <span className="text-xs text-slate-400">zero-token blocks</span>
          </div>
          <p className="mt-1.5 font-mono text-[11px] tabular-nums text-slate-400">
            {metrics.duplicateHits} SHA-256 hits · {metrics.quarantinedCount} quarantined
          </p>
        </div>
      </section>

      {/* Visual Telemetry Charts Row */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Cost Routing & Resolution Distribution */}
        <section className="rounded-lg border border-[#1E293B] bg-[#0B1120] p-6 lg:col-span-6">
          <div className="mb-5 flex items-center justify-between gap-4">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                Model Routing Economics &amp; Resolution Mix
              </h2>
              <p className="mt-0.5 text-xs text-slate-400">
                Blended spend vs. routing all documents directly to Tier-2 reasoning
              </p>
            </div>
          </div>

          {/* Cost Comparison Bars */}
          <div className="space-y-4 border-b border-[#1E293B] pb-5">
            <div>
              <div className="mb-1.5 flex items-center justify-between font-mono text-xs tabular-nums">
                <span className="text-slate-300">All-Tier-2 Baseline</span>
                <span className="text-slate-400">
                  {formatCostUsd(metrics.totalBaselineCost)}
                </span>
              </div>
              <div className="h-2.5 w-full overflow-hidden rounded-sm bg-[#050816]">
                <div className="h-full w-full bg-slate-600/70" />
              </div>
            </div>

            <div>
              <div className="mb-1.5 flex items-center justify-between font-mono text-xs tabular-nums">
                <span className="text-[#10B981]">VeriFlow Tier-1/Tier-2 Routed</span>
                <span className="font-semibold text-[#10B981]">
                  {formatCostUsd(metrics.totalActualCost)}
                </span>
              </div>
              <div className="h-2.5 w-full overflow-hidden rounded-sm bg-[#050816]">
                <div
                  className="h-full bg-[#10B981] transition-all duration-300"
                  style={{
                    width: `${
                      metrics.totalBaselineCost > 0
                        ? Math.min(
                            100,
                            Math.max(4, (metrics.totalActualCost / metrics.totalBaselineCost) * 100)
                          )
                        : 0
                    }%`,
                  }}
                />
              </div>
            </div>
          </div>

          {/* Resolution Breakdown */}
          <div className="mt-5 space-y-3">
            {metrics.pathCounts.map((item) => {
              const pct =
                metrics.totalJobs > 0 ? Math.round((item.count / metrics.totalJobs) * 100) : 0;
              return (
                <div key={item.label}>
                  <div className="mb-1 flex items-center justify-between text-xs">
                    <span className="text-slate-300">{item.label}</span>
                    <span className="font-mono tabular-nums text-slate-400">
                      {item.count} ({pct}%)
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-sm bg-[#050816]">
                    <div
                      className="h-full transition-all duration-300"
                      style={{
                        width: `${pct}%`,
                        backgroundColor: item.color,
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* Stage Latency Profile */}
        <section className="rounded-lg border border-[#1E293B] bg-[#0B1120] p-6 lg:col-span-6">
          <div className="mb-5">
            <h2 className="text-sm font-semibold text-slate-100">
              Stage Latency Profile (Average ms)
            </h2>
            <p className="mt-0.5 text-xs text-slate-400">
              Measured from immutable AuditEvent transitions across all pipeline stages
            </p>
          </div>

          <div className="space-y-4">
            {metrics.stageStats.map((stat) => {
              const pct = Math.min(100, Math.round((stat.avgMs / metrics.maxStageMs) * 100));
              const isSymbolic =
                stat.stage === 'SANITIZING' || stat.stage === 'VERIFYING';
              const isHealing =
                stat.stage === 'HEALING_RETRY_1' || stat.stage === 'HEALING_RETRY_2';
              const barColor = isSymbolic
                ? '#10B981'
                : isHealing
                ? '#F59E0B'
                : '#38BDF8';

              return (
                <div key={stat.stage}>
                  <div className="mb-1.5 flex items-center justify-between font-mono text-xs tabular-nums">
                    <span className="text-slate-200">{stat.stage}</span>
                    <span className="text-slate-400">
                      {stat.avgMs} ms{' '}
                      <span className="text-slate-500">({stat.count} runs)</span>
                    </span>
                  </div>
                  <div className="h-2.5 w-full overflow-hidden rounded-sm bg-[#050816]">
                    <div
                      className="h-full transition-all duration-300"
                      style={{
                        width: `${stat.count > 0 ? Math.max(3, pct) : 0}%`,
                        backgroundColor: barColor,
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>

          <div className="mt-6 flex flex-wrap items-center gap-5 border-t border-[#1E293B] pt-4 text-[11px] text-slate-400">
            <span>
              <span className="font-mono font-semibold text-[#10B981]">Deterministic</span> · Sub-50ms symbolic checks
            </span>
            <span>
              <span className="font-mono font-semibold text-[#38BDF8]">Tier-1</span> · Fast extraction
            </span>
            <span>
              <span className="font-mono font-semibold text-[#F59E0B]">Tier-2</span> · Reasoning self-heal
            </span>
          </div>
        </section>
      </div>

      {/* SHA-256 Idempotency & Immutable Audit Log Table */}
      <section className="rounded-lg border border-[#1E293B] bg-[#0B1120]">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#1E293B] px-6 py-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">
              SHA-256 Idempotency &amp; Execution Ledger
            </h2>
            <p className="mt-0.5 text-xs text-slate-400">
              Content-addressable cryptographic hashes preventing redundant LLM billing
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500"
                aria-hidden="true"
              />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search hash, job ID, file..."
                className="w-56 rounded-md border border-[#1E293B] bg-[#050816] py-1.5 pl-8 pr-3 font-mono text-xs text-slate-200 placeholder:text-slate-500 focus:border-[#38BDF8] focus:outline-none"
              />
            </div>

            <div className="flex items-center gap-1 rounded-md border border-[#1E293B] bg-[#050816] p-0.5">
              {(
                [
                  { id: 'ALL', label: 'All' },
                  { id: 'DUPLICATES', label: 'SHA-256 Hits' },
                  { id: 'QUARANTINED', label: 'Quarantined' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setHashFilter(tab.id)}
                  className={`rounded px-2.5 py-1 text-[11px] font-medium transition-colors whitespace-nowrap shrink-0 ${
                    hashFilter === tab.id
                      ? 'bg-[#1E293B] text-slate-100'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={exportAuditLog}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#1E293B] bg-[#050816] px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:border-slate-600 whitespace-nowrap shrink-0"
            >
              <Download className="h-3.5 w-3.5 text-[#38BDF8]" aria-hidden="true" />
              <span>Export JSON</span>
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[#1E293B] text-slate-400">
                <th className="px-6 py-3 font-medium">Timestamp</th>
                <th className="px-4 py-3 font-medium">Job &amp; Document</th>
                <th className="px-4 py-3 font-medium">SHA-256 Digest</th>
                <th className="px-4 py-3 font-medium">Idempotency</th>
                <th className="px-4 py-3 font-medium">Final State</th>
                <th className="px-4 py-3 text-right font-medium">Latency</th>
                <th className="px-6 py-3 text-right font-medium">Cost</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E293B]/70 font-mono tabular-nums">
              {filteredLedger.map((job) => {
                const meta = STATUS_META[job.status];
                return (
                  <tr
                    key={job.id}
                    onClick={() => onInspectJob(job.id)}
                    className="cursor-pointer transition-colors hover:bg-slate-800/35"
                  >
                    <td className="px-6 py-3 text-slate-400 whitespace-nowrap">
                      {formatTimeShort(job.createdAt)}
                    </td>
                    <td className="px-4 py-3">
                      <div className="font-sans font-medium text-slate-100">
                        {job.fileName}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        {job.id} · {job.auditLog.length} events
                      </div>
                    </td>
                    <td className="px-4 py-3 text-slate-300" title={job.sha256Hash}>
                      {truncateHash(job.sha256Hash, 12, 8)}
                    </td>
                    <td className="px-4 py-3">
                      {job.isDuplicateHit ? (
                        <span className="text-[#38BDF8]">
                          CACHE HIT ({job.duplicateOfJobId})
                        </span>
                      ) : (
                        <span className="text-slate-400">PRIMARY DIGEST</span>
                      )}
                    </td>
                    <td className={`px-4 py-3 font-semibold ${meta.textClass}`}>
                      {meta.label}
                    </td>
                    <td className="px-4 py-3 text-right text-slate-200">
                      {job.totalLatencyMs} ms
                    </td>
                    <td className="px-6 py-3 text-right text-[#10B981]">
                      {formatCostUsd(job.totalCostUsd)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
