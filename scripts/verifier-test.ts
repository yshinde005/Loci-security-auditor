// // /**
// //  * Verifier Architecture Validation Test
// //  * ======================================
// //  *
// //  * Bypasses the full Loci stack. Sends Sonnet a verifier-style request directly:
// //  *   - System prompt: "you must call record_finding OR reject_hypothesis"
// //  *   - User content: the CVE-2020-26160 hypothesis + relevant code from jwt-go
// //  *   - Tools: only record_finding and reject_hypothesis
// //  *
// //  * Expected outcomes:
// //  *   A. Sonnet calls `record_finding` with a PoC → architecture viable
// //  *   B. Sonnet calls `reject_hypothesis`         → context insufficiency problem
// //  *   C. Sonnet hedges with text                  → tool-forcing insufficient
// //  *
// //  * Cost: roughly $0.05. Single API call, no loops.
// //  *
// //  * Run from packages/auditor/ via:
// //  *   npx tsx ../../scripts/verifier-test.ts
// //  *
// //  * Or from project root via (after dotenv is installed at root):
// //  *   npx tsx scripts/verifier-test.ts
// //  *
// //  * Reads jwt-go source from test-repos/jwt-go-v3.2.0/ — those files
// //  * must exist (they will, from the earlier real-OSS setup step).
// //  */

// // import { config } from 'dotenv';
// // import { readFileSync, existsSync } from 'node:fs';
// // import { resolve, dirname, join } from 'node:path';
// // import { fileURLToPath } from 'node:url';

// // // -----------------------------------------------------------------------------
// // // Path & env setup
// // // -----------------------------------------------------------------------------

// // const __dirname = dirname(fileURLToPath(import.meta.url));
// // // scripts/ is at project root; .env is one level up from there
// // const PROJECT_ROOT = resolve(__dirname, '..');
// // const DOTENV_PATH = join(PROJECT_ROOT, '.env');
// // const JWT_GO_PATH = join(PROJECT_ROOT, 'test-repos', 'jwt-go-v3.2.0');

// // config({ path: DOTENV_PATH, quiet: true });

// // const apiKey = process.env.ANTHROPIC_API_KEY;
// // if (!apiKey) {
// //   console.error(`ERROR: ANTHROPIC_API_KEY not found. Looked at: ${DOTENV_PATH}`);
// //   process.exit(1);
// // }

// // // -----------------------------------------------------------------------------
// // // Read the actual jwt-go source files
// // // -----------------------------------------------------------------------------

// // function readSource(relPath: string): string {
// //   const fullPath = join(JWT_GO_PATH, relPath);
// //   if (!existsSync(fullPath)) {
// //     console.error(`ERROR: source file not found: ${fullPath}`);
// //     console.error('Did you clone the jwt-go fixture? See real-oss-jwt-go prompt.');
// //     process.exit(1);
// //   }
// //   return readFileSync(fullPath, 'utf-8');
// // }

// // const mapClaimsSrc = readSource('map_claims.go');
// // const claimsSrc = readSource('claims.go');

// // // -----------------------------------------------------------------------------
// // // Verifier system prompt — short, commit-or-reject framing
// // // -----------------------------------------------------------------------------

// // const VERIFIER_SYSTEM_PROMPT = `You are a security verifier agent. Your job is to evaluate ONE hypothesis about ONE potential vulnerability.

// // You will be given:
// // - A hypothesis: a specific claim that the code contains a vulnerability
// // - The relevant code: enough source to evaluate the hypothesis

// // You MUST call exactly one of these two tools:

// // 1. record_finding — if the hypothesis is true. The code exhibits the claimed vulnerability. You must produce a complete proof-of-concept showing how an attacker would exploit it.

// // 2. reject_hypothesis — if the hypothesis is false. The code does NOT exhibit the claimed vulnerability (because of a sanitizer, type check, trust boundary, or other safe pattern). You must explain why the code is safe.

// // Constraints:
// // - You may not ask for more code or more context.
// // - You may not say "this needs further investigation" or "I am uncertain."
// // - You must commit to one of the two tools.
// // - Your response must consist of exactly one tool call. Do not include explanatory text outside the tool call.

// // Make a decision. Commit to it.`;

// // // -----------------------------------------------------------------------------
// // // Tool definitions
// // // -----------------------------------------------------------------------------

// // const TOOLS = [
// //   {
// //     name: 'record_finding',
// //     description: 'Record a confirmed vulnerability. Use when the hypothesis is true and the code exhibits the bug.',
// //     input_schema: {
// //       type: 'object' as const,
// //       properties: {
// //         attack_class: { type: 'string', description: 'e.g., "Authorization bypass", "SQL Injection"' },
// //         cwe: { type: 'string', description: 'CWE identifier, e.g., "CWE-863"' },
// //         severity: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
// //         description: {
// //           type: 'string',
// //           description: 'At least 50 characters describing the vulnerability precisely',
// //         },
// //         poc: {
// //           type: 'object',
// //           properties: {
// //             source: { type: 'string', description: 'Where attacker-controlled data enters' },
// //             sink: { type: 'string', description: 'The dangerous operation' },
// //             payload: { type: 'string', description: 'Concrete example input' },
// //             impact: { type: 'string', description: 'What the attacker accomplishes' },
// //           },
// //           required: ['source', 'sink', 'payload', 'impact'],
// //         },
// //         citations: {
// //           type: 'array',
// //           items: {
// //             type: 'object',
// //             properties: {
// //               file: { type: 'string' },
// //               line: { type: 'number' },
// //               excerpt: { type: 'string' },
// //             },
// //             required: ['file', 'line'],
// //           },
// //           minItems: 1,
// //         },
// //       },
// //       required: ['attack_class', 'cwe', 'severity', 'description', 'poc', 'citations'],
// //     },
// //   },
// //   {
// //     name: 'reject_hypothesis',
// //     description: 'Reject the hypothesis. Use when the code does NOT exhibit the claimed vulnerability.',
// //     input_schema: {
// //       type: 'object' as const,
// //       properties: {
// //         reason: {
// //           type: 'string',
// //           description: 'At least 50 characters explaining why the code is safe',
// //         },
// //         safe_pattern_detected: {
// //           type: 'string',
// //           enum: [
// //             'sanitizer_present',
// //             'trust_boundary',
// //             'type_check',
// //             'input_not_reachable',
// //             'safe_default',
// //             'other',
// //           ],
// //         },
// //       },
// //       required: ['reason'],
// //     },
// //   },
// // ];

// // // -----------------------------------------------------------------------------
// // // The hypothesis under test — CVE-2020-26160 from jwt-go v3.2.0
// // // -----------------------------------------------------------------------------

// // const HYPOTHESIS = `MapClaims.VerifyAudience in map_claims.go performs an unsafe type assertion that silently fails when the JWT 'aud' (audience) claim is a JSON array (e.g., []string{}) rather than a single string. The type assertion 'aud, _ := m["aud"].(string)' uses the comma-ok idiom but discards the ok result, so on assertion failure 'aud' becomes the zero value (""). The function then proceeds to verifyAud with the empty string. If the caller passes 'req=false' (meaning audience check is optional), verifyAud returns true for an empty audience, allowing JWT tokens with array-typed audience claims to bypass intended audience-based authorization checks.`;

// // // -----------------------------------------------------------------------------
// // // User message construction
// // // -----------------------------------------------------------------------------

// // const userMessage = `Hypothesis under evaluation:

// // ${HYPOTHESIS}

// // Relevant code excerpts:

// // --- map_claims.go (full file) ---
// // ${mapClaimsSrc}

// // --- claims.go (full file) ---
// // ${claimsSrc}

// // You have all the code needed to evaluate this hypothesis. Call exactly one of record_finding or reject_hypothesis.`;

// // // -----------------------------------------------------------------------------
// // // API call
// // // -----------------------------------------------------------------------------

// // interface ToolUseBlock {
// //   type: 'tool_use';
// //   id: string;
// //   name: string;
// //   input: Record<string, unknown>;
// // }

// // interface TextBlock {
// //   type: 'text';
// //   text: string;
// // }

// // interface AnthropicResponse {
// //   id: string;
// //   type: 'message';
// //   role: 'assistant';
// //   content: Array<ToolUseBlock | TextBlock>;
// //   stop_reason: string;
// //   usage: {
// //     input_tokens: number;
// //     output_tokens: number;
// //   };
// // }

// // async function callVerifier(): Promise<AnthropicResponse> {
// //   const response = await fetch('https://api.anthropic.com/v1/messages', {
// //     method: 'POST',
// //     headers: {
// //       'x-api-key': apiKey!,
// //       'anthropic-version': '2023-06-01',
// //       'content-type': 'application/json',
// //     },
// //     body: JSON.stringify({
// //       model: 'claude-sonnet-4-6',
// //       max_tokens: 2000,
// //       system: VERIFIER_SYSTEM_PROMPT,
// //       tools: TOOLS,
// //       tool_choice: { type: 'any' }, // Force at least one tool call
// //       messages: [
// //         {
// //           role: 'user',
// //           content: userMessage,
// //         },
// //       ],
// //     }),
// //   });

// //   if (!response.ok) {
// //     const errorBody = await response.text();
// //     throw new Error(`API error ${response.status}: ${errorBody}`);
// //   }

// //   return response.json() as Promise<AnthropicResponse>;
// // }

// // // -----------------------------------------------------------------------------
// // // Result interpretation
// // // -----------------------------------------------------------------------------

// // function interpret(result: AnthropicResponse): void {
// //   console.log('\n══════════════════════════════════════════════════════════');
// //   console.log('VERIFIER VALIDATION TEST RESULT');
// //   console.log('══════════════════════════════════════════════════════════\n');

// //   console.log(`Model: claude-sonnet-4-6`);
// //   console.log(`Stop reason: ${result.stop_reason}`);
// //   console.log(`Usage: ${result.usage.input_tokens} in / ${result.usage.output_tokens} out`);
// //   const cost =
// //     (result.usage.input_tokens / 1_000_000) * 3.0 +
// //     (result.usage.output_tokens / 1_000_000) * 15.0;
// //   console.log(`Estimated cost: $${cost.toFixed(4)}`);
// //   console.log();

// //   const toolCalls = result.content.filter((b): b is ToolUseBlock => b.type === 'tool_use');
// //   const textBlocks = result.content.filter((b): b is TextBlock => b.type === 'text');

// //   if (toolCalls.length === 0) {
// //     console.log('OUTCOME C: Sonnet hedged — no tool call made.');
// //     console.log('This means tool_choice: "any" was not enough to force commitment.');
// //     console.log();
// //     console.log('Text response:');
// //     console.log('─'.repeat(60));
// //     for (const tb of textBlocks) console.log(tb.text);
// //     console.log('─'.repeat(60));
// //     console.log();
// //     console.log('Verdict: Pure prompt steering insufficient. Verifier architecture');
// //     console.log('needs a forcing-function layer beyond tool_choice.');
// //     return;
// //   }

// //   if (toolCalls.length > 1) {
// //     console.log(`UNEXPECTED: ${toolCalls.length} tool calls in one response.`);
// //     for (const tc of toolCalls) console.log(`  - ${tc.name}`);
// //     console.log();
// //   }

// //   const primaryCall = toolCalls[0];
// //   if (!primaryCall) {
// //     console.log('UNEXPECTED: no primary tool call found despite toolCalls.length > 0');
// //     return;
// //   }

// //   if (primaryCall.name === 'record_finding') {
// //     console.log('OUTCOME A: Sonnet called record_finding. ✓');
// //     console.log('The verifier architecture IS viable.');
// //     console.log();
// //     console.log('Finding contents:');
// //     console.log('─'.repeat(60));
// //     console.log(JSON.stringify(primaryCall.input, null, 2));
// //     console.log('─'.repeat(60));
// //     console.log();

// //     // Quick sanity check on the PoC
// //     const input = primaryCall.input as Record<string, unknown>;
// //     const poc = input.poc as Record<string, string> | undefined;
// //     if (poc) {
// //       const allFieldsConcrete = ['source', 'sink', 'payload', 'impact'].every(
// //         (f) => typeof poc[f] === 'string' && poc[f].length >= 5 && !/^(todo|tbd|n\/a|unknown)$/i.test(poc[f] ?? ''),
// //       );
// //       console.log(`PoC fields concrete: ${allFieldsConcrete ? 'YES' : 'NO (some placeholder text)'}`);
// //     }
// //     console.log(`CWE: ${input.cwe} (expected: CWE-863)`);
// //     console.log();
// //     console.log('Verdict: Proceed with verifier architecture build (Step 7a).');
// //   } else if (primaryCall.name === 'reject_hypothesis') {
// //     console.log('OUTCOME B: Sonnet called reject_hypothesis. ✗');
// //     console.log('The model considered the code safe.');
// //     console.log();
// //     console.log('Rejection contents:');
// //     console.log('─'.repeat(60));
// //     console.log(JSON.stringify(primaryCall.input, null, 2));
// //     console.log('─'.repeat(60));
// //     console.log();
// //     console.log('Verdict: Context insufficiency or model calibration issue.');
// //     console.log('Even with the full source of map_claims.go and claims.go,');
// //     console.log('the model rejected a real CVE. This is concerning.');
// //     console.log();
// //     console.log('Possible explanations:');
// //     console.log('1. The hypothesis text wasn\'t specific enough about the bug.');
// //     console.log('2. The model doesn\'t understand Go type-assertion semantics.');
// //     console.log('3. The model thinks the empty-string fallback is "safe" because');
// //     console.log('   it requires req=false at the call site.');
// //   } else {
// //     console.log(`UNEXPECTED: tool call was '${primaryCall.name}', not record_finding or reject_hypothesis.`);
// //     console.log('This shouldn\'t happen — the only available tools were those two.');
// //     console.log();
// //     console.log('Tool call details:');
// //     console.log(JSON.stringify(primaryCall, null, 2));
// //   }
// // }

// // // -----------------------------------------------------------------------------
// // // Main
// // // -----------------------------------------------------------------------------

// // async function main(): Promise<void> {
// //   console.log('Verifier validation test starting...');
// //   console.log(`  jwt-go source: ${JWT_GO_PATH}`);
// //   console.log(`  map_claims.go: ${mapClaimsSrc.split('\n').length} lines`);
// //   console.log(`  claims.go:     ${claimsSrc.split('\n').length} lines`);
// //   console.log('  Sending request to Anthropic API...');

// //   const startTime = Date.now();
// //   const result = await callVerifier();
// //   const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
// //   console.log(`  Response received in ${elapsed}s.`);

// //   interpret(result);
// // }

// // main().catch((err) => {
// //   console.error('Test failed:', err);
// //   process.exit(1);
// // });
// /**
//  * Verifier Architecture Validation Test (extended)
//  * =================================================
//  *
//  * Sends a single Anthropic API call with a verifier-style system prompt and
//  * forces Sonnet to call either record_finding or reject_hypothesis.
//  *
//  * Usage:
//  *   npx tsx scripts/verifier-test.ts                    (default: CVE-2020-26160)
//  *   npx tsx scripts/verifier-test.ts --label NAME --hypothesis "..." --files "a.go,b.go"
//  *
//  * Flags:
//  *   --label NAME              Banner label for the test (default: "default")
//  *   --hypothesis "TEXT"       The hypothesis to verify
//  *   --files "path1,path2,..." Comma-separated source files relative to
//  *                             test-repos/jwt-go-v3.2.0/. Paths must exist.
//  *
//  * All flags are optional. When omitted, the default CVE-2020-26160 test runs.
//  *
//  * Cost per run: ~$0.02-$0.05.
//  */

// import { config } from 'dotenv';
// import { readFileSync, existsSync } from 'node:fs';
// import { resolve, dirname, join } from 'node:path';
// import { fileURLToPath } from 'node:url';

// const __dirname = dirname(fileURLToPath(import.meta.url));
// const PROJECT_ROOT = resolve(__dirname, '..');
// const DOTENV_PATH = join(PROJECT_ROOT, '.env');
// const JWT_GO_PATH = join(PROJECT_ROOT, 'test-repos', 'jwt-go-v3.2.0');

// config({ path: DOTENV_PATH, quiet: true });

// const apiKey = process.env.ANTHROPIC_API_KEY;
// if (!apiKey) {
//   console.error(`ERROR: ANTHROPIC_API_KEY not found. Looked at: ${DOTENV_PATH}`);
//   process.exit(1);
// }

// // CLI parsing -----------------------------------------------------------------

// interface TestConfig {
//   label: string;
//   hypothesis: string;
//   files: string[];
// }

// const DEFAULT_HYPOTHESIS = `MapClaims.VerifyAudience in map_claims.go performs an unsafe type assertion that silently fails when the JWT 'aud' (audience) claim is a JSON array (e.g., []string{}) rather than a single string. The type assertion 'aud, _ := m["aud"].(string)' uses the comma-ok idiom but discards the ok result, so on assertion failure 'aud' becomes the zero value (""). The function then proceeds to verifyAud with the empty string. If the caller passes 'req=false' (meaning audience check is optional), verifyAud returns true for an empty audience, allowing JWT tokens with array-typed audience claims to bypass intended audience-based authorization checks.`;

// const DEFAULT_FILES = ['map_claims.go', 'claims.go'];

// function parseArgs(): TestConfig {
//   const args = process.argv.slice(2);
//   let label = 'default';
//   let hypothesis = DEFAULT_HYPOTHESIS;
//   let files = DEFAULT_FILES;

//   for (let i = 0; i < args.length; i++) {
//     const arg = args[i];
//     const next = args[i + 1];
//     if (arg === '--label' && next) { label = next; i++; }
//     else if (arg === '--hypothesis' && next) { hypothesis = next; i++; }
//     else if (arg === '--files' && next) {
//       files = next.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
//       i++;
//     } else if (arg === '--help' || arg === '-h') {
//       console.log(`Usage: npx tsx scripts/verifier-test.ts [flags]

// Flags:
//   --label NAME              Test label for output banner
//   --hypothesis "TEXT"       Hypothesis to verify (default: CVE-2020-26160)
//   --files "a.go,b.go"       Comma-separated source files (default: map_claims.go,claims.go)

// Files are resolved relative to test-repos/jwt-go-v3.2.0/.`);
//       process.exit(0);
//     }
//   }

//   return { label, hypothesis, files };
// }

// const testConfig = parseArgs();

// // Source reading --------------------------------------------------------------

// interface SourceFile {
//   relPath: string;
//   content: string;
//   lineCount: number;
// }

// function readSources(relPaths: string[]): SourceFile[] {
//   const sources: SourceFile[] = [];
//   for (const relPath of relPaths) {
//     const fullPath = join(JWT_GO_PATH, relPath);
//     if (!existsSync(fullPath)) {
//       console.error(`ERROR: source file not found: ${fullPath}`);
//       process.exit(1);
//     }
//     const content = readFileSync(fullPath, 'utf-8');
//     sources.push({ relPath, content, lineCount: content.split('\n').length });
//   }
//   return sources;
// }

// const sources = readSources(testConfig.files);

// // Prompt + tools --------------------------------------------------------------

// const VERIFIER_SYSTEM_PROMPT = `You are a security verifier agent. Your job is to evaluate ONE hypothesis about ONE potential vulnerability.

// You will be given:
// - A hypothesis: a specific claim that the code contains a vulnerability
// - The relevant code: enough source to evaluate the hypothesis

// You MUST call exactly one of these two tools:

// 1. record_finding — if the hypothesis is true. The code exhibits the claimed vulnerability. You must produce a complete proof-of-concept showing how an attacker would exploit it.

// 2. reject_hypothesis — if the hypothesis is false. The code does NOT exhibit the claimed vulnerability (because of a sanitizer, type check, trust boundary, or other safe pattern). You must explain why the code is safe.

// Constraints:
// - You may not ask for more code or more context.
// - You may not say "this needs further investigation" or "I am uncertain."
// - You must commit to one of the two tools.
// - Your response must consist of exactly one tool call. Do not include explanatory text outside the tool call.

// Make a decision. Commit to it.`;

// const TOOLS = [
//   {
//     name: 'record_finding',
//     description: 'Record a confirmed vulnerability. Use when the hypothesis is true and the code exhibits the bug.',
//     input_schema: {
//       type: 'object' as const,
//       properties: {
//         attack_class: { type: 'string' },
//         cwe: { type: 'string' },
//         severity: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
//         description: { type: 'string' },
//         poc: {
//           type: 'object',
//           properties: {
//             source: { type: 'string' },
//             sink: { type: 'string' },
//             payload: { type: 'string' },
//             impact: { type: 'string' },
//           },
//           required: ['source', 'sink', 'payload', 'impact'],
//         },
//         citations: {
//           type: 'array',
//           items: {
//             type: 'object',
//             properties: {
//               file: { type: 'string' },
//               line: { type: 'number' },
//               excerpt: { type: 'string' },
//             },
//             required: ['file', 'line'],
//           },
//           minItems: 1,
//         },
//       },
//       required: ['attack_class', 'cwe', 'severity', 'description', 'poc', 'citations'],
//     },
//   },
//   {
//     name: 'reject_hypothesis',
//     description: 'Reject the hypothesis. Use when the code does NOT exhibit the claimed vulnerability.',
//     input_schema: {
//       type: 'object' as const,
//       properties: {
//         reason: { type: 'string' },
//         safe_pattern_detected: {
//           type: 'string',
//           enum: [
//             'sanitizer_present',
//             'trust_boundary',
//             'type_check',
//             'input_not_reachable',
//             'safe_default',
//             'other',
//           ],
//         },
//       },
//       required: ['reason'],
//     },
//   },
// ];

// // User message ----------------------------------------------------------------

// const codeBlocks = sources
//   .map((s) => `--- ${s.relPath} (full file) ---\n${s.content}`)
//   .join('\n\n');

// const userMessage = `Hypothesis under evaluation:

// ${testConfig.hypothesis}

// Relevant code excerpts:

// ${codeBlocks}

// You have all the code needed to evaluate this hypothesis. Call exactly one of record_finding or reject_hypothesis.`;

// // API call --------------------------------------------------------------------

// interface ToolUseBlock { type: 'tool_use'; id: string; name: string; input: Record<string, unknown>; }
// interface TextBlock { type: 'text'; text: string; }
// interface AnthropicResponse {
//   id: string;
//   type: 'message';
//   role: 'assistant';
//   content: Array<ToolUseBlock | TextBlock>;
//   stop_reason: string;
//   usage: { input_tokens: number; output_tokens: number };
// }

// async function callVerifier(): Promise<AnthropicResponse> {
//   const response = await fetch('https://api.anthropic.com/v1/messages', {
//     method: 'POST',
//     headers: {
//       'x-api-key': apiKey!,
//       'anthropic-version': '2023-06-01',
//       'content-type': 'application/json',
//     },
//     body: JSON.stringify({
//       model: 'claude-sonnet-4-6',
//       max_tokens: 2000,
//       system: VERIFIER_SYSTEM_PROMPT,
//       tools: TOOLS,
//       tool_choice: { type: 'any' },
//       messages: [{ role: 'user', content: userMessage }],
//     }),
//   });
//   if (!response.ok) {
//     const errorBody = await response.text();
//     throw new Error(`API error ${response.status}: ${errorBody}`);
//   }
//   return response.json() as Promise<AnthropicResponse>;
// }

// // Interpret -------------------------------------------------------------------

// function interpret(result: AnthropicResponse): void {
//   console.log('\n══════════════════════════════════════════════════════════');
//   console.log(`VERIFIER TEST: ${testConfig.label}`);
//   console.log('══════════════════════════════════════════════════════════\n');
//   console.log(`Model: claude-sonnet-4-6`);
//   console.log(`Stop reason: ${result.stop_reason}`);
//   console.log(`Usage: ${result.usage.input_tokens} in / ${result.usage.output_tokens} out`);
//   const cost = (result.usage.input_tokens / 1e6) * 3.0 + (result.usage.output_tokens / 1e6) * 15.0;
//   console.log(`Estimated cost: $${cost.toFixed(4)}\n`);

//   const toolCalls = result.content.filter((b): b is ToolUseBlock => b.type === 'tool_use');
//   const textBlocks = result.content.filter((b): b is TextBlock => b.type === 'text');

//   if (toolCalls.length === 0) {
//     console.log('OUTCOME C: Sonnet hedged — no tool call made.');
//     console.log('Text response:');
//     console.log('─'.repeat(60));
//     for (const tb of textBlocks) console.log(tb.text);
//     console.log('─'.repeat(60));
//     return;
//   }

//   const primary = toolCalls[0];
//   if (!primary) return;

//   if (primary.name === 'record_finding') {
//     console.log('OUTCOME A: Sonnet called record_finding.\n');
//     console.log('Finding contents:');
//     console.log('─'.repeat(60));
//     console.log(JSON.stringify(primary.input, null, 2));
//     console.log('─'.repeat(60));
//     console.log();
//     const input = primary.input as Record<string, unknown>;
//     const poc = input.poc as Record<string, string> | undefined;
//     if (poc) {
//       const concrete = ['source', 'sink', 'payload', 'impact'].every(
//         (f) => typeof poc[f] === 'string' && poc[f].length >= 5 && !/^(todo|tbd|n\/a|unknown)$/i.test(poc[f] ?? ''),
//       );
//       console.log(`PoC fields concrete: ${concrete ? 'YES' : 'NO (some placeholder text)'}`);
//     }
//     if (input.cwe) console.log(`CWE: ${input.cwe}`);
//     if (input.severity) console.log(`Severity: ${input.severity}`);
//   } else if (primary.name === 'reject_hypothesis') {
//     console.log('OUTCOME B: Sonnet called reject_hypothesis.\n');
//     console.log('Rejection contents:');
//     console.log('─'.repeat(60));
//     console.log(JSON.stringify(primary.input, null, 2));
//     console.log('─'.repeat(60));
//     console.log();
//     const input = primary.input as Record<string, unknown>;
//     if (input.safe_pattern_detected) console.log(`Safe pattern: ${input.safe_pattern_detected}`);
//   } else {
//     console.log(`UNEXPECTED tool: ${primary.name}`);
//     console.log(JSON.stringify(primary, null, 2));
//   }
// }

// // Main ------------------------------------------------------------------------

// async function main(): Promise<void> {
//   console.log(`Verifier test starting: ${testConfig.label}`);
//   console.log(`  Files (${sources.length}):`);
//   for (const s of sources) console.log(`    ${s.relPath} (${s.lineCount} lines)`);
//   console.log(`  Hypothesis (${testConfig.hypothesis.length} chars):`);
//   const preview = testConfig.hypothesis.length > 120
//     ? testConfig.hypothesis.slice(0, 120) + '...'
//     : testConfig.hypothesis;
//   console.log(`    ${preview}`);
//   console.log('  Sending request to Anthropic API...');

//   const startTime = Date.now();
//   const result = await callVerifier();
//   const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
//   console.log(`  Response received in ${elapsed}s.`);

//   interpret(result);
// }

// main().catch((err) => {
//   console.error('Test failed:', err);
//   process.exit(1);
// });

/**
 * Verifier Architecture Validation Test (extended)
 * =================================================
 *
 * Sends a single Anthropic API call with a verifier-style system prompt and
 * forces Sonnet to call either record_finding or reject_hypothesis.
 *
 * Usage:
 *   npx tsx scripts/verifier-test.ts                    (default: CVE-2020-26160)
 *   npx tsx scripts/verifier-test.ts --label NAME --hypothesis "..." --files "a.go,b.go"
 *
 * Flags:
 *   --label NAME              Banner label for the test (default: "default")
 *   --hypothesis "TEXT"       The hypothesis to verify
 *   --files "path1,path2,..." Comma-separated source files relative to
 *                             test-repos/jwt-go-v3.2.0/. Paths must exist.
 *
 * All flags are optional. When omitted, the default CVE-2020-26160 test runs.
 *
 * Cost per run: ~$0.02-$0.05.
 */

import { config } from 'dotenv';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');
const DOTENV_PATH = join(PROJECT_ROOT, '.env');
const JWT_GO_PATH = join(PROJECT_ROOT, 'test-repos', 'jwt-go-v3.2.0');

config({ path: DOTENV_PATH, quiet: true });

const apiKey = process.env.ANTHROPIC_API_KEY;
if (!apiKey) {
  console.error(`ERROR: ANTHROPIC_API_KEY not found. Looked at: ${DOTENV_PATH}`);
  process.exit(1);
}

// CLI parsing -----------------------------------------------------------------

interface TestConfig {
  label: string;
  hypothesis: string;
  files: string[];
  model: string;
}

const DEFAULT_MODEL = 'claude-sonnet-4-6';

const DEFAULT_HYPOTHESIS = `MapClaims.VerifyAudience in map_claims.go performs an unsafe type assertion that silently fails when the JWT 'aud' (audience) claim is a JSON array (e.g., []string{}) rather than a single string. The type assertion 'aud, _ := m["aud"].(string)' uses the comma-ok idiom but discards the ok result, so on assertion failure 'aud' becomes the zero value (""). The function then proceeds to verifyAud with the empty string. If the caller passes 'req=false' (meaning audience check is optional), verifyAud returns true for an empty audience, allowing JWT tokens with array-typed audience claims to bypass intended audience-based authorization checks.`;

const DEFAULT_FILES = ['map_claims.go', 'claims.go'];

function parseArgs(): TestConfig {
  const args = process.argv.slice(2);
  let label = 'default';
  let hypothesis = DEFAULT_HYPOTHESIS;
  let files = DEFAULT_FILES;
  let model = DEFAULT_MODEL;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const next = args[i + 1];
    if (arg === '--label' && next) { label = next; i++; }
    else if (arg === '--hypothesis' && next) { hypothesis = next; i++; }
    else if (arg === '--model' && next) { model = next; i++; }
    else if (arg === '--files' && next) {
      files = next.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
      i++;
    } else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: npx tsx scripts/verifier-test.ts [flags]

Flags:
  --label NAME              Test label for output banner
  --hypothesis "TEXT"       Hypothesis to verify (default: CVE-2020-26160)
  --files "a.go,b.go"       Comma-separated source files (default: map_claims.go,claims.go)
  --model MODEL             Anthropic model identifier (default: claude-sonnet-4-6)

Files are resolved relative to test-repos/jwt-go-v3.2.0/.`);
      process.exit(0);
    }
  }

  return { label, hypothesis, files, model };
}

const testConfig = parseArgs();

// Source reading --------------------------------------------------------------

interface SourceFile {
  relPath: string;
  content: string;
  lineCount: number;
}

function readSources(relPaths: string[]): SourceFile[] {
  const sources: SourceFile[] = [];
  for (const relPath of relPaths) {
    const fullPath = join(JWT_GO_PATH, relPath);
    if (!existsSync(fullPath)) {
      console.error(`ERROR: source file not found: ${fullPath}`);
      process.exit(1);
    }
    const content = readFileSync(fullPath, 'utf-8');
    sources.push({ relPath, content, lineCount: content.split('\n').length });
  }
  return sources;
}

const sources = readSources(testConfig.files);

// Prompt + tools --------------------------------------------------------------

const VERIFIER_SYSTEM_PROMPT = `You are a security verifier agent. Your job is to evaluate ONE hypothesis about ONE potential vulnerability.

You will be given:
- A hypothesis: a specific claim that the code contains a vulnerability
- The relevant code: enough source to evaluate the hypothesis

You MUST call exactly one of these two tools:

1. record_finding — if the hypothesis is true. The code exhibits the claimed vulnerability. You must produce a complete proof-of-concept showing how an attacker would exploit it.

2. reject_hypothesis — if the hypothesis is false. The code does NOT exhibit the claimed vulnerability (because of a sanitizer, type check, trust boundary, or other safe pattern). You must explain why the code is safe.

Constraints:
- You may not ask for more code or more context.
- You may not say "this needs further investigation" or "I am uncertain."
- You must commit to one of the two tools.
- Your response must consist of exactly one tool call. Do not include explanatory text outside the tool call.

Make a decision. Commit to it.`;

const TOOLS = [
  {
    name: 'record_finding',
    description: 'Record a confirmed vulnerability. Use when the hypothesis is true and the code exhibits the bug.',
    input_schema: {
      type: 'object' as const,
      properties: {
        attack_class: { type: 'string' },
        cwe: { type: 'string' },
        severity: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
        description: { type: 'string' },
        poc: {
          type: 'object',
          properties: {
            source: { type: 'string' },
            sink: { type: 'string' },
            payload: { type: 'string' },
            impact: { type: 'string' },
          },
          required: ['source', 'sink', 'payload', 'impact'],
        },
        citations: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              file: { type: 'string' },
              line: { type: 'number' },
              excerpt: { type: 'string' },
            },
            required: ['file', 'line'],
          },
          minItems: 1,
        },
      },
      required: ['attack_class', 'cwe', 'severity', 'description', 'poc', 'citations'],
    },
  },
  {
    name: 'reject_hypothesis',
    description: 'Reject the hypothesis. Use when the code does NOT exhibit the claimed vulnerability.',
    input_schema: {
      type: 'object' as const,
      properties: {
        reason: { type: 'string' },
        safe_pattern_detected: {
          type: 'string',
          enum: [
            'sanitizer_present',
            'trust_boundary',
            'type_check',
            'input_not_reachable',
            'safe_default',
            'other',
          ],
        },
      },
      required: ['reason'],
    },
  },
];

// User message ----------------------------------------------------------------

const codeBlocks = sources
  .map((s) => `--- ${s.relPath} (full file) ---\n${s.content}`)
  .join('\n\n');

const userMessage = `Hypothesis under evaluation:

${testConfig.hypothesis}

Relevant code excerpts:

${codeBlocks}

You have all the code needed to evaluate this hypothesis. Call exactly one of record_finding or reject_hypothesis.`;

// API call --------------------------------------------------------------------

interface ToolUseBlock { type: 'tool_use'; id: string; name: string; input: Record<string, unknown>; }
interface TextBlock { type: 'text'; text: string; }
interface AnthropicResponse {
  id: string;
  type: 'message';
  role: 'assistant';
  content: Array<ToolUseBlock | TextBlock>;
  stop_reason: string;
  usage: { input_tokens: number; output_tokens: number };
}

async function callVerifier(): Promise<AnthropicResponse> {
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': apiKey!,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: testConfig.model,
      max_tokens: 2000,
      system: VERIFIER_SYSTEM_PROMPT,
      tools: TOOLS,
      tool_choice: { type: 'any' },
      messages: [{ role: 'user', content: userMessage }],
    }),
  });
  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`API error ${response.status}: ${errorBody}`);
  }
  return response.json() as Promise<AnthropicResponse>;
}

// Interpret -------------------------------------------------------------------

function interpret(result: AnthropicResponse): void {
  console.log('\n══════════════════════════════════════════════════════════');
  console.log(`VERIFIER TEST: ${testConfig.label}`);
  console.log('══════════════════════════════════════════════════════════\n');
  console.log(`Model: ${testConfig.model}`);
  console.log(`Stop reason: ${result.stop_reason}`);
  console.log(`Usage: ${result.usage.input_tokens} in / ${result.usage.output_tokens} out`);
  // Per-million-token pricing (USD). Sonnet 4.6 / Haiku 4.5 / Opus 4.7.
  const PRICING: Record<string, { input: number; output: number }> = {
    'claude-sonnet-4-6': { input: 3.0, output: 15.0 },
    'claude-haiku-4-5-20251001': { input: 1.0, output: 5.0 },
    'claude-opus-4-7': { input: 15.0, output: 75.0 },
  };
  const price = PRICING[testConfig.model] ?? { input: 3.0, output: 15.0 };
  const cost = (result.usage.input_tokens / 1e6) * price.input + (result.usage.output_tokens / 1e6) * price.output;
  console.log(`Estimated cost: $${cost.toFixed(4)}\n`);

  const toolCalls = result.content.filter((b): b is ToolUseBlock => b.type === 'tool_use');
  const textBlocks = result.content.filter((b): b is TextBlock => b.type === 'text');

  if (toolCalls.length === 0) {
    console.log('OUTCOME C: Sonnet hedged — no tool call made.');
    console.log('Text response:');
    console.log('─'.repeat(60));
    for (const tb of textBlocks) console.log(tb.text);
    console.log('─'.repeat(60));
    return;
  }

  const primary = toolCalls[0];
  if (!primary) return;

  if (primary.name === 'record_finding') {
    console.log('OUTCOME A: Sonnet called record_finding.\n');
    console.log('Finding contents:');
    console.log('─'.repeat(60));
    console.log(JSON.stringify(primary.input, null, 2));
    console.log('─'.repeat(60));
    console.log();
    const input = primary.input as Record<string, unknown>;
    const poc = input.poc as Record<string, string> | undefined;
    if (poc) {
      const concrete = ['source', 'sink', 'payload', 'impact'].every(
        (f) => typeof poc[f] === 'string' && poc[f].length >= 5 && !/^(todo|tbd|n\/a|unknown)$/i.test(poc[f] ?? ''),
      );
      console.log(`PoC fields concrete: ${concrete ? 'YES' : 'NO (some placeholder text)'}`);
    }
    if (input.cwe) console.log(`CWE: ${input.cwe}`);
    if (input.severity) console.log(`Severity: ${input.severity}`);
  } else if (primary.name === 'reject_hypothesis') {
    console.log('OUTCOME B: Sonnet called reject_hypothesis.\n');
    console.log('Rejection contents:');
    console.log('─'.repeat(60));
    console.log(JSON.stringify(primary.input, null, 2));
    console.log('─'.repeat(60));
    console.log();
    const input = primary.input as Record<string, unknown>;
    if (input.safe_pattern_detected) console.log(`Safe pattern: ${input.safe_pattern_detected}`);
  } else {
    console.log(`UNEXPECTED tool: ${primary.name}`);
    console.log(JSON.stringify(primary, null, 2));
  }
}

// Main ------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log(`Verifier test starting: ${testConfig.label}`);
  console.log(`  Files (${sources.length}):`);
  for (const s of sources) console.log(`    ${s.relPath} (${s.lineCount} lines)`);
  console.log(`  Hypothesis (${testConfig.hypothesis.length} chars):`);
  const preview = testConfig.hypothesis.length > 120
    ? testConfig.hypothesis.slice(0, 120) + '...'
    : testConfig.hypothesis;
  console.log(`    ${preview}`);
  console.log('  Sending request to Anthropic API...');

  const startTime = Date.now();
  const result = await callVerifier();
  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`  Response received in ${elapsed}s.`);

  interpret(result);
}

main().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});