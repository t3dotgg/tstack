"""Check the review defaults and shared rules that must stay in sync."""

import re
from pathlib import Path

skills = Path(__file__).resolve().parents[1] / "skills"


def read_skill(name):
    path = skills / name / "SKILL.md"
    if not path.is_file():
        raise SystemExit(f"Missing skill: {name}/SKILL.md")
    return path.read_text(encoding="utf-8")


def default_model(name):
    matches = re.findall(r"The default OpenAI model is `(gpt-[a-z0-9.-]+)`", read_skill(name))
    if len(matches) != 1:
        raise SystemExit(f"{name}: expected one explicit default OpenAI model")
    return matches[0]


sol = default_model("sol-loop")
council = default_model("council")
if sol != council:
    raise SystemExit(f"Default OpenAI models disagree: sol-loop uses {sol}, council uses {council}")

routes = read_skill("model-routing").splitlines()
for family, provider in (
    ("Gemini", "antigravity"),
    ("Claude", "claudeAgent"),
    ("OpenAI", "acpRegistry_factory-droid"),
):
    rows = [line.split("|") for line in routes if line.startswith(f"| {family} ")]
    if len(rows) != 1 or len(rows[0]) != 5 or rows[0][2].strip() != f"`{provider}`":
        raise SystemExit(f"{family}: expected a single route through {provider}")
    if family == "OpenAI" and rows[0][3].strip() != "`custom:chatgpt/<slug>`":
        raise SystemExit("OpenAI must use the ChatGPT subscription model ID")

for name in ("full-send", "full-stop", "sol-loop", "council"):
    if "](../model-routing/SKILL.md)" not in read_skill(name):
        raise SystemExit(f"{name}: missing link to model-routing/SKILL.md")

stop = read_skill("full-stop")
send = read_skill("full-send")
for heading in ("Dependabot updates", "Stalled Codex review"):
    anchor = heading.lower().replace(" ", "-")
    if f"](../full-send/SKILL.md#{anchor})" not in stop or not re.search(
        rf"^##+ {heading}$", send, re.MULTILINE
    ):
        raise SystemExit(f"Missing full-stop link or full-send heading for {heading}")

print(f"Review defaults agree on {sol}. Routing and full-stop references resolve.")
