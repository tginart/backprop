"""
Purpose: Validate a project dashboard and its optional run pin.
Input: A schema ID, a relative run file path, and a UTF-8 HTML document.
Output: A template snapshot or a pin for the event journal.
"""
from html.parser import HTMLParser
from pathlib import Path
import re


def read_template(schema: str, html_path: str | Path, data_file: str) -> bytes:
    """
    Purpose: Check the dashboard contract before the SDK uploads any bytes.
    Input: The project schema ID, local HTML path, and logical JSON filename.
    Output: The exact template bytes that the SDK will version.
    Note: The browser enforces resource isolation and checks the entry point.
    """
    _check_schema(schema)
    if (not isinstance(data_file, str) or not data_file.endswith(".json")
            or "\\" in data_file or ":" in data_file or "\x00" in data_file
            or any(part in {"", ".", ".."} for part in data_file.split("/"))):
        raise ValueError("data_file must be a relative .json run file path")
    content = Path(html_path).read_bytes()
    html = content.decode("utf-8")
    parser = _TemplateParser()
    parser.feed(html)
    parser.close()
    if not parser.has_renderer:
        raise ValueError("Dashboard HTML must define renderReport(data)")
    return content


def check_binding(events: list[dict], payload: dict) -> None:
    """
    Purpose: Keep an old revision bound to the original data contract.
    Input: Project events and a proposed dashboard registration.
    Output: An error if the same schema ID would read another file.
    """
    for event in events:
        if event["type"] != "dashboard_register":
            continue
        prior = event["payload"]
        if (prior["schema"] == payload["schema"]
                and prior["data_file"] != payload["data_file"]):
            raise ValueError("A dashboard schema must keep the same data_file")


def dashboard_pin(schema: str, revision: str) -> dict[str, str]:
    _check_schema(schema)
    if not isinstance(revision, str) or not re.fullmatch(
        r"sha256-[0-9a-f]{64}", revision
    ):
        raise ValueError("Use the immutable revision returned by register_dashboard")
    return {"schema": schema, "revision": revision}


def _check_schema(schema: str) -> None:
    if not isinstance(schema, str) or not re.fullmatch(
        r"[\w.-]+@v[1-9][0-9]*", schema, re.ASCII
    ):
        raise ValueError("Use a versioned schema ID such as rl-run-report@v1")


class _TemplateParser(HTMLParser):
    """
    Purpose: Catch common external dependencies before publication.
    Input: The local HTML document.
    Output: A validation error or an indication of an inline script.
    """

    has_renderer = False
    _in_script = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        values = dict(attrs)
        self._in_script = tag == "script"
        source = values.get("src") or (values.get("href") if tag == "link" else "")
        if (tag == "script" and "src" in values) or (
            source and not source.startswith("data:")
        ):
            raise ValueError("Dashboard HTML must be self-contained. Embed all assets.")

    def handle_data(self, data: str) -> None:
        if self._in_script and "renderReport" in data:
            self.has_renderer = True

    def handle_endtag(self, tag: str) -> None:
        if tag == "script":
            self._in_script = False
