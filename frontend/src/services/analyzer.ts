import { AnalysisData } from '../types/translation';

const PYTHON_KEYWORDS = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break',
  'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally',
  'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal',
  'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
]);

const JS_KEYWORDS = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
  'delete', 'do', 'else', 'export', 'extends', 'finally', 'for', 'function',
  'if', 'import', 'in', 'instanceof', 'new', 'return', 'super', 'switch',
  'this', 'throw', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
  'let', 'static', 'enum', 'await', 'async', 'null', 'undefined', 'true', 'false',
]);

function stripCommentsAndStrings(code: string, lang: string): string {
  if (lang === 'python') {
    return code
      .replace(/"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""')
      .replace(/#.*$/gm, '');
  }
  return code
    .replace(/`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
}

function extractIdentifiers(code: string, lang: string): Set<string> {
  const stripped = stripCommentsAndStrings(code, lang);
  const matches = stripped.match(/\b[a-zA-Z_][a-zA-Z0-9_]*\b/g) || [];
  const kw = lang === 'python' ? PYTHON_KEYWORDS : JS_KEYWORDS;
  const builtins = new Set([
    'console', 'log', 'print', 'len', 'range', 'str', 'int', 'float', 'bool',
    'list', 'dict', 'set', 'tuple', 'Math', 'floor', 'ceil', 'abs', 'min', 'max',
    'Array', 'Object', 'String', 'Number', 'Boolean', 'JSON', 'Set', 'Map',
    '__mtcb_len', '__mtcb_in', '__mtcb_slice', '__mtcb_range', '__mtcb_sorted',
  ]);
  return new Set(matches.filter((m) => !kw.has(m) && !builtins.has(m) && m.length > 1));
}

function extractStrings(code: string): string[] {
  const matches = code.match(/(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g) || [];
  return matches.map((m) => m.slice(1, -1)).filter((s) => s.length > 0);
}

function extractComments(code: string, lang: string): string[] {
  const noStrings = code.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, '""');
  if (lang === 'python') {
    const matches = noStrings.match(/#.*$/gm) || [];
    return matches.map((m) => m.replace(/^#+/, '').trim()).filter(Boolean);
  }
  const singles = (noStrings.match(/\/\/.*$/gm) || []).map((m) => m.replace(/^\/+/, '').trim()).filter(Boolean);
  const multis = (noStrings.match(/\/\*([\s\S]*?)\*\//g) || []).map((m) => m.slice(2, -2).trim()).filter(Boolean);
  return [...singles, ...multis];
}

function countStructuralElements(code: string, lang: string) {
  const stripped = stripCommentsAndStrings(code, lang);
  if (lang === 'python') {
    const funcs = (stripped.match(/^\s*(?:async\s+)?def\s+[a-zA-Z0-9_]+/gm) || []).length;
    const classes = (stripped.match(/^\s*class\s+[a-zA-Z0-9_]+/gm) || []).length;
    const loops = (stripped.match(/^\s*(?:for|while)\s+/gm) || []).length;
    const branches = (stripped.match(/^\s*(?:if|elif|else)\b/gm) || []).length;
    const returns = (stripped.match(/\breturn\b/g) || []).length;
    return { functions: funcs, classes, loops, branches, returns };
  }
  const fnDecl = (stripped.match(/\b(?:async\s+)?function\s+[a-zA-Z0-9_]+\s*\(/g) || []).length;
  const arrowDecl = (stripped.match(/(?:const|let|var)\s+[a-zA-Z0-9_]+\s*=\s*(?:async\s*)?(?:\([^)]*\)|[a-zA-Z_]\w*)\s*=>/g) || []).length;
  const classMethods = (stripped.match(/^\s{2,}(?:async\s+)?(?!if\b|for\b|while\b|switch\b|catch\b)([a-zA-Z_]\w*)\s*\([^)]*\)\s*\{/gm) || []).length;
  const classes = (stripped.match(/\bclass\s+[a-zA-Z0-9_]+/g) || []).length;
  const loops = (stripped.match(/\b(?:for|while)\s*\(/g) || []).length + (stripped.match(/\bdo\s*\{/g) || []).length;
  const branches = (stripped.match(/\b(?:if|else\s+if|else|switch)\b/g) || []).length;
  const returns = (stripped.match(/\breturn\b/g) || []).length;
  return { functions: fnDecl + arrowDecl + classMethods, classes, loops, branches, returns };
}

function checkBalancedDelimiters(code: string, lang: string): { valid: boolean; error: string | null } {
  if (!code || !code.trim()) return { valid: false, error: 'Translated code is empty.' };
  const stripped = stripCommentsAndStrings(code, lang);
  const stack: string[] = [];
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  for (const ch of stripped) {
    if (pairs[ch]) stack.push(pairs[ch]);
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (!stack.length || stack.pop() !== ch) {
        return { valid: false, error: `Unbalanced delimiter '${ch}'.` };
      }
    }
  }
  if (stack.length) {
    return { valid: false, error: `Unclosed delimiter(s): expected ${stack.reverse().join('')}.` };
  }
  return { valid: true, error: null };
}

export function computeClientAnalysis(
  sourceCode: string,
  targetCode: string,
  sourceLang: string,
  targetLang: string,
  warnings: string[] = []
): AnalysisData {
  const srcStruct = countStructuralElements(sourceCode, sourceLang);
  const tgtStruct = countStructuralElements(targetCode, targetLang);
  const syntaxCheck = checkBalancedDelimiters(targetCode, targetLang);

  const totalSrc = srcStruct.functions + srcStruct.classes + srcStruct.loops + srcStruct.branches + srcStruct.returns;
  const totalTgt = tgtStruct.functions + tgtStruct.classes + tgtStruct.loops + tgtStruct.branches + tgtStruct.returns;

  let structuralScore = 100;
  if (totalSrc === 0) {
    structuralScore = totalTgt === 0 ? 100 : Math.max(40, 100 - totalTgt * 15);
  } else {
    const diffSum =
      Math.abs(srcStruct.functions - tgtStruct.functions) +
      Math.abs(srcStruct.classes - tgtStruct.classes) +
      Math.abs(srcStruct.loops - tgtStruct.loops) +
      Math.abs(srcStruct.branches - tgtStruct.branches) +
      Math.abs(srcStruct.returns - tgtStruct.returns);
    structuralScore = Math.max(0, Math.min(100, Math.round(100 * (1 - diffSum / Math.max(1, totalSrc * 1.5)))));
  }

  const srcIds = extractIdentifiers(sourceCode, sourceLang);
  const tgtIds = extractIdentifiers(targetCode, targetLang);

  const normSrc = new Set(Array.from(srcIds).map((n) => n.replace(/[_\W]+/g, '').toLowerCase()));
  const normTgt = new Set(Array.from(tgtIds).map((n) => n.replace(/[_\W]+/g, '').toLowerCase()));

  const retainedIds = Array.from(normSrc).filter((n) => normTgt.has(n));
  const idRatio = normSrc.size ? retainedIds.length / normSrc.size : 1.0;

  const srcStrings = extractStrings(sourceCode);
  const tgtStrings = extractStrings(targetCode);
  const retainedStrings = srcStrings.filter((s) => tgtStrings.includes(s));
  const strRatio = srcStrings.length ? retainedStrings.length / srcStrings.length : 1.0;

  const srcComments = extractComments(sourceCode, sourceLang);
  const tgtComments = extractComments(targetCode, targetLang);
  const cmtRatio = srcComments.length ? Math.min(tgtComments.length, srcComments.length) / srcComments.length : 1.0;

  const contentScore = Math.max(0, Math.min(100, Math.round(100 * (0.5 * idRatio + 0.3 * strRatio + 0.2 * cmtRatio))));

  const penalty = Math.min(30, warnings.length * 6);
  let semanticScore = Math.max(0, Math.min(100, Math.round(0.55 * structuralScore + 0.45 * contentScore) - penalty));
  if (!syntaxCheck.valid) {
    semanticScore = Math.min(semanticScore, 35);
  }

  const caveats: string[] = [
    'Runtime execution outputs under arbitrary user inputs',
  ];
  if (syntaxCheck.error) caveats.unshift(syntaxCheck.error);
  const combined = `${sourceCode}\n${targetCode}`;
  if (combined.includes('//') || combined.includes('Math.floor')) {
    caveats.push('Floor/integer division nuances on negative operands');
  }
  if (combined.includes('open(') || combined.includes('fetch(') || combined.includes('require(')) {
    caveats.push('External library, file I/O, or platform API availability');
  }
  if (combined.includes('async ') || combined.includes('await ')) {
    caveats.push('Asynchronous event loop and promise resolution timing');
  }

  return {
    metrics: {
      structural_preservation: {
        score: structuralScore,
        label: `${structuralScore}%`,
        method: 'Static Construct Inventory (Strings/Comments Stripped)',
        reliable: true,
        summary: 'Measures preservation of functions, classes, loops, branches, and return points.',
      },
      content_preservation: {
        score: contentScore,
        label: `${contentScore}%`,
        method: 'Normalized Identifier, Literal & Comment Retention',
        reliable: true,
        summary: 'Measures retention of user variable names, function identifiers, string literals, and comments.',
      },
      semantic_fidelity: {
        score: semanticScore,
        label: `${semanticScore}% (${syntaxCheck.valid ? 'Static Estimate' : 'Syntax Issue'})`,
        method: 'Heuristic Static Estimate + Syntax Check',
        reliable: false,
        summary: syntaxCheck.error || 'Static heuristic estimate. Real runtime semantic equivalence requires behavioral execution testing.',
      },
      behavioral_verification: {
        score: null,
        label: 'Not verified',
        method: 'Input/Output Execution Test',
        reliable: false,
        verified: false,
        summary: 'Unverified at translation time. Run both snippets in the Execution Console below to verify behavioral equivalence.',
      },
    },
    breakdown: {
      source_structure: srcStruct,
      target_structure: tgtStruct,
      identifiers_source_count: srcIds.size,
      identifiers_retained_count: retainedIds.length,
      strings_source_count: srcStrings.length,
      strings_retained_count: retainedStrings.length,
      comments_source_count: srcComments.length,
      comments_target_count: tgtComments.length,
      warning_count: warnings.length,
    },
    know_how: {
      structural_explanation: `Construct counts (${sourceLang} -> ${targetLang}): Functions: ${srcStruct.functions} -> ${tgtStruct.functions}, Classes: ${srcStruct.classes} -> ${tgtStruct.classes}, Loops: ${srcStruct.loops} -> ${tgtStruct.loops}, Branches: ${srcStruct.branches} -> ${tgtStruct.branches}, Returns: ${srcStruct.returns} -> ${tgtStruct.returns}.`,
      content_explanation: `Retained ${retainedIds.length} of ${srcIds.size} identifiers across naming conventions, ${retainedStrings.length} of ${srcStrings.length} string literals, and ${tgtComments.length} of ${srcComments.length} comments.`,
      semantic_explanation: `Static estimation combines structural symmetry and content retention minus ${penalty}% warning penalty${syntaxCheck.error ? `, capped due to syntax error (${syntaxCheck.error})` : ''}.`,
      what_was_not_verified: caveats,
      why_preservation_is_not_guarantee:
        'Two programs can have 100% structural preservation yet produce different results if language semantics differ (such as Python integer division // vs JavaScript /, truthiness, or 0-indexing edge cases). Always run test inputs in the Execution Console below to verify actual runtime behavior.',
    },
  };
}
