from fastapi.testclient import TestClient
from app.main import app

client = TestClient(app)


def test_python_execution_success():
    res = client.post(
        "/api/execute",
        json={"language": "python", "code": "print('MTCB_TEST_OK')"}
    )
    assert res.status_code == 200
    data = res.json()
    assert data["success"] is True
    assert "MTCB_TEST_OK" in data["stdout"]
    assert data["timed_out"] is False


def test_python_execution_with_stdin():
    code = """
import sys
line = sys.stdin.read().strip()
print(f"ECHO:{line}")
"""
    res = client.post(
        "/api/execute",
        json={"language": "python", "code": code, "stdin": "HelloWorld"}
    )
    assert res.status_code == 200
    data = res.json()
    assert data["success"] is True
    assert "ECHO:HelloWorld" in data["stdout"]


def test_python_execution_timeout():
    res = client.post(
        "/api/execute",
        json={"language": "python", "code": "while True:\n    pass"}
    )
    assert res.status_code == 200
    data = res.json()
    assert data["success"] is False
    assert data["timed_out"] is True
    assert data["status"] == "Timeout"


def test_python_execution_runtime_error():
    res = client.post(
        "/api/execute",
        json={"language": "python", "code": "print('before error')\nx = 1 / 0"}
    )
    assert res.status_code == 200
    data = res.json()
    assert data["success"] is False
    assert data["timed_out"] is False
    assert data["status"] == "RuntimeError"
    assert "before error" in data["stdout"]
    assert "ZeroDivisionError" in data["stderr"]


def test_python_execution_multiline_input_function():
    code = "a = input('First: ')\nb = input('Second: ')\nprint(int(a) + int(b))"
    res = client.post(
        "/api/execute",
        json={"language": "python", "code": code, "stdin": "7\n15"}
    )
    assert res.status_code == 200
    data = res.json()
    assert data["success"] is True
    assert "22" in data["stdout"]


def test_python_execution_strips_environment_secrets(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "SECRET_SHOULD_NEVER_LEAK")
    res = client.post(
        "/api/execute",
        json={"language": "python", "code": "import os; print(os.environ.get('GEMINI_API_KEY', 'NONE'))"}
    )
    assert res.status_code == 200
    data = res.json()
    assert data["success"] is True
    assert "SECRET_SHOULD_NEVER_LEAK" not in data["stdout"]
    assert "NONE" in data["stdout"]


def test_python_execution_oversized_input_rejected():
    res = client.post(
        "/api/execute",
        json={"language": "python", "code": "print(1)", "stdin": "x" * 8193}
    )
    assert res.status_code == 422
