/**
 * Viva-specific prompt composition (P4.3).
 *
 * Pure constants/functions with zero dependencies beyond the shared context
 * flow: the structured task is APPENDED to the P4.2 system prompt (which
 * already carries the approved, privacy-aware project context). The viva
 * prompt adds NO project content of its own — everything project-specific
 * must come through the approved P4.1b context package.
 *
 * Honesty is a hard instruction: the model must mark anything it cannot
 * ground in the shared context with `needsVerification` instead of
 * inventing files, technologies or deployment details.
 */

/**
 * The shared-context relevance seed. Deliberately broad: viva preparation
 * needs the whole project, so this guides the P4.1b relevance ranking
 * across idea, structure, stack and quality signals instead of one file.
 */
export const VIVA_CONTEXT_QUESTION =
  'Explain this project for exam preparation: purpose and objectives, architecture and design, ' +
  'technology stack, frontend, backend, database, APIs and integration, security, implementation details, ' +
  'testing, deployment, challenges and future scope.';

/** The final user turn — a short command; the TASK rules live in the system prompt. */
export const VIVA_USER_TURN =
  'Generate the viva preparation JSON for this project now, exactly as the TASK rules require.';

/** The fixed list of exam categories the model may draw from. */
const CATEGORY_LIST = [
  'Project Overview',
  'Problem Statement and Objectives',
  'Architecture and Design',
  'Technology Stack',
  'Frontend',
  'Backend',
  'Database',
  'APIs and Integration',
  'Security',
  'Implementation and Code',
  'Testing and Debugging',
  'Deployment',
  'Challenges and Limitations',
  'Future Scope',
];

/**
 * The viva task, appended to the shared-context system prompt.
 * Fixed text — deterministic prompts keep outputs comparable across runs.
 */
export function buildVivaTaskInstructions(): string {
  return [
    'Create a VIVA EXAM PREPARATION for THIS student\'s project described in the shared context above.',
    '',
    'Grounding rules:',
    '- Ground every question and answer in the shared context ONLY. Never invent files, commands, table names, endpoints, version numbers or features that are not visible in the context.',
    '- If the context does not contain enough evidence to answer something accurately, set "needsVerification" to true and use "verificationNote" to say exactly what the student must check in their own code. A marked question is fine — a fabricated answer is not.',
    '',
    'Selection rules:',
    '- Include ONLY categories relevant to the visible project, chosen from this list:',
    CATEGORY_LIST.map((title) => `  * ${title}`).join('\n'),
    '- 3 to 6 questions per included category. Keep the whole set a friendly revision set (roughly 12 to 20 questions), not an encyclopedia.',
    '- Difficulty mix: mostly "beginner", some "intermediate", a few "advanced" — a beginner student must be able to start.',
    '',
    'Answer rules — write like a student would SPEAK to an examiner, simply and concretely:',
    '- "summary" (required): the plain-English answer, 2 to 4 sentences.',
    '- "technical" (optional): the deeper mechanism behind the simple answer.',
    '- "projectConnection" (optional): where this lives in THIS project (real names only if visible in the context).',
    '- "example" (optional): a short concrete walkthrough.',
    '- "followUp" (optional): one likely examiner follow-up question.',
    '',
    'Output rules:',
    '- Respond with ONLY the JSON object below — no markdown fences, no commentary before or after.',
    '{',
    '  "categories": [',
    '    {',
    '      "title": "<category title exactly as listed above>",',
    '      "questions": [',
    '        {',
    '          "question": "…",',
    '          "difficulty": "beginner",',
    '          "answer": {',
    '            "summary": "…",',
    '            "technical": "…",',
    '            "projectConnection": "…",',
    '            "example": "…",',
    '            "followUp": "…"',
    '          },',
    '          "needsVerification": false,',
    '          "verificationNote": ""',
    '        }',
    '      ]',
    '    }',
    '  ]',
    '}',
  ].join('\n');
}
