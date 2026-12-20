"""Check the review defaults and shared rules that must stay in sync."""

import re
from pathlib import Path

skills = Path(__file__).resolve().parents[1] / "skills"


def read_skill(name):
    return (skills / name / "SKILL.md").read_text(encoding="utf-8")


def default_model(name):
    matches = re.findall(r"The default OpenAI model is `(gpt-[a-z0-9.-]+)`", read_skill(name))
    if len(matches) != 1:
        raise SystemExit(f"{name}: expected one explicit default OpenAI model")
    return matches[0]


sol = default_model("sol-loop")
council = default_model("council")
if sol != council:
    raise SystemExit(f"Default OpenAI models disagree: sol-loop uses {sol}, council uses {council}")

if not (skills / "openai-droid" / "SKILL.md").is_file():
    raise SystemExit("Missing shared routing skill: openai-droid/SKILL.md")
for name in ("full-send", "full-stop", "sol-loop", "council"):
    if "](../openai-droid/SKILL.md)" not in read_skill(name):
        raise SystemExit(f"{name}: missing link to openai-droid/SKILL.md")

stop = read_skill("full-stop")
send = read_skill("full-send")
for heading in ("Dependabot updates", "Stalled Codex review"):
    anchor = heading.lower().replace(" ", "-")
    if f"](../full-send/SKILL.md#{anchor})" not in stop or not re.search(
        rf"^##+ {heading}$", send, re.MULTILINE
    ):
        raise SystemExit(f"Missing full-stop link or full-send heading for {heading}")

print(f"Review defaults agree on {sol}. Routing and full-stop references resolve.")
