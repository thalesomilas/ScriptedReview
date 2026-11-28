// v1.4 (DD-47): analyzer output parsers. Pure, no 'vscode'. Owner: Dev A. Contract by the lead.
// Every parser ignores unknown fields and never throws on a single bad entry (it skips it); it throws
// AnalyzerParseError only when the whole output is not in the expected format.
import type { AnalyzerFormat, FindingEdit, FindingLevel, RawFinding } from './types';

export class AnalyzerParseError extends Error {}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const int = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new AnalyzerParseError(`${what}: output is not JSON`);
  }
}

/**
 * Parses one tool's stdout. `tool` names the findings (for 'sarif' the driver name is used when present, else `tool`).
 * Empty or whitespace-only output is [] (no findings) for every format.
 * - sarif: SARIF 2.1.0 (see parseSarif); all runs flattened.
 * - gcc: lines "file:line:col: level: message [rule]" and "file:line: level: message" (clang-tidy, cppcheck template,
 *   generic); Windows drive letters allowed; "note:" lines attached to a previous finding are dropped.
 * - tsc: "file(line,col): error TS1234: message".
 * - eslint-json: ESLint `-f json` array [{filePath, messages:[{ruleId, severity, message, line, column, endLine, fix:{range,text}}]}];
 *   fix ranges are character offsets — they become edits only when `content(filePath)` is given (see parseAnalyzerOutput opts).
 * - cargo-json: one JSON object per line; only reason "compiler-message" with a primary span; level "error"/"warning"
 *   (others → note); rule = message.code.code; help = the "for further information visit <url>" child; suggested_replacement
 *   of spans with suggestion_applicability "MachineApplicable" become edits.
 * - dart-json: {"version":1,"diagnostics":[{code, severity:"ERROR"|"WARNING"|"INFO", problemMessage,
 *   location:{file, range:{start:{line,column}, end:{line,column}}}, documentation}]}.
 */
export function parseAnalyzerOutput(
  format: AnalyzerFormat,
  stdout: string,
  tool: string,
  opts?: { content?: (file: string) => string | undefined },
): RawFinding[] {
  if (!stdout.trim()) return [];
  switch (format) {
    case 'sarif': return parseSarif(stdout, tool).flatMap((r) => r.findings);
    case 'gcc': return parseGcc(stdout, tool);
    case 'tsc': return parseTsc(stdout, tool);
    case 'eslint-json': return parseEslint(stdout, tool, opts?.content);
    case 'cargo-json': return parseCargo(stdout, tool);
    case 'dart-json': return parseDart(stdout, tool);
  }
}

// ---------------------------------------------------------------- gcc / tsc

const GCC_LINE = /^(.+?):(\d+)(?::(\d+))?: (fatal error|error|warning|note|style|performance|portability|information): (.*)$/;

function gccLevel(kind: string): FindingLevel {
  if (kind === 'error' || kind === 'fatal error') return 'error';
  if (kind === 'warning' || kind === 'portability') return 'warning';
  return 'note';
}

function parseGcc(text: string, tool: string): RawFinding[] {
  const out: RawFinding[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const m = GCC_LINE.exec(raw);
    if (!m || m[4] === 'note') continue;
    let message = m[5].trim();
    let ruleId: string | undefined;
    const r = /\s\[([^\]\s]+)\]$/.exec(message);
    if (r) {
      ruleId = r[1];
      message = message.slice(0, r.index).trim();
    }
    const f: RawFinding = { tool, level: gccLevel(m[4]), message, file: m[1], line: Number(m[2]) };
    if (ruleId) f.ruleId = ruleId;
    if (m[3]) f.column = Number(m[3]);
    if (f.line >= 1 && message) out.push(f);
  }
  return out;
}

const TSC_LINE = /^(.+?)\((\d+),(\d+)\): (error|warning|info|message)\s+(TS\d+): (.*)$/;

function parseTsc(text: string, tool: string): RawFinding[] {
  const out: RawFinding[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const m = TSC_LINE.exec(raw);
    if (!m) continue;
    const level: FindingLevel = m[4] === 'error' ? 'error' : m[4] === 'warning' ? 'warning' : 'note';
    out.push({ tool, ruleId: m[5], level, message: m[6].trim(), file: m[1], line: Number(m[2]), column: Number(m[3]) });
  }
  return out;
}

// ---------------------------------------------------------------- ESLint

/** 0-based character offset → 1-based line and column. */
function posOf(content: string, offset: number): { line: number; column: number } {
  let line = 1;
  let last = 0;
  for (let i = content.indexOf('\n'); i >= 0 && i < offset; i = content.indexOf('\n', i + 1)) {
    line++;
    last = i + 1;
  }
  return { line, column: offset - last + 1 };
}

function parseEslint(text: string, tool: string, content?: (file: string) => string | undefined): RawFinding[] {
  const data = parseJson(text, 'eslint-json');
  if (!Array.isArray(data)) throw new AnalyzerParseError('eslint-json: expected an array');
  const out: RawFinding[] = [];
  for (const entry of data) {
    if (!isObj(entry)) continue;
    const file = str(entry.filePath);
    if (!file) continue;
    const src = content?.(file);
    for (const m of arr(entry.messages)) {
      if (!isObj(m)) continue;
      const line = int(m.line);
      const message = str(m.message);
      if (!line || !message) continue;
      const ruleId = str(m.ruleId);
      const level: FindingLevel = m.fatal === true || m.severity === 2 ? 'error' : m.severity === 1 ? 'warning' : 'note';
      const f: RawFinding = { tool, level, message, file, line };
      if (ruleId) f.ruleId = ruleId;
      const col = int(m.column);
      if (col) f.column = col;
      const endLine = int(m.endLine);
      if (endLine && endLine >= line) f.endLine = endLine;
      const fix = isObj(m.fix) ? m.fix : undefined;
      const range = fix ? arr(fix.range) : [];
      if (src !== undefined && fix && typeof fix.text === 'string' && typeof range[0] === 'number' && typeof range[1] === 'number'
        && range[0] >= 0 && range[0] <= range[1] && range[1] <= src.length) {
        const a = posOf(src, range[0]);
        const b = posOf(src, range[1]);
        f.edits = [{ startLine: a.line, startColumn: a.column, endLine: b.line, endColumn: b.column, text: fix.text }];
      }
      out.push(f);
    }
  }
  return out;
}

// ---------------------------------------------------------------- cargo

function spanEdit(s: Obj): FindingEdit | undefined {
  if (s.suggestion_applicability !== 'MachineApplicable' || typeof s.suggested_replacement !== 'string') return undefined;
  const a = int(s.line_start), b = int(s.line_end), c = int(s.column_start), d = int(s.column_end);
  if (!a || !b || !c || !d) return undefined;
  return { startLine: a, startColumn: c, endLine: b, endColumn: d, text: s.suggested_replacement };
}

function parseCargo(text: string, tool: string): RawFinding[] {
  const out: RawFinding[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.startsWith('{')) continue;
    let o: unknown;
    try { o = JSON.parse(raw); } catch { continue; }
    if (!isObj(o) || o.reason !== 'compiler-message' || !isObj(o.message)) continue;
    const msg = o.message;
    const spans = arr(msg.spans).filter(isObj);
    const primary = spans.find((s) => s.is_primary === true);
    const file = primary && str(primary.file_name);
    const line = primary && int(primary.line_start);
    const message = str(msg.message);
    if (!primary || !file || !line || !message) continue;
    const lv = msg.level;
    const level: FindingLevel = lv === 'error' || lv === 'error: internal compiler error' ? 'error' : lv === 'warning' ? 'warning' : 'note';
    const f: RawFinding = { tool, level, message, file, line };
    const code = isObj(msg.code) ? str(msg.code.code) : undefined;
    if (code) f.ruleId = code;
    const col = int(primary.column_start);
    if (col) f.column = col;
    const endLine = int(primary.line_end);
    if (endLine && endLine >= line) f.endLine = endLine;
    const children = arr(msg.children).filter(isObj);
    for (const c of children) {
      const m = /for further information visit (\S+)/.exec(str(c.message) ?? '');
      if (m) { f.helpUri = m[1]; break; }
    }
    const edits: FindingEdit[] = [];
    for (const s of [...spans, ...children.flatMap((c) => arr(c.spans).filter(isObj))]) {
      if (s.file_name !== file) continue;
      const e = spanEdit(s);
      if (e) edits.push(e);
    }
    if (edits.length) f.edits = edits;
    out.push(f);
  }
  return out;
}

// ---------------------------------------------------------------- Dart

function parseDart(text: string, tool: string): RawFinding[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    const i = text.indexOf('{');
    data = i > 0 ? parseJson(text.slice(i), 'dart-json') : parseJson(text, 'dart-json');
  }
  if (!isObj(data) || !Array.isArray(data.diagnostics)) throw new AnalyzerParseError('dart-json: no diagnostics array');
  const out: RawFinding[] = [];
  for (const d of data.diagnostics) {
    if (!isObj(d) || !isObj(d.location)) continue;
    const file = str(d.location.file);
    const range = isObj(d.location.range) ? d.location.range : {};
    const start = isObj(range.start) ? range.start : {};
    const end = isObj(range.end) ? range.end : {};
    const line = int(start.line);
    const message = str(d.problemMessage) ?? str(d.message);
    if (!file || !line || !message) continue;
    const sev = typeof d.severity === 'string' ? d.severity.toUpperCase() : '';
    const f: RawFinding = { tool, level: sev === 'ERROR' ? 'error' : sev === 'WARNING' ? 'warning' : 'note', message, file, line };
    const code = str(d.code);
    if (code) f.ruleId = code;
    const col = int(start.column);
    if (col) f.column = col;
    const endLine = int(end.line);
    if (endLine && endLine >= line) f.endLine = endLine;
    const doc = str(d.documentation);
    if (doc) f.helpUri = doc;
    out.push(f);
  }
  return out;
}

// ---------------------------------------------------------------- SARIF

function sarifLevel(v: unknown): FindingLevel | undefined {
  if (v === 'error' || v === 'warning') return v;
  if (v === 'note' || v === 'none') return 'note';
  return undefined;
}

function resolveUri(uri: string, loc: Obj, baseIds: unknown): string {
  const id = str(loc.uriBaseId);
  const base = id && isObj(baseIds) && isObj(baseIds[id]) ? str((baseIds[id] as Obj).uri) : undefined;
  if (!base || /^([A-Za-z][A-Za-z0-9+.-]*:|\/|\\)/.test(uri)) return uri;
  return base.endsWith('/') ? base + uri : `${base}/${uri}`;
}

/**
 * SARIF 2.1.0 → one entry per run. Level: result.level, else the rule's defaultConfiguration.level, else 'warning'
 * ('none' → note). Rule via ruleId or ruleIndex into tool.driver.rules (helpUri from the rule). Location:
 * locations[0].physicalLocation.artifactLocation.uri resolved against originalUriBaseIds[uriBaseId] when present
 * (result is then an absolute path or file:// URI); region.startLine (results without a line are skipped).
 * fixes[0].artifactChanges[].replacements[] (deletedRegion + insertedContent.text) → edits for the same file.
 * revisionId from versionControlProvenance[0].revisionId.
 */
export function parseSarif(text: string, fallbackTool: string): Array<{ tool: string; revisionId?: string; findings: RawFinding[] }> {
  if (!text.trim()) return [];
  const doc = parseJson(text, 'sarif');
  if (!isObj(doc) || !Array.isArray(doc.runs)) throw new AnalyzerParseError('sarif: no runs array');
  const out: Array<{ tool: string; revisionId?: string; findings: RawFinding[] }> = [];
  for (const run of doc.runs) {
    if (!isObj(run)) continue;
    const driver = isObj(run.tool) && isObj(run.tool.driver) ? run.tool.driver : {};
    const tool = str(driver.name) ?? fallbackTool;
    const rules = arr(driver.rules).filter(isObj);
    const prov = arr(run.versionControlProvenance)[0];
    const revisionId = isObj(prov) ? str(prov.revisionId) : undefined;
    const findings: RawFinding[] = [];
    for (const r of arr(run.results)) {
      if (!isObj(r)) continue;
      const rule = typeof r.ruleIndex === 'number' ? rules[r.ruleIndex] : undefined;
      const ruleId = str(r.ruleId) ?? (isObj(r.rule) ? str(r.rule.id) : undefined) ?? (rule && str(rule.id));
      const ruleDef = rule ?? (ruleId ? rules.find((x) => x.id === ruleId) : undefined);
      const level = sarifLevel(r.level) ?? sarifLevel(isObj(ruleDef?.defaultConfiguration) ? (ruleDef?.defaultConfiguration as Obj).level : undefined) ?? 'warning';
      const msg = isObj(r.message) ? str(r.message.text) ?? str(r.message.markdown) : undefined;
      const loc0 = arr(r.locations)[0];
      const phys = isObj(loc0) && isObj(loc0.physicalLocation) ? loc0.physicalLocation : undefined;
      const art = phys && isObj(phys.artifactLocation) ? phys.artifactLocation : undefined;
      const uri = art && str(art.uri);
      const region = phys && isObj(phys.region) ? phys.region : undefined;
      const line = region && int(region.startLine);
      if (!msg || !art || !uri || !line) continue;
      const f: RawFinding = { tool, level, message: msg, file: resolveUri(uri, art, run.originalUriBaseIds), line };
      if (ruleId) f.ruleId = ruleId;
      const col = int(region.startColumn);
      if (col) f.column = col;
      const endLine = int(region.endLine);
      if (endLine && endLine >= line) f.endLine = endLine;
      const help = ruleDef && str(ruleDef.helpUri);
      if (help) f.helpUri = help;
      const edits = sarifEdits(arr(r.fixes)[0], uri);
      if (edits.length) f.edits = edits;
      findings.push(f);
    }
    out.push(revisionId ? { tool, revisionId, findings } : { tool, findings });
  }
  return out;
}

function sarifEdits(fix: unknown, uri: string): FindingEdit[] {
  if (!isObj(fix)) return [];
  const edits: FindingEdit[] = [];
  for (const ch of arr(fix.artifactChanges)) {
    if (!isObj(ch) || !isObj(ch.artifactLocation) || ch.artifactLocation.uri !== uri) continue;
    for (const rep of arr(ch.replacements)) {
      if (!isObj(rep) || !isObj(rep.deletedRegion)) continue;
      const d = rep.deletedRegion;
      const sl = int(d.startLine);
      const sc = int(d.startColumn);
      if (!sl || !sc) continue;
      const el = int(d.endLine) ?? sl;
      const ec = int(d.endColumn);
      if (!ec) continue;
      const text = isObj(rep.insertedContent) && typeof rep.insertedContent.text === 'string' ? rep.insertedContent.text : '';
      edits.push({ startLine: sl, startColumn: sc, endLine: el, endColumn: ec, text });
    }
  }
  return edits;
}
