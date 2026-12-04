import type { RetryHint } from '../judge/retry-redactor.js';

/** What the Builder is told. A retry adds only what `redactForRetry` let through: approved labels and coarse categories. */
export function builderPrompt(task: string, hint: RetryHint | null): string {
  const lines = [
    'You are the Builder for a verified coding task. Implement the task in the current directory (/workspace), which holds the',
    "repository's committed files. You have no network access. Do not ask questions: make the change, then stop.",
    'Your changes are judged afterwards by tests that you cannot see.',
    '',
    'Task:',
    task,
  ];
  if (hint && hint.unmet.length > 0) {
    lines.push('', 'Your previous attempt is still in the directory. It did not meet these requirements:');
    for (const u of hint.unmet) lines.push(`- ${u.requirementLabel} (${u.failureCategory})`);
  }
  return `${lines.join('\n')}\n`;
}
