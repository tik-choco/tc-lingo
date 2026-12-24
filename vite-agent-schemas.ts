import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canonicalJson } from '@tik-choco/mistlib-mcp/wire'
import { normalizePath, type Plugin } from 'vite'
import { toolSchemas } from './src/lib/agent-tools/schemas.ts'

const mcpDir = dirname(fileURLToPath(import.meta.resolve('@tik-choco/mistlib-mcp/mcp')))

/** CommonJS replacement for the SDK's schema.js with validators generated now. */
export async function generateSchemaModule(): Promise<string> {
  const schemaFile = join(mcpDir, 'schema.js')
  const sdkRequire = createRequire(schemaFile)
  const { Ajv2020 } = sdkRequire('ajv/dist/2020.js')
  const standaloneCode = sdkRequire('ajv/dist/standalone/index.js').default
  const { compileSchema } = await import(pathToFileURL(schemaFile).href)
  // Same options as the SDK's own instance.
  const ajv = new Ajv2020({
    strict: true, validateFormats: false, allErrors: false, addUsedSchema: false,
    code: { source: true },
  })
  for (const [name, schema] of Object.entries(toolSchemas)) {
    compileSchema(schema) // Keep the SDK's schema restrictions at build time.
    ajv.addSchema(schema, name)
  }
  const validators = Object.entries(toolSchemas).map(([name, schema]) =>
    `[${JSON.stringify(canonicalJson(schema))}, exports.${name}]`)
  return `${standaloneCode(ajv)}
const { canonicalJson } = require("../wire/json.js");
const validators = new Map([${validators.join(',\n')}]);
exports.compileSchema = function (schema) {
  const validate = validators.get(canonicalJson(schema));
  if (!validate) throw new TypeError("No precompiled validator for tool schema");
  return validate;
};`
}

/** The SDK compiles schemas with Ajv's `new Function` when a tool is registered
 * and has no validator injection API. The production CSP forbids that, so swap
 * in validators generated at build time. */
export function precompileAgentSchemas(): Plugin {
  const serverId = normalizePath(join(mcpDir, 'server.js'))
  // Resolve Ajv's generated CommonJS helper imports from the SDK's directory.
  const generatedId = normalizePath(join(mcpDir, 'schema.generated.cjs'))
  let replaced = false
  return {
    name: 'tc-lingo:agent-schemas',
    apply: 'build',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source === './schema.js' && importer && normalizePath(importer) === serverId) {
        replaced = true
        return generatedId
      }
    },
    load(id) {
      if (id === generatedId) return generateSchemaModule()
    },
    buildEnd(error) {
      if (!error && !replaced) throw new Error('mistlib-mcp schema import changed; agent tools would break under the CSP')
    },
  }
}
