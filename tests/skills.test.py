"""Check skill metadata, README sync, review defaults, and cross-skill links."""

import re
from pathlib import Path

root = Path(__file__).resolve().parents[1]
skills = root / "skills"
readme = (root / "README.md").read_text(encoding="utf-8")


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

skill_dirs = sorted(p for p in skills.iterdir() if p.is_dir())
for skill_dir in skill_dirs:
    name = skill_dir.name
    if not (skill_dir / "SKILL.md").is_file():
        raise SystemExit(f"Missing skill: {name}/SKILL.md")
    if not (skill_dir / "agents/openai.yaml").is_file():
        raise SystemExit(f"Missing metadata: {name}/agents/openai.yaml")
    if f"](skills/{name}/SKILL.md)" not in readme:
        raise SystemExit(f"README.md: missing link to skills/{name}/SKILL.md")

if not re.search(rf"\b{len(skill_dirs)} skills\b", readme):
    raise SystemExit(f"README.md: expected '{len(skill_dirs)} skills' count")

for name in ("full-send", "full-stop", "sol-loop", "council"):
    if "](../model-routing/SKILL.md)" not in read_skill(name):
        raise SystemExit(f"{name}: missing link to model-routing/SKILL.md")

for name in ("full-send", "full-stop", "council", "sol-loop", "catch-up", "model-routing"):
    if "](../clean-up/SKILL.md)" not in read_skill(name):
        raise SystemExit(f"{name}: missing link to clean-up/SKILL.md")

stop = read_skill("full-stop")
send = read_skill("full-send")
for heading in ("Dependabot updates", "Stalled Codex review"):
    anchor = heading.lower().replace(" ", "-")
    if f"](../full-send/SKILL.md#{anchor})" not in stop or not re.search(
        rf"^##+ {heading}$", send, re.MULTILINE
    ):
        raise SystemExit(f"Missing full-stop link or full-send heading for {heading}")

print(
    f"{len(skill_dirs)} skills match README. Review defaults agree on {sol}. "
    "Cross-skill links resolve."
)
