import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compileSchema } from "../node_modules/@tik-choco/mistlib-mcp/dist/mcp/schema.js";
import { toolSchemas } from "../src/lib/agent-tools/schemas";
import { lingoTools } from "../src/lib/agent-tools/tools";
import { generateSchemaModule } from "../vite-agent-schemas";
import { insertPolicy } from "../vite-csp";

const hash = (text: string) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;

describe("content security policy", () => {
  it("allows exactly the inline scripts and precedes every script", () => {
    const html = `<!doctype html>\n<html><head>\n<meta charset="UTF-8" />\n<!-- <script>old()</script> -->\n` +
      `<script type="module" src="/a.js"></script><script>\r\n  theme();\r\n</script></head><body></body></html>`;
    const result = insertPolicy(html);
    const [meta, policy] = result.match(/\n {4}<meta http-equiv="Content-Security-Policy" content="([^"]+)" \/>/)!;
    expect(policy).toBe(`script-src 'self' 'wasm-unsafe-eval' ${hash("\n  theme();\n")}; object-src 'none'; base-uri 'none'; worker-src blob:`);
    expect(result.indexOf(meta)).toBeLessThan(result.indexOf("<script"));
    expect(result.replace(meta, "")).toBe(html);
  });

  it("refuses a template without a head", () => {
    expect(() => insertPolicy("<p>")).toThrow("<head>");
  });
});

describe("precompiled agent-tool schemas", () => {
  it("covers every registered tool", () => {
    expect(Object.fromEntries(lingoTools.map(tool => [tool.name, tool.definition.inputSchema]))).toEqual(toolSchemas);
  });

  it("validates like the SDK without generating code at runtime", async () => {
    const source = await generateSchemaModule();
    expect(source).not.toMatch(/new Function|\beval\(/);
    const sdk = fileURLToPath(new URL("../node_modules/@tik-choco/mistlib-mcp/dist/mcp/schema.js", import.meta.url));
    const module = { exports: {} as { compileSchema: typeof compileSchema } };
    new Function("module", "exports", "require", source)(module, module.exports, createRequire(sdk));
    const inputs = [
      {}, null, [], "text", { limit: 1 }, { limit: 0 }, { limit: 101 }, { limit: 1.5 }, { limit: "1" }, { extra: 1 },
      { deck: "" }, { deck: "English", query: "", cursor: "x" }, { front: "a" }, { front: "a", meaning: "b" },
      { front: "", meaning: "b" }, { front: "a", meaning: "b", reading: 1 },
    ];
    for (const schema of Object.values(toolSchemas)) {
      const expected = compileSchema(schema);
      const actual = module.exports.compileSchema(schema);
      expect(inputs.map(input => actual(input))).toEqual(inputs.map(input => expected(input)));
    }
    expect(() => module.exports.compileSchema({ type: "object" })).toThrow("No precompiled validator");
  });
});
