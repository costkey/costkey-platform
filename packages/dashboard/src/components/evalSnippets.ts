/** Code to copy for running evals: from the console (serve), or once from a script. */

export type SnippetLanguage = "python" | "typescript";

const PYTHON_JUDGE = `# Any model of yours: says whether an answer means the same as the expected one.
def judge(prompt):
    reply = client.messages.create(
        model="claude-haiku-5-5",
        max_tokens=1000,
        messages=[{"role": "user", "content": prompt}],
    )
    return "".join(block.text for block in reply.content if block.type == "text")`;

const TYPESCRIPT_JUDGE = `// Any model of yours: says whether an answer means the same as the expected one.
const judge = async (prompt: string) => {
  const reply = await anthropic.messages.create({
    model: "claude-haiku-5-5",
    max_tokens: 1000,
    messages: [{ role: "user", content: prompt }],
  });
  return reply.content.map((block) => (block.type === "text" ? block.text : "")).join("");
};`;

const PYTHON_START = `import anthropic, costkey
from my_app import support_agent  # your agent

costkey.init()  # COSTKEY_DSN and COSTKEY_API_TOKEN
client = anthropic.Anthropic()

${PYTHON_JUDGE}
`;

const TYPESCRIPT_START = `import Anthropic from "@anthropic-ai/sdk";
import { CostKey } from "costkey";
import { supportAgent } from "./agent"; // your agent

CostKey.init({ dsn: process.env.COSTKEY_DSN }); // and COSTKEY_API_TOKEN
const anthropic = new Anthropic();

${TYPESCRIPT_JUDGE}
`;

/** Stays connected, so people can start evals from the console. */
export function serveSnippet(language: SnippetLanguage): string {
  return language === "python"
    ? `${PYTHON_START}
# item.text is the question; item.input is the case's full input, such as JSON.
costkey.serve_evals(
    {"support-agent": lambda item: support_agent.ask(item.text)},
    judge=judge,
)`
    : `${TYPESCRIPT_START}
// item.text is the question; item.input is the case's full input, such as JSON.
CostKey.serveEvals({
  targets: { "support-agent": (item) => supportAgent.ask(item.text) },
  judge,
});`;
}

/** Runs the dataset once, such as in CI. */
export function evalScript(language: SnippetLanguage, datasetName: string): string {
  const name = JSON.stringify(datasetName);
  return language === "python"
    ? `${PYTHON_START}
summary = costkey.run_eval(
    ${name},
    lambda item: support_agent.ask(item.text),
    judge=judge,
)
print(f"{summary.passed} of {summary.scored} passed")
raise SystemExit(1 if summary.failed or summary.errors else 0)`
    : `${TYPESCRIPT_START}
const summary = await CostKey.runEval({
  dataset: ${name},
  task: (item) => supportAgent.ask(item.text),
  judge,
});
console.log(\`\${summary.passed} of \${summary.scored} passed\`);
await CostKey.shutdown();
process.exit(summary.failed || summary.errors ? 1 : 0);`;
}
