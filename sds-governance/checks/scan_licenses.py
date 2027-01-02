"""R15 — dependencies must be permissive or explicitly adjudicated; no torch/scvi.
Reads installed package metadata, fails on forbidden packages or un-adjudicated
copyleft, and emits a minimal CycloneDX SBOM to sds-governance/sbom.json.
"""
import json
import re
import sys
from importlib import metadata

import yaml

import config


def _load_allowlist() -> dict:
    if config.LICENSE_ALLOWLIST.exists():
        return yaml.safe_load(config.LICENSE_ALLOWLIST.read_text()) or {}
    return {}


COPYLEFT = ("gpl", "general public license", "mozilla", "mpl", "copyleft")
# How the MIT License, often written without its name, begins.
MIT_GRANT = "Permission is hereby granted, free of charge, to any person obtaining a copy"


def _stated(dist, field: str) -> str:
    """The field's text, without the "UNKNOWN" that older build tools wrote for none."""
    text = (dist.metadata.get(field) or "").strip()
    return "" if text.upper() == "UNKNOWN" else text


def _stated_license(dist) -> tuple[str, list[str]]:
    """How `dist` names its license, and the texts to hold against the allowlist, each of
    which has to pass. A package says it in `License-Expression` (which replaces the other
    fields), in `License` or a classifier, or only in the license file it carries."""
    expression = _stated(dist, "License-Expression")
    if expression:
        # Every license named, even those offered as a choice: choosing is an adjudication.
        return expression, [t.strip() for t in re.split(r"[()]|\b(?:AND|OR)\b", expression) if t.strip()]
    lic = _stated(dist, "License")
    classifiers = [c for c in dist.metadata.get_all("Classifier", []) if "License" in c]
    if not lic and not classifiers:
        for file in dist.files or []:
            if re.match(r"(?i)licen[cs]e|copying", file.name) and ".dist-info" in str(file):
                text = file.read_text()
                heading = next((line.strip() for line in text.splitlines() if line.strip()), "")
                if re.search(r"(?i)licen[cs]e", heading):
                    lic = heading
                elif MIT_GRANT in " ".join(text.split()):
                    lic = "MIT License"
                break
    return lic or (classifiers[0] if classifiers else "UNKNOWN"), [" ".join([lic, *classifiers])]


def main() -> int:
    allow = _load_allowlist()
    allowed_licenses = {l.lower() for l in allow.get("allowed_licenses", [])}
    adjudicated = {p.lower() for p in allow.get("adjudicated_packages", {})}
    todo = allow.get("clustering_decision_todo", False)

    components, forbidden, unadjudicated, unknown = [], [], [], []
    for dist in metadata.distributions():
        name = (dist.metadata["Name"] or "").strip()
        if not name:
            continue
        version = dist.version
        lic, texts = _stated_license(dist)
        components.append({"type": "library", "name": name, "version": version,
                           "licenses": [{"license": {"name": lic}}]})
        low = name.lower()
        if low in config.FORBIDDEN_PACKAGES:
            forbidden.append(name)
        elif low in adjudicated:
            continue
        elif lic == "UNKNOWN":
            unknown.append(name)
        # copyleft signal not on the allowlist and not adjudicated
        elif any(any(k in t for k in COPYLEFT) and not any(a in t for a in allowed_licenses)
                 for t in map(str.lower, texts)):
            unadjudicated.append(f"{name} ({lic.splitlines()[0]})")

    sbom = {"bomFormat": "CycloneDX", "specVersion": "1.5", "components": components}
    (config.LICENSE_ALLOWLIST.parent / "sbom.json").write_text(json.dumps(sbom, indent=2))

    if forbidden:
        print(f"R15 FAIL — forbidden packages present: {forbidden}")
        return 1
    if unadjudicated:
        print("R15 FAIL — un-adjudicated copyleft dependencies:\n" + "\n".join(f"  {u}" for u in unadjudicated))
        return 1
    msg = f"R15 OK — {len(components)} deps scanned, SBOM written, no torch/scvi or un-adjudicated copyleft"
    if unknown:
        msg += f" (NOTE: no license stated, so not checked: {', '.join(unknown)})"
    if todo:
        msg += " (NOTE: clustering license decision still marked TODO — blocks distribution)"
    print(msg)
    return 0


if __name__ == "__main__":
    sys.exit(main())
