"""Cross-check WebView2 PDF text with the SQLite expectations from bi-report.cjs.

Run with pypdf installed and pass the isolated test directory as the argument.
"""
from pathlib import Path
import json
import re
import sys

from pypdf import PdfReader


def compact(text):
    return "".join(text.split())


def verify(root):
    reports = json.loads((root / "report-expected.json").read_text(encoding="utf-8"))
    counts = {"current": 1, "all": 4, "selected": 3, "retry": 2, "long": 1, "maximum": 16}
    assert set(reports) == {f"report-{key}.pdf" for key in counts}
    assert not (root / "blocked.pdf").exists()
    assert not (root / "cancelled.pdf").exists()
    titles = {compact(c["title"]) for report in reports.values()
              for page in report["pages"] for c in page["charts"]}
    assert len(titles) == 8
    checked = 0
    for key, count in counts.items():
        file = f"report-{key}.pdf"
        expected = reports[file]
        assert expected["rows"] == (3 if key in ("current", "all") else 4)
        with (root / file).open("rb") as input_file:
            pdf = PdfReader(input_file)
            assert len(pdf.pages) == len(expected["pages"]) == count, file
            for number, (page, section) in enumerate(zip(pdf.pages, expected["pages"]), 1):
                where = (file, number)
                assert abs(float(page.mediabox.width) - 842) < 2, where
                assert abs(float(page.mediabox.height) - 595) < 2, where
                raw = page.extract_text()
                text = compact(raw)
                assert not re.search(r"fixture-private|protected|••••|\ufffd", text, re.I), where
                header = compact(expected["dashboard"] + section["name"]) + f"StackPort·{number}/{count}"
                assert text.startswith(header), (where, text[:80])
                assert f"전체조회·{expected['rows']}행·공통필터1개" in text, where
                actual_titles = sorted((text.index(t), t) for t in titles if t in text)
                expected_titles = [compact(c["title"]) for c in section["charts"]]
                assert [t for _, t in actual_titles] == expected_titles, (where, actual_titles)
                # A wide chart prints its total above the plot. Preserve the
                # line break before the numeric axis ticks that follow it.
                totals = re.findall(r"전체\s+집계값\s+(-?\d+)(?!\d)", raw)
                assert totals == [str(c["total"]) for c in section["charts"]], (where, totals)
                checked += len(totals)
        print(f"{file}: {count} sheet(s), SQL totals and chart order verified")
    print(f"Verified {checked} chart totals on {sum(counts.values())} sheets.")


if __name__ == "__main__":
    if len(sys.argv) != 2 or not __debug__:
        raise SystemExit("Usage: python tests/verify-bi-report.py <isolated-test-directory> (assertions enabled)")
    verify(Path(sys.argv[1]))
