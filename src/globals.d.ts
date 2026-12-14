// Ambient aliases for the staged TypeScript migration.
//
// `Opts` is the shared runtime-options bag threaded through every stage (the
// ambient config plus per-request overrides). Importing it in 30 modules only
// added noise, so it is declared once here; the real interface lives in
// src/types.ts, which stays the single source of truth.
type Opts = import('./types.js').Opts;
type Op = import('./types.js').Op;
type Hunk = import('./types.js').Hunk;
type Change = import('./types.js').Change;
type Question = import('./types.js').Question;
type ToolCall = import('./types.js').ToolCall;
type Candidate = import('./types.js').Candidate;
type RepoHit = import('./types.js').RepoHit;
type ScanResult = import('./types.js').ScanResult;
type LocateResult = import('./types.js').LocateResult;
type Rewrite = import('./types.js').Rewrite;
type Decision = import('./types.js').Decision;
type DecisionMeta = import('./types.js').DecisionMeta;
type NormalizeResult = import('./types.js').NormalizeResult;
type ParseResult = import('./diff-parser.js').ParseResult;
type ReceiptInfo = import('./types.js').ReceiptInfo;
type ContextInfo = import('./context.js').ContextInfo;
