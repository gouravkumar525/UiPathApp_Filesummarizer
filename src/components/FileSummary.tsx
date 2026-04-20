import { useState, useRef, useCallback } from 'react';
import { useAuth } from '../hooks/useAuth';

type UploadStatus = 'idle' | 'uploading' | 'starting' | 'processing' | 'success' | 'error';
type JobState = 'Pending' | 'Running' | 'Stopping' | 'Terminating' | 'Faulted' | 'Successful' | 'Stopped' | 'Suspended' | 'Resumed';

const FOLDER_ID = Number(import.meta.env.VITE_UIPATH_FOLDER_ID);
const BUCKET_ID = Number(import.meta.env.VITE_UIPATH_BUCKET_ID);
const PROCESS_KEY = import.meta.env.VITE_UIPATH_PROCESS_KEY as string;
const BUCKET_IDENTIFIER = import.meta.env.VITE_UIPATH_BUCKET_IDENTIFIER as string;
const ORG_NAME = import.meta.env.VITE_UIPATH_ORG_NAME as string;
const TENANT_NAME = import.meta.env.VITE_UIPATH_TENANT_NAME as string;

const POLL_INTERVAL_MS = 4000;
const POLL_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

// All API helpers use relative URLs (e.g. /gouravdemo/SonicTenant/orchestrator_/...)
// so they are intercepted by the Vite dev-server proxy and forwarded to
// staging.uipath.com server-to-server — avoiding browser CORS entirely.
const ORCH = `/${ORG_NAME}/${TENANT_NAME}/orchestrator_`;

function orchHeaders(token: string, folderId?: number): Record<string, string> {
  const h: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (folderId) h['X-UIPATH-OrganizationUnitId'] = String(folderId);
  return h;
}

async function assertOk(res: Response, label: string): Promise<void> {
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`${label} failed (${res.status}): ${body || res.statusText}`);
  }
}

// ── Step 1: Upload ────────────────────────────────────────────────────────────
// Gets a signed write URI from Orchestrator, then pushes the file to blob
// storage via the Vite blob-upload proxy (server-to-server, no CORS).
async function uploadFileToBucket(file: File, remotePath: string, token: string): Promise<void> {
  const uriRes = await fetch(
    `${ORCH}/odata/Buckets(${BUCKET_ID})/UiPath.Server.Configuration.OData.GetWriteUri` +
    `?path=${encodeURIComponent(remotePath)}`,
    { headers: { ...orchHeaders(token, FOLDER_ID), 'Content-Type': 'application/json' } }
  );
  await assertOk(uriRes, 'GetWriteUri');

  const { Uri, Headers: rawHeaders, RequiresAuth } = await uriRes.json() as {
    Uri: string;
    Headers?: { Keys: string[]; Values: string[] } | { keys: string[]; values: string[] } | Array<{ Name: string; Value: string }> | Record<string, string>;
    RequiresAuth?: boolean;
  };

  const blobHeaders: Record<string, string> = {};
  if (rawHeaders) {
    if (Array.isArray(rawHeaders)) {
      for (const h of rawHeaders) { if (h.Name) blobHeaders[h.Name] = h.Value; }
    } else {
      const raw = rawHeaders as any;
      const keys: string[] | undefined = raw.Keys ?? raw.keys;
      const vals: string[] | undefined = raw.Values ?? raw.values;
      if (Array.isArray(keys) && Array.isArray(vals)) {
        keys.forEach((k, i) => { if (k) blobHeaders[k] = vals[i] ?? ''; });
      } else {
        Object.assign(blobHeaders, rawHeaders);
      }
    }
  }

  const uploadRes = await fetch('/api/blob-upload', {
    method: 'POST',
    body: file,
    headers: {
      'X-Blob-Url': Uri,
      'X-Blob-Headers': btoa(JSON.stringify(blobHeaders)),
      'Content-Type': file.type || 'application/octet-stream',
      ...(RequiresAuth ? { 'X-Blob-Auth': `Bearer ${token}` } : {}),
    },
  });
  await assertOk(uploadRes, 'File upload');
}

// ── Step 2: Start process ─────────────────────────────────────────────────────
async function startProcess(
  token: string,
  fileArg: { ID: string; FullName: string; MimeType: string; Metadata: { size: string } }
): Promise<string> {
  const res = await fetch(
    `${ORCH}/odata/Jobs/UiPath.Server.Configuration.OData.StartJobs`,
    {
      method: 'POST',
      headers: { ...orchHeaders(token, FOLDER_ID), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        startInfo: {
          ReleaseKey: PROCESS_KEY,
          Strategy: 'ModernJobsCount',
          JobsCount: 1,
          InputArguments: JSON.stringify({ file: fileArg, incomingFile: fileArg.FullName }),
        },
      }),
    }
  );
  await assertOk(res, 'Start process');
  const data = await res.json();
  const job = data.value?.[0];
  if (!job?.Key) throw new Error('Process did not return a job key.');
  return job.Key as string;
}

// ── Step 3: Poll until done, then return output ───────────────────────────────
async function pollForCompletion(
  jobKey: string,
  token: string,
  deadline: number
): Promise<string | null> {
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));

    const res = await fetch(
      `${ORCH}/odata/Jobs/UiPath.Server.Configuration.OData.GetByKey(identifier=${jobKey})` +
      `?$select=State,OutputArguments,Key`,
      { headers: orchHeaders(token, FOLDER_ID) }
    );
    if (!res.ok) continue;

    const job = await res.json() as { State: JobState; OutputArguments: string | null };

    if (job.State === 'Successful') {
      if (!job.OutputArguments) return '(Process completed with no output)';
      try {
        const out = JSON.parse(job.OutputArguments);
        const val = out['outputSummary'] ?? out['OutputSummary'] ?? out['summary'] ?? out['Summary'] ?? out['result'] ?? out['Result'] ?? out['output'] ?? out['Output'];
        return val !== undefined ? String(val) : JSON.stringify(out, null, 2);
      } catch {
        return job.OutputArguments;
      }
    }

    if (job.State === 'Faulted') throw new Error(`Process faulted — check Orchestrator logs for job ${jobKey}.`);
    if (job.State === 'Stopped') throw new Error('Process was stopped before completing.');
  }
  throw new Error('Process timed out after 5 minutes.');
}

// ─────────────────────────────────────────────────────────────────────────────

// Highlights acronyms and renders paragraphs from a flat summary string
function SummaryContent({ text }: { text: string }) {
  // Split into sentences on ". ", "! ", or "? "
  const sentences = text.match(/[^.!?]+[.!?]+["']?/g) ?? [text];

  // Group every 2 sentences into a paragraph
  const paragraphs: string[][] = [];
  for (let i = 0; i < sentences.length; i += 2) {
    paragraphs.push(sentences.slice(i, i + 2));
  }

  // Highlight all-caps acronyms (SSO, GDPR, RBAC, etc.)
  function highlight(sentence: string): React.ReactNode[] {
    const parts = sentence.split(/(\b[A-Z]{2,}\b)/g);
    return parts.map((part, i) =>
      /^\b[A-Z]{2,}\b$/.test(part)
        ? (
          <mark key={i} className="bg-blue-50 text-blue-700 font-semibold rounded px-0.5 not-italic">
            {part}
          </mark>
        )
        : part
    );
  }

  return (
    <div className="space-y-4">
      {paragraphs.map((group, i) => (
        <p key={i} className="text-sm text-gray-700 leading-7">
          {group.map((s, j) => <span key={j}>{highlight(s.trim())} </span>)}
        </p>
      ))}
    </div>
  );
}

function StatusBadge({ status }: { status: UploadStatus }) {
  const map: Record<UploadStatus, { label: string; classes: string }> = {
    idle: { label: '', classes: '' },
    uploading: { label: 'Uploading file…', classes: 'bg-blue-50 text-blue-700 border-blue-200' },
    starting: { label: 'Starting process…', classes: 'bg-blue-50 text-blue-700 border-blue-200' },
    processing: { label: 'Processing…', classes: 'bg-yellow-50 text-yellow-700 border-yellow-200' },
    success: { label: 'Done', classes: 'bg-green-50 text-green-700 border-green-200' },
    error: { label: 'Failed', classes: 'bg-red-50 text-red-700 border-red-200' },
  };
  const { label, classes } = map[status];
  if (!label) return null;
  return (
    <span className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium border ${classes}`}>
      {(status === 'uploading' || status === 'starting' || status === 'processing') && (
        <span className="inline-block w-3 h-3 border-2 border-current border-t-transparent rounded-full animate-spin" />
      )}
      {label}
    </span>
  );
}

export function FileSummary() {
  const { sdk } = useAuth();
  const [status, setStatus] = useState<UploadStatus>('idle');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [summary, setSummary] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [jobKey, setJobKey] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const isRunning = status === 'uploading' || status === 'starting' || status === 'processing';

  const reset = () => { setStatus('idle'); setSelectedFile(null); setSummary(null); setErrorMessage(null); setJobKey(null); };

  const handleFileChange = (file: File | null) => {
    if (!file) return;
    setSelectedFile(file);
    setSummary(null);
    setErrorMessage(null);
    setStatus('idle');
  };

  const onInputChange = (e: React.ChangeEvent<HTMLInputElement>) => handleFileChange(e.target.files?.[0] ?? null);

  const onDrop = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    handleFileChange(e.dataTransfer.files?.[0] ?? null);
  }, []);

  const handleRun = async () => {
    if (!selectedFile || !sdk) return;
    if (!FOLDER_ID || !BUCKET_ID || !PROCESS_KEY) {
      setErrorMessage('Missing configuration. Set VITE_UIPATH_FOLDER_ID, VITE_UIPATH_BUCKET_ID, and VITE_UIPATH_PROCESS_KEY in your .env file.');
      setStatus('error');
      return;
    }

    const token = sdk.getToken();
    if (!token) { setErrorMessage('Not authenticated. Please sign in again.'); setStatus('error'); return; }

    setErrorMessage(null);
    setSummary(null);

    try {
      // Step 1 – upload file to bucket
      setStatus('uploading');
      await uploadFileToBucket(selectedFile, selectedFile.name, token);

      // Step 2 – start the RPA process with the file reference
      setStatus('starting');
      const key = await startProcess(token, {
        ID: BUCKET_IDENTIFIER,
        FullName: selectedFile.name,
        MimeType: selectedFile.type || 'application/octet-stream',
        Metadata: { size: String(selectedFile.size) },
      });
      setJobKey(key);

      // Step 3 – poll until done, then show the summary
      setStatus('processing');
      const result = await pollForCompletion(key, token, Date.now() + POLL_TIMEOUT_MS);
      setSummary(result);
      setStatus('success');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
      setStatus('error');
    }
  };

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      <div>
        <h2 className="text-2xl font-semibold text-gray-900">File Summary</h2>
        <p className="mt-1 text-sm text-gray-500">
          Upload a file to a UiPath Storage Bucket, run the summary process, and view the result here.
        </p>
      </div>

      <div
        onDragOver={e => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={onDrop}
        onClick={() => !isRunning && fileInputRef.current?.click()}
        className={`relative flex flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed p-10 transition-colors cursor-pointer select-none
          ${isRunning ? 'cursor-not-allowed opacity-60' : ''}
          ${dragOver ? 'border-blue-400 bg-blue-50' : 'border-gray-300 bg-white hover:border-blue-400 hover:bg-blue-50'}`}
      >
        <input ref={fileInputRef} type="file" className="hidden" onChange={onInputChange} disabled={isRunning} />
        <svg className="w-10 h-10 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
            d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12" />
        </svg>
        {selectedFile ? (
          <div className="text-center">
            <p className="font-medium text-gray-800 truncate max-w-xs">{selectedFile.name}</p>
            <p className="text-xs text-gray-500 mt-0.5">{(selectedFile.size / 1024).toFixed(1)} KB</p>
          </div>
        ) : (
          <div className="text-center">
            <p className="font-medium text-gray-700">Drop a file here, or click to browse</p>
            <p className="text-xs text-gray-400 mt-0.5">Any file type accepted</p>
          </div>
        )}
      </div>

      <div className="flex items-center gap-4">
        <button
          onClick={handleRun}
          disabled={!selectedFile || isRunning}
          className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white shadow-sm
            hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2
            disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {isRunning ? (
            <span className="inline-block w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
          ) : (
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" />
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
          )}
          {isRunning ? 'Running…' : 'Upload & Summarize'}
        </button>

        <StatusBadge status={status} />

        {(status === 'success' || status === 'error') && (
          <button onClick={reset} className="text-sm text-gray-500 hover:text-gray-700 underline underline-offset-2">
            Start over
          </button>
        )}
      </div>

      {jobKey && (
        <p className="text-xs text-gray-400">Job key: <span className="font-mono">{jobKey}</span></p>
      )}

      {status === 'error' && errorMessage && (
        <div className="flex gap-3 rounded-lg border border-red-200 bg-red-50 p-4">
          <svg className="w-5 h-5 text-red-500 flex-shrink-0 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          <p className="text-sm text-red-700">{errorMessage}</p>
        </div>
      )}

      {status === 'success' && summary !== null && (
        <div className="rounded-xl border border-blue-100 bg-white shadow-sm overflow-hidden">
          {/* Header */}
          <div className="flex items-center justify-between px-5 py-4 bg-gradient-to-r from-blue-600 to-blue-500">
            <div className="flex items-center gap-2.5">
              <svg className="w-5 h-5 text-white/80" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
              </svg>
              <div>
                <h3 className="text-sm font-semibold text-white">Document Summary</h3>
                {selectedFile && (
                  <p className="text-xs text-blue-100 mt-0.5 truncate max-w-xs">{selectedFile.name}</p>
                )}
              </div>
            </div>
            <button
              onClick={() => navigator.clipboard.writeText(summary)}
              className="flex items-center gap-1.5 text-xs text-white/80 hover:text-white bg-white/10 hover:bg-white/20 rounded-md px-2.5 py-1.5 transition-colors"
            >
              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
              </svg>
              Copy
            </button>
          </div>

          {/* Stats bar */}
          <div className="flex items-center gap-6 px-5 py-2.5 bg-blue-50 border-b border-blue-100">
            <span className="text-xs text-blue-600 font-medium">
              {summary.split(/\s+/).filter(Boolean).length} words
            </span>
            <span className="text-xs text-blue-600 font-medium">
              ~{Math.ceil(summary.split(/\s+/).filter(Boolean).length / 200)} min read
            </span>
          </div>

          {/* Summary body */}
          <div className="p-6">
            <SummaryContent text={summary} />
          </div>
        </div>
      )}
    </div>
  );
}
