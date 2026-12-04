/**
 * Key handling in the model runner, against a local mock server:
 *
 *   npx tsx scripts/dev/key-rotation-test.ts
 *
 * A key the provider rejects is skipped and the other keys answer; a retired
 * model (404) is not retried; all keys rejected gives a clear error.
 */
import { createServer } from "node:http";
import { AddressInfo } from "node:net";
import { callModel } from "../../src/server/llm/run";
import { AiSettings, UsageBreakdown } from "../../src/types";

const seen: { key: string; model: string }[] = [];
const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    const key = String(req.headers.authorization || "").replace("Bearer ", "");
    const model = String((JSON.parse(raw || "{}") as { model?: string }).model);
    seen.push({ key, model });
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (key.startsWith("bad")) return send(401, { error: { message: "Incorrect API key provided", code: "invalid_api_key" } });
    if (model === "retired") return send(404, { error: { message: "This model is unavailable for free. The paid version is available now" } });
    return send(200, { choices: [{ message: { content: '{"ok":true}' }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
  });
});

const settings = (keys: string[], port: number): AiSettings =>
  ({
    providers: [{ id: "p", name: "Mock", kind: "openai", preset: "custom", baseUrl: `http://127.0.0.1:${port}`, apiKeys: keys }],
    reader: { providerId: "p", model: "good" },
    translator: { providerId: "p", model: "good" },
  }) as unknown as AiSettings;

const request = { parts: [{ type: "text" as const, text: "hi" }], schema: { type: "object" } };
let failed = 0;
const check = (name: string, pass: boolean, detail: string) => {
  if (!pass) failed += 1;
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}  (${detail})`);
};

const main = async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const usage: UsageBreakdown[] = [];

  // 1. The rejected key comes first; the call must still succeed on the next one.
  seen.length = 0;
  let ai = settings(["bad-1", "good-1", "good-2"], port);
  const first = await callModel({ ai, choice: ai.translator, stage: "translation", request, usage }).catch((error: Error) => error);
  check("a rejected key is skipped, another key answers", !(first instanceof Error) && seen.length === 2 && seen[0].key === "bad-1", `${seen.length} requests: ${seen.map((entry) => entry.key).join(" -> ")}`);

  // 2. The same key is not tried again on the next call.
  seen.length = 0;
  await callModel({ ai, choice: ai.translator, stage: "translation", request, usage });
  check("the rejected key stays skipped on later calls", seen.length === 1 && seen[0].key !== "bad-1", seen.map((entry) => entry.key).join(" -> "));

  // 3. Every key rejected: one clear error, no retry rounds.
  seen.length = 0;
  ai = settings(["bad-2", "bad-3"], port);
  const allBad = await callModel({ ai, choice: ai.translator, stage: "translation", request, usage }).catch((error: Error) => error);
  check("all keys rejected: clear error after one try each", allBad instanceof Error && /rejected as invalid/.test(allBad.message) && seen.length === 2, `${seen.length} requests; ${allBad instanceof Error ? allBad.message.slice(0, 80) : "no error"}`);

  // 4. A retired model answers 404 once and goes straight to the fallback.
  seen.length = 0;
  ai = settings(["good-3"], port);
  const retired = await callModel({ ai, choice: { providerId: "p", model: "retired" }, fallback: { providerId: "p", model: "good" }, stage: "translation", request, usage });
  check("a retired model (404) is not retried, the fallback answers", retired.fallbackUsed && seen.length === 2, seen.map((entry) => entry.model).join(" -> "));

  server.close();
  console.log(`\n${4 - failed}/4 passed`);
  process.exit(failed ? 1 : 0);
};
void main();
