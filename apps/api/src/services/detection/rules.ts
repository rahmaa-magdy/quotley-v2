import { z } from 'zod';

/**
 * Detection rules and check its correction before saving it to database
 */

const severity = z.enum(['low', 'medium', 'high', 'critical']).default('medium');

const fieldKey = z
  .string()
  .trim()
  .min(1, 'is required')
  .max(120)
  .regex(/^[a-z][a-z0-9_.]*$/, 'must be a field key like total_amount');

export const valueMismatchConfig = z.object({
  key: fieldKey,
  compare: fieldKey,
  tolerance: z.number().min(0).default(0),
  severity,
});

export const missingValueConfig = z.object({
  field_key: fieldKey,
  severity,
});

export const duplicateConfig = z.object({
  field_key: fieldKey,
  severity,
});

export const outOfRangeConfig = z
  .object({
    field_key: fieldKey,
    min: z.number().optional(),
    max: z.number().optional(),
    severity,
  })
  .refine((config) => config.min !== undefined || config.max !== undefined, {
    message: 'set min, max or both',
  });

export const staleConfig = z.object({
  field_key: fieldKey,
  max_age_days: z.number().int().positive(),
  severity,
});

export const RULE_CONFIGS = {
  value_mismatch: valueMismatchConfig,
  missing_value: missingValueConfig,
  duplicate: duplicateConfig,
  out_of_range: outOfRangeConfig,
  stale: staleConfig,
} as const;

export type IssueKind = keyof typeof RULE_CONFIGS;

export type RuleConfig =
  | z.infer<typeof valueMismatchConfig>
  | z.infer<typeof missingValueConfig>
  | z.infer<typeof duplicateConfig>
  | z.infer<typeof outOfRangeConfig>
  | z.infer<typeof staleConfig>;

export interface RuleDefinition {
  id: string;
  ruleKey: string;
  revisionNo: number;
  issueKind: IssueKind;
  ruleConfig: Record<string, unknown>;
}

export class RuleConfigError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`rule_config is invalid:\n  - ${problems.join('\n  - ')}`);
    this.name = 'RuleConfigError';
    this.problems = problems;
  }
}

export function validateRuleConfig(
  issueKind: string,
  config: unknown,
): { ok: true; config: RuleConfig } | { ok: false; problems: string[] } {
  const schema = RULE_CONFIGS[issueKind as IssueKind];
  if (!schema) {
    return { ok: false, problems: [`issue_kind must be one of ${Object.keys(RULE_CONFIGS).join(', ')}`] };
  }

  const parsed = schema.safeParse(config);
  if (!parsed.success) {
    return {
      ok: false,
      problems: parsed.error.issues.map(
        (issue) => `${issue.path.join('.') || 'rule_config'}: ${issue.message}`,
      ),
    };
  }

  return { ok: true, config: parsed.data as RuleConfig };
}

export function severityOf(config: unknown): 'low' | 'medium' | 'high' | 'critical' {
  const value = (config as { severity?: string } | null)?.severity;
  return value === 'low' || value === 'high' || value === 'critical' ? value : 'medium';
}
