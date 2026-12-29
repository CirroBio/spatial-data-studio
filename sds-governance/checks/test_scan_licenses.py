"""R15's scan reads a license wherever a package states it, and holds each against the
allowlist."""
import json
from importlib import metadata

import pytest

import config
import scan_licenses


@pytest.fixture
def scan(tmp_path, monkeypatch):
    """Runs the scan over packages with this metadata: its exit code, and the license
    listed for each."""
    allowlist = tmp_path / "license_allowlist.yaml"
    allowlist.write_text(config.LICENSE_ALLOWLIST.read_text())
    monkeypatch.setattr(config, "LICENSE_ALLOWLIST", allowlist)

    def run(license_file="", **packages):
        site = tmp_path / "site"
        for name, fields in packages.items():
            info = site / f"{name}-1.0.dist-info"
            (info / "licenses").mkdir(parents=True)
            (info / "METADATA").write_text(f"Metadata-Version: 2.4\nName: {name}\nVersion: 1.0\n{fields}\n")
            (info / "licenses" / "LICENSE").write_text(license_file)
            (info / "RECORD").write_text(f"{info.name}/METADATA,,\n{info.name}/licenses/LICENSE,,\n")
        found = list(metadata.distributions(path=[str(site)]))
        monkeypatch.setattr(scan_licenses.metadata, "distributions", lambda: found)
        code = scan_licenses.main()
        listed = json.loads((tmp_path / "sbom.json").read_text())["components"]
        return code, {c["name"]: c["licenses"][0]["license"]["name"] for c in listed}
    return run


def test_lists_a_license_expression(scan):
    assert scan(new="License-Expression: BSD-3-Clause", old="License: MIT",
                classified="Classifier: License :: OSI Approved :: BSD License") == (
        0, {"new": "BSD-3-Clause", "old": "MIT", "classified": "License :: OSI Approved :: BSD License"})


def test_lists_the_heading_of_a_license_file_where_nothing_else_states_it(scan):
    assert scan("\n  MIT License\n\nCopyright", quiet="") == (0, {"quiet": "MIT License"})


def test_knows_the_mit_license_by_its_text(scan):
    text = "Copyright (c) 2020 A Lab\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\nof this"
    assert scan(text, unnamed="") == (0, {"unnamed": "MIT License"})


def test_names_a_package_that_states_none(scan, capsys):
    assert scan(silent="") == (0, {"silent": "UNKNOWN"})
    assert "not checked: silent" in capsys.readouterr().out


@pytest.mark.parametrize("expression, code", [
    ("GPL-3.0-only", 1), ("AGPL-3.0-or-later", 1), ("MIT AND GPL-2.0-or-later", 1), ("GPL-2.0-only AND (MIT OR BSD-3-Clause)", 1),
    ("MPL-2.0", 0), ("LGPL-3.0-only", 0), ("Apache-2.0 WITH LLVM-exception AND BSD-2-Clause", 0),
])
def test_fails_on_copyleft_in_a_license_expression(scan, expression, code):
    assert scan(package=f"License-Expression: {expression}")[0] == code


@pytest.mark.parametrize("fields", ["", "License: UNKNOWN", "License-Expression: UNKNOWN"])
def test_fails_on_copyleft_in_a_license_file(scan, fields):
    assert scan("GNU GENERAL PUBLIC LICENSE\nVersion 3", package=fields)[0] == 1


def test_fails_on_copyleft_in_a_classifier_beside_a_license_of_unknown(scan):
    gpl = "Classifier: License :: OSI Approved :: GNU General Public License v3 (GPLv3)"
    assert scan(package=f"License: UNKNOWN\n{gpl}")[0] == 1
