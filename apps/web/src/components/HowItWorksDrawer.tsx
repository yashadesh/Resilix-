import {
  AlertOctagon,
  ArrowRight,
  Fingerprint,
  GitBranch,
  Layers,
  ShieldCheck,
  Sparkles,
  Wrench,
} from 'lucide-react';
import { Sheet } from './ui/sheet.tsx';

interface HowItWorksDrawerProps {
  open: boolean;
  onClose: () => void;
}

const PIPELINE_STEPS = [
  {
    number: '01',
    title: 'Universal Intake (PDF, CSV, JSON & Images)',
    icon: Layers,
    accent: 'text-blue-500',
    plainEnglish:
      'Every incoming document or webhook passes through a format-specific parser adapter in memory. We validate file size, allowed types, and binary magic bytes before touching the database.',
  },
  {
    number: '02',
    title: 'SHA-256 Fingerprinting & Deduplication',
    icon: Fingerprint,
    accent: 'text-violet-500',
    plainEnglish:
      'RESILIX hashes the exact file bytes (or canonical JSON payload) to produce a deterministic fingerprint. If a payment gateway or operator submits the same file twice, Redis and PostgreSQL return the original event with zero duplicate ledger rows.',
  },
  {
    number: '03',
    title: 'Deterministic Verification & Automatic Self-Healing',
    icon: Sparkles,
    accent: 'text-amber-500',
    plainEnglish:
      'Background workers verify business math (quantity × price = line amount, subtotal + tax = grand total) and formatting rules. Recoverable issues like "₹12,500" currency symbols, DD/MM/YYYY dates, or rounding drift are repaired automatically and logged as a Before vs. After diff.',
  },
  {
    number: '04',
    title: 'Instant Security Quarantine (Zero Wasted Retries)',
    icon: AlertOctagon,
    accent: 'text-rose-500',
    plainEnglish:
      'Malicious or permanent failures — such as hidden white-on-white PDF text, prompt injection directives, or missing mandatory vendor IDs — are classified as PERMANENT and quarantined immediately without wasting retry cycles.',
  },
  {
    number: '05',
    title: 'Visual Dead-Letter Queue (DLQ) Fix & Replay',
    icon: Wrench,
    accent: 'text-emerald-500',
    plainEnglish:
      'Quarantined or retry-exhausted records land in the DLQ Workbench. Operators inspect the exact diagnostic reason, edit fields with a guided form or JSON editor, and click Verify & Replay to re-run the pipeline safely.',
  },
  {
    number: '06',
    title: 'End-to-End OpenTelemetry Trace Waterfall',
    icon: GitBranch,
    accent: 'text-sky-500',
    plainEnglish:
      'A single W3C traceparent ID follows every event from HTTP upload through parser, Redis lock, PostgreSQL insert, queue dispatch, and worker commit — giving engineers exact millisecond visibility into every step.',
  },
];

export function HowItWorksDrawer({ open, onClose }: HowItWorksDrawerProps) {
  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="How RESILIX Works"
      subtitle="Plain-English guide to self-healing multi-format ingestion"
      widthClass="max-w-2xl"
    >
      <div className="space-y-6">
        {/* Visual Pipeline Architecture Diagram */}
        <div className="rounded-lg border border-slate-200 bg-slate-50/80 p-4 dark:border-[#1E293B] dark:bg-[#060913]/90">
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            <span>End-to-End Recovery Flow</span>
            <span className="inline-flex items-center gap-1 font-mono text-emerald-600 dark:text-emerald-400">
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              Zero Duplicate Commits
            </span>
          </div>

          <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-5">
            {[
              { label: '1. Upload', sub: 'PDF / CSV / JSON / IMG', tone: 'border-blue-500/30 bg-blue-500/5' },
              { label: '2. Fingerprint', sub: 'SHA-256 Dedup', tone: 'border-violet-500/30 bg-violet-500/5' },
              { label: '3. Verify', sub: 'Math & Security', tone: 'border-sky-500/30 bg-sky-500/5' },
              { label: '4. Self-Heal', sub: 'Auto-Repair Drift', tone: 'border-amber-500/30 bg-amber-500/5' },
              { label: '5. Commit / DLQ', sub: 'PostgreSQL Ledger', tone: 'border-emerald-500/30 bg-emerald-500/5' },
            ].map((node, index) => (
              <div key={node.label} className="relative flex items-center gap-1.5">
                <div className={`w-full rounded-md border px-2.5 py-2 ${node.tone}`}>
                  <div className="text-[11px] font-semibold text-slate-900 dark:text-slate-100">
                    {node.label}
                  </div>
                  <div className="mt-0.5 text-[10px] text-slate-500 dark:text-slate-400">
                    {node.sub}
                  </div>
                </div>
                {index < 4 && (
                  <ArrowRight
                    className="hidden h-3.5 w-3.5 shrink-0 text-slate-400 sm:block"
                    aria-hidden="true"
                  />
                )}
              </div>
            ))}
          </div>
        </div>

        {/* Plain-English Concepts */}
        <div className="space-y-3">
          {PIPELINE_STEPS.map((item) => {
            const Icon = item.icon;
            return (
              <div
                key={item.number}
                className="rounded-lg border border-slate-200 bg-white p-4 dark:border-[#1E293B] dark:bg-[#060913]/60"
              >
                <div className="flex items-start gap-3">
                  <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-slate-200 bg-slate-50 dark:border-[#1E293B] dark:bg-[#0D1322]">
                    <Icon className={`h-4 w-4 ${item.accent}`} aria-hidden="true" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[10px] text-slate-400">{item.number}</span>
                      <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                        {item.title}
                      </h3>
                    </div>
                    <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                      {item.plainEnglish}
                    </p>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Quick Demo Checklist */}
        <div className="rounded-lg border border-blue-500/20 bg-blue-500/5 p-4 text-xs text-slate-700 dark:text-slate-300">
          <div className="font-semibold text-slate-900 dark:text-slate-100">
            Quick 60-Second Walkthrough
          </div>
          <ol className="mt-2 list-decimal space-y-1 pl-4 text-[11px] leading-relaxed text-slate-600 dark:text-slate-400">
            <li>Click <strong>Run</strong> on <em>Clean Financial Invoice</em> to watch an authentic PDF pass on Attempt 1.</li>
            <li>Click <strong>Run</strong> on <em>Messy CSV Batch</em>, then open <strong>Inspect Trace</strong> to see the Before vs. After Self-Healing Diff.</li>
            <li>Click <strong>Run</strong> on <em>Duplicate Payment Webhook</em> to observe instant SHA-256 deduplication.</li>
            <li>Click <strong>Run</strong> on <em>Tampered Invoice</em>, then open <strong>Fix in DLQ</strong> to remediate and replay it cleanly.</li>
          </ol>
        </div>
      </div>
    </Sheet>
  );
}
