export type Kind = 'skill-manifest' | 'contract' | 'baseline' | 'decision-record' | 'run-report';
export interface Violation {
  assertion: string; // 'schema' means "already reported by schema_valid"
  message: string;
  line: number | null; // 1-based line in the file
  pointer: string | null; // JSON Pointer into the data
}
export interface CheckResult {
  check: string;
  status: 'pass' | 'fail' | 'not-applicable';
  violations: Violation[];
  not_checked: string[];
}
export interface DocumentResult {
  path: string;
  source: string | null;
  kind: Kind;
  schema_valid: boolean | null;
  checks: CheckResult[];
}
