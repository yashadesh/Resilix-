import { useEffect, useMemo, useRef, useState } from 'react';
import { Copy, RotateCcw, Send, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import {
  EVENT_TYPE_PRESETS,
  IngestEventRequestSchema,
  SOURCE_SYSTEM_PRESETS,
} from '../../../../packages/shared/src/schemas.ts';
import { useIngestEvent, type ApiIngestResponse } from '../lib/api.ts';
import { Button } from './ui/button.tsx';
import { Card, CardContent, CardHeader, Input } from './ui/primitives.tsx';

export const COMPOSER_STORAGE_KEY = 'resilix_event_composer_draft_v1';
export const COMPOSER_SYNC_EVENT = 'resilix-composer-draft-updated';
const CUSTOM_OPTION_VALUE = '__custom__';

export interface SavedComposerDraft {
  sourceSystem: string;
  customSourceMode: boolean;
  eventType: string;
  customEventTypeMode: boolean;
  idempotencyKey: string;
  lastUsedKey: string | null;
  payloadText: string;
}

export interface ComposerExternalLoad {
  seq: number;
  sourceSystem: string;
  eventType: string;
  idempotencyKey: string;
  payloadText: string;
}

export function buildDefaultInrInvoicePayload(): Record<string, unknown> {
  const seq = Math.floor(10000 + Math.random() * 89999);
  const docId = `INV-${seq}`;
  return {
    vendor_name: 'CloudScale India Pvt Ltd',
    document_id: docId,
    date: '2026-12-14',
    currency: 'INR',
    line_items: [
      {
        id: 'LI-1',
        description: 'Dedicated GPU Cluster Hours',
        qty: 12,
        unit_price: 8500,
        amount: 102000,
      },
      {
        id: 'LI-2',
        description: 'Managed PostgreSQL Storage (TB)',
        qty: 4,
        unit_price: 4500,
        amount: 18000,
      },
    ],
    subtotal: 120000,
    tax_amount: 21600,
    grand_total: 141600,
    raw_text: `Invoice ${docId} issued by CloudScale India Pvt Ltd. Total due ₹1,41,600.00 INR.`,
  };
}

export function readComposerDraft(): SavedComposerDraft | null {
  try {
    const raw = localStorage.getItem(COMPOSER_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedComposerDraft>;
    if (typeof parsed.payloadText !== 'string') return null;
    // Automatically upgrade untouched legacy USD default template to INR while preserving any user edits
    if (
      parsed.payloadText.includes('"vendor_name": "CloudScale Compute Inc."') &&
      parsed.payloadText.includes('"currency": "USD"') &&
      parsed.payloadText.includes('"Dedicated GPU Cluster Hours"')
    ) {
      return null;
    }
    const sourceSystem =
      typeof parsed.sourceSystem === 'string' ? parsed.sourceSystem : SOURCE_SYSTEM_PRESETS[0];
    const eventType =
      typeof parsed.eventType === 'string' ? parsed.eventType : EVENT_TYPE_PRESETS[0];
    return {
      sourceSystem,
      customSourceMode:
        typeof parsed.customSourceMode === 'boolean'
          ? parsed.customSourceMode
          : !(SOURCE_SYSTEM_PRESETS as readonly string[]).includes(sourceSystem),
      eventType,
      customEventTypeMode:
        typeof parsed.customEventTypeMode === 'boolean'
          ? parsed.customEventTypeMode
          : !(EVENT_TYPE_PRESETS as readonly string[]).includes(eventType),
      idempotencyKey: typeof parsed.idempotencyKey === 'string' ? parsed.idempotencyKey : '',
      lastUsedKey: typeof parsed.lastUsedKey === 'string' ? parsed.lastUsedKey : null,
      payloadText: parsed.payloadText,
    };
  } catch {
    return null;
  }
}

export interface CustomEventPayloadComposerProps {
  compact?: boolean;
  className?: string;
  idPrefix?: string;
  externalLoad?: ComposerExternalLoad | null;
  externalLastUsedKey?: string | null;
  onDispatched?: (
    response: ApiIngestResponse,
    meta: { sourceSystem: string; eventType: string; payload: Record<string, unknown> }
  ) => void;
}

export function CustomEventPayloadComposer({
  compact = false,
  className = '',
  idPrefix = 'sim',
  externalLoad = null,
  externalLastUsedKey = null,
  onDispatched,
}: CustomEventPayloadComposerProps) {
  const ingestMutation = useIngestEvent();
  const [initialDraft] = useState<SavedComposerDraft | null>(() => readComposerDraft());
  const [sourceSystem, setSourceSystem] = useState<string>(
    () => initialDraft?.sourceSystem ?? SOURCE_SYSTEM_PRESETS[0]
  );
  const [customSourceMode, setCustomSourceMode] = useState<boolean>(
    () => initialDraft?.customSourceMode ?? false
  );
  const [eventType, setEventType] = useState<string>(
    () => initialDraft?.eventType ?? EVENT_TYPE_PRESETS[0]
  );
  const [customEventTypeMode, setCustomEventTypeMode] = useState<boolean>(
    () => initialDraft?.customEventTypeMode ?? false
  );
  const [idempotencyKey, setIdempotencyKey] = useState<string>(
    () => initialDraft?.idempotencyKey ?? ''
  );
  const [lastUsedKey, setLastUsedKey] = useState<string | null>(
    () => initialDraft?.lastUsedKey ?? null
  );
  const [payloadText, setPayloadText] = useState<string>(
    () => initialDraft?.payloadText ?? JSON.stringify(buildDefaultInrInvoicePayload(), null, 2)
  );

  const instanceIdRef = useRef(`${idPrefix}-${Math.random().toString(36).slice(2, 9)}`);
  const applyingExternalSyncRef = useRef(false);

  // Sync explicit "Load JSON" preset requests from parent (e.g. Event Simulator)
  useEffect(() => {
    if (!externalLoad) return;
    setSourceSystem(externalLoad.sourceSystem);
    setCustomSourceMode(
      !(SOURCE_SYSTEM_PRESETS as readonly string[]).includes(externalLoad.sourceSystem)
    );
    setEventType(externalLoad.eventType);
    setCustomEventTypeMode(
      !(EVENT_TYPE_PRESETS as readonly string[]).includes(externalLoad.eventType)
    );
    setIdempotencyKey(externalLoad.idempotencyKey);
    setPayloadText(externalLoad.payloadText);
  }, [externalLoad]);

  // Keep Reuse Last Key synced when presets are dispatched externally
  useEffect(() => {
    if (externalLastUsedKey) {
      setLastUsedKey(externalLastUsedKey);
    }
  }, [externalLastUsedKey]);

  // Listen for updates from other mounted composer instances (e.g., Command Center + Simulator drawer)
  useEffect(() => {
    const handleSync = (evt: Event) => {
      const custom = evt as CustomEvent<{ senderId: string; draft: SavedComposerDraft | null }>;
      if (!custom.detail || custom.detail.senderId === instanceIdRef.current) return;
      const incoming = custom.detail.draft;
      applyingExternalSyncRef.current = true;
      if (incoming) {
        setSourceSystem(incoming.sourceSystem);
        setCustomSourceMode(incoming.customSourceMode);
        setEventType(incoming.eventType);
        setCustomEventTypeMode(incoming.customEventTypeMode);
        setIdempotencyKey(incoming.idempotencyKey);
        setLastUsedKey(incoming.lastUsedKey);
        setPayloadText(incoming.payloadText);
      } else {
        setSourceSystem(SOURCE_SYSTEM_PRESETS[0]);
        setCustomSourceMode(false);
        setEventType(EVENT_TYPE_PRESETS[0]);
        setCustomEventTypeMode(false);
        setIdempotencyKey('');
        setLastUsedKey(null);
        setPayloadText(JSON.stringify(buildDefaultInrInvoicePayload(), null, 2));
      }
    };
    window.addEventListener(COMPOSER_SYNC_EVENT, handleSync);
    return () => window.removeEventListener(COMPOSER_SYNC_EVENT, handleSync);
  }, []);

  // Persist user's Custom Event Payload Composer state so navigating between tabs
  // or reopening the simulator drawer never resets what the user typed.
  useEffect(() => {
    const draft: SavedComposerDraft = {
      sourceSystem,
      customSourceMode,
      eventType,
      customEventTypeMode,
      idempotencyKey,
      lastUsedKey,
      payloadText,
    };
    try {
      localStorage.setItem(COMPOSER_STORAGE_KEY, JSON.stringify(draft));
    } catch {
      // Ignore storage quota or private-browsing errors
    }
    if (applyingExternalSyncRef.current) {
      applyingExternalSyncRef.current = false;
      return;
    }
    try {
      window.dispatchEvent(
        new CustomEvent(COMPOSER_SYNC_EVENT, {
          detail: { senderId: instanceIdRef.current, draft },
        })
      );
    } catch {
      // Ignore environments without CustomEvent support
    }
  }, [
    sourceSystem,
    customSourceMode,
    eventType,
    customEventTypeMode,
    idempotencyKey,
    lastUsedKey,
    payloadText,
  ]);

  const parsedPayload = useMemo(() => {
    try {
      const parsed = JSON.parse(payloadText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false as const, error: 'Payload root must be a JSON object.' };
      }
      if (Object.keys(parsed).length === 0) {
        return { ok: false as const, error: 'Payload must be a non-empty JSON object.' };
      }
      return { ok: true as const, value: parsed as Record<string, unknown> };
    } catch (err) {
      return {
        ok: false as const,
        error: err instanceof Error ? err.message : 'Invalid JSON syntax',
      };
    }
  }, [payloadText]);

  const fieldValidation = useMemo(() => {
    const sourceCheck = IngestEventRequestSchema.shape.source_system.safeParse(sourceSystem.trim());
    const eventCheck = IngestEventRequestSchema.shape.event_type.safeParse(eventType.trim());
    return {
      sourceError: sourceCheck.success
        ? null
        : sourceCheck.error.issues[0]?.message ?? 'Invalid source_system',
      eventError: eventCheck.success
        ? null
        : eventCheck.error.issues[0]?.message ?? 'Invalid event_type',
      allValid: sourceCheck.success && eventCheck.success,
    };
  }, [sourceSystem, eventType]);

  const handleResetComposer = () => {
    setSourceSystem(SOURCE_SYSTEM_PRESETS[0]);
    setCustomSourceMode(false);
    setEventType(EVENT_TYPE_PRESETS[0]);
    setCustomEventTypeMode(false);
    setIdempotencyKey('');
    setPayloadText(JSON.stringify(buildDefaultInrInvoicePayload(), null, 2));
    toast.info('Composer reset to default template');
  };

  const handleDispatchCustom = async () => {
    if (!parsedPayload.ok) {
      toast.error('Invalid JSON payload', { description: parsedPayload.error });
      return;
    }
    if (!fieldValidation.allValid) {
      toast.error('Invalid event metadata', {
        description:
          fieldValidation.sourceError ??
          fieldValidation.eventError ??
          'Check source_system and event_type.',
      });
      return;
    }

    const trimmedSource = sourceSystem.trim();
    const trimmedEventType = eventType.trim();

    try {
      const response = await ingestMutation.mutateAsync({
        source_system: trimmedSource,
        event_type: trimmedEventType,
        payload: parsedPayload.value,
        idempotencyKey: idempotencyKey.trim() || undefined,
      });

      setLastUsedKey(response.idempotency_key);
      onDispatched?.(response, {
        sourceSystem: trimmedSource,
        eventType: trimmedEventType,
        payload: parsedPayload.value,
      });

      if (response.idempotent_replay) {
        toast.info('Idempotent replay detected (HTTP 200)', {
          description: `Returned existing event ${response.event_id.slice(0, 8)}… without duplicate execution.`,
        });
      } else {
        toast.success('Event accepted into pipeline (HTTP 202)', {
          description: `Event ${response.event_id.slice(0, 8)}… queued for worker processing.`,
        });
      }
    } catch (err) {
      toast.error('Custom dispatch failed', {
        description: err instanceof Error ? err.message : 'Ingestion request rejected',
      });
    }
  };

  return (
    <Card className={className} aria-label="Custom Event Payload Composer">
      <CardHeader>
        <div>
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Custom Event Payload Composer
          </h2>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
            Craft arbitrary JSON events or reuse an Idempotency-Key to test exactly-once deduplication
          </p>
        </div>
        <div className="flex items-center gap-2">
          {lastUsedKey && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setIdempotencyKey(lastUsedKey);
                toast.info('Re-applied previous Idempotency-Key', {
                  description: 'Dispatch now to observe HTTP 200 idempotent replay.',
                });
              }}
            >
              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Reuse Last Key</span>
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            onClick={handleResetComposer}
            title="Reset composer back to default template"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Reset</span>
          </Button>
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <label
              htmlFor={`${idPrefix}-source-system`}
              className="mb-1 block text-[11px] font-medium text-slate-600 dark:text-slate-400"
            >
              source_system
            </label>
            <select
              id={`${idPrefix}-source-system`}
              aria-label="source_system"
              value={customSourceMode ? CUSTOM_OPTION_VALUE : sourceSystem}
              onChange={(e) => {
                const val = e.target.value;
                if (val === CUSTOM_OPTION_VALUE) {
                  setCustomSourceMode(true);
                } else {
                  setCustomSourceMode(false);
                  setSourceSystem(val);
                }
              }}
              className="h-8 w-full rounded-md border border-slate-200 bg-white px-2.5 font-mono text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#3B82F6] dark:border-[#1E293B] dark:bg-[#060913] dark:text-slate-100"
            >
              {SOURCE_SYSTEM_PRESETS.map((preset) => (
                <option key={preset} value={preset}>
                  {preset}
                </option>
              ))}
              <option value={CUSTOM_OPTION_VALUE}>Custom value…</option>
            </select>
            {customSourceMode && (
              <Input
                aria-label="Custom source_system"
                value={sourceSystem}
                onChange={(e) => setSourceSystem(e.target.value)}
                placeholder="e.g. my-service_01"
                className="mt-1.5 font-mono"
              />
            )}
            {fieldValidation.sourceError && (
              <p className="mt-1 font-mono text-[10px] text-rose-600 dark:text-rose-400">
                {fieldValidation.sourceError}
              </p>
            )}
          </div>

          <div>
            <label
              htmlFor={`${idPrefix}-event-type`}
              className="mb-1 block text-[11px] font-medium text-slate-600 dark:text-slate-400"
            >
              event_type
            </label>
            <select
              id={`${idPrefix}-event-type`}
              aria-label="event_type"
              value={customEventTypeMode ? CUSTOM_OPTION_VALUE : eventType}
              onChange={(e) => {
                const val = e.target.value;
                if (val === CUSTOM_OPTION_VALUE) {
                  setCustomEventTypeMode(true);
                } else {
                  setCustomEventTypeMode(false);
                  setEventType(val);
                }
              }}
              className="h-8 w-full rounded-md border border-slate-200 bg-white px-2.5 font-mono text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#3B82F6] dark:border-[#1E293B] dark:bg-[#060913] dark:text-slate-100"
            >
              {EVENT_TYPE_PRESETS.map((preset) => (
                <option key={preset} value={preset}>
                  {preset}
                </option>
              ))}
              <option value={CUSTOM_OPTION_VALUE}>Custom value…</option>
            </select>
            {customEventTypeMode && (
              <Input
                aria-label="Custom event_type"
                value={eventType}
                onChange={(e) => setEventType(e.target.value)}
                placeholder="e.g. invoice.created"
                className="mt-1.5 font-mono"
              />
            )}
            {fieldValidation.eventError && (
              <p className="mt-1 font-mono text-[10px] text-rose-600 dark:text-rose-400">
                {fieldValidation.eventError}
              </p>
            )}
          </div>

          <div>
            <label
              htmlFor={`${idPrefix}-idempotency-key`}
              className="mb-1 block text-[11px] font-medium text-slate-600 dark:text-slate-400"
            >
              Idempotency-Key (optional)
            </label>
            <Input
              id={`${idPrefix}-idempotency-key`}
              value={idempotencyKey}
              onChange={(e) => setIdempotencyKey(e.target.value)}
              placeholder="Auto SHA-256 fallback"
              className="font-mono"
            />
          </div>
        </div>

        <div>
          <div className="mb-1 flex items-center justify-between">
            <label
              htmlFor={`${idPrefix}-json-payload`}
              className="text-[11px] font-medium text-slate-600 dark:text-slate-400"
            >
              JSON Payload
            </label>
            <span
              className={`font-mono text-[11px] ${
                parsedPayload.ok
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-rose-600 dark:text-rose-400'
              }`}
            >
              {parsedPayload.ok ? 'Valid JSON Object' : parsedPayload.error}
            </span>
          </div>
          <textarea
            id={`${idPrefix}-json-payload`}
            rows={compact ? 8 : 10}
            value={payloadText}
            onChange={(e) => setPayloadText(e.target.value)}
            spellCheck={false}
            className="w-full rounded-md border border-slate-200 dark:border-[#1E293B] bg-slate-50 dark:bg-[#060913] p-3 font-mono text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#3B82F6]"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
            <Sparkles className="h-3.5 w-3.5 text-[#3B82F6]" aria-hidden="true" />
            <span>Sensitive fields (passwords, tokens, SSNs) are automatically redacted</span>
          </div>
          <Button
            onClick={() => void handleDispatchCustom()}
            disabled={!parsedPayload.ok || !fieldValidation.allValid || ingestMutation.isPending}
          >
            <Send className="h-3.5 w-3.5" aria-hidden="true" />
            <span>POST /api/v1/events/ingest</span>
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
