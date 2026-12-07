#!/usr/bin/env python3
"""Stage 9: last stragglers — camelCase identifiers the word sweeps missed,
provider icon sprite ids, issue templates, gitignore, vscode lock name."""
import re
import subprocess
from pathlib import Path

R = Path(__file__).resolve().parents[1]


def edit(rel, pairs, regex=False):
    p = R / rel
    t = p.read_text()
    orig = t
    for old, new in pairs:
        if regex:
            t = re.sub(old, new, t)
        else:
            t = t.replace(old, new)
    if t != orig:
        p.write_text(t)
        print("edited", rel)
    else:
        print("NO-OP", rel)


# 1. camelCase internal identifiers
edit("packages/core/src/tool/plugin/webfetch.ts", [("openCodeUserAgent", "eisencodeUserAgent")])
edit("packages/core/src/voice.ts", [("openCodeLive", "eisencodeLive")])
edit("packages/gui-plugins/src/browser/artifact-links.ts", [('"openCodeArtifactLink"', '"eisencodeArtifactLink"')])
edit("packages/gui-plugins/src/browser/media-gate.ts", [('"openCodeMediaGate"', '"eisencodeMediaGate"'),
                                                        ("openCodeMediaAnswer", "eisencodeMediaAnswer")])
edit("packages/gui-plugins/src/browser/webauthn-gate.test.ts", [('"openCodeWebAuthn"', '"eisencodeWebAuthn"')])

# 2. provider icon sprite ids (house provider eisen / eisen-go)
edit("packages/ui/src/components/provider-icons/sprite.svg",
     [('id="opencode-go"', 'id="eisen-go"'), ('id="opencode"', 'id="eisen"')])
for rel, pairs in [
    ("packages/ui/src/components/provider-icons/types.ts",
     [('"opencode-go"', '"eisen-go"'), ('"opencode"', '"eisen"')]),
]:
    edit(rel, pairs)

# 3. issue templates / workflow / gitignore
edit(".github/ISSUE_TEMPLATE/bug-report.yml", [
    ("id: opencode-version", "id: eisencode-version"),
    ("label: OpenCode version", "label: Eisencode version"),
    ("What version of OpenCode are you using?", "What version of eisencode are you using?"),
])
edit(".github/ISSUE_TEMPLATE/config.yml", [
    ("https://discord.gg/opencode", "https://eisencode.tech"),
])
edit(".github/workflows/check-test.yml", [
    ('"bot@opencode.ai"', '"bot@eisencode.tech"'),
])
edit(".gitignore", [("/opencode.json", "/eisencode.json"), ("opencode-dev", "eisencode-dev")])

# 4. vscode sdk lock name
edit("sdks/vscode/bun.lock", [('"name": "opencode-agent"', '"name": "eisencode-agent"')])

# 5. verify: what's left in shipped surface
out = subprocess.run(["git", "grep", "-n", "-i", "opencode"], cwd=R, capture_output=True, text=True).stdout
keep_kw = ("@opencode/pty", "opencode-pty", "Copyright (c) 2025 opencode", "eisen0xx/eisencode-opencode",
           "issues/51727", "issues/44442", "issues/new", "vite-plugin-opencode", "bun.lock")
left = [l for l in out.splitlines() if l and not any(k in l for k in keep_kw)
        and not l.startswith(("packages/process-daemon/", "patches/"))]
print(f"\nremaining product-surface lines: {len(left)}")
for l in left[:15]:
    print("  ", l[:140])
