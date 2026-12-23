/** Reading written cases out of what a person types, pastes or uploads. */

export interface WrittenCase {
  input: unknown;
  expected?: unknown;
  label?: string;
  note?: string;
}

const COLUMNS: Record<keyof WrittenCase, string[]> = {
  input: ["input", "question", "prompt", "query", "message"],
  expected: ["expected", "expected_output", "expected_answer", "expectedoutput", "expectedanswer", "answer", "output", "golden", "ideal", "reference"],
  label: ["label", "tag", "category", "topic"],
  note: ["note", "notes", "comment"],
};

/** What someone typed: JSON when it is an object or list, otherwise the text itself. */
export function fieldValue(text: string): unknown {
  const trimmed = text.trim();
  if (/^[[{]/.test(trimmed)) {
    try { return JSON.parse(trimmed); } catch { /* plain text that starts with a bracket */ }
  }
  return trimmed;
}

/** A value as text to edit or show. */
export function fieldText(value: unknown): string {
  if (value === null || value === undefined) return "";
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

/** Rows of a CSV or TSV, with quoted fields, doubled quotes and line breaks inside quotes. */
export function parseTable(text: string, separator: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (quoted) {
      if (char !== "\"") field += char;
      else if (text[index + 1] === "\"") { field += "\""; index++; }
      else quoted = false;
    } else if (char === "\"" && field === "") quoted = true;
    else if (char === separator) { row.push(field); field = ""; }
    else if (char === "\n") { row.push(field.replace(/\r$/, "")); rows.push(row); row = []; field = ""; }
    else field += char;
  }
  if (field !== "" || row.length > 0) { row.push(field.replace(/\r$/, "")); rows.push(row); }
  return rows.filter((cells) => cells.some((cell) => cell.trim() !== ""));
}

function columnFor(name: string): keyof WrittenCase | null {
  const key = name.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return (Object.keys(COLUMNS) as Array<keyof WrittenCase>).find((column) => COLUMNS[column].includes(key)) ?? null;
}

function fromRecord(record: Record<string, unknown>, where: string): WrittenCase {
  const result: Partial<WrittenCase> = {};
  // The columns' own order decides, so "expected" wins over "output" when a file has both.
  for (const column of Object.keys(COLUMNS) as Array<keyof WrittenCase>) {
    const key = COLUMNS[column].map((name) => Object.keys(record).find((entry) => entry.trim().toLowerCase().replace(/[\s-]+/g, "_") === name)).find((entry) => entry !== undefined);
    const value = key === undefined ? undefined : record[key];
    if (value === undefined || value === null || value === "") continue;
    if (column === "label" || column === "note") result[column] = String(value);
    else result[column] = value;
  }
  if (result.input === undefined) throw new Error(`${where} has no input`);
  return result as WrittenCase;
}

/**
 * Cases from CSV or TSV with a header row, a JSON list, or JSON Lines.
 * Throws with what to fix when it can't be read.
 */
export function parseCases(source: string): WrittenCase[] {
  const text = source.replace(/^\uFEFF/, "").trim();
  if (!text) return [];
  if (text.startsWith("[")) {
    let list: unknown;
    try { list = JSON.parse(text); } catch { throw new Error("This looks like a JSON list, but it isn't valid JSON"); }
    return (list as unknown[]).map((entry, index) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`Item ${index + 1} isn't an object with an input`);
      return fromRecord(entry as Record<string, unknown>, `Item ${index + 1}`);
    });
  }
  if (text.startsWith("{")) {
    return text.split("\n").map((line, index) => ({ line: line.trim(), number: index + 1 })).filter(({ line }) => line).map(({ line, number }) => {
      let entry: unknown;
      try { entry = JSON.parse(line); } catch { throw new Error(`Line ${number} isn't valid JSON`); }
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`Line ${number} isn't an object with an input`);
      return fromRecord(entry as Record<string, unknown>, `Line ${number}`);
    });
  }
  const firstLine = text.split("\n", 1)[0]!;
  const [header, ...rows] = parseTable(text, firstLine.includes("\t") ? "\t" : ",");
  if (!header!.some((name) => columnFor(name) === "input")) throw new Error("The first row must name the columns, with one called input (or question)");
  return rows.map((cells, index) => fromRecord(
    Object.fromEntries(header!.map((name, column) => [name, columnFor(name) === "input" || columnFor(name) === "expected" ? fieldValue(cells[column] ?? "") : (cells[column] ?? "").trim()])),
    `Row ${index + 2}`,
  ));
}

/** The text in an answer: a string, a model response's text, or JSON. */
export function answerText(value: unknown): string {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (parsed && typeof parsed === "object") return answerText(parsed);
    } catch { /* plain text */ }
    return value;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const body = value as { content?: unknown; choices?: unknown; output_text?: unknown };
    const blocks = Array.isArray(body.content) ? body.content : [];
    const choices = Array.isArray(body.choices) ? body.choices : [];
    const parts = [
      ...blocks.map((block) => (block as { text?: unknown } | null)?.text),
      ...choices.map((choice) => (choice as { message?: { content?: unknown } } | null)?.message?.content),
      body.output_text,
    ].filter((part): part is string => typeof part === "string" && part !== "");
    if (parts.length > 0) return parts.join("\n");
  }
  return fieldText(value);
}
