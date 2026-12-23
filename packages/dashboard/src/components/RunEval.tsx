import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Check, Copy, KeyRound, Play, X } from "lucide-react";
import { cancelEvalJob, listEvalTargets, startEvalJob, type EvalJob, type EvalTarget } from "../datasetsApi";
import { createAgentToken } from "../settingsApi";
import { Panel } from "./ConsolePrimitives";
import { isActive } from "./useEvalJobs";
import { evalScript, serveSnippet, type SnippetLanguage } from "./evalSnippets";

const TARGETS_MS = 3000;
const RECENT_MS = 60 * 60 * 1000;

/** Runs in progress, and how the latest one ended. */
export function EvalJobs({ projectId, datasetId, jobs, onChanged }: { projectId: string; datasetId: string; jobs: EvalJob[]; onChanged: () => void }) {
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [now] = useState(() => Date.now());
  const active = jobs.filter(isActive);
  const latest = jobs[0];
  const ended = latest && !isActive(latest) && latest.state !== "cancelled" && latest.id !== dismissed && latest.finishedAt && now - Date.parse(latest.finishedAt) < RECENT_MS ? latest : null;
  if (active.length === 0 && !ended) return null;
  return <div className="ck-eval-jobs" role="status">
    {active.map((job) => <div key={job.id} className="ck-eval-job">
      <span><b>{job.name ?? job.target}</b> {job.state === "queued" ? `is waiting for ${job.target} to pick it up` : job.total == null ? "is starting" : `has run ${job.done} of ${job.total} cases`}</span>
      <progress value={job.total ? job.done : undefined} max={job.total || 1} aria-label={`Progress of ${job.name ?? job.target}`} />
      <button className="ck-button ck-button-quiet" type="button" onClick={() => void cancelEvalJob(projectId, job.id).catch(() => undefined).then(onChanged)}>Cancel</button>
    </div>)}
    {ended && <div className={`ck-eval-job is-${ended.state}`}>
      <span><b>{ended.name ?? ended.target}</b> {ended.state === "completed" ? "finished" : `failed: ${ended.error ?? "unknown error"}`}</span>
      {ended.executionId && <Link className="ck-button ck-button-secondary" to={`/datasets/${datasetId}/evals/${encodeURIComponent(ended.executionId)}`}>See results</Link>}
      <button className="ck-button ck-button-quiet ck-icon-button" type="button" aria-label="Dismiss" onClick={() => setDismissed(ended.id)}><X size={14} /></button>
    </div>}
  </div>;
}

function Snippet({ name, code }: { name: string; code: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return <div className="ck-eval-snippet">
    <div className="ck-eval-snippet-head"><span>{name}</span><button className="ck-eval-copy" type="button" onClick={() => { void navigator.clipboard?.writeText(code).then(() => setCopied(true)); }}>{copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}{copied ? "Copied" : "Copy"}</button></div>
    <pre><code>{code}</code></pre>
  </div>;
}

/** Run the dataset on an agent or workflow that is connected, or connect one. */
export function RunEvalPanel({ projectId, datasetId, datasetName, caseCount, onStarted, onClose }: { projectId: string; datasetId: string; datasetName: string; caseCount: number; onStarted: () => void; onClose: () => void }) {
  const [targets, setTargets] = useState<EvalTarget[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [setup, setSetup] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const load = async (): Promise<void> => {
      try {
        const result = await listEvalTargets(projectId);
        if (cancelled) return;
        setTargets(result.targets);
        setLoadError(null);
      } catch (reason) {
        if (cancelled) return;
        setLoadError(reason instanceof Error ? reason.message : "What's connected couldn't be loaded");
      }
      timer = window.setTimeout(() => void load(), TARGETS_MS);
    };
    void load();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [projectId]);
  const connected = targets !== null && targets.length > 0;
  return <Panel
    className="ck-eval-panel"
    title="Run an eval"
    subtitle="Every case goes through your own code, running in your environment with your model keys."
    actions={<button className="ck-button ck-button-quiet ck-icon-button" type="button" aria-label="Close" onClick={onClose}><X size={16} /></button>}
  >
    {loadError && <p className="ck-ds-error ck-eval-pad" role="alert">{loadError}</p>}
    {connected && <StartEval projectId={projectId} datasetId={datasetId} targets={targets} caseCount={caseCount} onStarted={onStarted} />}
    {connected && <div className="ck-eval-pad"><button className="ck-inline-link ck-eval-link" type="button" aria-expanded={setup} onClick={() => setSetup((value) => !value)}>{setup ? "Hide setup" : "Connect another agent or workflow"}</button></div>}
    {targets !== null && (!connected || setup) && <ConnectCode projectId={projectId} datasetName={datasetName} waiting={!connected} />}
  </Panel>;
}

function StartEval({ projectId, datasetId, targets, caseCount, onStarted }: { projectId: string; datasetId: string; targets: EvalTarget[]; caseCount: number; onStarted: () => void }) {
  const [chosen, setChosen] = useState("");
  const [name, setName] = useState("");
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The chosen one may disconnect while the panel is open.
  const target = targets.find((entry) => entry.name === chosen) ?? targets[0]!;
  async function start(): Promise<void> {
    setStarting(true);
    setError(null);
    try {
      await startEvalJob(projectId, datasetId, { target: target.name, name: name.trim() || undefined });
      setName("");
      onStarted();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "The eval couldn't be started");
    } finally {
      setStarting(false);
    }
  }
  return <form className="ck-ds-form" onSubmit={(event) => { event.preventDefault(); void start(); }}>
    <label><span>Run on</span><select value={target.name} onChange={(event) => setChosen(event.target.value)}>{targets.map((entry) => <option key={entry.name} value={entry.name}>{entry.name}</option>)}</select></label>
    <label><span>Name this run <em>optional</em></span><input value={name} maxLength={120} placeholder="Shorter system prompt" onChange={(event) => setName(event.target.value)} /></label>
    <div className="ck-ds-form-actions"><button className="ck-button ck-button-primary" type="submit" disabled={starting || caseCount === 0}><Play size={13} aria-hidden="true" /> {starting ? "Starting…" : `Run ${caseCount.toLocaleString()} case${caseCount === 1 ? "" : "s"}`}</button></div>
    <p className="ck-eval-connected"><i aria-hidden="true" /> Connected{target.hosts.length > 0 ? ` from ${target.hosts.slice(0, 3).join(", ")}${target.hosts.length > 3 ? ` and ${target.hosts.length - 3} more` : ""}` : ""}{target.description ? `. ${target.description}` : ""}</p>
    {caseCount === 0 && <p className="ck-ds-error">Add a case first.</p>}
    {error && <p className="ck-ds-error" role="alert">{error}</p>}
  </form>;
}

function ConnectCode({ projectId, datasetName, waiting }: { projectId: string; datasetName: string; waiting: boolean }) {
  const [language, setLanguage] = useState<SnippetLanguage>("python");
  const [fromScript, setFromScript] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function createToken(): Promise<void> {
    setCreating(true);
    setError(null);
    try {
      setSecret((await createAgentToken({ name: "Eval runner", projectIds: [projectId], scopes: ["read", "evals"] })).secret);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "The token couldn't be created");
    } finally {
      setCreating(false);
    }
  }
  const extension = language === "python" ? "py" : "ts";
  return <div className="ck-eval-layout">
    <ol className="ck-eval-steps">
      <li><b>Create a token</b><span>{secret
        ? <>Set this where your code runs, next to <code>COSTKEY_DSN</code>. You won't see it again.</>
        : <>It lets your code read this project and run its evals, and nothing else.</>}
        {secret ? <Snippet name=".env" code={`COSTKEY_API_TOKEN=${secret}`} /> : <button className="ck-button ck-button-secondary ck-eval-token" type="button" disabled={creating} onClick={() => void createToken()}><KeyRound size={13} aria-hidden="true" /> {creating ? "Creating…" : "Create token"}</button>}
        {error && <em className="ck-ds-error" role="alert">{error}</em>}</span></li>
      <li><b>Point it at your agent</b><span>Give it a name, and a function that takes a case and returns your agent's or workflow's answer. <code>judge</code> uses a model of yours to compare answers by meaning; without it, an answer must contain the expected text.</span></li>
      <li><b>Start it</b><span>Run it on your laptop, in staging, or next to your app. It connects out to CostKey, so nothing needs to be reachable from here.</span></li>
      {waiting && <li className="is-waiting"><b role="status">Waiting for your code to connect…</b><span>This page notices by itself. Then you can run evals from here.</span></li>}
    </ol>
    <div className="ck-eval-code">
      <div className="ck-eval-code-tabs">
        <div className="ck-segmented" role="group" aria-label="Language">
          <button type="button" className={language === "python" ? "active" : ""} aria-pressed={language === "python"} onClick={() => setLanguage("python")}>Python</button>
          <button type="button" className={language === "typescript" ? "active" : ""} aria-pressed={language === "typescript"} onClick={() => setLanguage("typescript")}>TypeScript</button>
        </div>
        <button className="ck-inline-link ck-eval-link" type="button" onClick={() => setFromScript((value) => !value)}>{fromScript ? "Run from the console instead" : "Run once from a script or CI instead"}</button>
      </div>
      <Snippet name={fromScript ? `run_eval.${extension}` : `evals.${extension}`} code={fromScript ? evalScript(language, datasetName) : serveSnippet(language)} />
    </div>
  </div>;
}
