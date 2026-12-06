/**
 * MTCB (MEHTYS CODE BRIDGE) - Cloudflare Worker Entrypoint
 * Handles static asset delivery with SPA fallback and provides cloud translation,
 * execution delegation, auth, and honest static code analysis API endpoints.
 */

export interface Env {
  ASSETS: {
    fetch: (request: Request) => Promise<Response>;
  };
  BACKEND_API_URL?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REDIRECT_URI?: string;
  FRONTEND_URL?: string;
  OAUTH_STATE_SECRET?: string;
  AUTH_SESSION_SECRET?: string;
}

const STRICT_TRANSLATION_POLICY_TEXT = `
ABSOLUTE TRANSLATION POLICY:
1. MTCB is a TRANSLATOR, NOT a code fixer, optimizer, refactorer, formatter, or code reviewer.
2. The user's submitted source code is the authoritative source of truth. Translate it into the target language while preserving its original meaning, behavior, intent, structure, and mistakes as closely as the target language permits.
3. NEVER silently improve, correct, clean up, modernize, simplify, or reinterpret user code.

PRESERVE ALL USER-AUTHORED CONTENT:
- Comments: Preserve all comments with their exact wording, spelling, typos, punctuation, and placement. Adapt comment delimiters only (# <-> //, """ <-> /* */). Do not edit or remove comments.
- Identifiers: Preserve variable names, function names, class names, and casing style exactly.
- String Literals: Preserve strings, messages, prompts, typos, capitalization, and punctuation exactly.
- Bugs & Mistakes: Preserve existing bugs, incorrect conditions, duplicated collection values, missing cases, and logical mistakes. Do NOT fix them.
- Order & Flow: Preserve the exact order of statements, loops, conditions, and operations.
- Arithmetic & Operators: Preserve arithmetic expressions, comparison operators, and operator semantics (e.g. integer division // in Python <-> Math.floor(a / b) in JS).

MAKE ONLY NECESSARY LANGUAGE & SEMANTIC ADAPTATIONS:
- Translate EVERY statement, nested block, helper function, class, method, and trailing statement completely; never omit or summarize code.
- Preserve nested scope & lexical isolation (use \`let\`/\`const\` in JS so recursion/closures stay isolated; preserve Python 4-space indentation).
- Preserve exact loop bounds & directions (e.g. \`range(5, 0, -1)\` <-> \`for (let i = 5; i > 0; i--)\`).
- Convert language-specific constructs accurately without altering logic: chained comparisons (\`0 <= x < 10\` <-> \`0 <= x && x < 10\`), membership (\`x in arr\` <-> \`arr.includes(x)\`), OOP (\`class\`, \`__init__\` <-> \`constructor\`, \`self\` <-> \`this\`, \`new\`), and tuple swaps (\`a, b = b, a\` <-> \`[a, b] = [b, a]\`).
- Adapt syntax only where technically required (\`print\` <-> \`console.log\`, \`def\` <-> \`function\`, \`None\` <-> \`null\`/\`undefined\`, block braces <-> indentation).
- Do not mistake a bug in the original program for a language incompatibility. A flawed program must remain equivalently flawed.

SEPARATE TRANSLATION FROM DIAGNOSTICS:
- If a potential bug, semantic difference, or unsupported runtime/library feature exists (e.g. file I/O or third-party modules), disclose it in the \`warnings\` array rather than silently removing code or inventing fake behavior.
- NEVER modify or correct the \`translated_code\` to fix a diagnosed issue.
`;

function buildFaithfulPrompt(
  sourceLang: string,
  targetLang: string,
  code: string,
  instructions?: string
): string {
  const userGuidance = instructions && instructions.trim() ? instructions.trim() : null;
  const guidanceSection = userGuidance
    ? `USER CONSTRAINTS / INSTRUCTIONS:\n${userGuidance}\n(Note: User constraints must be applied while respecting the Strict Faithful Translation Policy.)\n\n`
    : '';

  return (
    `You are a strict, faithful code translator specializing in translating between ${sourceLang} and ${targetLang}.\n\n` +
    `--- STRICT TRANSLATION POLICY (VERSION 1.0.0) ---\n` +
    `${STRICT_TRANSLATION_POLICY_TEXT.trim()}\n` +
    `--- END POLICY ---\n\n` +
    guidanceSection +
    `Translate the following authoritative ${sourceLang} source code into syntactically valid ${targetLang}.\n` +
    `Respond STRICTLY with a valid, parseable JSON object matching this schema:\n` +
    `{\n` +
    `  "translated_code": "complete translated code string here",\n` +
    `  "explanation": "brief explanation of language mappings",\n` +
    `  "warnings": ["array of diagnostic warnings regarding language differences, preserved bugs, or unsupported features"]\n` +
    `}\n\n` +
    `SOURCE CODE:\n` +
    `\`\`\`${sourceLang}\n${code}\n\`\`\``
  );
}

function sanitizeErrorMessage(msg: string): string {
  if (!msg) return '';
  return msg
    .replace(/AIza[0-9A-Za-z\-_]{35}/g, '[REDACTED_API_KEY]')
    .replace(/key=[a-zA-Z0-9_\-]+/gi, 'key=[REDACTED]')
    .trim();
}

function parseAiTranslationResponse(
  rawText: string,
  sourceLang: string,
  targetLang: string
): { translatedCode: string; explanation: string; warnings: string[] } {
  const cleaned = rawText.trim();
  const fenceJson = cleaned.match(/^```(?:json|JSON)?\s*([\s\S]*?)\s*```$/);
  const candidates = fenceJson ? [fenceJson[1].trim(), cleaned] : [cleaned];

  for (const cand of candidates) {
    try {
      const parsed = JSON.parse(cand);
      if (parsed && typeof parsed === 'object' && 'translated_code' in parsed) {
        const translatedCode = String(parsed.translated_code ?? '');
        const explanation = String(parsed.explanation || `Translated from ${sourceLang} to ${targetLang}.`);
        const warnings = Array.isArray(parsed.warnings)
          ? parsed.warnings.map((w: any) => String(w))
          : [];
        return { translatedCode, explanation, warnings };
      }
    } catch {}
  }

  const embeddedJson = cleaned.match(/\{[\s\S]*"translated_code"[\s\S]*\}/);
  if (embeddedJson) {
    try {
      const parsed = JSON.parse(embeddedJson[0]);
      if (parsed && typeof parsed === 'object' && 'translated_code' in parsed) {
        return {
          translatedCode: String(parsed.translated_code ?? ''),
          explanation: String(parsed.explanation || `Translated from ${sourceLang} to ${targetLang}.`),
          warnings: Array.isArray(parsed.warnings) ? parsed.warnings.map((w: any) => String(w)) : [],
        };
      }
    } catch {}
  }

  const codeFence = cleaned.match(/```(?:[a-zA-Z0-9_\-\+]+)?\s*([\s\S]*?)```/);
  if (codeFence) {
    return {
      translatedCode: codeFence[1].trim(),
      explanation: `Translated from ${sourceLang} to ${targetLang}.`,
      warnings: ['Output parsed using markdown code fence fallback.'],
    };
  }

  return {
    translatedCode: cleaned,
    explanation: `Translated from ${sourceLang} to ${targetLang}.`,
    warnings: ['Raw model response parsed.'],
  };
}

// -----------------------------------------------------------------------------
// Shared Lexical Utilities for Worker Faithful Python <-> JS Translation
// -----------------------------------------------------------------------------

function splitTopLevelArgs(expr: string, sep = ','): string[] {
  const parts: string[] = [];
  let cur = '';
  let dp = 0;
  let db = 0;
  let dc = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '(') dp++;
    else if (ch === ')') dp = Math.max(0, dp - 1);
    else if (ch === '[') db++;
    else if (ch === ']') db = Math.max(0, db - 1);
    else if (ch === '{') dc++;
    else if (ch === '}') dc = Math.max(0, dc - 1);
    if (ch === sep && dp === 0 && db === 0 && dc === 0) {
      parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim() || parts.length > 0) parts.push(cur.trim());
  return parts;
}

function findMatching(s: string, start: number, openCh: string, closeCh: string): number {
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    if (s[i] === openCh) depth++;
    else if (s[i] === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function replaceCallPattern(s: string, fnName: string, converter: (inner: string) => string): string {
  let idx = 0;
  let cur = s;
  while (true) {
    const pos = cur.indexOf(`${fnName}(`, idx);
    if (pos === -1) break;
    if (pos > 0 && /[a-zA-Z0-9_.]/.test(cur[pos - 1])) {
      idx = pos + fnName.length;
      continue;
    }
    const openP = pos + fnName.length;
    const closeP = findMatching(cur, openP, '(', ')');
    if (closeP === -1) break;
    const inner = cur.slice(openP + 1, closeP);
    const repl = converter(inner);
    cur = cur.slice(0, pos) + repl + cur.slice(closeP + 1);
    idx = pos + repl.length;
  }
  return cur;
}

function splitTopLevelTernary(s: string): [string, string, string] | null {
  let dp = 0, db = 0, dc = 0, qIdx = -1;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(') dp++;
    else if (ch === ')') dp = Math.max(0, dp - 1);
    else if (ch === '[') db++;
    else if (ch === ']') db = Math.max(0, db - 1);
    else if (ch === '{') dc++;
    else if (ch === '}') dc = Math.max(0, dc - 1);
    else if (ch === '?' && dp === 0 && db === 0 && dc === 0) {
      qIdx = i;
      break;
    }
  }
  if (qIdx === -1) return null;
  let nestedQ = 0;
  dp = db = dc = 0;
  for (let i = qIdx + 1; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(') dp++;
    else if (ch === ')') dp = Math.max(0, dp - 1);
    else if (ch === '[') db++;
    else if (ch === ']') db = Math.max(0, db - 1);
    else if (ch === '{') dc++;
    else if (ch === '}') dc = Math.max(0, dc - 1);
    else if (dp === 0 && db === 0 && dc === 0) {
      if (ch === '?') nestedQ++;
      else if (ch === ':') {
        if (nestedQ === 0) return [s.slice(0, qIdx).trim(), s.slice(qIdx + 1, i).trim(), s.slice(i + 1).trim()];
        nestedQ--;
      }
    }
  }
  return null;
}

// -----------------------------------------------------------------------------
// Python -> JavaScript Faithful Translator (Worker TypeScript Engine)
// -----------------------------------------------------------------------------

function maskPythonLiteralsAndComments(code: string): { masked: string; tokens: string[] } {
  const tokens: string[] = [];
  let out = '';
  let i = 0;
  const n = code.length;
  while (i < n) {
    const ch = code[i];
    if (ch === '#') {
      let end = code.indexOf('\n', i);
      if (end === -1) end = n;
      const idx = tokens.length;
      tokens.push(code.slice(i, end));
      out += `__PY_CMT_${idx}__`;
      i = end;
      continue;
    }
    const isFPrefix = (ch === 'f' || ch === 'F') && (code[i + 1] === '"' || code[i + 1] === "'");
    const isRPrefix = (ch === 'r' || ch === 'R') && (code[i + 1] === '"' || code[i + 1] === "'");
    const strStart = isFPrefix || isRPrefix ? i + 1 : i;
    const q = code[strStart];
    if (q === '"' || q === "'") {
      const isTriple = code.slice(strStart, strStart + 3) === q.repeat(3);
      let j = strStart + (isTriple ? 3 : 1);
      while (j < n) {
        if (code[j] === '\\' && j + 1 < n) {
          j += 2;
          continue;
        }
        if (isTriple) {
          if (code.slice(j, j + 3) === q.repeat(3)) {
            j += 3;
            break;
          }
        } else if (code[j] === q) {
          j++;
          break;
        }
        j++;
      }
      const idx = tokens.length;
      tokens.push(code.slice(i, j));
      out += isFPrefix ? `__PY_FSTR_${idx}__` : `__PY_STR_${idx}__`;
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return { masked: out, tokens };
}

function collapseMultilinePython(masked: string): string {
  const lines = masked.split(/\r?\n/);
  const out: string[] = [];
  let buf: string[] = [];
  let dp = 0, db = 0, dc = 0;

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) {
      if (dp === 0 && db === 0 && dc === 0) out.push('');
      continue;
    }
    const codeOnly = trimmed.replace(/__PY_CMT_\d+__\s*$/, '').trim();
    if (!codeOnly && dp === 0 && db === 0 && dc === 0) {
      out.push(raw);
      continue;
    }
    if (buf.length === 0) {
      buf.push(raw);
    } else {
      buf.push(trimmed);
    }
    for (const ch of codeOnly) {
      if (ch === '(') dp++;
      else if (ch === ')') dp = Math.max(0, dp - 1);
      else if (ch === '[') db++;
      else if (ch === ']') db = Math.max(0, db - 1);
      else if (ch === '{') dc++;
      else if (ch === '}') dc = Math.max(0, dc - 1);
    }
    if (dp === 0 && db === 0 && dc === 0) {
      out.push(buf.join(' '));
      buf = [];
    }
  }
  if (buf.length > 0) out.push(buf.join(' '));
  return out.join('\n');
}

function pythonToJsFaithful(code: string): { translated: string; warnings: string[] } {
  const warnings: string[] = [];
  const warn = (w: string) => {
    if (!warnings.includes(w)) warnings.push(w);
  };
  const usedHelpers = new Set<string>();
  const { masked, tokens } = maskPythonLiteralsAndComments(code);

  const knownClasses = new Set<string>();
  for (const m of masked.matchAll(/^\s*class\s+([a-zA-Z_]\w*)/gm)) {
    knownClasses.add(m[1]);
  }

  const restoreToken = (tok: string): string => {
    let m = tok.match(/^__PY_CMT_(\d+)__$/);
    if (m) return '//' + tokens[Number(m[1])].slice(1);
    m = tok.match(/^__PY_STR_(\d+)__$/);
    if (m) {
      let raw = tokens[Number(m[1])];
      if (/^[rR]['"]/.test(raw)) raw = raw.slice(1);
      if (raw.startsWith('"""') || raw.startsWith("'''")) {
        const inner = raw.slice(3, -3).replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
        return `\`${inner}\``;
      }
      return raw;
    }
    m = tok.match(/^__PY_FSTR_(\d+)__$/);
    if (m) {
      let raw = tokens[Number(m[1])].slice(1);
      if (raw.startsWith('"""') || raw.startsWith("'''")) raw = raw.slice(3, -3);
      else raw = raw.slice(1, -1);
      const converted = raw.replace(/\{([^}]+)\}/g, (_all, innerExpr: string) => {
        const colonIdx = innerExpr.indexOf(':');
        if (colonIdx !== -1) {
          const ex = translatePyExpr(innerExpr.slice(0, colonIdx).trim());
          const fmt = innerExpr.slice(colonIdx + 1).trim();
          const fMatch = fmt.match(/\.(\d+)f$/);
          if (fMatch) return `\${Number(${ex}).toFixed(${fMatch[1]})}`;
          return `\${${ex}}`;
        }
        return `\${${translatePyExpr(innerExpr.trim())}}`;
      });
      return `\`${converted}\``;
    }
    return tok;
  };

  const unmaskAll = (s: string): string =>
    s.replace(/__PY_(?:CMT|STR|FSTR)_(\d+)__/g, (m) => restoreToken(m));

  const translatePyExpr = (rawExpr: string): string => {
    let s = rawExpr.trim();
    if (!s) return '';

    // Lambda: `lambda x, y: expr`
    const mLambda = s.match(/^lambda\s+([^:]+):\s*(.+)$/);
    if (mLambda) {
      return `((${mLambda[1].trim()}) => ${translatePyExpr(mLambda[2])})`;
    }

    // Ternary: `a if cond else b`
    const mTernary = s.match(/^(.+?)\s+\bif\b\s+(.+?)\s+\belse\b\s+(.+)$/);
    if (mTernary && !s.startsWith('[')) {
      return `(${translatePyExpr(mTernary[2])} ? ${translatePyExpr(mTernary[1])} : ${translatePyExpr(mTernary[3])})`;
    }

    // List comprehension: `[expr for x in iter if cond]`
    const mComp = s.match(/^\[(.+?)\s+\bfor\b\s+([a-zA-Z_]\w*)\s+\bin\b\s+(.+?)(?:\s+\bif\b\s+(.+))?\]$/);
    if (mComp) {
      const elt = translatePyExpr(mComp[1]);
      const v = mComp[2];
      let chain = translatePyExpr(mComp[3]);
      if (mComp[4]) chain = `${chain}.filter((${v}) => ${translatePyExpr(mComp[4])})`;
      return elt === v && mComp[4] ? chain : `${chain}.map((${v}) => ${elt})`;
    }

    // Chained comparison: `a <= x < b` -> `(a <= x && x < b)`
    const mChained = s.match(/^(.+?)\s*(<=|>=|<|>|==|!=)\s*([a-zA-Z_]\w*|\d+)\s*(<=|>=|<|>|==|!=)\s*(.+)$/);
    if (mChained) {
      const l = translatePyExpr(mChained[1]);
      const mid = mChained[3];
      const r = translatePyExpr(mChained[5]);
      return `(${l} ${mChained[2]} ${mid} && ${mid} ${mChained[4]} ${r})`;
    }

    // Membership: `x not in y` / `x in y`
    s = s.replace(/([^\s(,[\]]+)\s+\bnot\s+in\b\s+([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*|\([^)]*\)|\[[^\]]*\])*|\[[^\]]*\])/g, (_m, a, b) => {
      usedHelpers.add('in');
      return `!__mtcb_in(${a}, ${b})`;
    });
    s = s.replace(/([^\s(,[\]]+)\s+\bin\b\s+([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*|\([^)]*\)|\[[^\]]*\])*|\[[^\]]*\])/g, (_m, a, b) => {
      usedHelpers.add('in');
      return `__mtcb_in(${a}, ${b})`;
    });

    // super().__init__(...) -> super(...)
    s = s.replace(/\bsuper\(\)\.__init__\s*\(/g, 'super(');

    // Builtins & math/json
    s = replaceCallPattern(s, 'len', (arg) => {
      usedHelpers.add('len');
      return `__mtcb_len(${arg})`;
    });
    s = replaceCallPattern(s, 'sorted', (arg) => {
      usedHelpers.add('sorted');
      return `__mtcb_sorted(${arg})`;
    });
    s = replaceCallPattern(s, 'int', (arg) => `parseInt(${arg}, 10)`);
    s = replaceCallPattern(s, 'float', (arg) => `parseFloat(${arg})`);
    s = replaceCallPattern(s, 'str', (arg) => `String(${arg})`);
    s = replaceCallPattern(s, 'bool', (arg) => `Boolean(${arg})`);
    s = replaceCallPattern(s, 'list', (arg) => `Array.from(${arg})`);
    s = replaceCallPattern(s, 'abs', (arg) => `Math.abs(${arg})`);
    s = replaceCallPattern(s, 'min', (arg) => `Math.min(${arg})`);
    s = replaceCallPattern(s, 'max', (arg) => `Math.max(${arg})`);
    s = replaceCallPattern(s, 'sum', (arg) => `(${arg}).reduce((a, b) => a + b, 0)`);
    s = replaceCallPattern(s, 'open', (arg) => {
      warn('Python file I/O `open()` has no direct browser JavaScript equivalent.');
      return `open(${arg})`;
    });

    for (const cls of knownClasses) {
      s = s.replace(new RegExp(`(?<!new\\s)\\b${cls}\\s*\\(`, 'g'), `new ${cls}(`);
    }

    s = s
      .replace(/\bprint\(/g, 'console.log(')
      .replace(/\bmath\./g, 'Math.')
      .replace(/\bjson\.dumps\(/g, 'JSON.stringify(')
      .replace(/\bjson\.loads\(/g, 'JSON.parse(')
      .replace(/\bself\./g, 'this.')
      .replace(/\.append\(/g, '.push(')
      .replace(/\.upper\(\)/g, '.toUpperCase()')
      .replace(/\.lower\(\)/g, '.toLowerCase()')
      .replace(/\.strip\(\)/g, '.trim()')
      .replace(/\.lstrip\(\)/g, '.trimStart()')
      .replace(/\.rstrip\(\)/g, '.trimEnd()')
      .replace(/\.startswith\(/g, '.startsWith(')
      .replace(/\.endswith\(/g, '.endsWith(')
      .replace(/\.find\(/g, '.indexOf(')
      .replace(/\.replace\(/g, '.replaceAll(')
      .replace(/\.split\(\)/g, '.trim().split(/\\s+/)')
      .replace(/\.keys\(\)/g, '.__KEYS__()')
      .replace(/\.values\(\)/g, '.__VALUES__()')
      .replace(/\.items\(\)/g, '.__ITEMS__()')
      .replace(/([a-zA-Z0-9_\[\]().]+)\.__KEYS__\(\)/g, 'Object.keys($1)')
      .replace(/([a-zA-Z0-9_\[\]().]+)\.__VALUES__\(\)/g, 'Object.values($1)')
      .replace(/([a-zA-Z0-9_\[\]().]+)\.__ITEMS__\(\)/g, 'Object.entries($1)')
      .replace(/(__PY_STR_\d+__|[a-zA-Z_]\w*)\.join\(([^)]+)\)/g, '($2).join($1)')
      .replace(/([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)\[(-\d+)\]/g, (_m, obj, idx) => `${obj}[${obj}.length - ${Math.abs(Number(idx))}]`)
      .replace(/([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)\[([^\]:]*):([^\]:]*)\]/g, (_m, obj, a, b) => {
        if (!a && !b) return `(${obj}).slice()`;
        if (!b) return `(${obj}).slice(${a})`;
        return `(${obj}).slice(${a || '0'}, ${b})`;
      })
      .replace(/\bis\s+not\s+None\b/g, '!== null')
      .replace(/\bis\s+None\b/g, '=== null')
      .replace(/\bTrue\b/g, 'true')
      .replace(/\bFalse\b/g, 'false')
      .replace(/\bNone\b/g, 'null')
      .replace(/\band\b/g, '&&')
      .replace(/\bor\b/g, '||')
      .replace(/\bnot\s*\(/g, '!(')
      .replace(/\bnot\s+/g, '!')
      .replace(/(-?[a-zA-Z0-9_.)]+)\s*\/\/\s*(-?[a-zA-Z0-9_.(]+)/g, 'Math.floor($1 / $2)');

    return unmaskAll(s);
  };

  const normalized = collapseMultilinePython(masked);
  const lines = normalized.split(/\r?\n/);
  const outLines: string[] = [];
  const indentStack: number[] = [0];
  const blockKindStack: string[] = ['module'];
  const scopeStack: Set<string>[] = [new Set()];

  const closePythonBlock = () => {
    indentStack.pop();
    const kind = blockKindStack.pop();
    if (kind === 'func') scopeStack.pop();
    const closeIndent = indentStack.length > 1 ? indentStack[indentStack.length - 1] : 0;
    outLines.push(`${' '.repeat(closeIndent)}}`);
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const rawLine = lines[lineIdx];
    const trimmed = rawLine.trim();
    if (!trimmed) {
      outLines.push('');
      continue;
    }

    const normalizedLead = rawLine.replace(/\t/g, '    ');
    const currentIndent = normalizedLead.length - normalizedLead.replace(/^ +/, '').length;

    while (indentStack.length > 1 && currentIndent < indentStack[indentStack.length - 1]) {
      closePythonBlock();
    }

    const mCmt = trimmed.match(/(__PY_CMT_\d+__)\s*$/);
    let commentPart = '';
    let codeStripped = trimmed;
    if (mCmt) {
      commentPart = restoreToken(mCmt[1]);
      codeStripped = trimmed.slice(0, mCmt.index).trim();
    }

    const leadingSpace = ' '.repeat(currentIndent);
    if (!codeStripped) {
      outLines.push(leadingSpace + commentPart);
      continue;
    }

    // Preserve standalone docstrings
    if (/^__PY_(?:STR|FSTR)_\d+__$/.test(codeStripped)) {
      const txt = unmaskAll(codeStripped);
      outLines.push(`${leadingSpace}// ${txt.replace(/^`|`$/g, '')}`);
      continue;
    }

    const inClass = blockKindStack[blockKindStack.length - 1] === 'class';
    const curScope = scopeStack[scopeStack.length - 1];

    const mDef = codeStripped.match(/^(async\s+)?def\s+([a-zA-Z_]\w*)\s*\((.*)\)\s*:$/);
    const mClass = codeStripped.match(/^class\s+([a-zA-Z_]\w*)(?:\((.*?)\))?\s*:$/);
    const mIf = codeStripped.match(/^if\s+(.*?)\s*:$/);
    const mElif = codeStripped.match(/^elif\s+(.*?)\s*:$/);
    const mElse = codeStripped.match(/^else\s*:$/);
    const mWhile = codeStripped.match(/^while\s+(.*?)\s*:$/);
    const mForRange = codeStripped.match(/^for\s+([a-zA-Z_]\w*)\s+in\s+range\((.*)\)\s*:$/);
    const mForEnum = codeStripped.match(/^for\s+([a-zA-Z_]\w*)\s*,\s*([a-zA-Z_]\w*)\s+in\s+enumerate\((.*)\)\s*:$/);
    const mForTuple = codeStripped.match(/^for\s+([a-zA-Z_]\w*(?:\s*,\s*[a-zA-Z_]\w*)+)\s+in\s+(.*)\s*:$/);
    const mForIter = codeStripped.match(/^for\s+([a-zA-Z_]\w*)\s+in\s+(.*)\s*:$/);
    const mTry = codeStripped.match(/^try\s*:$/);
    const mExcept = codeStripped.match(/^except(?:\s+([a-zA-Z_]\w*(?:\s*,\s*[a-zA-Z_]\w*)*|\([^)]+\))(?:\s+as\s+([a-zA-Z_]\w*))?)?\s*:$/);
    const mFinally = codeStripped.match(/^finally\s*:$/);
    const mWith = codeStripped.match(/^with\s+(.+?)(?:\s+as\s+([a-zA-Z_]\w*))?\s*:$/);

    let newLine = '';
    let isBlock = false;
    let blockKind = 'block';
    const nextScopeParams: string[] = [];

    if (mDef) {
      const isAsync = mDef[1] ? 'async ' : '';
      const rawName = mDef[2];
      const rawParams = splitTopLevelArgs(mDef[3], ',').filter(Boolean);
      const filteredParams: string[] = [];
      for (let i = 0; i < rawParams.length; i++) {
        let p = rawParams[i];
        if (i === 0 && inClass && (p === 'self' || p === 'cls')) continue;
        if (p.startsWith('**')) {
          warn(`Function '${rawName}' uses **kwargs; JS does not unpack Python keyword args automatically.`);
          p = p.slice(2);
        } else if (p.startsWith('*')) {
          p = '...' + p.slice(1);
        } else if (p.includes('=')) {
          const [pn, pv] = p.split('=');
          p = `${pn.trim()} = ${translatePyExpr(pv.trim())}`;
          nextScopeParams.push(pn.trim());
        } else {
          nextScopeParams.push(p.trim());
        }
        filteredParams.push(p);
      }
      if (inClass) {
        const jsName = rawName === '__init__' ? 'constructor' : rawName;
        newLine = `${isAsync}${jsName}(${filteredParams.join(', ')}) {`;
      } else {
        curScope.add(rawName);
        newLine = `${isAsync}function ${rawName}(${filteredParams.join(', ')}) {`;
      }
      isBlock = true;
      blockKind = 'func';
    } else if (mClass) {
      curScope.add(mClass[1]);
      const baseList = mClass[2] ? splitTopLevelArgs(mClass[2], ',').filter(Boolean) : [];
      if (baseList.length > 1) {
        warn(`Class '${mClass[1]}' uses Python multiple inheritance; JS only supports single inheritance.`);
      }
      const ext = baseList.length ? ` extends ${translatePyExpr(baseList[0])}` : '';
      newLine = `class ${mClass[1]}${ext} {`;
      isBlock = true;
      blockKind = 'class';
    } else if (mIf) {
      newLine = `if (${translatePyExpr(mIf[1])}) {`;
      isBlock = true;
    } else if (mElif) {
      newLine = `else if (${translatePyExpr(mElif[1])}) {`;
      isBlock = true;
    } else if (mElse) {
      newLine = 'else {';
      isBlock = true;
    } else if (mWhile) {
      newLine = `while (${translatePyExpr(mWhile[1])}) {`;
      isBlock = true;
    } else if (mForRange) {
      const v = mForRange[1];
      curScope.add(v);
      const rparts = splitTopLevelArgs(mForRange[2], ',').map(translatePyExpr);
      if (rparts.length === 1) {
        newLine = `for (let ${v} = 0; ${v} < ${rparts[0]}; ${v}++) {`;
      } else if (rparts.length === 2) {
        newLine = `for (let ${v} = ${rparts[0]}; ${v} < ${rparts[1]}; ${v}++) {`;
      } else {
        const step = rparts[2];
        const isNeg = step.startsWith('-');
        if (isNeg) {
          newLine = step === '-1'
            ? `for (let ${v} = ${rparts[0]}; ${v} > ${rparts[1]}; ${v}--) {`
            : `for (let ${v} = ${rparts[0]}; ${v} > ${rparts[1]}; ${v} += ${step}) {`;
        } else {
          newLine = `for (let ${v} = ${rparts[0]}; ${v} < ${rparts[1]}; ${v} += ${step}) {`;
        }
      }
      isBlock = true;
    } else if (mForEnum) {
      curScope.add(mForEnum[1]);
      curScope.add(mForEnum[2]);
      newLine = `for (const [${mForEnum[1]}, ${mForEnum[2]}] of (${translatePyExpr(mForEnum[3])}).entries()) {`;
      isBlock = true;
    } else if (mForTuple) {
      const vars = mForTuple[1].split(',').map((v) => v.trim());
      vars.forEach((v) => curScope.add(v));
      newLine = `for (const [${vars.join(', ')}] of ${translatePyExpr(mForTuple[2])}) {`;
      isBlock = true;
    } else if (mForIter) {
      curScope.add(mForIter[1]);
      newLine = `for (const ${mForIter[1]} of ${translatePyExpr(mForIter[2])}) {`;
      isBlock = true;
    } else if (mTry) {
      newLine = 'try {';
      isBlock = true;
    } else if (mExcept) {
      const errVar = mExcept[2] || 'e';
      curScope.add(errVar);
      newLine = `catch (${errVar}) {`;
      isBlock = true;
    } else if (mFinally) {
      newLine = 'finally {';
      isBlock = true;
    } else if (mWith) {
      warn("Python 'with' context manager translated as sequential block; manual resource cleanup may be needed.");
      const ctxJs = translatePyExpr(mWith[1]);
      if (mWith[2]) {
        curScope.add(mWith[2]);
        newLine = `let ${mWith[2]} = ${ctxJs};`;
      } else {
        newLine = `${ctxJs};`;
      }
    } else {
      // Statements
      const mImport = codeStripped.match(/^import\s+([a-zA-Z_]\w*)$/);
      const mFrom = codeStripped.match(/^from\s+([a-zA-Z0-9_.]+)\s+import\s+(.+)$/);
      const mInlineIf = codeStripped.match(/^if\s+([^:]+):\s*(.+)$/);
      const mTupleAssign = codeStripped.match(/^([a-zA-Z_]\w*(?:\s*,\s*[a-zA-Z_]\w*)+)\s*=\s*(.+)$/);
      const mAugAssign = codeStripped.match(/^([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*|\[[^\]]+\])*)\s*(\+=|-=|\*=|\/=|%=|\*\*=|\/\/=)\s*(.+)$/);
      const mAssign = codeStripped.match(/^([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*|\[[^\]]+\])*)\s*=\s*(.+)$/);
      const mRaise = codeStripped.match(/^raise(?:\s+([a-zA-Z_]\w*)\((.*)\)|\s+(.+))?$/);

      if (mImport) {
        if (mImport[1] === 'math' || mImport[1] === 'json') {
          newLine = `// Using built-in JavaScript ${mImport[1] === 'math' ? 'Math' : 'JSON'} object`;
        } else {
          warn(`Python module '${mImport[1]}' may not have a built-in JavaScript runtime equivalent.`);
          newLine = `// Unsupported Python import in browser sandbox: import ${mImport[1]}`;
        }
      } else if (mFrom) {
        if (mFrom[1] === 'math' || mFrom[1] === 'json') {
          newLine = `// Adapted from Python '${mFrom[1]}' import: ${mFrom[2]}`;
        } else {
          warn(`Python import 'from ${mFrom[1]} import ${mFrom[2]}' has no direct built-in browser JS equivalent.`);
          newLine = `// Unsupported Python import: from ${mFrom[1]} import ${mFrom[2]}`;
        }
      } else if (codeStripped === 'pass') {
        newLine = '// pass';
      } else if (codeStripped === 'break' || codeStripped === 'continue') {
        newLine = `${codeStripped};`;
      } else if (mInlineIf) {
        newLine = `if (${translatePyExpr(mInlineIf[1])}) { ${translatePyExpr(mInlineIf[2])}; }`;
      } else if (mRaise) {
        if (mRaise[1]) {
          newLine = mRaise[2] ? `throw new Error(\`${mRaise[1]}: \${${translatePyExpr(mRaise[2])}}\`);` : `throw new Error("${mRaise[1]}");`;
        } else if (mRaise[3]) {
          newLine = `throw ${translatePyExpr(mRaise[3])};`;
        } else {
          newLine = 'throw __err;';
        }
      } else if (mTupleAssign) {
        const lhsVars = mTupleAssign[1].split(',').map((v) => v.trim());
        const rhsParts = splitTopLevelArgs(mTupleAssign[2], ',').map(translatePyExpr);
        const allNew = lhsVars.every((v) => !curScope.has(v));
        lhsVars.forEach((v) => curScope.add(v));
        const rhsExpr = rhsParts.length > 1 ? `[${rhsParts.join(', ')}]` : rhsParts[0];
        newLine = `${allNew ? 'let ' : ''}[${lhsVars.join(', ')}] = ${rhsExpr};`;
      } else if (mAugAssign) {
        const lhs = translatePyExpr(mAugAssign[1]);
        const op = mAugAssign[2];
        const rhs = translatePyExpr(mAugAssign[3]);
        newLine = op === '//=' ? `${lhs} = Math.floor(${lhs} / (${rhs}));` : `${lhs} ${op} ${rhs};`;
      } else if (mAssign) {
        const lhsRaw = mAssign[1];
        const rhs = translatePyExpr(mAssign[2]);
        if (/^[a-zA-Z_]\w*$/.test(lhsRaw) && !curScope.has(lhsRaw)) {
          curScope.add(lhsRaw);
          newLine = `let ${lhsRaw} = ${rhs};`;
        } else {
          newLine = `${translatePyExpr(lhsRaw)} = ${rhs};`;
        }
      } else {
        newLine = `${translatePyExpr(codeStripped)};`;
      }
    }

    const unmasked = unmaskAll(newLine);
    outLines.push(commentPart ? `${leadingSpace}${unmasked} ${commentPart}` : `${leadingSpace}${unmasked}`);

    if (isBlock) {
      indentStack.push(currentIndent + 4);
      blockKindStack.push(blockKind);
      if (blockKind === 'func') {
        const paramSet = new Set(nextScopeParams);
        const topAssigned = new Set<string>(nextScopeParams);
        const branchAssigned = new Set<string>();
        const fnBodyIndent = currentIndent + 4;
        for (let k = lineIdx + 1; k < lines.length; k++) {
          const fl = lines[k];
          const ft = fl.trim();
          if (!ft || ft.startsWith('__PY_CMT_')) continue;
          const fnNorm = fl.replace(/\t/g, '    ');
          const fnInd = fnNorm.length - fnNorm.replace(/^ +/, '').length;
          if (fnInd <= currentIndent) break;
          if (/^(?:async\s+)?(?:def|class)\s+/.test(ft)) continue;
          const mAs = ft.match(/^([a-zA-Z_]\w*)\s*=\s*(?!=)/);
          if (mAs) {
            if (fnInd === fnBodyIndent) topAssigned.add(mAs[1]);
            else branchAssigned.add(mAs[1]);
          }
        }
        const hoisted = Array.from(branchAssigned).filter((v) => !topAssigned.has(v));
        if (hoisted.length > 0) {
          hoisted.forEach((v) => paramSet.add(v));
          outLines.push(`${' '.repeat(fnBodyIndent)}let ${hoisted.join(', ')};`);
        }
        scopeStack.push(paramSet);
      }
    }
  }

  while (indentStack.length > 1) {
    closePythonBlock();
  }

  const helpers: string[] = [];
  if (usedHelpers.has('len')) {
    helpers.push("function __mtcb_len(x) { return (Array.isArray(x) || typeof x === 'string') ? x.length : (x instanceof Set || x instanceof Map ? x.size : Object.keys(x).length); }");
  }
  if (usedHelpers.has('in')) {
    helpers.push("function __mtcb_in(item, container) { if (Array.isArray(container) || typeof container === 'string') return container.includes(item); if (container instanceof Set || container instanceof Map) return container.has(item); if (container && typeof container === 'object') return Object.prototype.hasOwnProperty.call(container, item); return false; }");
  }
  if (usedHelpers.has('sorted')) {
    helpers.push("function __mtcb_sorted(arr, reverse = false) { const copy = Array.from(arr); copy.sort((a, b) => (typeof a === 'number' && typeof b === 'number') ? a - b : String(a).localeCompare(String(b))); return reverse ? copy.reverse() : copy; }");
  }

  const translated = helpers.length ? [...helpers, '', ...outLines].join('\n') : outLines.join('\n');
  return { translated, warnings };
}

// -----------------------------------------------------------------------------
// JavaScript -> Python Faithful Translator (Worker TypeScript Engine)
// -----------------------------------------------------------------------------

function maskJsStringsAndComments(code: string): { masked: string; tokens: string[] } {
  const tokens: string[] = [];
  let out = '';
  let i = 0;
  const n = code.length;
  while (i < n) {
    const ch = code[i];
    const nxt = code[i + 1] || '';
    if (ch === '/' && nxt === '/') {
      let end = code.indexOf('\n', i);
      if (end === -1) end = n;
      const idx = tokens.length;
      tokens.push(code.slice(i, end));
      out += `__CMT_LINE_${idx}__`;
      i = end;
      continue;
    }
    if (ch === '/' && nxt === '*') {
      let end = code.indexOf('*/', i + 2);
      end = end === -1 ? n : end + 2;
      const idx = tokens.length;
      tokens.push(code.slice(i, end));
      out += `__CMT_BLK_${idx}__`;
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      let j = i + 1;
      while (j < n) {
        if (code[j] === '\\' && j + 1 < n) {
          j += 2;
          continue;
        }
        if (code[j] === q) {
          j++;
          break;
        }
        j++;
      }
      const idx = tokens.length;
      tokens.push(code.slice(i, j));
      out += `__STR_${idx}__`;
      i = j;
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      let bd = 0;
      while (j < n) {
        if (code[j] === '\\' && j + 1 < n) {
          j += 2;
          continue;
        }
        if (code[j] === '$' && code[j + 1] === '{') {
          bd++;
          j += 2;
          continue;
        }
        if (bd > 0) {
          if (code[j] === '{') bd++;
          else if (code[j] === '}') bd--;
          j++;
          continue;
        }
        if (code[j] === '`') {
          j++;
          break;
        }
        j++;
      }
      const idx = tokens.length;
      tokens.push(code.slice(i, j));
      out += `__TPL_${idx}__`;
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return { masked: out, tokens };
}

function normalizeMultilineJs(masked: string): string {
  const outLines: string[] = [];
  let buf: string[] = [];
  let dp = 0, db = 0;
  const braceIsExpr: boolean[] = [];

  for (const raw of masked.split(/\r?\n/)) {
    const stripped = raw.trim();
    if (!stripped) {
      if (dp === 0 && db === 0 && !braceIsExpr.some(Boolean)) outLines.push('');
      continue;
    }
    const codeOnly = stripped.replace(/__CMT_(?:LINE|BLK)_\d+__\s*$/, '').trim();
    if (!codeOnly && dp === 0 && db === 0 && !braceIsExpr.some(Boolean)) {
      outLines.push(stripped);
      continue;
    }
    for (let idx = 0; idx < codeOnly.length; idx++) {
      const ch = codeOnly[idx];
      if (ch === '(') dp++;
      else if (ch === ')') dp = Math.max(0, dp - 1);
      else if (ch === '[') db++;
      else if (ch === ']') db = Math.max(0, db - 1);
      else if (ch === '{') {
        const before = codeOnly.slice(0, idx).trimEnd();
        const isExpr = dp > 0 || db > 0 || /(?:=|return|:|,|\?|\(|\[)$/.test(before);
        braceIsExpr.push(isExpr);
      } else if (ch === '}') {
        if (braceIsExpr.length > 0) braceIsExpr.pop();
      }
    }
    buf.push(stripped);
    const inExprBrace = braceIsExpr.some(Boolean);
    const endsCont = /(?:\+|-|\*|\/|&&|\|\||\?|,)$/.test(codeOnly);
    if (dp === 0 && db === 0 && !inExprBrace && !endsCont) {
      outLines.push(buf.join(' '));
      buf = [];
    }
  }
  if (buf.length > 0) outLines.push(buf.join(' '));
  return outLines.join('\n');
}

function quoteObjectKeys(s: string): string {
  let out = '';
  let i = 0;
  const n = s.length;
  const braceStack: string[] = [];
  while (i < n) {
    const ch = s[i];
    if (ch === '{') {
      braceStack.push('obj');
      out += ch;
      i++;
      continue;
    }
    if (ch === '}') {
      if (braceStack.length > 0) braceStack.pop();
      out += ch;
      i++;
      continue;
    }
    if (braceStack.length > 0 && braceStack[braceStack.length - 1] === 'obj') {
      const m = s.slice(i).match(/^(\s*)([a-zA-Z_]\w*)\s*:(?!:)/);
      if (m) {
        const prev = out.trimEnd().slice(-1);
        if (prev === '{' || prev === ',') {
          out += `${m[1]}"${m[2]}":`;
          i += m[0].length;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function jsToPythonFaithful(code: string): { translated: string; warnings: string[] } {
  const warnings: string[] = [];
  const warn = (w: string) => {
    if (!warnings.includes(w)) warnings.push(w);
  };
  let needsMath = false;
  let needsJson = false;
  let needsSys = false;
  const dictVars = new Set<string>();

  const { masked, tokens: initialTokens } = maskJsStringsAndComments(code);
  let tokens = initialTokens;

  const restoreToken = (tok: string): string => {
    let m = tok.match(/^__STR_(\d+)__$/);
    if (m) {
      const raw = tokens[Number(m[1])];
      if (raw.includes('\n') && !raw.startsWith('"""')) return `"""${raw.slice(1, -1)}"""`;
      return raw;
    }
    m = tok.match(/^__TPL_(\d+)__$/);
    if (m) {
      const inner = tokens[Number(m[1])].slice(1, -1);
      let hasExpr = false;
      let out = '';
      let i = 0;
      while (i < inner.length) {
        if (inner[i] === '\\' && i + 1 < inner.length) {
          out += inner.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (inner[i] === '$' && inner[i + 1] === '{') {
          hasExpr = true;
          let j = i + 2, d = 1;
          while (j < inner.length && d > 0) {
            if (inner[j] === '{') d++;
            else if (inner[j] === '}') d--;
            j++;
          }
          const rawEx = inner.slice(i + 2, j - 1);
          const { masked: em, tokens: et } = maskJsStringsAndComments(rawEx);
          const savedTokens = tokens;
          tokens = et;
          const exprPy = translateJsExpr(em);
          tokens = savedTokens;
          out += `{${exprPy}}`;
          i = j;
          continue;
        }
        if (inner[i] === '"') out += '\\"';
        else if (inner[i] === '{' || inner[i] === '}') out += inner[i] + inner[i];
        else out += inner[i];
        i++;
      }
      return `${hasExpr ? 'f' : ''}"${out}"`;
    }
    m = tok.match(/^__CMT_(?:LINE|BLK)_(\d+)__$/);
    if (m) {
      const raw = tokens[Number(m[1])];
      if (raw.startsWith('//')) return '#' + raw.slice(2);
      const inner = raw.slice(2, -2).trim();
      return inner.split('\n').map((l) => (l.trim() ? `# ${l.trim()}` : '#')).join('\n');
    }
    return tok;
  };

  const unmaskAll = (s: string): string => s.replace(/__(?:STR|TPL|CMT_LINE|CMT_BLK)_(\d+)__/g, restoreToken);

  const translateJsExpr = (raw: string): string => {
    let s = raw.trim();
    if (!s) return '';

    const mArrow = s.match(/^(?:async\s+)?(?:\(([^()]*)\)|([a-zA-Z_]\w*))\s*=>\s*(.+)$/);
    if (mArrow && !mArrow[3].trim().startsWith('{')) {
      const p = mArrow[1] !== undefined ? mArrow[1] : mArrow[2];
      return `(lambda ${p.trim()}: ${translateJsExpr(mArrow[3])})`;
    }

    const tern = splitTopLevelTernary(s);
    if (tern) {
      return `(${translateJsExpr(tern[1])} if ${translateJsExpr(tern[0])} else ${translateJsExpr(tern[2])})`;
    }

    s = quoteObjectKeys(s);
    s = s
      .replace(/\bsuper\s*\(/g, 'super().__init__(')
      .replace(/\bnew\s+Set\s*\(\s*\[([^\]]*)\]\s*\)/g, 'set([$1])')
      .replace(/\bnew\s+Set\s*\(\s*\)/g, 'set()')
      .replace(/\bnew\s+Error\s*\(/g, 'Exception(')
      .replace(/\bnew\s+([a-zA-Z_]\w*)\s*\(/g, '$1(');

    s = replaceCallPattern(s, 'Math.floor', (arg) => {
      const divParts = splitTopLevelArgs(arg, '/');
      if (divParts.length === 2) return `${divParts[0]} // ${divParts[1]}`;
      needsMath = true;
      return `math.floor(${arg})`;
    });
    s = replaceCallPattern(s, 'Math.trunc', (arg) => `int(${arg})`);

    s = s
      .replace(/\bMath\.abs\(/g, 'abs(')
      .replace(/\bMath\.min\(/g, 'min(')
      .replace(/\bMath\.max\(/g, 'max(')
      .replace(/\bMath\.pow\(/g, 'pow(')
      .replace(/\bMath\.round\(/g, 'round(');
    if (/\bMath\./.test(s)) {
      needsMath = true;
      s = s.replace(/\bMath\./g, 'math.');
    }
    if (/\bJSON\./.test(s)) {
      needsJson = true;
      s = s.replace(/\bJSON\.stringify\(/g, 'json.dumps(').replace(/\bJSON\.parse\(/g, 'json.loads(');
    }

    s = s
      .replace(/\bconsole\.log\(/g, 'print(')
      .replace(/\bconsole\.info\(/g, 'print(')
      .replace(/\bconsole\.warn\(/g, 'print(');
    if (/\bconsole\.error\(/.test(s)) {
      needsSys = true;
      s = s.replace(/\bconsole\.error\((.*)\)/g, 'print($1, file=sys.stderr)');
    }

    s = s
      .replace(/\bparseInt\(([^,)]+),\s*10\)/g, 'int($1)')
      .replace(/\bparseInt\(/g, 'int(')
      .replace(/\bparseFloat\(/g, 'float(')
      .replace(/\bNumber\(/g, 'float(')
      .replace(/\bString\(/g, 'str(')
      .replace(/\bBoolean\(/g, 'bool(')
      .replace(/\bArray\.isArray\(([^)]+)\)/g, 'isinstance($1, list)')
      .replace(/\bArray\.from\(/g, 'list(')
      .replace(/\breadline\s*\(/g, 'input(')
      .replace(/\bprompt\s*\(/g, 'input(')
      .replace(/\.push\(/g, '.append(')
      .replace(/\.toUpperCase\(\)/g, '.upper()')
      .replace(/\.toLowerCase\(\)/g, '.lower()')
      .replace(/\.trim\(\)/g, '.strip()')
      .replace(/\.trimStart\(\)/g, '.lstrip()')
      .replace(/\.trimEnd\(\)/g, '.rstrip()')
      .replace(/\.startsWith\(/g, '.startswith(')
      .replace(/\.endsWith\(/g, '.endswith(')
      .replace(/\.indexOf\(/g, '.find(')
      .replace(/\.replaceAll\(/g, '.replace(')
      .replace(/(\[[^\]]*\]|[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*|\[[^\]]+\])*)\.join\(([^)]+)\)/g, '$2.join(map(str, $1))')
      .replace(/(\[[^\]]*\]|[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*|\[[^\]]+\])*)\.includes\(([^)]+)\)/g, '($2 in $1)')
      .replace(/(\[[^\]]*\]|[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*|\[[^\]]+\])*)\.length\b/g, 'len($1)');

    for (const api of ['fetch(', 'document.', 'window.', 'localStorage.', 'require(']) {
      if (s.includes(api)) {
        warn(`JavaScript construct '${api.replace(/[.(]$/, '')}' may not have a direct Python standard library equivalent.`);
      }
    }

    for (const dv of dictVars) {
      s = s.replace(new RegExp(`\\b${dv}\\.([a-zA-Z_]\\w*)\\b(?!\\s*\\()`, 'g'), `${dv}['$1']`);
    }

    s = s
      .replace(/\bthis\./g, 'self.')
      .replace(/===/g, '==')
      .replace(/!==/g, '!=')
      .replace(/\btrue\b/g, 'True')
      .replace(/\bfalse\b/g, 'False')
      .replace(/\bnull\b/g, 'None')
      .replace(/\bundefined\b/g, 'None')
      .replace(/&&/g, ' and ')
      .replace(/\|\|/g, ' or ')
      .replace(/!(?!=)/g, 'not ')
      .replace(/ {2,}/g, ' ')
      .trim();

    return unmaskAll(s);
  };

  const translateParams = (raw: string): string =>
    splitTopLevelArgs(raw, ',')
      .filter(Boolean)
      .map((p) => {
        if (p.startsWith('...')) return '*' + p.slice(3).trim();
        if (p.includes('=')) {
          const [k, v] = p.split('=');
          return `${k.trim()}=${translateJsExpr(v)}`;
        }
        return p.trim();
      })
      .join(', ');

  const translateSimple = (stmt: string): string => {
    if (!stmt) return '';
    if (stmt === 'break' || stmt === 'continue') return stmt;
    let m = stmt.match(/^(?:([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)\s*\+\+|\+\+\s*([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*))$/);
    if (m) return `${(m[1] || m[2]).replace(/\bthis\./g, 'self.')} += 1`;
    m = stmt.match(/^(?:([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)\s*--|--\s*([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*))$/);
    if (m) return `${(m[1] || m[2]).replace(/\bthis\./g, 'self.')} -= 1`;
    m = stmt.match(/^throw\s+new\s+[a-zA-Z_]\w*\((.*)\)$/);
    if (m) return `raise Exception(${m[1].trim() ? translateJsExpr(m[1]) : ''})`;
    m = stmt.match(/^throw\s+(.+)$/);
    if (m) return `raise ${translateJsExpr(m[1])}`;
    if (stmt === 'return') return 'return';
    m = stmt.match(/^return\s+(.+)$/);
    if (m) return `return ${translateJsExpr(m[1])}`;
    m = stmt.match(/^(?:(?:let|const|var)\s+)?\[([^\]]+)\]\s*=\s*(.+)$/);
    if (m) {
      const rhs = m[2].trim();
      if (rhs.startsWith('[') && rhs.endsWith(']')) {
        return `${m[1].trim()} = ${splitTopLevelArgs(rhs.slice(1, -1), ',').map(translateJsExpr).join(', ')}`;
      }
      return `${m[1].trim()} = ${translateJsExpr(rhs)}`;
    }
    m = stmt.match(/^(?:let|var)\s+([a-zA-Z_]\w*)$/);
    if (m) return `${m[1]} = None`;
    m = stmt.match(/^(?:export\s+)?(?:let|const|var)\s+([a-zA-Z_]\w*)\s*=\s*(.+)$/);
    if (m) {
      if (m[2].trim().startsWith('{') && m[2].trim().endsWith('}')) dictVars.add(m[1]);
      return `${m[1]} = ${translateJsExpr(m[2])}`;
    }
    m = stmt.match(/^([a-zA-Z_]\w*(?:\s*\.\s*[a-zA-Z_]\w*|\s*\[[^\]]+\])*)\s*(\+=|-=|\*=|\/=|%=|\*\*=|=(?!=))\s*(.+)$/);
    if (m) {
      if (m[2] === '=' && /^[a-zA-Z_]\w*$/.test(m[1].trim()) && m[3].trim().startsWith('{')) dictVars.add(m[1].trim());
      return `${translateJsExpr(m[1])} ${m[2]} ${translateJsExpr(m[3])}`;
    }
    return translateJsExpr(stmt);
  };

  const normalized = normalizeMultilineJs(masked);
  const outLines: string[] = [];
  let indent = 0;
  const blockStack: string[] = [];
  const blockStmtCounts: number[] = [];
  const loopUpdStack: (string | null)[] = [];
  const switchStack: { swVar: string; seenCase: boolean }[] = [];

  const emit = (line: string, count = true) => {
    outLines.push(line);
    if (count && blockStmtCounts.length > 0 && !line.trim().startsWith('#') && line.trim() !== '') {
      blockStmtCounts[blockStmtCounts.length - 1]++;
    }
  };

  const closeBlock = () => {
    const curKind = blockStack[blockStack.length - 1];
    if (curKind === 'for_while' && loopUpdStack.length > 0) {
      const upd = loopUpdStack.pop();
      if (upd) emit(`${' '.repeat(indent)}${upd}`, true);
    } else if (loopUpdStack.length > 0) {
      loopUpdStack.pop();
    }
    if (blockStmtCounts.length > 0 && blockStmtCounts[blockStmtCounts.length - 1] === 0) {
      emit(`${' '.repeat(indent)}pass`, false);
    }
    if (blockStmtCounts.length > 0) blockStmtCounts.pop();
    const kind = blockStack.pop();
    if (kind === 'switch') {
      const sw = switchStack.pop();
      if (sw && sw.seenCase) indent = Math.max(0, indent - 4);
      return;
    }
    indent = Math.max(0, indent - 4);
  };

  const translateBlockHeader = (hdr: string): string | null => {
    const inClass = blockStack[blockStack.length - 1] === 'class';
    let m = hdr.match(/^(?:export\s+)?(async\s+)?function\s+([a-zA-Z_]\w*)\s*\((.*)\)$/);
    if (m) {
      let params = translateParams(m[3]);
      if (inClass) params = params ? `self, ${params}` : 'self';
      return `${m[1] ? 'async ' : ''}def ${m[2]}(${params}):`;
    }
    if (inClass) {
      m = hdr.match(/^(async\s+)?([a-zA-Z_]\w*)\s*\((.*)\)$/);
      if (m) {
        const mname = m[2] === 'constructor' ? '__init__' : m[2];
        const params = translateParams(m[3]);
        return `${m[1] ? 'async ' : ''}def ${mname}(${params ? `self, ${params}` : 'self'}):`;
      }
    }
    m = hdr.match(/^(?:export\s+)?class\s+([a-zA-Z_]\w*)(?:\s+extends\s+([a-zA-Z_]\w*))?$/);
    if (m) return m[2] ? `class ${m[1]}(${m[2]}):` : `class ${m[1]}:`;
    m = hdr.match(/^if\s*\((.*)\)$/);
    if (m) return `if ${translateJsExpr(m[1])}:`;
    m = hdr.match(/^else\s+if\s*\((.*)\)$/);
    if (m) return `elif ${translateJsExpr(m[1])}:`;
    if (hdr === 'else') return 'else:';
    m = hdr.match(/^while\s*\((.*)\)$/);
    if (m) return `while ${translateJsExpr(m[1])}:`;
    if (hdr === 'do') return 'while True:';
    m = hdr.match(/^switch\s*\((.*)\)$/);
    if (m) {
      switchStack.push({ swVar: translateJsExpr(m[1]), seenCase: false });
      return '# switch converted to if/elif chain';
    }
    m = hdr.match(/^for\s*\(\s*(?:const|let|var)\s+\[([^\]]+)\]\s+of\s+(.*)\)$/);
    if (m) {
      let it = translateJsExpr(m[2]);
      if (it.endsWith('.entries()')) it = `enumerate(${it.slice(0, -10).trim()})`;
      return `for ${m[1].trim()} in ${it}:`;
    }
    m = hdr.match(/^for\s*\(\s*(?:const|let|var)\s+([a-zA-Z_]\w*)\s+of\s+(.*)\)$/);
    if (m) return `for ${m[1]} in ${translateJsExpr(m[2])}:`;
    m = hdr.match(/^for\s*\(\s*(?:const|let|var)\s+([a-zA-Z_]\w*)\s+in\s+(.*)\)$/);
    if (m) return `for ${m[1]} in ${translateJsExpr(m[2])}:`;
    m = hdr.match(/^for\s*\(\s*(?:let|var|const)?\s*([a-zA-Z_]\w*)\s*=\s*([^;]+);\s*([^;]+);\s*([^)]+)\)$/);
    if (m) {
      const v = m[1], startPy = translateJsExpr(m[2]), condRaw = m[3].trim(), updRaw = m[4].trim();
      const mLt = condRaw.match(new RegExp(`^${v}\\s*(<=|<)\\s*(.+)$`));
      const mInc = updRaw.match(new RegExp(`^(?:${v}\\s*\\+\\+|\\+\\+\\s*${v}|${v}\\s*\\+=\\s*(.+))$`));
      if (mLt && mInc) {
        const stopPy = mLt[1] === '<=' ? `(${translateJsExpr(mLt[2])}) + 1` : translateJsExpr(mLt[2]);
        const step = mInc[1] && mInc[1].trim() !== '1' ? translateJsExpr(mInc[1]) : null;
        if (step) return `for ${v} in range(${startPy}, ${stopPy}, ${step}):`;
        return startPy === '0' ? `for ${v} in range(${stopPy}):` : `for ${v} in range(${startPy}, ${stopPy}):`;
      }
      const mGt = condRaw.match(new RegExp(`^${v}\\s*(>=|>)\\s*(.+)$`));
      const mDec = updRaw.match(new RegExp(`^(?:${v}\\s*--|--\\s*${v}|${v}\\s*-=\\s*(.+))$`));
      if (mGt && mDec) {
        const stopPy = mGt[1] === '>=' ? `(${translateJsExpr(mGt[2])}) - 1` : translateJsExpr(mGt[2]);
        const step = mDec[1] && mDec[1].trim() !== '1' ? `-(${translateJsExpr(mDec[1])})` : '-1';
        return `for ${v} in range(${startPy}, ${stopPy}, ${step}):`;
      }
      return null;
    }
    if (hdr === 'try') return 'try:';
    m = hdr.match(/^catch\s*(?:\(\s*([a-zA-Z_]\w*)\s*\))?$/);
    if (m) return m[1] ? `except Exception as ${m[1]}:` : 'except Exception:';
    if (hdr === 'finally') return 'finally:';
    return null;
  };

  for (const rawLine of normalized.split(/\r?\n/)) {
    let stripped = rawLine.trim();
    if (!stripped) {
      outLines.push('');
      continue;
    }

    let commentPart = '';
    const mCmt = stripped.match(/(__CMT_(?:LINE|BLK)_\d+__)\s*$/);
    if (mCmt) {
      commentPart = restoreToken(mCmt[1]);
      stripped = stripped.slice(0, mCmt.index).trim();
    }
    if (!stripped) {
      const pad = ' '.repeat(indent);
      commentPart.split('\n').forEach((cl) => outLines.push(`${pad}${cl}`));
      continue;
    }

    const mDo = stripped.match(/^\}\s*while\s*\((.*)\)\s*;?$/);
    if (mDo) {
      const pad = ' '.repeat(indent);
      emit(`${pad}if not (${translateJsExpr(mDo[1])}):`);
      emit(`${pad}    break`);
      closeBlock();
      continue;
    }

    while (stripped.startsWith('}')) {
      closeBlock();
      stripped = stripped.slice(1).trimStart();
      if (stripped.startsWith(';')) stripped = stripped.slice(1).trimStart();
      if (!stripped || /^(?:else\b|catch\b|finally\b)/.test(stripped)) break;
    }
    if (!stripped) {
      if (commentPart) outLines.push(`${' '.repeat(indent)}${commentPart}`);
      continue;
    }

    const pad = ' '.repeat(indent);
    if (stripped.endsWith(';')) stripped = stripped.slice(0, -1).trim();

    if (/^if\s*\(/.test(stripped) && !stripped.includes('{')) {
      const openP = stripped.indexOf('(');
      const closeP = findMatching(stripped, openP, '(', ')');
      if (closeP !== -1 && closeP < stripped.length - 1) {
        emit(`${pad}if ${translateJsExpr(stripped.slice(openP + 1, closeP))}:`);
        const restPy = translateSimple(stripped.slice(closeP + 1).trim());
        emit(commentPart ? `${pad}    ${restPy}  ${commentPart}` : `${pad}    ${restPy}`);
        continue;
      }
    }

    if (blockStack[blockStack.length - 1] === 'switch') {
      const mCase = stripped.match(/^case\s+(.*?):(?:\s*(.*))?$/);
      const mDefCase = stripped.match(/^default\s*:(?:\s*(.*))?$/);
      if (mCase || mDefCase) {
        const sw = switchStack[switchStack.length - 1];
        if (sw.seenCase) indent = Math.max(0, indent - 4);
        const cPad = ' '.repeat(indent);
        if (mCase) {
          emit(`${cPad}${sw.seenCase ? 'elif' : 'if'} ${sw.swVar} == ${translateJsExpr(mCase[1])}:`);
          sw.seenCase = true;
          indent += 4;
          blockStmtCounts[blockStmtCounts.length - 1]++;
          if (mCase[2] && mCase[2].trim() !== 'break') {
            emit(`${' '.repeat(indent)}${translateSimple(mCase[2].trim())}`);
          }
          continue;
        } else {
          emit(`${cPad}else:`);
          sw.seenCase = true;
          indent += 4;
          blockStmtCounts[blockStmtCounts.length - 1]++;
          if (mDefCase![1] && mDefCase![1].trim() !== 'break') {
            emit(`${' '.repeat(indent)}${translateSimple(mDefCase![1].trim())}`);
          }
          continue;
        }
      }
      if (stripped === 'break') continue;
    }

    const mArrBlk = stripped.match(/^(?:export\s+)?(?:const|let|var)\s+([a-zA-Z_]\w*)\s*=\s*(async\s+)?(?:\(([^)]*)\)|([a-zA-Z_]\w*))\s*=>\s*\{$/);
    if (mArrBlk) {
      const params = translateParams(mArrBlk[3] !== undefined ? mArrBlk[3] : mArrBlk[4] || '');
      emit(`${pad}${mArrBlk[2] ? 'async ' : ''}def ${mArrBlk[1]}(${params}):`);
      blockStack.push('block');
      loopUpdStack.push(null);
      blockStmtCounts.push(0);
      indent += 4;
      continue;
    }

    let opensBlock = false;
    let hdr = stripped;
    if (stripped.endsWith('{') && !/(?:=|return|:|,)\s*\{$/.test(stripped)) {
      opensBlock = true;
      hdr = stripped.slice(0, -1).trim();
    }

    if (opensBlock) {
      const hdrPy = translateBlockHeader(hdr);
      if (hdrPy !== null) {
        emit(commentPart ? `${pad}${hdrPy}  ${commentPart}` : `${pad}${hdrPy}`);
        if (hdr.startsWith('class ')) {
          blockStack.push('class');
          indent += 4;
        } else if (hdr.startsWith('switch')) {
          blockStack.push('switch');
        } else {
          blockStack.push('block');
          indent += 4;
        }
        loopUpdStack.push(null);
        blockStmtCounts.push(0);
        continue;
      }
      const mForC = hdr.match(/^for\s*\(\s*(?:let|var|const)?\s*([^;]+);\s*([^;]+);\s*([^)]+)\)$/);
      if (mForC) {
        emit(`${pad}${translateSimple(mForC[1].trim())}`);
        emit(`${pad}while ${translateJsExpr(mForC[2])}:`);
        blockStack.push('for_while');
        loopUpdStack.push(translateSimple(mForC[3].trim()));
        blockStmtCounts.push(0);
        indent += 4;
        continue;
      }
    }

    const stmtPy = translateSimple(stripped);
    emit(commentPart ? (stmtPy ? `${pad}${stmtPy}  ${commentPart}` : `${pad}${commentPart}`) : `${pad}${stmtPy}`);
  }

  while (blockStack.length > 0) closeBlock();

  const imports: string[] = [];
  const bodyStr = outLines.join('\n');
  if (needsMath && !/^\s*import\s+math\b/m.test(bodyStr)) imports.push('import math');
  if (needsJson && !/^\s*import\s+json\b/m.test(bodyStr)) imports.push('import json');
  if (needsSys && !/^\s*import\s+sys\b/m.test(bodyStr)) imports.push('import sys');
  const translated = imports.length ? [...imports, '', ...outLines].join('\n') : bodyStr;
  return { translated, warnings };
}

function mockTranslate(src: string, tgt: string, code: string): { translated: string; warnings: string[] } {
  const baseWarnings = ['Translated under MTCB Faithful Translation Policy v1.0.0.'];
  if (src === 'python' && tgt === 'javascript') {
    const res = pythonToJsFaithful(code);
    return { translated: res.translated, warnings: [...baseWarnings, ...res.warnings] };
  }
  if (src === 'javascript' && tgt === 'python') {
    const res = jsToPythonFaithful(code);
    return { translated: res.translated, warnings: [...baseWarnings, ...res.warnings] };
  }
  return { translated: code, warnings: baseWarnings };
}

// -----------------------------------------------------------------------------
// Honest, Non-Inflated Static Analysis Engine
// -----------------------------------------------------------------------------

function stripCommentsAndStringsForAnalysis(code: string, lang: string): string {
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

function computeWorkerAnalysis(
  sourceCode: string,
  targetCode: string,
  sourceLang: string,
  targetLang: string,
  warnings: string[] = []
) {
  const PY_KW = new Set(['False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield']);
  const JS_KW = new Set(['break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'export', 'extends', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'new', 'return', 'super', 'switch', 'this', 'throw', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield', 'let', 'static', 'enum', 'await', 'async', 'null', 'undefined', 'true', 'false']);
  const BUILTINS = new Set(['console', 'log', 'print', 'len', 'range', 'str', 'int', 'float', 'bool', 'list', 'dict', 'set', 'tuple', 'Math', 'floor', 'ceil', 'abs', 'min', 'max', 'Array', 'Object', 'String', 'Number', 'Boolean', 'JSON', 'Set', 'Map', '__mtcb_len', '__mtcb_in', '__mtcb_slice', '__mtcb_range', '__mtcb_sorted']);

  const countStruct = (c: string, l: string) => {
    const s = stripCommentsAndStringsForAnalysis(c, l);
    if (l === 'python') {
      return {
        functions: (s.match(/^\s*(?:async\s+)?def\s+[a-zA-Z0-9_]+/gm) || []).length,
        classes: (s.match(/^\s*class\s+[a-zA-Z0-9_]+/gm) || []).length,
        loops: (s.match(/^\s*(?:for|while)\s+/gm) || []).length,
        branches: (s.match(/^\s*(?:if|elif|else)\b/gm) || []).length,
        returns: (s.match(/\breturn\b/g) || []).length,
      };
    }
    const fnDecl = (s.match(/\b(?:async\s+)?function\s+[a-zA-Z0-9_]+\s*\(/g) || []).length;
    const arrowDecl = (s.match(/(?:const|let|var)\s+[a-zA-Z0-9_]+\s*=\s*(?:async\s*)?(?:\([^)]*\)|[a-zA-Z_]\w*)\s*=>/g) || []).length;
    const clsMethods = (s.match(/^\s{2,}(?:async\s+)?(?!if\b|for\b|while\b|switch\b|catch\b)([a-zA-Z_]\w*)\s*\([^)]*\)\s*\{/gm) || []).length;
    return {
      functions: fnDecl + arrowDecl + clsMethods,
      classes: (s.match(/\bclass\s+[a-zA-Z0-9_]+/g) || []).length,
      loops: (s.match(/\b(?:for|while)\s*\(/g) || []).length + (s.match(/\bdo\s*\{/g) || []).length,
      branches: (s.match(/\b(?:if|else\s+if|else|switch)\b/g) || []).length,
      returns: (s.match(/\breturn\b/g) || []).length,
    };
  };

  const extractIds = (c: string, l: string): Set<string> => {
    const s = stripCommentsAndStringsForAnalysis(c, l);
    const matches = s.match(/\b[a-zA-Z_][a-zA-Z0-9_]*\b/g) || [];
    const kw = l === 'python' ? PY_KW : JS_KW;
    return new Set(matches.filter((m) => !kw.has(m) && !BUILTINS.has(m) && m.length > 1));
  };

  const extractStrs = (c: string): string[] =>
    (c.match(/(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g) || []).map((m) => m.slice(1, -1)).filter((s) => s.length > 0);

  const extractCmts = (c: string, l: string): string[] => {
    const noStr = c.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, '""');
    if (l === 'python') return (noStr.match(/#.*$/gm) || []).map((m) => m.replace(/^#+/, '').trim()).filter(Boolean);
    return [
      ...(noStr.match(/\/\/.*$/gm) || []).map((m) => m.replace(/^\/+/, '').trim()).filter(Boolean),
      ...(noStr.match(/\/\*([\s\S]*?)\*\//g) || []).map((m) => m.slice(2, -2).trim()).filter(Boolean),
    ];
  };

  const checkDelimiters = (c: string, l: string): { valid: boolean; error: string | null } => {
    if (!c || !c.trim()) return { valid: false, error: 'Translated code is empty.' };
    const s = stripCommentsAndStringsForAnalysis(c, l);
    const stack: string[] = [];
    const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
    for (const ch of s) {
      if (pairs[ch]) stack.push(pairs[ch]);
      else if (ch === ')' || ch === ']' || ch === '}') {
        if (!stack.length || stack.pop() !== ch) return { valid: false, error: `Unbalanced delimiter '${ch}'.` };
      }
    }
    if (stack.length) return { valid: false, error: `Unclosed delimiter(s): expected ${stack.reverse().join('')}.` };
    return { valid: true, error: null };
  };

  const srcStruct = countStruct(sourceCode, sourceLang);
  const tgtStruct = countStruct(targetCode, targetLang);
  const syntaxCheck = checkDelimiters(targetCode, targetLang);

  const totalSrc = srcStruct.functions + srcStruct.classes + srcStruct.loops + srcStruct.branches + srcStruct.returns;
  const totalTgt = tgtStruct.functions + tgtStruct.classes + tgtStruct.loops + tgtStruct.branches + tgtStruct.returns;
  const diffSum =
    Math.abs(srcStruct.functions - tgtStruct.functions) +
    Math.abs(srcStruct.classes - tgtStruct.classes) +
    Math.abs(srcStruct.loops - tgtStruct.loops) +
    Math.abs(srcStruct.branches - tgtStruct.branches) +
    Math.abs(srcStruct.returns - tgtStruct.returns);

  const structuralScore =
    totalSrc === 0
      ? (totalTgt === 0 ? 100 : Math.max(40, 100 - totalTgt * 15))
      : Math.max(0, Math.min(100, Math.round(100 * (1 - diffSum / Math.max(1, totalSrc * 1.5)))));

  const srcIds = extractIds(sourceCode, sourceLang);
  const tgtIds = extractIds(targetCode, targetLang);
  const norm = (s: string) => s.replace(/[_\W]+/g, '').toLowerCase();
  const normSrc = new Set(Array.from(srcIds).map(norm));
  const normTgt = new Set(Array.from(tgtIds).map(norm));
  const retainedIds = Array.from(normSrc).filter((n) => normTgt.has(n));
  const idRatio = normSrc.size ? retainedIds.length / normSrc.size : 1.0;

  const srcStrs = extractStrs(sourceCode);
  const tgtStrs = extractStrs(targetCode);
  const retainedStrs = srcStrs.filter((s) => tgtStrs.includes(s));
  const strRatio = srcStrs.length ? retainedStrs.length / srcStrs.length : 1.0;

  const srcCmts = extractCmts(sourceCode, sourceLang);
  const tgtCmts = extractCmts(targetCode, targetLang);
  const cmtRatio = srcCmts.length ? Math.min(tgtCmts.length, srcCmts.length) / srcCmts.length : 1.0;

  const contentScore = Math.max(0, Math.min(100, Math.round(100 * (0.5 * idRatio + 0.3 * strRatio + 0.2 * cmtRatio))));
  const penalty = Math.min(30, warnings.length * 6);
  let semanticScore = Math.max(0, Math.min(100, Math.round(0.55 * structuralScore + 0.45 * contentScore) - penalty));
  if (!syntaxCheck.valid) semanticScore = Math.min(semanticScore, 35);

  const caveats: string[] = ['Runtime execution outputs under concrete user inputs (untested until run in Execution Console)'];
  if (syntaxCheck.error) caveats.unshift(syntaxCheck.error);
  const combined = `${sourceCode}\n${targetCode}`;
  if (combined.includes('//') || combined.includes('Math.floor')) caveats.push('Floor/integer division behavior on negative operands');
  if (combined.includes('open(') || combined.includes('fetch(') || combined.includes('require(')) caveats.push('External library, file I/O, or platform API availability');
  for (const w of warnings) {
    if (w.toLowerCase().includes('unsupported') || w.toLowerCase().includes('token limit')) caveats.push(w);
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
      strings_source_count: srcStrs.length,
      strings_retained_count: retainedStrs.length,
      comments_source_count: srcCmts.length,
      comments_target_count: tgtCmts.length,
      warning_count: warnings.length,
    },
    know_how: {
      structural_explanation: `Construct counts (${sourceLang} -> ${targetLang}): Functions: ${srcStruct.functions} -> ${tgtStruct.functions}, Classes: ${srcStruct.classes} -> ${tgtStruct.classes}, Loops: ${srcStruct.loops} -> ${tgtStruct.loops}, Branches: ${srcStruct.branches} -> ${tgtStruct.branches}, Returns: ${srcStruct.returns} -> ${tgtStruct.returns}.`,
      content_explanation: `Retained ${retainedIds.length} of ${srcIds.size} identifiers across naming styles, ${retainedStrs.length} of ${srcStrs.length} string literals, and ${tgtCmts.length} of ${srcCmts.length} comments.`,
      semantic_explanation: `Static estimation combines structural symmetry and content retention minus ${penalty}% warning penalty${syntaxCheck.error ? `, capped due to syntax error (${syntaxCheck.error})` : ''}.`,
      what_was_not_verified: caveats,
      why_preservation_is_not_guarantee:
        'Two programs can have 100% structural preservation yet produce different results if language semantics differ. Always run test inputs in the Execution Console below to verify actual runtime behavior.',
    },
  };
}

const GEMINI_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    translated_code: { type: 'STRING' },
    explanation: { type: 'STRING' },
    warnings: { type: 'ARRAY', items: { type: 'STRING' } },
  },
  required: ['translated_code'],
};

function buildGeminiGenConfig(model: string, includeSchema: boolean, lowLatency: boolean) {
  const cfg: Record<string, any> = {
    temperature: 0.2,
    responseMimeType: 'application/json',
  };
  if (includeSchema) cfg.responseSchema = GEMINI_RESPONSE_SCHEMA;
  if (lowLatency) {
    const clean = model.toLowerCase().replace('models/', '').trim();
    if (clean.includes('gemini-3') || clean.includes('gemini-4')) {
      cfg.thinkingConfig = { thinkingLevel: 'low' };
    } else if (clean.includes('gemini-2.5')) {
      cfg.thinkingConfig = { thinkingBudget: 0 };
    }
  }
  return cfg;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(value: string): Uint8Array {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function encodeJsonB64Url(obj: unknown): string {
  return toBase64Url(new TextEncoder().encode(JSON.stringify(obj)));
}

function decodeJsonB64Url<T>(b64: string): T | null {
  try {
    const bytes = fromBase64Url(b64);
    const json = new TextDecoder().decode(bytes);
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}

async function signHmacSha256(payload: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payload));
  return toBase64Url(new Uint8Array(sig));
}

async function verifyHmacSha256(payload: string, signature: string, secret: string): Promise<boolean> {
  const expected = await signHmacSha256(payload, secret);
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  }
  return diff === 0;
}

function getEdgeSessionSecret(env: Env): string {
  return (
    (env.AUTH_SESSION_SECRET && env.AUTH_SESSION_SECRET.trim()) ||
    (env.OAUTH_STATE_SECRET && env.OAUTH_STATE_SECRET.trim()) ||
    (env.GOOGLE_CLIENT_SECRET && env.GOOGLE_CLIENT_SECRET.trim()) ||
    'mtcb-edge-stateless-session-key'
  );
}

function getOAuthStateSecret(env: Env): string {
  return (
    (env.OAUTH_STATE_SECRET && env.OAUTH_STATE_SECRET.trim()) ||
    (env.GOOGLE_CLIENT_SECRET && env.GOOGLE_CLIENT_SECRET.trim()) ||
    (env.AUTH_SESSION_SECRET && env.AUTH_SESSION_SECRET.trim()) ||
    'mtcb-oauth-fallback'
  );
}

function isGoogleOAuthConfigured(env: Env): boolean {
  return Boolean(
    env.GOOGLE_CLIENT_ID &&
      env.GOOGLE_CLIENT_ID.trim() &&
      env.GOOGLE_CLIENT_SECRET &&
      env.GOOGLE_CLIENT_SECRET.trim()
  );
}

function resolveGoogleRedirectUri(request: Request, env: Env): string {
  if (env.GOOGLE_REDIRECT_URI && env.GOOGLE_REDIRECT_URI.trim()) {
    return env.GOOGLE_REDIRECT_URI.trim();
  }
  const url = new URL(request.url);
  return `${url.origin}/api/auth/google/callback`;
}

function resolveFrontendBase(env: Env): string {
  if (env.FRONTEND_URL && env.FRONTEND_URL.trim()) {
    return env.FRONTEND_URL.trim().replace(/\/+$/, '');
  }
  return '';
}

function sanitizeNextPath(nextPath: string | null): string {
  if (!nextPath) return '/';
  const trimmed = nextPath.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return '/';
  }
  return trimmed;
}

function oauthRedirect(targetUrl: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      Location: targetUrl,
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
    },
  });
}

async function createSignedEdgeToken(user: Record<string, any>, env: Env): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60;
  const b64 = encodeJsonB64Url({ user, exp });
  const sig = await signHmacSha256(b64, getEdgeSessionSecret(env));
  return `${b64}.${sig}`;
}

async function verifySignedEdgeToken(token: string, env: Env): Promise<Record<string, any> | null> {
  if (!token || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [b64, sig] = parts;
  const valid = await verifyHmacSha256(b64, sig, getEdgeSessionSecret(env));
  if (!valid) return null;
  const payload = decodeJsonB64Url<{ user?: Record<string, any>; exp?: number }>(b64);
  if (!payload || !payload.user || typeof payload.exp !== 'number') return null;
  if (payload.exp < Math.floor(Date.now() / 1000)) return null;
  return payload.user;
}

function authJsonError(message: string, errorType: string, statusCode: number): Response {
  return new Response(
    JSON.stringify({ detail: { message, error_type: errorType } }),
    { status: statusCode, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
  );
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
          'Access-Control-Max-Age': '86400',
        },
      });
    }

    // Proxy to backend if configured
    if (env.BACKEND_API_URL && url.pathname.startsWith('/api/')) {
      const backendUrl = new URL(url.pathname + url.search, env.BACKEND_API_URL);
      const newReq = new Request(backendUrl.toString(), {
        method: request.method,
        headers: request.headers,
        body: request.method !== 'GET' && request.method !== 'HEAD' ? await request.clone().arrayBuffer() : null,
      });
      return fetch(newReq);
    }

    // Direct /api/health
    if (url.pathname === '/api/health') {
      return new Response(
        JSON.stringify({
          status: 'healthy',
          version: '0.1.0',
          app_name: 'MTCB - MEHTYS CODE BRIDGE',
        }),
        { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
      );
    }

    // Direct /api/providers/status
    if (url.pathname === '/api/providers/status') {
      return new Response(
        JSON.stringify({
          provider: 'gemini',
          available: true,
          model: 'gemini-3.8-flash',
          details: 'MTCB Cloud Gemini translation engine online.',
        }),
        { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
      );
    }

    // Direct /api/providers/test
    if (url.pathname === '/api/providers/test' && request.method === 'POST') {
      try {
        const body = (await request.json()) as any;
        const provider = (body.provider || '').toLowerCase().trim();

        if (provider === 'mock') {
          return new Response(
            JSON.stringify({
              valid: true,
              provider: 'mock',
              model: body.model || 'mock-faithful-v1',
              message: 'Mock provider is available for offline testing.',
            }),
            { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
          );
        }

        if (provider === 'gemini') {
          if (!body.api_key || !body.api_key.trim()) {
            return new Response(
              JSON.stringify({
                valid: false,
                provider: 'gemini',
                model: body.model || 'gemini-3.8-flash',
                message: 'API key is required.',
                details: 'Please enter your Google Gemini API key.',
                error_type: 'MissingApiKey',
              }),
              { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
            );
          }

          const apiKey = body.api_key.trim();
          const modelsRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`);

          if (!modelsRes.ok) {
            return new Response(
              JSON.stringify({
                valid: false,
                provider: 'gemini',
                model: body.model || 'gemini-3.8-flash',
                message: 'Invalid Google Gemini API key or permission denied.',
                error_type: 'AuthenticationError',
              }),
              { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
            );
          }

          return new Response(
            JSON.stringify({
              valid: true,
              provider: 'gemini',
              model: body.model || 'gemini-3.8-flash',
              message: 'Gemini API connection test successful.',
            }),
            { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
          );
        }

        return new Response(
          JSON.stringify({
            valid: false,
            provider,
            model: body.model || '',
            message: `Provider '${provider}' requires local backend daemon.`,
            error_type: 'UnsupportedCloudProvider',
          }),
          { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
        );
      } catch (err: any) {
        return new Response(
          JSON.stringify({
            valid: false,
            provider: 'unknown',
            model: '',
            message: err.message || 'Error testing provider.',
            error_type: 'ServerError',
          }),
          { status: 500, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
        );
      }
    }

    // Direct /api/auth routes
    if (url.pathname === '/api/auth/register' && request.method === 'POST') {
      try {
        const body = (await request.json()) as any;
        const name = typeof body?.name === 'string' ? body.name.trim() : '';
        const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
        const password = typeof body?.password === 'string' ? body.password : '';

        if (name.length < 2 || name.length > 100) {
          return authJsonError('Name must be between 2 and 100 characters.', 'ValidationError', 422);
        }
        if (!isValidEmail(email)) {
          return authJsonError('Please enter a valid email address.', 'ValidationError', 422);
        }
        if (password.length < 8 || password.length > 128) {
          return authJsonError('Password must be at least 8 characters.', 'ValidationError', 422);
        }

        const nowIso = new Date().toISOString();
        const user = {
          id: Math.floor(Math.random() * 900000) + 100000,
          name,
          email,
          auth_provider: 'local',
          avatar_url: null,
          created_at: nowIso,
          last_login_at: nowIso,
        };
        const token = await createSignedEdgeToken(user, env);
        return new Response(
          JSON.stringify({ user, token, token_type: 'Bearer' }),
          { status: 201, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
        );
      } catch {
        return authJsonError('Invalid registration payload.', 'ValidationError', 400);
      }
    }

    if (url.pathname === '/api/auth/login' && request.method === 'POST') {
      try {
        const body = (await request.json()) as any;
        const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
        const password = typeof body?.password === 'string' ? body.password : '';

        if (!isValidEmail(email)) {
          return authJsonError('Please enter a valid email address.', 'ValidationError', 422);
        }
        if (!password) {
          return authJsonError('Password is required.', 'ValidationError', 422);
        }

        const nowIso = new Date().toISOString();
        const user = {
          id: 100001,
          name: email.split('@')[0],
          email,
          auth_provider: 'local',
          avatar_url: null,
          created_at: nowIso,
          last_login_at: nowIso,
        };
        const token = await createSignedEdgeToken(user, env);
        return new Response(
          JSON.stringify({ user, token, token_type: 'Bearer' }),
          { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
        );
      } catch {
        return authJsonError('Invalid login payload.', 'ValidationError', 400);
      }
    }

    if (url.pathname === '/api/auth/logout' && request.method === 'POST') {
      return new Response(
        JSON.stringify({ status: 'success', message: 'Logged out successfully.' }),
        { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
      );
    }

    if (url.pathname === '/api/auth/me' && request.method === 'GET') {
      const auth = request.headers.get('Authorization') || '';
      const token = auth.replace(/^Bearer\s+/i, '').trim();
      if (!token) {
        return authJsonError('Authorization required', 'Unauthorized', 401);
      }
      const user = await verifySignedEdgeToken(token, env);
      if (!user) {
        return authJsonError('Session expired or invalid. Please log in again.', 'Unauthorized', 401);
      }
      return new Response(JSON.stringify(user), {
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
      });
    }

    if (url.pathname === '/api/auth/google/status' && request.method === 'GET') {
      const configured = isGoogleOAuthConfigured(env);
      const redirectUri = resolveGoogleRedirectUri(request, env);
      return new Response(
        JSON.stringify({
          configured,
          provider: 'google',
          login_url: '/api/auth/google/login',
          redirect_uri: redirectUri,
          required_env_vars: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
          message: configured
            ? 'Google OAuth 2.0 is configured and ready.'
            : 'Google sign-in is not yet configured on this server. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to enable it.',
        }),
        { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
      );
    }

    if (url.pathname === '/api/auth/google/login' && request.method === 'GET') {
      const frontendBase = resolveFrontendBase(env);
      if (!isGoogleOAuthConfigured(env)) {
        return oauthRedirect(`${frontendBase}/login?auth_error=google_not_configured`);
      }

      const safeNext = sanitizeNextPath(url.searchParams.get('next'));
      const nonceBytes = new Uint8Array(16);
      crypto.getRandomValues(nonceBytes);
      const statePayload = encodeJsonB64Url({
        nonce: toBase64Url(nonceBytes),
        ts: Math.floor(Date.now() / 1000),
        next: safeNext,
      });
      const stateSig = await signHmacSha256(statePayload, getOAuthStateSecret(env));
      const state = `${statePayload}.${stateSig}`;

      const googleUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      googleUrl.searchParams.set('client_id', env.GOOGLE_CLIENT_ID!.trim());
      googleUrl.searchParams.set('redirect_uri', resolveGoogleRedirectUri(request, env));
      googleUrl.searchParams.set('response_type', 'code');
      googleUrl.searchParams.set('scope', 'openid email profile');
      googleUrl.searchParams.set('state', state);
      googleUrl.searchParams.set('access_type', 'online');
      googleUrl.searchParams.set('prompt', 'select_account');

      return oauthRedirect(googleUrl.toString());
    }

    if (url.pathname === '/api/auth/google/callback' && request.method === 'GET') {
      const frontendBase = resolveFrontendBase(env);
      const errorParam = url.searchParams.get('error');
      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');

      if (errorParam) {
        const errCode = errorParam === 'access_denied' ? 'google_cancelled' : 'google_oauth_failed';
        return oauthRedirect(`${frontendBase}/login?auth_error=${errCode}`);
      }

      if (!isGoogleOAuthConfigured(env)) {
        return oauthRedirect(`${frontendBase}/login?auth_error=google_not_configured`);
      }

      if (!state || !state.includes('.')) {
        return oauthRedirect(`${frontendBase}/login?auth_error=invalid_oauth_state`);
      }

      const [stateB64, stateSig] = state.split('.', 2);
      const stateValid = await verifyHmacSha256(stateB64, stateSig, getOAuthStateSecret(env));
      const stateData = stateValid ? decodeJsonB64Url<{ ts?: number; next?: string }>(stateB64) : null;
      if (!stateData || typeof stateData.ts !== 'number' || Math.floor(Date.now() / 1000) - stateData.ts > 600) {
        return oauthRedirect(`${frontendBase}/login?auth_error=invalid_oauth_state`);
      }

      if (!code) {
        return oauthRedirect(`${frontendBase}/login?auth_error=missing_auth_code`);
      }

      try {
        const tokenResp = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: new URLSearchParams({
            code,
            client_id: env.GOOGLE_CLIENT_ID!.trim(),
            client_secret: env.GOOGLE_CLIENT_SECRET!.trim(),
            redirect_uri: resolveGoogleRedirectUri(request, env),
            grant_type: 'authorization_code',
          }),
        });
        if (!tokenResp.ok) {
          return oauthRedirect(`${frontendBase}/login?auth_error=token_exchange_failed`);
        }

        const tokenJson = (await tokenResp.json()) as { access_token?: string };
        if (!tokenJson.access_token) {
          return oauthRedirect(`${frontendBase}/login?auth_error=token_exchange_failed`);
        }

        const userinfoResp = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
          headers: { Authorization: `Bearer ${tokenJson.access_token}` },
        });
        if (!userinfoResp.ok) {
          return oauthRedirect(`${frontendBase}/login?auth_error=userinfo_failed`);
        }

        const profile = (await userinfoResp.json()) as {
          sub?: string;
          email?: string;
          email_verified?: boolean;
          name?: string;
          picture?: string;
        };
        if (!profile.email_verified) {
          return oauthRedirect(`${frontendBase}/login?auth_error=unverified_google_email`);
        }
        if (!profile.sub || !profile.email) {
          return oauthRedirect(`${frontendBase}/login?auth_error=google_profile_invalid`);
        }

        const nowIso = new Date().toISOString();
        const user = {
          id: Math.floor(Math.random() * 900000) + 100000,
          name: (profile.name || profile.email.split('@')[0] || 'Developer').slice(0, 100),
          email: profile.email.trim().toLowerCase(),
          auth_provider: 'google',
          avatar_url: profile.picture || null,
          created_at: nowIso,
          last_login_at: nowIso,
        };
        const token = await createSignedEdgeToken(user, env);
        const safeNext = sanitizeNextPath(stateData.next || '/');
        return oauthRedirect(`${frontendBase}${safeNext}#auth_token=${token}`);
      } catch {
        return oauthRedirect(`${frontendBase}/login?auth_error=google_network_error`);
      }
    }

    // Direct /api/execute (Cloudflare edge sandbox delegation + validation)
    if (url.pathname === '/api/execute' && request.method === 'POST') {
      try {
        const body = (await request.json()) as any;
        const lang = String(body?.language || '').toLowerCase().trim();
        const code = typeof body?.code === 'string' ? body.code : '';
        const stdin = typeof body?.stdin === 'string' ? body.stdin : '';

        if (!code) {
          return new Response(
            JSON.stringify({
              detail: {
                message: 'Code snippet is required for execution.',
                error_type: 'ValidationError',
              },
            }),
            { status: 422, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
          );
        }

        if (code.length > 32768 || stdin.length > 8192) {
          return new Response(
            JSON.stringify({
              detail: {
                message: 'Code or stdin exceeds maximum allowed sandbox size limit.',
                error_type: 'SecurityRejection',
              },
            }),
            { status: 422, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
          );
        }

        if (lang === 'python') {
          return new Response(
            JSON.stringify({
              success: false,
              stdout: '',
              stderr: 'Cloud worker delegates Python execution to the browser WebAssembly sandbox.',
              exit_code: -1,
              execution_time_ms: 0,
              timed_out: false,
              status: 'SandboxFallback',
              execution_mode: 'browser_sandbox',
              disclaimer: 'Client-side isolated Pyodide WebAssembly Worker (no network, no DOM, 3s timeout)',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
          );
        }

        return new Response(
          JSON.stringify({
            detail: {
              message: 'Server-side execution is only configured for Python. JavaScript runs safely in the browser Web Worker.',
              error_type: 'UnsupportedExecutionLanguage',
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
        );
      } catch (err: any) {
        return new Response(
          JSON.stringify({
            detail: {
              message: `Invalid execution request: ${err?.message || 'Malformed JSON'}`,
              error_type: 'BadRequest',
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
        );
      }
    }

    // Direct /api/translate
    if (url.pathname === '/api/translate' && request.method === 'POST') {
      try {
        const body = (await request.json()) as any;
        const config = body.provider_config || {};
        const providerName = (config.provider || 'gemini').toLowerCase().trim();
        const code = typeof body.code === 'string' ? body.code : '';
        const src = String(body.source_lang || '').toLowerCase().trim();
        const tgt = String(body.target_lang || '').toLowerCase().trim();

        if (!code || !code.trim()) {
          return new Response(
            JSON.stringify({
              detail: {
                message: 'Source code cannot be empty or contain only whitespace.',
                error_type: 'ValidationError',
              },
            }),
            { status: 422, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
          );
        }

        if (src === tgt) {
          return new Response(
            JSON.stringify({
              detail: {
                message: `Source and target languages cannot be identical ('${src}').`,
                error_type: 'ValidationError',
              },
            }),
            { status: 422, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
          );
        }

        if (providerName === 'mock') {
          const startMock = Date.now();
          const { translated, warnings } = mockTranslate(src, tgt, code);
          const elapsedMock = Math.max(1, Date.now() - startMock);

          return new Response(
            JSON.stringify({
              source_lang: src,
              target_lang: tgt,
              translated_code: translated,
              explanation: `MTCB faithful translation from ${src} to ${tgt}.`,
              warnings,
              analysis: computeWorkerAnalysis(code, translated, src, tgt, warnings),
              provider_info: {
                provider: 'mock',
                model: 'mock-faithful-v1',
                execution_time_ms: elapsedMock,
                verified: false,
              },
            }),
            { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
          );
        }

        if (providerName === 'gemini') {
          if (!config.consent_granted) {
            return new Response(
              JSON.stringify({
                detail: {
                  message: 'User consent is required before transmitting code to external cloud AI (Google Gemini).',
                  error_type: 'ConsentRequired',
                },
              }),
              { status: 502, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
            );
          }

          if (!config.api_key || !config.api_key.trim()) {
            return new Response(
              JSON.stringify({
                detail: {
                  message: 'Google Gemini API key is required.',
                  setup_instructions: 'Open Provider Settings and enter your Gemini API key from https://aistudio.google.com',
                  error_type: 'ProviderUnavailable',
                },
              }),
              { status: 503, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
            );
          }

          const model = (config.model || 'gemini-3.8-flash').replace('models/', '').trim();
          const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
          const prompt = buildFaithfulPrompt(src, tgt, code, body.instructions);

          const genConfigs = [
            buildGeminiGenConfig(model, true, true),
            buildGeminiGenConfig(model, false, false),
          ];

          const startTime = Date.now();
          const MAX_RETRIES = 2;
          let geminiRes: Response | null = null;
          let lastErrMsg = '';
          let isTransient = false;

          for (let cfgIdx = 0; cfgIdx < genConfigs.length; cfgIdx++) {
            const payload = {
              contents: [{ role: 'user', parts: [{ text: prompt }] }],
              generationConfig: genConfigs[cfgIdx],
            };

            let shouldFallbackConfig = false;
            for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
              try {
                geminiRes = await fetch(`${geminiUrl}?key=${config.api_key.trim()}`, {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    'User-Agent': 'MTCB-MehtysCodeBridge/0.1.0',
                  },
                  body: JSON.stringify(payload),
                });

                if (geminiRes.ok) break;

                const status = geminiRes.status;
                const errText = await geminiRes.text();
                let parsedErrMsg = '';
                try {
                  const errJson = JSON.parse(errText);
                  parsedErrMsg = errJson.error?.message || errText;
                } catch {
                  parsedErrMsg = errText;
                }
                lastErrMsg = sanitizeErrorMessage(parsedErrMsg);
                const errLower = lastErrMsg.toLowerCase();

                if (
                  status === 400 &&
                  cfgIdx === 0 &&
                  !errLower.includes('api_key') &&
                  !errLower.includes('key not valid') &&
                  ['thinking', 'schema', 'generation_config', 'unknown field', 'invalid_argument'].some((k) =>
                    errLower.includes(k)
                  )
                ) {
                  shouldFallbackConfig = true;
                  break;
                }

                isTransient =
                  status === 429 ||
                  status === 500 ||
                  status === 502 ||
                  status === 503 ||
                  status === 504 ||
                  errLower.includes('high demand') ||
                  errLower.includes('spikes in demand') ||
                  errLower.includes('temporarily') ||
                  errLower.includes('resource_exhausted') ||
                  errLower.includes('overloaded');

                if (!isTransient) break;

                if (attempt < MAX_RETRIES) {
                  let delayMs = 0;
                  const retryAfterHeader = geminiRes.headers.get('retry-after');
                  if (retryAfterHeader) {
                    const parsedSec = parseInt(retryAfterHeader, 10);
                    if (!isNaN(parsedSec) && parsedSec > 0 && parsedSec <= 10) delayMs = parsedSec * 1000;
                  }
                  if (delayMs <= 0) {
                    delayMs = 1000 * Math.pow(2, attempt) + Math.floor(Math.random() * 400);
                  }
                  await new Promise((r) => setTimeout(r, delayMs));
                }
              } catch (fetchErr: any) {
                isTransient = true;
                lastErrMsg = sanitizeErrorMessage(fetchErr?.message || 'Network error communicating with Google Gemini');
                if (attempt < MAX_RETRIES) {
                  await new Promise((r) => setTimeout(r, 1200 + Math.floor(Math.random() * 400)));
                }
              }
            }

            if (geminiRes?.ok) break;
            if (!shouldFallbackConfig) break;
          }

          if (!geminiRes || !geminiRes.ok) {
            const status = geminiRes ? geminiRes.status : 503;

            if (isTransient) {
              return new Response(
                JSON.stringify({
                  detail: {
                    message: 'Gemini is temporarily busy. Your code is safe. Please try again shortly or switch providers.',
                    error_type: 'ProviderBusy',
                    can_switch_provider: true,
                  },
                }),
                { status: 503, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
              );
            }

            if (status === 400 || status === 401) {
              const errLower = lastErrMsg.toLowerCase();
              if (errLower.includes('api_key') || errLower.includes('key not valid')) {
                return new Response(
                  JSON.stringify({
                    detail: {
                      message: 'Google Gemini rejected the request: Invalid API key.',
                      setup_instructions: 'Verify your API key from Google AI Studio (https://aistudio.google.com).',
                      error_type: 'InvalidApiKey',
                    },
                  }),
                  { status: 401, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
                );
              }
            }

            if (status === 403) {
              return new Response(
                JSON.stringify({
                  detail: {
                    message: 'Google Gemini request forbidden or quota suspended for this API key.',
                    error_type: 'Forbidden',
                  },
                }),
                { status: 403, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
              );
            }

            if (status === 404) {
              return new Response(
                JSON.stringify({
                  detail: {
                    message: `Configured Gemini model '${model}' was not found. Please open Provider Settings to select an active model.`,
                    error_type: 'ModelUnavailable',
                  },
                }),
                { status: 404, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
              );
            }

            return new Response(
              JSON.stringify({
                detail: {
                  message: `Google Gemini error: ${lastErrMsg || 'Translation request failed.'}`,
                  error_type: 'TranslationExecutionError',
                  can_switch_provider: true,
                },
              }),
              { status: 502, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
            );
          }

          const geminiData = (await geminiRes.json()) as any;
          const candidate = geminiData.candidates?.[0];
          if (!candidate) {
            const blockReason = geminiData.promptFeedback?.blockReason || 'Unknown';
            return new Response(
              JSON.stringify({
                detail: {
                  message: `Gemini did not return any translation candidates (Block reason: ${blockReason}).`,
                  error_type: 'TranslationExecutionError',
                },
              }),
              { status: 502, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
            );
          }

          const finishReason = String(candidate.finishReason || '');
          const parts = candidate.content?.parts || [];
          const outputParts = parts.filter((p: any) => !p.thought && p.text).map((p: any) => p.text);
          const rawText = outputParts.join('\n').trim() || parts[0]?.text || '';

          if (!rawText) {
            return new Response(
              JSON.stringify({
                detail: {
                  message: 'Gemini returned an empty response.',
                  error_type: 'TranslationExecutionError',
                },
              }),
              { status: 502, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
            );
          }

          const { translatedCode, explanation, warnings } = parseAiTranslationResponse(rawText, src, tgt);
          if (!translatedCode.trim()) {
            return new Response(
              JSON.stringify({
                detail: {
                  message: 'Gemini returned an empty translated_code block.',
                  error_type: 'TranslationExecutionError',
                },
              }),
              { status: 502, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
            );
          }

          if (finishReason === 'MAX_TOKENS') {
            warnings.push('Warning: Gemini output reached token limit (MAX_TOKENS) and may be incomplete.');
          }
          warnings.push('AI translations may contain subtle behavioral differences. Review before running.');

          const elapsedMs = Date.now() - startTime;

          return new Response(
            JSON.stringify({
              source_lang: src,
              target_lang: tgt,
              translated_code: translatedCode,
              explanation,
              warnings,
              analysis: computeWorkerAnalysis(code, translatedCode, src, tgt, warnings),
              provider_info: {
                provider: 'gemini',
                model,
                execution_time_ms: elapsedMs,
                verified: false,
              },
            }),
            { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
          );
        }

        return new Response(
          JSON.stringify({
            detail: {
              message: `Provider '${providerName}' is not supported in cloud worker mode.`,
              error_type: 'UnsupportedProvider',
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
        );
      } catch (err: any) {
        return new Response(
          JSON.stringify({
            detail: {
              message: `Server error during translation: ${err.message}`,
              error_type: 'InternalServerError',
            },
          }),
          { status: 500, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
        );
      }
    }

    // Default: Serve static assets with SPA fallback to /index.html
    if (env.ASSETS) {
      let response = await env.ASSETS.fetch(request);
      if (response.status === 404 && request.method === 'GET' && !url.pathname.startsWith('/api/')) {
        const indexRequest = new Request(new URL('/', request.url), request);
        response = await env.ASSETS.fetch(indexRequest);
      }
      return response;
    }

    return new Response('Not Found', { status: 404 });
  },
};
