"""
MTCB Translation Analysis and Efficiency Engine.
Performs deterministic, defensible static code analysis to compare structural preservation,
content retention, syntax checks, and honest heuristic semantic estimates between
source and translated code. Does NOT generate arbitrary or inflated percentages.
"""

import ast
import re
from typing import Dict, Any, Set, List, Optional, Tuple

PYTHON_KEYWORDS = {
    "False", "None", "True", "and", "as", "assert", "async", "await", "break",
    "class", "continue", "def", "del", "elif", "else", "except", "finally",
    "for", "from", "global", "if", "import", "in", "is", "lambda", "nonlocal",
    "not", "or", "pass", "raise", "return", "try", "while", "with", "yield",
}

JS_KEYWORDS = {
    "break", "case", "catch", "class", "const", "continue", "debugger", "default",
    "delete", "do", "else", "export", "extends", "finally", "for", "function",
    "if", "import", "in", "instanceof", "new", "return", "super", "switch",
    "this", "throw", "try", "typeof", "var", "void", "while", "with", "yield",
    "let", "static", "enum", "await", "async", "null", "undefined", "true", "false",
}


def _strip_comments_and_strings(code: str, lang: str) -> str:
    """Replace strings and comments with spaces so keyword counting is never fooled by text literals."""
    if lang == "python":
        cleaned = re.sub(r'"""[\s\S]*?"""|\'\'\'[\s\S]*?\'\'\'|"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'', '""', code)
        cleaned = re.sub(r"#.*$", "", cleaned, flags=re.MULTILINE)
        return cleaned
    cleaned = re.sub(r"`(?:\\.|[^`\\])*`|\"(?:\\.|[^\"\\])*\"|'(?:\\.|[^'\\])*'", '""', code)
    cleaned = re.sub(r"/\*[\s\S]*?\*/", "", cleaned)
    cleaned = re.sub(r"//.*$", "", cleaned, flags=re.MULTILINE)
    return cleaned


def _extract_identifiers(code: str, lang: str) -> Set[str]:
    """Extract user-defined identifiers (variables, functions), filtering keywords & builtins."""
    stripped = _strip_comments_and_strings(code, lang)
    tokens = re.findall(r"\b[a-zA-Z_][a-zA-Z0-9_]*\b", stripped)
    keywords = PYTHON_KEYWORDS if lang == "python" else JS_KEYWORDS
    builtins = {
        "console", "log", "print", "len", "range", "str", "int", "float", "bool",
        "list", "dict", "set", "tuple", "Math", "floor", "ceil", "abs", "min", "max",
        "Array", "Object", "String", "Number", "Boolean", "JSON", "Set", "Map",
        "__mtcb_len", "__mtcb_in", "__mtcb_slice", "__mtcb_range", "__mtcb_sorted",
    }
    return {t for t in tokens if t not in keywords and t not in builtins and len(t) > 1}


def _extract_strings(code: str) -> List[str]:
    """Extract literal string values from code."""
    matches = re.findall(r'(?:"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\')', code)
    return [m[1:-1] for m in matches if len(m) > 2]


def _extract_comments(code: str, lang: str) -> List[str]:
    """Extract comment contents cleanly outside string literals."""
    no_strings = re.sub(r'"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'|`(?:\\.|[^`\\])*`', '""', code)
    if lang == "python":
        matches = re.findall(r"#.*$", no_strings, flags=re.MULTILINE)
        return [m.lstrip("#").strip() for m in matches if m.lstrip("#").strip()]
    single = re.findall(r"//.*$", no_strings, flags=re.MULTILINE)
    multi = re.findall(r"/\*([\s\S]*?)\*/", no_strings)
    res = [s.lstrip("/").strip() for s in single if s.lstrip("/").strip()]
    for m in multi:
        if m.strip():
            res.append(m.strip())
    return res


def _count_structural_elements(code: str, lang: str) -> Dict[str, int]:
    """Count functions, classes, loops, branches, exceptions, and returns on comment/string-stripped code."""
    stripped = _strip_comments_and_strings(code, lang)
    if lang == "python":
        funcs = len(re.findall(r"^\s*(?:async\s+)?def\s+[a-zA-Z0-9_]+", stripped, flags=re.MULTILINE))
        classes = len(re.findall(r"^\s*class\s+[a-zA-Z0-9_]+", stripped, flags=re.MULTILINE))
        loops = len(re.findall(r"^\s*(?:for|while)\s+", stripped, flags=re.MULTILINE))
        branches = len(re.findall(r"^\s*(?:if|elif|else)\b", stripped, flags=re.MULTILINE))
        exceptions = len(re.findall(r"^\s*try\s*:", stripped, flags=re.MULTILINE))
        returns = len(re.findall(r"\breturn\b", stripped))
    else:
        fn_decl = len(re.findall(r"\b(?:async\s+)?function\s+[a-zA-Z0-9_]+\s*\(", stripped))
        arrow_decl = len(re.findall(r"(?:const|let|var)\s+[a-zA-Z0-9_]+\s*=\s*(?:async\s*)?(?:\([^)]*\)|[a-zA-Z_]\w*)\s*=>", stripped))
        classes = len(re.findall(r"\bclass\s+[a-zA-Z0-9_]+", stripped))
        class_methods = len(re.findall(r"^\s{2,}(?:async\s+)?(?!if\b|for\b|while\b|switch\b|catch\b)([a-zA-Z_]\w*)\s*\([^)]*\)\s*\{", stripped, flags=re.MULTILINE))
        funcs = fn_decl + arrow_decl + class_methods
        loops = len(re.findall(r"\b(?:for|while)\s*\(", stripped)) + len(re.findall(r"\bdo\s*\{", stripped))
        branches = len(re.findall(r"\b(?:if|else\s+if|else|switch)\b", stripped))
        exceptions = len(re.findall(r"\btry\s*\{", stripped))
        returns = len(re.findall(r"\breturn\b", stripped))

    return {
        "functions": funcs,
        "classes": classes,
        "loops": loops,
        "branches": branches,
        "exceptions": exceptions,
        "returns": returns,
    }


def _check_target_syntax(code: str, target_lang: str) -> Tuple[bool, Optional[str]]:
    """Verify basic syntactic validity of target code."""
    if not code or not code.strip():
        return False, "Translated code is empty."
    if target_lang == "python":
        try:
            ast.parse(code)
            return True, None
        except SyntaxError as e:
            return False, f"Python SyntaxError at line {e.lineno}: {e.msg}"
    # JS delimiter balance check on string/comment-stripped text
    stripped = _strip_comments_and_strings(code, "javascript")
    pairs = {"(": ")", "[": "]", "{": "}"}
    stack: List[str] = []
    for ch in stripped:
        if ch in pairs:
            stack.append(pairs[ch])
        elif ch in (")", "]", "}"):
            if not stack or stack.pop() != ch:
                return False, f"Unbalanced JavaScript delimiter '{ch}'."
    if stack:
        return False, f"Unclosed JavaScript delimiter(s): expected {''.join(reversed(stack))}."
    return True, None


def _detect_unverified_caveats(source_code: str, translated_code: str, warnings: List[str]) -> List[str]:
    """Identify concrete semantic, API, and runtime caveats present in this translation."""
    caveats = [
        "Runtime execution outputs under concrete user inputs (untested until run in Execution Console)",
    ]
    combined = f"{source_code}\n{translated_code}"
    if "//" in source_code or "Math.floor" in combined:
        caveats.append("Floor/integer division rounding behavior on negative operands")
    if "open(" in combined or "fetch(" in combined or "require(" in combined or "import sqlite3" in combined:
        caveats.append("External library, file I/O, or browser/runtime API availability")
    if "async " in combined or "await " in combined or "Promise" in combined:
        caveats.append("Asynchronous event-loop and timing differences")
    if "try" in combined or "except" in combined or "catch" in combined:
        caveats.append("Target-language exception hierarchy and error-type matching differences")
    if not caveats[1:]:
        caveats.append("Dynamic typing truthiness differences (e.g. empty lists/dicts in Python vs JS)")
    for w in warnings:
        if "unsupported" in w.lower() or "token limit" in w.lower() or "syntax error" in w.lower():
            caveats.append(w)
    return caveats


def analyze_translation(
    source_code: str,
    translated_code: str,
    source_lang: str,
    target_lang: str,
    warnings: Optional[List[str]] = None
) -> Dict[str, Any]:
    """
    Compute measurable preservation metrics and generate transparent 'Know How?' analysis.
    """
    warnings = list(warnings or [])

    syntax_valid, syntax_error = _check_target_syntax(translated_code, target_lang)

    # 1. Structural Preservation
    src_struct = _count_structural_elements(source_code, source_lang)
    tgt_struct = _count_structural_elements(translated_code, target_lang)

    total_src_elements = sum(src_struct.values())
    total_tgt_elements = sum(tgt_struct.values())

    if total_src_elements == 0:
        structural_score = 100 if total_tgt_elements == 0 else max(40, 100 - total_tgt_elements * 15)
    else:
        diff_sum = sum(abs(src_struct[k] - tgt_struct[k]) for k in src_struct)
        structural_score = max(0, min(100, round(100 * (1 - (diff_sum / max(1, total_src_elements * 1.5))))))

    # 2. Content Preservation
    src_ids = _extract_identifiers(source_code, source_lang)
    tgt_ids = _extract_identifiers(translated_code, target_lang)

    def normalize_name(n: str) -> str:
        return re.sub(r"[_\W]+", "", n).lower()

    norm_src_ids = {normalize_name(n) for n in src_ids}
    norm_tgt_ids = {normalize_name(n) for n in tgt_ids}

    retained_ids = norm_src_ids.intersection(norm_tgt_ids)
    id_ratio = (len(retained_ids) / len(norm_src_ids)) if norm_src_ids else 1.0

    src_strings = _extract_strings(source_code)
    tgt_strings = _extract_strings(translated_code)
    retained_strings = [s for s in src_strings if s in tgt_strings]
    string_ratio = (len(retained_strings) / len(src_strings)) if src_strings else 1.0

    src_comments = _extract_comments(source_code, source_lang)
    tgt_comments = _extract_comments(translated_code, target_lang)
    comment_ratio = (min(len(tgt_comments), len(src_comments)) / len(src_comments)) if src_comments else 1.0

    content_score = round(100 * (0.5 * id_ratio + 0.3 * string_ratio + 0.2 * comment_ratio))
    content_score = max(0, min(100, content_score))

    # 3. Semantic Fidelity (Honest Static Estimate)
    warning_penalty = min(30, len(warnings) * 6)
    base_semantic = round(0.55 * structural_score + 0.45 * content_score)
    semantic_score = max(0, min(100, base_semantic - warning_penalty))
    if not syntax_valid:
        semantic_score = min(semantic_score, 35)

    caveats = _detect_unverified_caveats(source_code, translated_code, warnings)
    if syntax_error:
        caveats.insert(0, syntax_error)

    return {
        "metrics": {
            "structural_preservation": {
                "score": structural_score,
                "label": f"{structural_score}%",
                "method": "Static Construct Inventory (Strings/Comments Stripped)",
                "reliable": True,
                "summary": "Measures preservation of functions, classes, loops, branches, exceptions, and returns.",
            },
            "content_preservation": {
                "score": content_score,
                "label": f"{content_score}%",
                "method": "Normalized Identifier, Literal & Comment Retention",
                "reliable": True,
                "summary": "Measures retention of user variable names, function identifiers, string literals, and comments.",
            },
            "semantic_fidelity": {
                "score": semantic_score,
                "label": f"{semantic_score}% ({'Syntax Issue' if not syntax_valid else 'Static Estimate'})",
                "method": "Heuristic Static Estimate + Syntax Validation",
                "reliable": False,
                "summary": (
                    f"Target syntax issue detected ({syntax_error})."
                    if syntax_error
                    else "Static heuristic estimate only. Run both snippets in the Execution Console to verify behavior."
                ),
            },
            "behavioral_verification": {
                "score": None,
                "label": "Not verified",
                "method": "Input/Output Execution Test",
                "reliable": False,
                "verified": False,
                "summary": "Unverified at translation time. Run both snippets in the Execution Console below to verify behavioral equivalence.",
            },
        },
        "breakdown": {
            "source_structure": src_struct,
            "target_structure": tgt_struct,
            "identifiers_source_count": len(src_ids),
            "identifiers_retained_count": len(retained_ids),
            "strings_source_count": len(src_strings),
            "strings_retained_count": len(retained_strings),
            "comments_source_count": len(src_comments),
            "comments_target_count": len(tgt_comments),
            "syntax_valid": syntax_valid,
            "syntax_error": syntax_error,
            "warning_count": len(warnings),
        },
        "know_how": {
            "structural_explanation": (
                f"Construct counts ({source_lang} -> {target_lang}): "
                f"Functions: {src_struct['functions']} -> {tgt_struct['functions']}, "
                f"Classes: {src_struct['classes']} -> {tgt_struct['classes']}, "
                f"Loops: {src_struct['loops']} -> {tgt_struct['loops']}, "
                f"Branches: {src_struct['branches']} -> {tgt_struct['branches']}, "
                f"Returns: {src_struct['returns']} -> {tgt_struct['returns']}."
            ),
            "content_explanation": (
                f"Retained {len(retained_ids)} of {len(src_ids)} identifiers across naming styles, "
                f"{len(retained_strings)} of {len(src_strings)} string literals, and "
                f"{len(tgt_comments)} of {len(src_comments)} comments."
            ),
            "semantic_explanation": (
                f"Static estimate combines structural symmetry and content retention minus {warning_penalty}% warning penalty"
                + (f", capped due to syntax error ({syntax_error})." if syntax_error else ". Static analysis cannot prove runtime equivalence.")
            ),
            "what_was_not_verified": caveats,
            "why_preservation_is_not_guarantee": (
                "Two programs can have 100% structural preservation yet produce different results if language semantics differ "
                "(e.g. floor division //, truthiness of empty collections, scoping, or missing third-party libraries). "
                "Always run test inputs in the Execution Console below to verify actual runtime behavior."
            ),
        },
    }
