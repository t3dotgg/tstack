# Reasoning effort calibration evals

- **Source:** [36:16](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2176s)
- **Category:** History & evals

## Prompt

```text
I have a bad habit of using high, xhigh, and max reasoning for a lot of my day-to-day work with Claude Code. I know I shouldn't be doing that because I know low and medium are more efficient and still can create high-quality work. I want you to go through my history of things I requested high, xhigh, and max to do. Turn those into evals and then see where low and medium could actually have completed the work without a meaningful regression in the quality of the output. I want you to go through my history and create at least 10 evals like this and help me build a better internal barometer for when I should switch to a lower reasoning level.
```

## Notes

- Uses temporary extra quota to map which tasks actually need high reasoning versus low or medium.
- Swap `Claude Code` and the reasoning tier names (`low`, `medium`, `high`, `xhigh`, `max`) to match your tool.
- Theo notes he ran this on `max` reasoning because of the 2x usage window, even though he rarely uses `max` day to day.
