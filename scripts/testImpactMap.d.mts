export interface JourneyImpactRule {
  id: string;
  label: string;
  patterns: readonly (string | RegExp)[];
  unitTests: readonly string[];
  formalZ3Tests: readonly string[];
  e2eSpecs: readonly string[];
  runAiEvalFast: boolean;
  runPerf: boolean;
}

export type AffectedTestMode = 'none' | 'docs' | 'scoped' | 'full';

export interface AffectedTestPlan {
  mode: AffectedTestMode;
  reason: string;
  changedFiles: string[];
  matchedJourneys: string[];
  runTypecheck: boolean;
  unitTests: string[];
  formalZ3Tests: string[];
  e2eSpecs: string[];
  runAiEvalFast: boolean;
  runPerf: boolean;
}

export declare const FULL_SUITE_PATTERNS: readonly string[];
export declare const DOCS_ONLY_PATTERNS: readonly string[];
export declare const JOURNEY_IMPACT_RULES: readonly JourneyImpactRule[];

export declare function planAffectedTests(
  rawChangedFiles: readonly string[] | null | undefined,
): AffectedTestPlan;
