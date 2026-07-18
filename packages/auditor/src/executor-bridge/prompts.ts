/**
 * Placeholder executor system prompt used until the real prompt is authored
 * in a later step. The bridge substitutes resolvedConfig.systemPrompt when
 * the caller provides one via audit config.
 */
export const PLACEHOLDER_EXECUTOR_PROMPT =
  'You are a security-focused code reading assistant. ' +
  'Use the tools provided to read files, search the codebase, and investigate ' +
  'the task you are given. When you have gathered enough information, ' +
  'respond with a concise summary of your findings.';
