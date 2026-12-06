from app.services.analysis_service import analyze_translation


def test_structural_and_content_preservation_perfect():
    py_code = """
def calculate_area(width, height):
    # Calculate geometric area
    message = "calculating..."
    return width * height
"""
    js_code = """
function calculateArea(width, height) {
    // Calculate geometric area
    const message = "calculating...";
    return width * height;
}
"""
    analysis = analyze_translation(py_code, js_code, "python", "javascript")

    metrics = analysis["metrics"]
    assert metrics["structural_preservation"]["score"] == 100
    assert metrics["content_preservation"]["score"] >= 80
    assert metrics["behavioral_verification"]["verified"] is False
    assert metrics["behavioral_verification"]["label"] == "Not verified"

    # Know how transparent disclosures
    know_how = analysis["know_how"]
    assert "Functions: 1 -> 1" in know_how["structural_explanation"]
    assert len(know_how["what_was_not_verified"]) > 0


def test_structural_preservation_divergent():
    py_code = """
def a():
    pass

def b():
    pass
"""
    js_code = """
const x = 42;
"""
    analysis = analyze_translation(py_code, js_code, "python", "javascript")
    metrics = analysis["metrics"]
    # 2 functions in source vs 0 in target
    assert metrics["structural_preservation"]["score"] < 50


def test_comments_with_keywords_do_not_inflate_structural_counts():
    py_code = "# def fake_func(): if for while return\nx = 1\n"
    js_code = "// function fake() { if (a) return; }\nlet x = 1;\n"
    analysis = analyze_translation(py_code, js_code, "python", "javascript")
    assert analysis["breakdown"]["source_structure"]["functions"] == 0
    assert analysis["breakdown"]["source_structure"]["returns"] == 0
    assert analysis["breakdown"]["target_structure"]["functions"] == 0
    assert analysis["breakdown"]["comments_source_count"] == 1
    assert analysis["breakdown"]["comments_target_count"] == 1


def test_invalid_target_syntax_caps_semantic_score_and_reports_error():
    js_code = "function add(a, b) { return a + b; }"
    broken_py = "def add(a, b):\nreturn a + b"  # IndentationError!
    analysis = analyze_translation(js_code, broken_py, "javascript", "python")
    assert analysis["breakdown"]["syntax_valid"] is False
    assert analysis["breakdown"]["syntax_error"] is not None
    assert analysis["metrics"]["semantic_fidelity"]["score"] <= 35
    assert "Syntax Issue" in analysis["metrics"]["semantic_fidelity"]["label"]
