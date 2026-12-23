import { useState, type ChangeEvent, type KeyboardEvent } from "react";
import { Link } from "react-router-dom";
import { Pencil, Trash2, Upload, X } from "lucide-react";
import { addCases, updateDatasetItem, type DatasetItem } from "../datasetsApi";
import { Panel } from "./ConsolePrimitives";
import { answerText, fieldText, fieldValue, parseCases, type WrittenCase } from "./caseImport";
import { LabelPill } from "./DatasetEvals";

const message = (reason: unknown, fallback: string) => (reason instanceof Error ? reason.message : fallback);

/** Write cases one after another, or import many. */
export function AddCasesPanel({ projectId, datasetId, onAdded, onClose }: { projectId: string; datasetId: string; onAdded: () => void; onClose: () => void }) {
  const [mode, setMode] = useState<"write" | "import">("write");
  return <Panel
    title="Add cases"
    subtitle="A case is what you give your agent or workflow, and what you expect back."
    actions={<><div className="ck-segmented" role="group" aria-label="How to add cases">
      <button type="button" className={mode === "write" ? "active" : ""} aria-pressed={mode === "write"} onClick={() => setMode("write")}>Write</button>
      <button type="button" className={mode === "import" ? "active" : ""} aria-pressed={mode === "import"} onClick={() => setMode("import")}>Import</button>
    </div><button className="ck-button ck-button-quiet ck-icon-button" type="button" aria-label="Close" onClick={onClose}><X size={16} /></button></>}
  >
    {mode === "write" ? <WriteCase projectId={projectId} datasetId={datasetId} onAdded={onAdded} /> : <ImportCases projectId={projectId} datasetId={datasetId} onAdded={onAdded} />}
  </Panel>;
}

interface Fields { input: string; expected: string; label: string }

function CaseFields({ fields, onChange, onSubmit, autoFocus = false, inputLocked = false }: { fields: Fields; onChange: (fields: Fields) => void; onSubmit: () => void; autoFocus?: boolean; inputLocked?: boolean }) {
  const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); onSubmit(); } };
  return <div className="ck-case-fields" onKeyDown={onKeyDown}>
    {!inputLocked && <label><span>Input</span><textarea autoFocus={autoFocus} rows={4} value={fields.input} placeholder="Can I return an opened item?" onChange={(event) => onChange({ ...fields, input: event.target.value })} /></label>}
    <label><span>Expected answer</span><textarea autoFocus={autoFocus && inputLocked} rows={4} value={fields.expected} placeholder="Yes, within 30 days of delivery, for a full refund." onChange={(event) => onChange({ ...fields, expected: event.target.value })} /></label>
    <label className="is-label"><span>Label <em>optional</em></span><input value={fields.label} maxLength={60} placeholder="refunds" onChange={(event) => onChange({ ...fields, label: event.target.value })} /></label>
  </div>;
}

function WriteCase({ projectId, datasetId, onAdded }: { projectId: string; datasetId: string; onAdded: () => void }) {
  const [fields, setFields] = useState<Fields>({ input: "", expected: "", label: "" });
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ text: string; error?: boolean } | null>(null);
  // Counts saves, so the form starts over with the cursor back in Input.
  const [saved, setSaved] = useState(0);
  async function save(): Promise<void> {
    if (!fields.input.trim() || saving) return;
    setSaving(true);
    try {
      const result = await addCases(projectId, datasetId, [{ input: fieldValue(fields.input), expected: fieldValue(fields.expected), label: fields.label.trim() || undefined }]);
      setStatus({ text: result.created ? "Added. Write the next one." : "That input was already here, so its expected answer was updated." });
      setFields({ input: "", expected: "", label: fields.label });
      setSaved((count) => count + 1);
      onAdded();
    } catch (reason) {
      setStatus({ text: message(reason, "The case couldn't be added"), error: true });
    } finally {
      setSaving(false);
    }
  }
  return <form className="ck-case-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
    <CaseFields key={saved} fields={fields} onChange={setFields} onSubmit={() => void save()} autoFocus />
    <div className="ck-case-form-foot">
      <button className="ck-button ck-button-primary" type="submit" disabled={!fields.input.trim() || saving}>{saving ? "Adding…" : "Add case"}</button>
      <span className={status?.error ? "ck-ds-error" : "ck-ds-muted"} role={status?.error ? "alert" : "status"}>{status?.text ?? "For a workflow, write JSON: the answer must have the fields you expect."}</span>
    </div>
  </form>;
}

function ImportCases({ projectId, datasetId, onAdded }: { projectId: string; datasetId: string; onAdded: () => void }) {
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ text: string; error?: boolean } | null>(null);
  let cases: WrittenCase[] = [];
  let problem: string | null = null;
  try { cases = parseCases(text); } catch (reason) { problem = message(reason, "This couldn't be read"); }
  const withoutExpected = cases.filter((entry) => entry.expected === undefined).length;

  async function readFile(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) { setText(await file.text()); setStatus(null); }
  }
  async function save(): Promise<void> {
    setSaving(true);
    let created = 0;
    let updated = 0;
    try {
      // The server takes 500 at a time.
      for (let start = 0; start < cases.length; start += 200) {
        const result = await addCases(projectId, datasetId, cases.slice(start, start + 200));
        created += result.created;
        updated += result.updated;
      }
      setText("");
      setStatus({ text: [created > 0 && `Added ${created.toLocaleString()}`, updated > 0 && `updated ${updated.toLocaleString()} already here`].filter(Boolean).join(", ") + "." });
    } catch (reason) {
      setStatus({ text: `${message(reason, "The cases couldn't be added")}${created + updated > 0 ? ` (${created + updated} were saved; importing again is safe)` : ""}`, error: true });
    } finally {
      setSaving(false);
      onAdded();
    }
  }
  return <div className="ck-case-form">
    <label className="ck-case-import"><span>Paste CSV, JSON or JSON Lines, with <code>input</code> and <code>expected</code> columns. <code>label</code> and <code>note</code> are optional.</span>
      <textarea rows={7} spellCheck={false} value={text} placeholder={"input,expected\nCan I return an opened item?,\"Yes, within 30 days\"\nDo you ship to Canada?,\"Yes, in 5 to 7 days\""} onChange={(event) => { setText(event.target.value); setStatus(null); }} />
    </label>
    <div className="ck-case-form-foot">
      <button className="ck-button ck-button-primary" type="button" disabled={cases.length === 0 || saving} onClick={() => void save()}>{saving ? "Importing…" : cases.length > 0 ? `Import ${cases.length.toLocaleString()} case${cases.length === 1 ? "" : "s"}` : "Import"}</button>
      <label className="ck-button ck-button-secondary ck-case-file"><Upload size={14} aria-hidden="true" /> Choose a file<input type="file" accept=".csv,.tsv,.json,.jsonl,.ndjson,.txt" onChange={(event) => void readFile(event)} /></label>
      <span className={problem || status?.error ? "ck-ds-error" : "ck-ds-muted"} role={problem || status?.error ? "alert" : "status"}>
        {problem ?? status?.text ?? (withoutExpected > 0 ? `${withoutExpected} without an expected answer: ${withoutExpected === 1 ? "it" : "they"} will run, but not be scored.` : "")}
      </span>
    </div>
  </div>;
}

/** One question and its expected answer, edited in place. */
export function CaseRow({ projectId, datasetId, item, onChanged, onRemove }: { projectId: string; datasetId: string; item: DatasetItem; onChanged: () => void; onRemove: () => void }) {
  const [draft, setDraft] = useState<Fields | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const input = item.written ? fieldText(item.input) : item.inputText ?? "";
  const expected = fieldText(item.expected);
  const answered = item.written ? "" : answerText(item.output);

  async function save(): Promise<void> {
    if (!draft || saving || (item.written && !draft.input.trim())) return;
    setSaving(true);
    try {
      await updateDatasetItem(projectId, datasetId, item.id, {
        ...(item.written && draft.input !== input ? { input: fieldValue(draft.input) } : {}),
        expected: draft.expected.trim() ? fieldValue(draft.expected) : null,
        label: draft.label.trim() || item.label,
      });
      setDraft(null);
      setError(null);
      onChanged();
    } catch (reason) {
      setError(message(reason, "The case couldn't be saved"));
    } finally {
      setSaving(false);
    }
  }

  if (draft) {
    return <li className="ck-case is-editing"><form onSubmit={(event) => { event.preventDefault(); void save(); }}>
      {!item.written && <p className="ck-case-text">{input}</p>}
      <CaseFields fields={draft} onChange={setDraft} onSubmit={() => void save()} autoFocus inputLocked={!item.written} />
      <div className="ck-case-form-foot">
        <button className="ck-button ck-button-primary" type="submit" disabled={saving || (item.written && !draft.input.trim())}>{saving ? "Saving…" : "Save"}</button>
        <button className="ck-button ck-button-quiet" type="button" onClick={() => { setDraft(null); setError(null); }}>Cancel</button>
        {error && <span className="ck-ds-error" role="alert">{error}</span>}
      </div>
    </form></li>;
  }
  return <li className="ck-case">
    <div className="ck-case-col"><span className="ck-case-head">Input</span><p className="ck-case-text">{input}</p></div>
    <div className="ck-case-col"><span className="ck-case-head">Expected</span>
      {expected ? <p className="ck-case-text">{expected}</p> : <p className="ck-ds-muted">None, so it runs but isn't scored.</p>}
      {!expected && answered && <p className="ck-case-text ck-ds-muted">It answered: {answered.slice(0, 400)}</p>}
      {item.note && <p className="ck-ds-note">{item.note}</p>}
    </div>
    <div className="ck-case-side">
      <LabelPill label={item.label} />
      {item.traceId && item.sourceEventId && <Link className="ck-inline-link" to={`/traces/${encodeURIComponent(item.traceId)}?call=${encodeURIComponent(item.sourceEventId)}`}>Open call</Link>}
      <span className="ck-case-actions">
        <button className="ck-button ck-button-quiet ck-icon-button" type="button" aria-label="Edit case" onClick={() => setDraft({ input, expected, label: item.label })}><Pencil size={13} /></button>
        <button className={`ck-button ck-button-quiet ck-ds-remove${confirming ? " is-confirming" : ""}`} type="button" aria-label={confirming ? "Click again to remove the case" : "Remove case"} onBlur={() => setConfirming(false)} onClick={() => (confirming ? onRemove() : setConfirming(true))}><Trash2 size={13} aria-hidden="true" />{confirming && "Remove"}</button>
      </span>
    </div>
  </li>;
}
