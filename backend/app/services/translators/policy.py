"""
Strict Faithful Code Translation Policy & Shared AI Response Parser for MTCB (MEHTYS CODE BRIDGE).

Version: 1.0.0
Authoritative Policy: Prioritize faithful translation over code improvement across
all supported language pairs and providers.
"""

import json
import re
from typing import List, Optional, Tuple
from app.schemas.translation import Language

TRANSLATION_POLICY_VERSION = "1.0.0"

STRICT_TRANSLATION_POLICY_TEXT = """
ABSOLUTE TRANSLATION POLICY:
1. MTCB is a TRANSLATOR, NOT a code fixer, optimizer, refactorer, formatter, or code reviewer.
2. The user's submitted source code is the authoritative source of truth. Translate it into the target language while preserving its original meaning, behavior, intent, structure, and mistakes as closely as the target language permits.
3. NEVER silently improve, correct, clean up, modernize, simplify, or reinterpret user code.

PRESERVE ALL USER-AUTHORED CONTENT:
- Comments: Preserve all comments with their exact wording, spelling, typos, punctuation, and placement. Adapt comment delimiters only (# <-> //, \"\"\" <-> /* */). Do not edit or remove comments.
- Identifiers: Preserve variable names, function names, class names, and casing style exactly.
- String Literals: Preserve strings, messages, prompts, typos, capitalization, and punctuation exactly.
- Bugs & Mistakes: Preserve existing bugs, incorrect conditions, duplicated collection values, missing cases, and logical mistakes. Do NOT fix them.
- Order & Flow: Preserve the exact order of statements, loops, conditions, and operations.
- Arithmetic & Operators: Preserve arithmetic expressions, comparison operators, and operator semantics (e.g. integer division // in Python <-> Math.floor(a / b) in JS).

MAKE ONLY NECESSARY LANGUAGE & SEMANTIC ADAPTATIONS:
- Translate EVERY statement, nested block, helper function, class, method, and trailing statement completely; never omit or summarize code.
- Preserve nested scope & lexical isolation (use `let`/`const` in JS so recursion/closures stay isolated; preserve Python 4-space indentation).
- Preserve exact loop bounds & directions (e.g. `range(5, 0, -1)` <-> `for (let i = 5; i > 0; i--)`).
- Convert language-specific constructs accurately without altering logic: chained comparisons (`0 <= x < 10` <-> `0 <= x && x < 10`), membership (`x in arr` <-> `arr.includes(x)`), OOP (`class`, `__init__` <-> `constructor`, `self` <-> `this`, `new`), and tuple swaps (`a, b = b, a` <-> `[a, b] = [b, a]`).
- Adapt syntax only where technically required (`print` <-> `console.log`, `def` <-> `function`, `None` <-> `null`/`undefined`, block braces <-> indentation).
- Do not mistake a bug in the original program for a language incompatibility. A flawed program must remain equivalently flawed.

SEPARATE TRANSLATION FROM DIAGNOSTICS:
- If a potential bug, semantic difference, or unsupported runtime/library feature exists (e.g. file I/O or third-party modules), disclose it in the `warnings` array rather than silently removing code or inventing fake behavior.
- NEVER modify or correct the `translated_code` to fix a diagnosed issue.
"""


def build_translation_prompt(
    source_lang: Language,
    target_lang: Language,
    code: str,
    instructions: Optional[str] = None
) -> str:
    """
    Constructs a unified, strict faithful translation prompt adhering to Policy v1.0.0.
    Enforces exact content preservation, complete block fidelity, and JSON schema output.
    """
    user_guidance = instructions.strip() if instructions and instructions.strip() else None
    guidance_section = (
        f"USER CONSTRAINTS / INSTRUCTIONS:\n"
        f"{user_guidance}\n"
        f"(Note: User constraints must be applied while respecting the Strict Faithful Translation Policy.)\n\n"
        if user_guidance
        else ""
    )

    return (
        f"You are a strict, faithful code translator specializing in translating between {source_lang.value} and {target_lang.value}.\n\n"
        f"--- STRICT TRANSLATION POLICY (VERSION {TRANSLATION_POLICY_VERSION}) ---\n"
        f"{STRICT_TRANSLATION_POLICY_TEXT.strip()}\n"
        f"----------------------------------------------------\n\n"
        f"{guidance_section}"
        f"TASK:\n"
        f"Translate the following {source_lang.value} source code into syntactically valid {target_lang.value}.\n"
        f"Remember: Do NOT fix bugs, do NOT correct typos in strings or comments, do NOT remove duplicated items, do NOT omit any statements/blocks, and do NOT refactor code.\n\n"
        f"Respond STRICTLY with valid JSON conforming to this schema:\n"
        f"{{\n"
        f'  "translated_code": "complete, syntactically valid translated code preserving all content, typos, and bugs",\n'
        f'  "explanation": "concise explanation of necessary syntax adaptations made",\n'
        f'  "warnings": ["list of behavioral differences, potential bugs identified in source, or unsupported library/platform caveats"]\n'
        f"}}\n\n"
        f"--- SOURCE CODE ({source_lang.value}) ---\n"
        f"{code}\n"
        f"--- END SOURCE CODE ---\n"
    )


def parse_ai_translation_response(
    text: str,
    source_lang: Language,
    target_lang: Language
) -> Tuple[str, str, List[str]]:
    """
    Robustly parse structured JSON from AI translation output, handling fenced JSON blocks,
    partial objects, or markdown code fence fallbacks without leaking raw JSON payloads.
    """
    cleaned = text.strip()

    # Strip outer ```json ... ``` fence if present before parsing JSON
    json_fence = re.match(r"^```(?:json|JSON)?\s*([\s\S]*?)\s*```$", cleaned)
    candidate_json = json_fence.group(1).strip() if json_fence else cleaned

    for raw_candidate in (candidate_json, cleaned):
        try:
            parsed = json.loads(raw_candidate)
            if isinstance(parsed, dict) and "translated_code" in parsed:
                translated_code = str(parsed.get("translated_code", "") or "")
                explanation = str(parsed.get("explanation") or "Translation completed.")
                warnings = parsed.get("warnings", [])
                if not isinstance(warnings, list):
                    warnings = [str(warnings)] if warnings else []
                return translated_code, explanation, [str(w) for w in warnings]
        except json.JSONDecodeError:
            pass

    # Secondary attempt: locate JSON object embedded inside prose
    obj_match = re.search(r"\{[\s\S]*\"translated_code\"[\s\S]*\}", cleaned)
    if obj_match:
        try:
            parsed = json.loads(obj_match.group(0))
            if isinstance(parsed, dict) and "translated_code" in parsed:
                translated_code = str(parsed.get("translated_code", "") or "")
                explanation = str(parsed.get("explanation") or "Translation completed.")
                warnings = parsed.get("warnings", [])
                if not isinstance(warnings, list):
                    warnings = [str(warnings)] if warnings else []
                return translated_code, explanation, [str(w) for w in warnings]
        except json.JSONDecodeError:
            pass

    # Fallback if model emitted a code fence without JSON
    fence_match = re.search(r"```(?:[a-zA-Z0-9_\-\+]+)?\s*([\s\S]*?)```", cleaned)
    if fence_match:
        translated_code = fence_match.group(1).strip()
        explanation = re.sub(r"```[\s\S]*?```", "", cleaned).strip() or (
            f"Translated from {source_lang.value} to {target_lang.value}."
        )
        return translated_code, explanation, ["Output parsed using code fence fallback."]

    return cleaned, f"Translated from {source_lang.value} to {target_lang.value}.", ["Raw model response parsed."]
