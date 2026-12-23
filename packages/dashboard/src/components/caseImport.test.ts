import { describe, expect, it } from "vitest";
import { answerText, fieldText, fieldValue, parseCases } from "./caseImport";

describe("reading written cases", () => {
  it("reads a CSV with quotes, commas, line breaks and other column names", () => {
    expect(parseCases('\uFEFFQuestion,Expected Answer,Tag\r\n"Can I get a refund, please?","Yes: ""30 days""\nfrom delivery",refunds\r\nHours?,,\r\n')).toEqual([
      { input: "Can I get a refund, please?", expected: 'Yes: "30 days"\nfrom delivery', label: "refunds" },
      { input: "Hours?" },
    ]);
    expect(parseCases('input\texpected\n{"orderId": 7}\t{"status": "lost"}')).toEqual([{ input: { orderId: 7 }, expected: { status: "lost" } }]);
  });

  it("reads JSON Lines and JSON lists, and prefers expected over output", () => {
    expect(parseCases('{"input": "Hi", "output": "old", "expected": "Hello"}\n\n{"question": {"id": 1}, "note": "n"}')).toEqual([{ input: "Hi", expected: "Hello" }, { input: { id: 1 }, note: "n" }]);
    expect(parseCases('[{"input": "Hi", "expected": false}]')).toEqual([{ input: "Hi", expected: false }]);
    expect(parseCases("  ")).toEqual([]);
  });

  it("says what to fix", () => {
    expect(() => parseCases("What are your hours?,9 to 5")).toThrow(/first row must name the columns/);
    expect(() => parseCases("input,expected\n,9 to 5")).toThrow("Row 2 has no input");
    expect(() => parseCases('{"input": "a"}\n{oops}')).toThrow("Line 2 isn't valid JSON");
    expect(() => parseCases('["a"]')).toThrow("Item 1 isn't an object");
  });

  it("keeps typed text, and reads typed JSON", () => {
    expect(fieldValue(' {"a": 1} ')).toEqual({ a: 1 });
    expect(fieldValue("[sic] what?")).toBe("[sic] what?");
    expect(fieldValue("42")).toBe("42");
    expect(fieldText({ a: 1 })).toBe('{\n  "a": 1\n}');
  });

  it("shows the text of an answer", () => {
    expect(answerText("Hello")).toBe("Hello");
    expect(answerText({ content: [{ type: "text", text: "Hi" }] })).toBe("Hi");
    expect(answerText('{"choices":[{"message":{"content":"Yo"}}]}')).toBe("Yo");
    expect(answerText({ status: "lost" })).toContain('"status"');
    expect(answerText(null)).toBe("");
  });
});
