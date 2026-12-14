import { useEffect, useMemo, useState } from 'react';
import {
  AlertOctagon,
  Calculator,
  CheckCircle2,
  FileWarning,
  Play,
  Plus,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { formatCostUsd, formatTimeShort } from '../engine/statusMeta';
import { ValidatorEngine } from '../engine/validator';
import type { DocumentType, ExtractedDocument, IngestionJob, LineItem } from '../types/ingestion';

interface DeadLetterQueueViewProps {
  jobs: IngestionJob[];
  selectedDlqJobId: string | null;
  onSelectDlqJob: (jobId: string) => void;
  onResolveJob: (jobId: string, repairedDoc: ExtractedDocument, notes: string) => void;
  onQuarantineJob: (jobId: string, reason: string) => void;
  onTriggerDlqScenario: () => void;
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function createEmptyDocument(job: IngestionJob): ExtractedDocument {
  return {
    document_type: 'INVOICE',
    vendor_name: '',
    document_id: '',
    date: new Date().toISOString().slice(0, 10),
    currency: 'USD',
    line_items: [
      {
        id: 'LI-01',
        description: job.fileName,
        qty: 1,
        unit_price: 0,
        amount: 0,
        confidence: 1,
      },
    ],
    subtotal: 0,
    tax_rate: 0,
    tax_amount: 0,
    grand_total: 0,
  };
}

export function DeadLetterQueueView({
  jobs,
  selectedDlqJobId,
  onSelectDlqJob,
  onResolveJob,
  onQuarantineJob,
  onTriggerDlqScenario,
}: DeadLetterQueueViewProps) {
  const dlqJobs = useMemo(
    () => jobs.filter((j) => j.status === 'DEAD_LETTER_QUEUE'),
    [jobs]
  );

  const resolvedHistory = useMemo(
    () =>
      jobs.filter(
        (j) =>
          (j.status === 'VERIFIED' || j.status === 'QUARANTINED') &&
          Boolean(j.humanResolutionNotes)
      ),
    [jobs]
  );

  const activeJob =
    dlqJobs.find((j) => j.id === selectedDlqJobId) ?? dlqJobs[0] ?? null;

  const [draftDoc, setDraftDoc] = useState<ExtractedDocument | null>(null);
  const [reviewerNotes, setReviewerNotes] = useState('');

  useEffect(() => {
    if (!activeJob) {
      setDraftDoc(null);
      setReviewerNotes('');
      return;
    }
    const baseDoc = activeJob.extractedDocument
      ? JSON.parse(JSON.stringify(activeJob.extractedDocument)) as ExtractedDocument
      : createEmptyDocument(activeJob);
    setDraftDoc(baseDoc);
    setReviewerNotes('');
  }, [activeJob?.id]);

  const liveValidation = useMemo(() => {
    if (!draftDoc || !activeJob) return null;
    return ValidatorEngine.validate(draftDoc, activeJob.rawText);
  }, [draftDoc, activeJob]);

  const updateField = <K extends keyof ExtractedDocument>(
    field: K,
    value: ExtractedDocument[K]
  ) => {
    setDraftDoc((prev) => (prev ? { ...prev, [field]: value } : prev));
  };

  const updateLineItem = (index: number, patch: Partial<LineItem>) => {
    setDraftDoc((prev) => {
      if (!prev) return prev;
      const nextItems = prev.line_items.map((item, idx) =>
        idx === index ? { ...item, ...patch } : item
      );
      return { ...prev, line_items: nextItems };
    });
  };

  const addLineItem = () => {
    setDraftDoc((prev) => {
      if (!prev) return prev;
      const nextIndex = prev.line_items.length + 1;
      return {
        ...prev,
        line_items: [
          ...prev.line_items,
          {
            id: `LI-0${nextIndex}`,
            description: 'Additional Line Item',
            qty: 1,
            unit_price: 0,
            amount: 0,
            confidence: 1,
          },
        ],
      };
    });
  };

  const removeLineItem = (index: number) => {
    setDraftDoc((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        line_items: prev.line_items.filter((_, idx) => idx !== index),
      };
    });
  };

  const autoRecalculateMath = () => {
    setDraftDoc((prev) => {
      if (!prev) return prev;
      const fixedItems = prev.line_items.map((item) => ({
        ...item,
        amount: round2(item.qty * item.unit_price),
      }));
      const subtotal = round2(fixedItems.reduce((sum, item) => sum + item.amount, 0));
      const grand_total = round2(subtotal + prev.tax_amount);
      return {
        ...prev,
        line_items: fixedItems,
        subtotal,
        grand_total,
      };
    });
  };

  if (dlqJobs.length === 0) {
    return (
      <div className="space-y-6">
        <div className="flex flex-col items-center justify-center rounded-lg border border-[#1E293B] bg-[#0B1120] px-6 py-16 text-center">
          <CheckCircle2 className="mb-3 h-9 w-9 text-[#10B981]" aria-hidden="true" />
          <h2 className="text-base font-semibold text-slate-100">
            Dead-Letter Queue is Clear
          </h2>
          <p className="mt-1.5 max-w-lg text-sm text-slate-400">
            All ingested documents either passed deterministic verification on Tier-1, converged during automated Tier-2 self-healing, or have already been reconciled.
          </p>
          <button
            type="button"
            onClick={onTriggerDlqScenario}
            className="mt-5 inline-flex items-center gap-2 rounded-md border border-[#F43F5E]/50 bg-[#F43F5E]/10 px-4 py-2 text-xs font-semibold text-[#F43F5E] transition-colors hover:bg-[#F43F5E]/20"
          >
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Trigger DLQ Escalation Scenario</span>
          </button>
        </div>

        {resolvedHistory.length > 0 && (
          <section className="rounded-lg border border-[#1E293B] bg-[#0B1120]">
            <div className="border-b border-[#1E293B] px-6 py-3.5">
              <h3 className="text-sm font-semibold text-slate-100">
                Recently Reconciled by Human Reviewers ({resolvedHistory.length})
              </h3>
            </div>
            <div className="divide-y divide-[#1E293B]">
              {resolvedHistory.map((job) => (
                <div
                  key={job.id}
                  className="flex flex-wrap items-center justify-between gap-4 px-6 py-3.5 text-xs"
                >
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-slate-100">{job.fileName}</span>
                      <span className="font-mono text-slate-500">· {job.id}</span>
                      <span
                        className={`font-mono font-semibold ${
                          job.status === 'VERIFIED' ? 'text-[#10B981]' : 'text-[#F43F5E]'
                        }`}
                      >
                        {job.status}
                      </span>
                    </div>
                    <p className="mt-1 text-slate-400">{job.humanResolutionNotes}</p>
                  </div>
                  <span className="font-mono tabular-nums text-slate-400">
                    {formatTimeShort(job.updatedAt)}
                  </span>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 lg:items-start">
      {/* LEFT: DLQ Queue + Source Evidence & Deterministic Failures */}
      <div className="space-y-6 lg:col-span-5">
        <section className="rounded-lg border border-[#1E293B] bg-[#0B1120]">
          <div className="flex items-center justify-between border-b border-[#1E293B] px-5 py-3.5">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                Dead-Letter Queue{' '}
                <span className="font-mono text-xs font-semibold tabular-nums text-[#F43F5E]">
                  ({dlqJobs.length})
                </span>
              </h2>
              <p className="mt-0.5 text-xs text-slate-400">
                Documents that failed deterministic verification after max retries
              </p>
            </div>
          </div>

          <div className="divide-y divide-[#1E293B]">
            {dlqJobs.map((job) => {
              const isSelected = activeJob?.id === job.id;
              const errCount = job.validationResult?.errors.length ?? 0;
              return (
                <button
                  key={job.id}
                  type="button"
                  onClick={() => onSelectDlqJob(job.id)}
                  className={`flex w-full items-center justify-between gap-3 px-5 py-3.5 text-left transition-colors ${
                    isSelected ? 'bg-[#F43F5E]/10' : 'hover:bg-slate-800/35'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <AlertOctagon className="h-3.5 w-3.5 shrink-0 text-[#F43F5E]" aria-hidden="true" />
                      <span className="truncate text-sm font-medium text-slate-100">
                        {job.fileName}
                      </span>
                    </div>
                    <div className="mt-1 font-mono text-[11px] tabular-nums text-slate-400">
                      {job.id} · {job.retryCount}/2 retries · {errCount} violation{errCount === 1 ? '' : 's'}
                    </div>
                  </div>
                  <span className="font-mono text-xs tabular-nums text-slate-400 shrink-0">
                    {formatCostUsd(job.totalCostUsd)}
                  </span>
                </button>
              );
            })}
          </div>
        </section>

        {/* Verbatim Raw Source Text */}
        {activeJob && (
          <section className="rounded-lg border border-[#1E293B] bg-[#0B1120] p-5">
            <div className="mb-2.5 flex items-center justify-between">
              <h3 className="text-xs font-semibold text-slate-200">
                Verbatim Source Document Evidence
              </h3>
              <span className="font-mono text-[11px] tabular-nums text-slate-400">
                {activeJob.id}
              </span>
            </div>
            <pre className="max-h-[300px] overflow-auto rounded-md border border-[#1E293B] bg-[#050816] p-3.5 font-mono text-[11px] leading-relaxed text-slate-300 whitespace-pre-wrap">
              {activeJob.rawText || '(No source text extracted)'}
            </pre>

            {activeJob.errorMessage && (
              <div className="mt-3 rounded-md border border-[#F43F5E]/30 bg-[#F43F5E]/10 p-3 text-xs text-rose-200">
                <span className="font-semibold text-[#F43F5E]">Pipeline Error: </span>
                <span className="font-mono">{activeJob.errorMessage}</span>
              </div>
            )}
          </section>
        )}
      </div>

      {/* RIGHT: Human-in-the-Loop Live Reconciliation Editor */}
      {activeJob && draftDoc && liveValidation && (
        <section className="rounded-lg border border-[#1E293B] bg-[#0B1120] lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#1E293B] px-6 py-4">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                Human-in-the-Loop Reconciliation Workbench
              </h2>
              <p className="mt-0.5 text-xs text-slate-400">
                Edit fields below — deterministic ValidatorEngine re-evaluates on every change
              </p>
            </div>
            <button
              type="button"
              onClick={autoRecalculateMath}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#38BDF8]/40 bg-[#38BDF8]/10 px-3 py-1.5 text-xs font-semibold text-[#38BDF8] transition-colors hover:bg-[#38BDF8]/20 whitespace-nowrap shrink-0"
            >
              <Calculator className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Auto-Recalculate Math</span>
            </button>
          </div>

          {/* Live Deterministic Validation Status Bar */}
          <div
            className={`border-b border-[#1E293B] px-6 py-3.5 ${
              liveValidation.passed ? 'bg-[#10B981]/10' : 'bg-[#F43F5E]/10'
            }`}
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-xs font-semibold">
                {liveValidation.passed ? (
                  <>
                    <CheckCircle2 className="h-4 w-4 text-[#10B981]" aria-hidden="true" />
                    <span className="text-[#10B981]">
                      All 4 Deterministic Checks Pass — Ready for Ledger Promotion
                    </span>
                  </>
                ) : (
                  <>
                    <FileWarning className="h-4 w-4 text-[#F43F5E]" aria-hidden="true" />
                    <span className="text-[#F43F5E]">
                      {liveValidation.errors.length} Deterministic Violation
                      {liveValidation.errors.length === 1 ? '' : 's'} Remaining
                    </span>
                  </>
                )}
              </div>
              <span className="font-mono text-[11px] text-slate-400">
                Tolerance ≤ 0.01
              </span>
            </div>

            {!liveValidation.passed && (
              <ul className="mt-2.5 space-y-1.5 font-mono text-[11px] text-rose-200">
                {liveValidation.errors.map((err, idx) => (
                  <li key={`${err.code}_${idx}`} className="flex items-start gap-2">
                    <span className="shrink-0 font-semibold text-[#F43F5E]">[{err.code}]</span>
                    <span>{err.message}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Editable Document Fields */}
          <div className="space-y-6 p-6">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <label className="block">
                <span className="text-xs font-medium text-slate-400">Vendor Name</span>
                <input
                  type="text"
                  value={draftDoc.vendor_name}
                  onChange={(e) => updateField('vendor_name', e.target.value)}
                  className="mt-1.5 w-full rounded-md border border-[#1E293B] bg-[#050816] px-3 py-2 text-xs text-slate-100 focus:border-[#38BDF8] focus:outline-none"
                />
              </label>

              <label className="block">
                <span className="text-xs font-medium text-slate-400">Document ID</span>
                <input
                  type="text"
                  value={draftDoc.document_id}
                  onChange={(e) => updateField('document_id', e.target.value)}
                  className="mt-1.5 w-full rounded-md border border-[#1E293B] bg-[#050816] px-3 py-2 font-mono text-xs text-slate-100 focus:border-[#38BDF8] focus:outline-none"
                />
              </label>

              <label className="block">
                <span className="text-xs font-medium text-slate-400">Document Type</span>
                <select
                  value={draftDoc.document_type}
                  onChange={(e) =>
                    updateField('document_type', e.target.value as DocumentType)
                  }
                  className="mt-1.5 w-full rounded-md border border-[#1E293B] bg-[#050816] px-3 py-2 font-mono text-xs text-slate-100 focus:border-[#38BDF8] focus:outline-none"
                >
                  <option value="INVOICE">INVOICE</option>
                  <option value="FINANCIAL_STATEMENT">FINANCIAL_STATEMENT</option>
                  <option value="RECEIPT">RECEIPT</option>
                </select>
              </label>

              <label className="block">
                <span className="text-xs font-medium text-slate-400">Date</span>
                <input
                  type="text"
                  value={draftDoc.date}
                  onChange={(e) => updateField('date', e.target.value)}
                  className="mt-1.5 w-full rounded-md border border-[#1E293B] bg-[#050816] px-3 py-2 font-mono text-xs text-slate-100 focus:border-[#38BDF8] focus:outline-none"
                />
              </label>

              <label className="block">
                <span className="text-xs font-medium text-slate-400">Currency</span>
                <input
                  type="text"
                  value={draftDoc.currency}
                  onChange={(e) => updateField('currency', e.target.value.toUpperCase())}
                  className="mt-1.5 w-full rounded-md border border-[#1E293B] bg-[#050816] px-3 py-2 font-mono text-xs text-slate-100 focus:border-[#38BDF8] focus:outline-none"
                />
              </label>
            </div>

            {/* Editable Line Items */}
            <div>
              <div className="mb-2 flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-200">
                  Line Items ({draftDoc.line_items.length})
                </span>
                <button
                  type="button"
                  onClick={addLineItem}
                  className="inline-flex items-center gap-1 text-xs font-medium text-[#38BDF8] hover:text-sky-300"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Add Row</span>
                </button>
              </div>

              <div className="overflow-x-auto rounded-md border border-[#1E293B] bg-[#050816]">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-[#1E293B] text-slate-400">
                      <th className="px-3 py-2 font-medium">Description</th>
                      <th className="w-20 px-2 py-2 text-right font-medium">Qty</th>
                      <th className="w-28 px-2 py-2 text-right font-medium">Unit Price</th>
                      <th className="w-28 px-2 py-2 text-right font-medium">Amount</th>
                      <th className="w-10 px-2 py-2"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1E293B]/60 font-mono tabular-nums">
                    {draftDoc.line_items.map((item, idx) => (
                      <tr key={item.id + idx}>
                        <td className="px-2 py-1.5">
                          <input
                            type="text"
                            value={item.description}
                            onChange={(e) =>
                              updateLineItem(idx, { description: e.target.value })
                            }
                            className="w-full rounded border border-transparent bg-transparent px-1.5 py-1 font-sans text-xs text-slate-200 focus:border-[#38BDF8] focus:bg-[#0B1120] focus:outline-none"
                          />
                        </td>
                        <td className="px-2 py-1.5">
                          <input
                            type="number"
                            step="any"
                            value={item.qty}
                            onChange={(e) =>
                              updateLineItem(idx, { qty: Number(e.target.value) })
                            }
                            className="w-full rounded border border-transparent bg-transparent px-1.5 py-1 text-right text-xs text-slate-200 focus:border-[#38BDF8] focus:bg-[#0B1120] focus:outline-none"
                          />
                        </td>
                        <td className="px-2 py-1.5">
                          <input
                            type="number"
                            step="0.01"
                            value={item.unit_price}
                            onChange={(e) =>
                              updateLineItem(idx, { unit_price: Number(e.target.value) })
                            }
                            className="w-full rounded border border-transparent bg-transparent px-1.5 py-1 text-right text-xs text-slate-200 focus:border-[#38BDF8] focus:bg-[#0B1120] focus:outline-none"
                          />
                        </td>
                        <td className="px-2 py-1.5">
                          <input
                            type="number"
                            step="0.01"
                            value={item.amount}
                            onChange={(e) =>
                              updateLineItem(idx, { amount: Number(e.target.value) })
                            }
                            className="w-full rounded border border-transparent bg-transparent px-1.5 py-1 text-right text-xs text-slate-100 focus:border-[#38BDF8] focus:bg-[#0B1120] focus:outline-none"
                          />
                        </td>
                        <td className="px-2 py-1.5 text-center">
                          <button
                            type="button"
                            onClick={() => removeLineItem(idx)}
                            aria-label="Remove line item"
                            className="text-slate-500 hover:text-[#F43F5E]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Editable Totals */}
            <div className="grid grid-cols-1 gap-4 border-t border-[#1E293B] pt-5 sm:grid-cols-3">
              <label className="block">
                <span className="text-xs font-medium text-slate-400">Subtotal</span>
                <input
                  type="number"
                  step="0.01"
                  value={draftDoc.subtotal}
                  onChange={(e) => updateField('subtotal', Number(e.target.value))}
                  className="mt-1.5 w-full rounded-md border border-[#1E293B] bg-[#050816] px-3 py-2 text-right font-mono text-xs tabular-nums text-slate-100 focus:border-[#38BDF8] focus:outline-none"
                />
              </label>

              <label className="block">
                <span className="text-xs font-medium text-slate-400">Tax Amount</span>
                <input
                  type="number"
                  step="0.01"
                  value={draftDoc.tax_amount}
                  onChange={(e) => updateField('tax_amount', Number(e.target.value))}
                  className="mt-1.5 w-full rounded-md border border-[#1E293B] bg-[#050816] px-3 py-2 text-right font-mono text-xs tabular-nums text-slate-100 focus:border-[#38BDF8] focus:outline-none"
                />
              </label>

              <label className="block">
                <span className="text-xs font-medium text-slate-400">Grand Total</span>
                <input
                  type="number"
                  step="0.01"
                  value={draftDoc.grand_total}
                  onChange={(e) => updateField('grand_total', Number(e.target.value))}
                  className="mt-1.5 w-full rounded-md border border-[#1E293B] bg-[#050816] px-3 py-2 text-right font-mono text-xs font-semibold tabular-nums text-slate-100 focus:border-[#38BDF8] focus:outline-none"
                />
              </label>
            </div>

            {/* Reviewer Notes & Final Disposition */}
            <div className="space-y-4 border-t border-[#1E293B] pt-5">
              <label className="block">
                <span className="text-xs font-medium text-slate-400">
                  Audit Resolution Note (Recorded in Immutable AuditEvent Log)
                </span>
                <input
                  type="text"
                  value={reviewerNotes}
                  onChange={(e) => setReviewerNotes(e.target.value)}
                  placeholder="e.g., Reconciled vendor printed subtotal error (+400.00) against verified line-item sum."
                  className="mt-1.5 w-full rounded-md border border-[#1E293B] bg-[#050816] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-[#38BDF8] focus:outline-none"
                />
              </label>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={() =>
                    onQuarantineJob(
                      activeJob.id,
                      reviewerNotes.trim() || 'Quarantined during DLQ human review.'
                    )
                  }
                  className="inline-flex items-center gap-2 rounded-md border border-[#F43F5E]/40 bg-[#F43F5E]/10 px-4 py-2 text-xs font-semibold text-[#F43F5E] transition-colors hover:bg-[#F43F5E]/20"
                >
                  <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Quarantine Document</span>
                </button>

                <button
                  type="button"
                  disabled={!liveValidation.passed}
                  onClick={() =>
                    onResolveJob(
                      activeJob.id,
                      draftDoc,
                      reviewerNotes.trim() || 'Reconciled in Human-in-the-Loop DLQ workbench.'
                    )
                  }
                  className="inline-flex items-center gap-2 rounded-md bg-[#10B981] px-4 py-2 text-xs font-semibold text-[#050816] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Verify &amp; Promote to Ledger</span>
                </button>
              </div>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
