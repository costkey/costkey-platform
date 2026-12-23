---
title: Datasets and evals
description: Write the questions and answers you expect, then run them through your own agent or workflow from the console.
---

# Datasets and evals

A dataset is a list of cases: an input, and the answer you expect. An eval runs
every case through your agent or workflow and checks each answer. Use it to see
whether a new prompt, model or tool made things better before you ship it.

Your code never runs on CostKey. Your own process connects to CostKey, takes
the runs people start in the console, and sends the answers back. Your model
keys stay with you.

Running evals from the console needs CostKey server 0.7.46 or later, and the
Python SDK 0.10.0 or the TypeScript SDK 0.9.0.

## Add cases

Create a dataset under **Datasets**, then click **Add cases**.

- **Write one.** Type the input and the expected answer.
- **Import.** Paste or upload CSV, JSON or JSON Lines with `input` and
  `expected` columns. `label` and `note` are optional.
- **From a real run.** Open a call or run and choose **Add to dataset**.
  Add the answer it should have given.
- **From a coding agent.** Ask Claude Code or Cursor to write cases
  [over MCP](./mcp#datasets).

```csv
input,expected,label
Can I return an opened item?,"Yes, within 30 days of delivery",refunds
Do you ship to Canada?,"Yes, in 5 to 7 days",shipping
```

For a workflow, the input and the expected answer can be JSON, such as
`{"orderId": 7}` and `{"status": "shipped"}`. Importing a case whose input is
already in the dataset updates it.

## Connect your code

Click **Run eval** on a dataset. The panel creates a token and shows the code.
Each target is a name and a function that answers one case.

```python
import anthropic, costkey
from my_app import support_agent

costkey.init()  # COSTKEY_DSN and COSTKEY_API_TOKEN
client = anthropic.Anthropic()

def judge(prompt):
    reply = client.messages.create(
        model="claude-haiku-5-5",
        max_tokens=1000,
        messages=[{"role": "user", "content": prompt}],
    )
    return "".join(block.text for block in reply.content if block.type == "text")

costkey.serve_evals(
    {"support-agent": lambda item: support_agent.ask(item.text)},
    judge=judge,
)
```

```ts
CostKey.serveEvals({
  targets: { "support-agent": (item) => supportAgent.ask(item.text) },
  judge,
});
```

`item.text` is the question. `item.input` is the full input, such as the JSON a
workflow takes. Leave the process running wherever your agent already works: a
laptop, a container, a private network. It only makes outbound requests to your
CostKey server.

Any connected process that serves a target can take its runs. Give your laptop
its own name, such as `support-agent-dev`, so it doesn't take runs meant for
staging.

:::note
An eval calls your real agent. If it sends email or changes orders, point it at
test accounts.
:::

## Run and read an eval

Pick the target, name the run if you like, and click **Run eval**. Progress
shows on the dataset, and you can cancel. Open a run to see each answer next to
the expected one, why it passed or failed, how long it took, and what it cost.

A run nobody picks up in an hour is marked failed. So is one whose process
stops; the answers it had finished are kept.

## How answers are checked

| The case expects | It passes when |
| --- | --- |
| Text, with a `judge` | The judge says the answer gives the same information. |
| Text, without a `judge` | The answer contains the expected text. Case and spacing don't matter. |
| JSON | The answer has those fields and values. Extra fields are fine. |
| Nothing | It isn't scored. You still see the answer. |

The judge is a call to a model of yours. Its cost is tracked, but isn't counted
in the eval's cost. If the judge fails, the case is left unscored rather than
failed. To check answers your own way, pass a `score` function on the target.

## Run in CI

`run_eval` (Python) and `CostKey.runEval` (TypeScript) run a dataset once and
return the results, with nothing to keep running:

```python
summary = costkey.run_eval("Support questions", lambda item: support_agent.ask(item.text), judge=judge)
raise SystemExit(1 if summary.failed or summary.errors else 0)
```

Check `errors` as well as `failed`: a case the judge couldn't score is an
error. These runs show up on the dataset next to the ones started in the
console.
