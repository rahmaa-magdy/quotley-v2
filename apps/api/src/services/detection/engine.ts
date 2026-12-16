import { createHash } from 'node:crypto';
import type { EffectiveFieldRow } from '../../repositories/extracted-fields.js';
import { severityOf, type RuleDefinition } from './rules.js';

/**
Generic engine and it use values after manually correction not the velues sxtracted by ai
and the rules detrmine the feilds that will be compared
 */

export type Severity = 'low' | 'medium' | 'high' | 'critical';

export interface DocumentScope {
  versionId: string;
  processingRunId: string;
  documentId: string;
  fields: EffectiveFieldRow[];
}

export interface EvidenceCandidate {
  versionId: string;
  processingRunId: string;
  extractedFieldId: string | null;
  anchorId: string | null;
  startOffset: number | null;
  endOffset: number | null;
  evidenceRole: 'expected' | 'observed' | 'supporting' | 'absent';
  note: string;
}

export interface FindingCandidate {
  dedupeKey: string;
  issueKey: string;
  severity: Severity;
  description: string;
  expectedValue: unknown;
  observedValue: unknown;
  evidence: EvidenceCandidate[];
}

export type EffectiveValue =
  | { kind: 'text'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'date'; value: string }
  | { kind: 'boolean'; value: boolean }
  | null;

export function effectiveValue(field: EffectiveFieldRow): EffectiveValue {
  if (field.effective_number !== null) {
    return { kind: 'number', value: Number.parseFloat(field.effective_number) };
  }
  if (field.effective_date !== null) return { kind: 'date', value: field.effective_date };
  if (field.effective_boolean !== null) return { kind: 'boolean', value: field.effective_boolean };
  if (field.effective_text !== null) return { kind: 'text', value: field.effective_text };
  return null;
}

function fieldsNamed(scope: DocumentScope, fieldKey: string): EffectiveFieldRow[] {
  return scope.fields.filter((field) => field.field_key === fieldKey);
}

function evidenceFor(
  scope: DocumentScope,
  field: EffectiveFieldRow | null,
  role: EvidenceCandidate['evidenceRole'],
  note: string,
): EvidenceCandidate {
  return {
    versionId: scope.versionId,
    processingRunId: scope.processingRunId,
    extractedFieldId: field?.extracted_field_id ?? null,
    anchorId: field?.anchor_id ?? null,
    startOffset: 0,
    endOffset: null,
    evidenceRole: role,
    note,
  };
}

function fingerprint(parts: string[]): string {
  return createHash('sha256').update(parts.sort().join('|')).digest('hex').slice(0, 16);
}

function dedupeKey(rule: RuleDefinition, issueKey: string, scope: DocumentScope[]): string {
  return [
    rule.ruleKey,
    rule.issueKind,
    issueKey,
    fingerprint(scope.map((document) => document.versionId)),
  ].join(':');
}

export function evaluateRule(
  rule: RuleDefinition,
  scope: DocumentScope[],
  today: Date = new Date(),
): FindingCandidate[] {
  const config = rule.ruleConfig as Record<string, unknown>;
  const severity = severityOf(config) as Severity;

  switch (rule.issueKind) {
    case 'value_mismatch': {
      const key = String(config.key);
      const compare = String(config.compare);
      const tolerance = Number(config.tolerance ?? 0);

      const groups = new Map<string, { scope: DocumentScope; field: EffectiveFieldRow }[]>();
      for (const document of scope) {
        const keyField = fieldsNamed(document, key)[0];
        const keyValue = keyField ? effectiveValue(keyField) : null;
        if (!keyValue || keyValue.kind === 'boolean') continue;
        const compareField = fieldsNamed(document, compare).find(
          (field) => effectiveValue(field)?.kind === 'number',
        );
        if (!compareField) continue;

        const groupKey = String(keyValue.value);
        const list = groups.get(groupKey) ?? [];
        list.push({ scope: document, field: compareField });
        groups.set(groupKey, list);
      }

      const findings: FindingCandidate[] = [];
      for (const [groupKey, members] of groups) {
        if (members.length < 2) continue;

        const numbers = members.map((member) => Number((effectiveValue(member.field) as { value: number }).value));
        const max = Math.max(...numbers);
        const min = Math.min(...numbers);
        if (max - min <= tolerance) continue;

        findings.push({
          dedupeKey: dedupeKey(rule, `${key}=${groupKey}`, members.map((member) => member.scope)),
          issueKey: `${key}=${groupKey}`,
          severity,
          description:
            `${compare} differs between documents with ${key} ${groupKey}: ` +
            `${min} and ${max} (tolerance ${tolerance}).`,
          expectedValue: { [compare]: min },
          observedValue: { [compare]: max },
          evidence: members.map((member) =>
            evidenceFor(member.scope, member.field, 'observed', `${compare} = ${effectiveValue(member.field)?.value}`),
          ),
        });
      }
      return findings;
    }

    case 'missing_value': {
      const fieldKey = String(config.field_key);
      return scope
        .filter((document) => fieldsNamed(document, fieldKey).length === 0)
        .map((document) => ({
          dedupeKey: dedupeKey(rule, `${fieldKey}`, [document]),
          issueKey: fieldKey,
          severity,
          description: `${fieldKey} has no effective value in this document.`,
          expectedValue: { field: fieldKey, present: true },
          observedValue: { field: fieldKey, present: false },
          evidence: [evidenceFor(document, null, 'absent', `${fieldKey} is absent`)],
        }));
    }

    case 'duplicate': {
      const fieldKey = String(config.field_key);
      const groups = new Map<string, { scope: DocumentScope; field: EffectiveFieldRow }[]>();

      for (const document of scope) {
        const field = fieldsNamed(document, fieldKey)[0];
        if (!field) continue;
        const value = effectiveValue(field);
        if (!value || value.kind === 'boolean') continue;
        const groupKey = String(value.value);
        const list = groups.get(groupKey) ?? [];
        list.push({ scope: document, field });
        groups.set(groupKey, list);
      }

      const findings: FindingCandidate[] = [];
      for (const [value, members] of groups) {
        if (new Set(members.map((member) => member.scope.versionId)).size < 2) continue;
        findings.push({
          dedupeKey: dedupeKey(rule, `${fieldKey}=${value}`, members.map((member) => member.scope)),
          issueKey: `${fieldKey}=${value}`,
          severity,
          description: `${fieldKey} ${value} appears in ${members.length} documents in this scope.`,
          expectedValue: { [fieldKey]: 'unique' },
          observedValue: { [fieldKey]: value, occurrences: members.length },
          evidence: members.map((member) =>
            evidenceFor(member.scope, member.field, 'supporting', `${fieldKey} = ${value}`),
          ),
        });
      }
      return findings;
    }

    case 'out_of_range': {
      const fieldKey = String(config.field_key);
      const min = config.min === undefined ? null : Number(config.min);
      const max = config.max === undefined ? null : Number(config.max);

      const findings: FindingCandidate[] = [];
      for (const document of scope) {
        for (const field of fieldsNamed(document, fieldKey)) {
          const value = effectiveValue(field);
          if (!value || value.kind !== 'number') continue;
          const below = min !== null && value.value < min;
          const above = max !== null && value.value > max;
          if (!below && !above) continue;

          findings.push({
            dedupeKey: dedupeKey(rule, `${fieldKey}:${field.extracted_field_id}`, [document]),
            issueKey: fieldKey,
            severity,
            description: `${fieldKey} ${value.value} is outside ${min ?? '-inf'}..${max ?? 'inf'}.`,
            expectedValue: { min, max },
            observedValue: { [fieldKey]: value.value },
            evidence: [evidenceFor(document, field, 'observed', `${fieldKey} = ${value.value}`)],
          });
        }
      }
      return findings;
    }

    case 'stale': {
      const fieldKey = String(config.field_key);
      const maxAgeDays = Number(config.max_age_days);
      const now = today.getTime();

      const findings: FindingCandidate[] = [];
      for (const document of scope) {
        for (const field of fieldsNamed(document, fieldKey)) {
          const value = effectiveValue(field);
          if (!value || value.kind !== 'date') continue;
          const age = Math.floor((now - new Date(`${value.value}T00:00:00Z`).getTime()) / 86_400_000);
          if (age <= maxAgeDays) continue;

          findings.push({
            dedupeKey: dedupeKey(rule, `${fieldKey}:${field.extracted_field_id}`, [document]),
            issueKey: fieldKey,
            severity,
            description: `${fieldKey} is ${age} days old; the rule allows ${maxAgeDays}.`,
            expectedValue: { max_age_days: maxAgeDays },
            observedValue: { [fieldKey]: value.value, age_days: age },
            evidence: [evidenceFor(document, field, 'observed', `${fieldKey} = ${value.value}`)],
          });
        }
      }
      return findings;
    }

    default:
      throw new Error(`No operator for issue_kind ${rule.issueKind}`);
  }
}
