'use client';

import { useCallback, useEffect, useState, type DragEvent } from 'react';
import {
  MAX_FILE_BYTES,
  PART_SIZE_BYTES,
  useMultipartUpload,
  type PartStatusInfo,
} from '@/hooks/useMultipartUpload';
import { formatBytes, formatSpeed } from '@/lib/format';
import { ResumeBanner } from './ResumeBanner';
import { ShareReadyCard } from './ShareReadyCard';

function partCellClass(state: PartStatusInfo['state']) {
  switch (state) {
    case 'done':
    case 'verified':
      return 'bg-ok border-ok';
    case 'uploading':
      return 'bg-accent border-accent';
    case 'verifying':
      return 'bg-ink-primary border-ink-primary';
    case 'failed':
      return 'bg-danger border-danger';
    default:
      return 'bg-subtle border-border-muted';
  }
}

export function UploadWorkspace() {
  const uploader = useMultipartUpload();
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [expiryHours, setExpiryHours] = useState<1 | 24>(24);
  const [dragActive, setDragActive] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [resumeRefreshKey, setResumeRefreshKey] = useState(0);

  const isBusy = [
    'FINGERPRINTING',
    'INITIATING',
    'VERIFYING_RESUME',
    'UPLOADING',
    'PAUSED_OFFLINE',
    'FINALIZING',
    'CANCELING',
  ].includes(uploader.phase);

  useEffect(() => {
    if (['COMPLETED','ABORTED','ERROR'].includes(uploader.phase)) {
      setResumeRefreshKey((k) => k + 1);
    }
  }, [uploader.phase]);

  const validateAndSelect = useCallback((file: File | null) => {
    setFileError(null);
    if (!file) {
      setSelectedFile(null);
      return;
    }
    if (file.size < 1) {
      setFileError('Empty files (0 bytes) cannot be uploaded.');
      setSelectedFile(null);
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setFileError(`File exceeds maximum size of 500 MiB (${formatBytes(MAX_FILE_BYTES)}).`);
      setSelectedFile(null);
      return;
    }
    setSelectedFile(file);
  }, []);

  function onDrop(e: DragEvent<HTMLLabelElement>) {
    e.preventDefault();
    setDragActive(false);
    const f = e.dataTransfer.files?.[0] ?? null;
    validateAndSelect(f);
  }

  const pct =
    uploader.sizeBytes > 0
      ? Math.min(100, Math.round((uploader.uploadedBytes / uploader.sizeBytes) * 100))
      : 0;

  if (uploader.phase === 'COMPLETED' && uploader.receipt) {
    return (
      <div className="space-y-6">
        <ShareReadyCard
          receipt={uploader.receipt}
          onSendAnother={() => {
            setSelectedFile(null);
            uploader.reset();
            setResumeRefreshKey((k) => k + 1);
          }}
        />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <ResumeBanner
        disabled={isBusy}
        onRefreshKey={resumeRefreshKey}
        onResume={(tid, file) => {
          setSelectedFile(null);
          setFileError(null);
          uploader.resumeUpload(tid, file);
        }}
      />

      {uploader.phase === 'LOCKED_OTHER_TAB' && (
        <div
          role="alert"
          className="bg-warn-bg border border-warn/40 rounded-[2px] p-4 space-y-2"
        >
          <p className="font-mono text-xs uppercase tracking-wider font-semibold text-warn">
            Active in another tab
          </p>
          <p className="text-sm text-ink-primary">
            This transfer is actively uploading in another tab. To protect committed parts, no duplicate requests were
            sent from this tab. Close the other tab and click Resume again.
          </p>
          <button
            type="button"
            onClick={uploader.reset}
            className="min-h-[36px] px-3 border border-border-strong rounded-[2px] text-xs font-medium cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {(uploader.phase === 'IDLE' || uploader.phase === 'ABORTED' || uploader.phase === 'ERROR') && (
        <section className="bg-surface border border-border-muted rounded-[2px] p-5 sm:p-6 space-y-5">
          <div className="border-b border-border-muted pb-3">
            <h1 className="text-xl sm:text-2xl font-semibold tracking-[-0.02em]">Send a file</h1>
            <p className="text-sm text-ink-secondary mt-1">
              Uploaded directly in <span className="font-mono tabular-nums">8 MiB</span> parts. Up to{' '}
              <span className="font-mono tabular-nums">500 MiB</span> per transfer, max 2 concurrent uploads.
            </p>
          </div>

          {uploader.phase === 'ABORTED' && (
            <div className="p-3 bg-subtle border border-border-muted rounded-[2px] text-sm text-ink-primary">
              {uploader.statusMessage || 'Upload canceled and reserved quota released.'}
            </div>
          )}

          {uploader.error && (
            <div
              role="alert"
              className="p-3.5 bg-danger-bg border border-danger/30 rounded-[2px] text-sm text-danger space-y-2"
            >
              <p>{uploader.error}</p>
              {uploader.canRetryBadParts && (
                <button
                  type="button"
                  onClick={uploader.retryFailedParts}
                  className="min-h-[36px] px-3 bg-ink-primary text-canvas rounded-[2px] text-xs font-medium cursor-pointer"
                >
                  Retry upload
                </button>
              )}
            </div>
          )}

          <label
            onDragOver={(e) => {
              e.preventDefault();
              setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={onDrop}
            className={`block border border-dashed rounded-[2px] p-6 sm:p-8 text-center cursor-pointer transition-colors ${
              dragActive
                ? 'border-border-strong bg-subtle'
                : 'border-border-muted hover:border-border-strong bg-canvas/50'
            }`}
          >
            <input
              type="file"
              className="sr-only"
              onChange={(e) => {
                validateAndSelect(e.target.files?.[0] ?? null);
                e.target.value = '';
              }}
            />
            {selectedFile ? (
              <div className="space-y-1">
                <p className="font-medium text-ink-primary break-all">{selectedFile.name}</p>
                <p className="text-xs font-mono tabular-nums text-ink-secondary">
                  {formatBytes(selectedFile.size)} · {Math.ceil(selectedFile.size / PART_SIZE_BYTES)} part
                  {Math.ceil(selectedFile.size / PART_SIZE_BYTES) === 1 ? '' : 's'} · Click to replace
                </p>
              </div>
            ) : (
              <div className="space-y-1">
                <p className="font-medium text-ink-primary">Drop a file here or click to browse</p>
                <p className="text-xs font-mono text-ink-secondary">MAX 500 MiB (524,288,000 BYTES)</p>
              </div>
            )}
          </label>

          {fileError && (
            <p role="alert" className="text-sm text-danger">
              {fileError}
            </p>
          )}

          <fieldset className="space-y-2">
            <legend className="text-xs font-mono uppercase tracking-wider text-ink-secondary">
              Share expiration after verification
            </legend>
            <div className="grid grid-cols-2 gap-2">
              {([1, 24] as const).map((h) => {
                const active = expiryHours === h;
                return (
                  <button
                    key={h}
                    type="button"
                    onClick={() => setExpiryHours(h)}
                    className={`min-h-[44px] px-4 rounded-[2px] border text-sm font-mono transition-colors cursor-pointer ${
                      active
                        ? 'border-border-strong bg-ink-primary text-canvas'
                        : 'border-border-muted bg-surface text-ink-primary hover:border-border-strong'
                    }`}
                  >
                    {h === 1 ? '1 hour' : '24 hours'}
                  </button>
                );
              })}
            </div>
          </fieldset>

          <button
            type="button"
            disabled={!selectedFile}
            onClick={() => selectedFile && uploader.startUpload(selectedFile, expiryHours)}
            className="w-full min-h-[44px] px-5 bg-accent hover:bg-accent-hover disabled:bg-subtle disabled:text-ink-secondary disabled:cursor-not-allowed text-white font-medium text-sm rounded-[2px] transition-colors cursor-pointer"
          >
            Start verified upload
          </button>
        </section>
      )}

      {isBusy && (
        <section className="bg-surface border border-border-strong rounded-[2px] p-5 sm:p-6 space-y-5">
          <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border-muted pb-3">
            <div className="min-w-0">
              <p className="font-mono text-xs uppercase tracking-wider text-ink-secondary">
                {uploader.phase === 'PAUSED_OFFLINE'
                  ? 'Paused — Offline'
                  : uploader.phase === 'FINALIZING'
                    ? 'Verifying integrity on server...'
                    : uploader.phase === 'CANCELING'
                      ? 'Canceling...'
                      : uploader.phase === 'VERIFYING_RESUME'
                        ? 'Verifying existing parts...'
                        : 'Uploading'}
              </p>
              <h2 className="text-lg font-semibold break-all mt-0.5">{uploader.filename || 'Preparing file'}</h2>
            </div>
            <span className="font-mono text-xs px-2 py-0.5 rounded-[2px] bg-subtle border border-border-muted tabular-nums shrink-0">
              {uploader.completedPartsCount} / {uploader.totalParts || '—'} parts
            </span>
          </div>

          {uploader.warnings.length > 0 && (
            <ul className="p-3 bg-warn-bg border border-warn/40 rounded-[2px] space-y-1 text-xs text-warn">
              {uploader.warnings.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          )}

          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs font-mono tabular-nums text-ink-secondary">
              <span>
                {formatBytes(uploader.uploadedBytes)} / {formatBytes(uploader.sizeBytes)} ({pct}%)
              </span>
              <span>
                {uploader.phase === 'UPLOADING' ? formatSpeed(uploader.speedBytesPerSec) : uploader.phase}
              </span>
            </div>
            <div className="h-2.5 w-full bg-subtle border border-border-muted overflow-hidden">
              <div
                className={`h-full transition-[width] duration-150 ${
                  uploader.phase === 'PAUSED_OFFLINE'
                    ? 'bg-warn'
                    : uploader.phase === 'FINALIZING'
                      ? 'bg-ink-primary'
                      : 'bg-accent'
                }`}
                style={{ width: `${uploader.phase === 'FINALIZING' ? 100 : pct}%` }}
              />
            </div>
          </div>

          {uploader.hashProgress && (
            <div className="space-y-1">
              <p className="text-xs font-mono tabular-nums text-ink-secondary">
                Computing SHA-256: {formatBytes(uploader.hashProgress.hashed)} /{' '}
                {formatBytes(uploader.hashProgress.total)}
              </p>
              <div className="h-1.5 w-full bg-subtle overflow-hidden">
                <div
                  className="h-full bg-ink-primary transition-[width] duration-100"
                  style={{
                    width: `${Math.round(
                      (uploader.hashProgress.hashed / Math.max(1, uploader.hashProgress.total)) * 100
                    )}%`,
                  }}
                />
              </div>
            </div>
          )}

          {uploader.parts.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-[11px] font-mono uppercase tracking-wider text-ink-secondary">
                Part map (green = verified, orange = uploading, dark = hashing)
              </p>
              <div className="flex flex-wrap gap-1">
                {uploader.parts.map((p) => (
                  <span
                    key={p.partNumber}
                    title={`Part ${p.partNumber}: ${p.state}${p.retries > 0 ? ` (retries: ${p.retries})` : ''}`}
                    className={`w-3.5 h-3.5 border rounded-[1px] ${partCellClass(p.state)}`}
                  />
                ))}
              </div>
            </div>
          )}

          {uploader.statusMessage && (
            <p className="text-sm text-ink-secondary font-mono">{uploader.statusMessage}</p>
          )}

          <div className="pt-2 border-t border-border-muted flex flex-wrap gap-2">
            <button
              type="button"
              disabled={['CANCELING','INITIATING','FINALIZING'].includes(uploader.phase)}
              onClick={() => uploader.cancelUpload()}
              className="min-h-[40px] px-4 border border-danger/40 text-danger hover:bg-danger-bg disabled:opacity-50 rounded-[2px] text-sm font-medium cursor-pointer"
            >
              {uploader.phase === 'CANCELING' ? 'Canceling...' : 'Cancel upload'}
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
